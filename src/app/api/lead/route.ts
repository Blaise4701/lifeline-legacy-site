import { isRegistrationClosed } from "@/lib/workshop-status";
import { licensedStates, states, workshops } from "@/lib/site-data";
import { MAP_CONSENT_VERSION, MAP_EMAIL_CONSENT_TEXT, MAP_SMS_CONSENT_TEXT } from "@/lib/family-continuity-map";
import { emailPermission } from "@/lib/ghl-email-permission";
import {
  RIE_CHANGE_REQUEST_TAG,
  RIE_EVENT_ID,
  RIE_EVENT_TAG,
  RIE_MARKETING_CONSENT_TEXT,
  RIE_SMS_CONSENT_TEXT,
  RIE_SMS_CONSENT_VERSION,
  RIE_SMS_THANKYOU_TAG,
  calendarLink,
  isRieSession,
  isSessionClosed,
  rieChangeRequestTypes,
  rieCustomFieldKeys,
  rieSessions,
  sessionFromTags,
  startTimeLabel,
  type RieChangeRequest,
  type RieSessionKey,
} from "@/lib/retirement-income-explained";

const GHL_API_ORIGIN = "https://services.leadconnectorhq.com";
const GHL_API_VERSION = "2021-07-28";
const MAX_BODY_BYTES = 20_480;

class LeadBodyTooLargeError extends Error {}

async function readLeadJson(request: Request): Promise<unknown> {
  const declaredLength = request.headers.get("content-length");
  if (declaredLength !== null && (!/^\d+$/.test(declaredLength) || Number(declaredLength) > MAX_BODY_BYTES)) {
    throw new LeadBodyTooLargeError("Lead request body is too large");
  }

  const reader = request.body?.getReader();
  if (!reader) throw new SyntaxError("Missing JSON body");

  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_BODY_BYTES) {
        await reader.cancel();
        throw new LeadBodyTooLargeError("Lead request body is too large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
}

const pathways = ["Retirement", "Family", "Business"] as const;
const summaryLabels = [
  "A foundation is in place",
  "Some pieces may need coordination",
  "Worth exploring further",
] as const;
const learningInterests = [
  "How income continues if things change",
  "How my accounts, taxes, and income fit together",
  "How to pass on what I’ve built",
] as const;

const reviewStages = [
  "More than 10 years from retirement",
  "6-10 years from retirement",
  "Within 5 years of retirement",
  "Retiring now",
  "Already retired",
  "Growing or changing family responsibilities",
  "Reviewing existing protection",
  "Updating beneficiaries or documents",
  "A recent life or income change",
  "General planning and organization",
  "Actively growing the business",
  "Reviewing owner and key-person protection",
  "Preparing for succession or sale",
  "Preparing for owner retirement",
  "A recent ownership or leadership change",
] as const;

const reviewConcerns = [
  "Creating dependable retirement income",
  "Social Security or pension timing",
  "Coordinating several retirement accounts",
  "Taxes and withdrawal order",
  "Healthcare or long-term care",
  "Survivor income and legacy",
  "Keeping income flowing if life changes",
  "Protecting dependents and obligations",
  "Coordinating insurance and workplace benefits",
  "Beneficiaries and estate documents",
  "College or family goals",
  "Creating a clearer legacy plan",
  "Owner interruption",
  "Key-person risk",
  "Buy-sell or succession planning",
  "Business obligations and cash flow",
  "Owner retirement income",
  "Coordinating business and family legacy",
] as const;

const reviewPlanStatuses = [
  "Yes, and it is current",
  "Yes, but it needs updating",
  "Partly",
  "No",
  "I’m not sure",
  "Some pieces are written down",
  "Mostly informal",
] as const;

type Pathway = (typeof pathways)[number];
type SummaryLabel = (typeof summaryLabels)[number];
type LearningInterest = (typeof learningInterests)[number];

type Attribution = {
  source: string;
  campaign: string;
  medium: string;
  eventId: string;
  landingPath: string;
  referrer: string;
};

type ReviewCommon = {
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  state: string;
  pathway: Pathway;
  emailConsent: boolean;
  smsConsent: boolean;
  marketingEmailConsent: boolean;
  website: string;
  attribution: Attribution;
};

type ReviewStartSubmission = ReviewCommon & {
  type: "continuity-review-start";
};

type ReviewCompleteSubmission = ReviewCommon & {
  type: "continuity-review-complete";
  stage: (typeof reviewStages)[number];
  primaryConcern: (typeof reviewConcerns)[number];
  planStatus: (typeof reviewPlanStatuses)[number];
  whatWouldHelp: string;
  shareCheckup: boolean;
  checkup: {
    pathway: Pathway;
    summaries: {
      continuity: SummaryLabel;
      certainty: SummaryLabel;
      legacy: SummaryLabel;
    };
    learningInterest: LearningInterest;
  } | null;
};

type EventSubmission = {
  type: "event-registration";
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  state: string;
  guestCount: "0" | "1" | "2" | "3";
  guests: Array<{
    firstName: string;
    lastName: string;
    relationship: string;
  }>;
  // Optional ("") only for the session-based Retirement Income Explained funnel.
  age50Plus: "yes" | "no" | "prefer-not-to-say" | "";
  industryProfessional: "yes" | "no" | "";
  eventId: string;
  consent: boolean;
  smsConsent: boolean;
  website: string;
  session: RieSessionKey | null;
  marketingConsent: boolean;
  attribution: Attribution;
};

type MapOptInSubmission = {
  type: "family-continuity-map-optin";
  firstName: string;
  email: string;
  phone: string;
  emailConsent: true;
  smsConsent: boolean;
  website: string;
  attribution: Attribution;
};

// Nov 12 "change or cancel my registration" request. It never creates a contact
// and never changes a registration by itself: staff confirm every change.
type EventChangeRequestSubmission = {
  type: "event-change-request";
  firstName: string;
  email: string;
  request: RieChangeRequest;
  details: string;
  website: string;
};

type LeadSubmission =
  | ReviewStartSubmission
  | ReviewCompleteSubmission
  | EventSubmission
  | MapOptInSubmission
  | EventChangeRequestSubmission;

type GhlUpsertResponse = {
  contact?: {
    id?: string;
  };
  // True when GHL created a new contact, false when it matched and updated one.
  new?: boolean;
};

type GhlTagsResponse = { tags?: string[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cleanText(value: unknown, maxLength: number) {
  if (typeof value !== "string") return "";
  return value.trim().replace(/\s+/g, " ").slice(0, maxLength);
}

function isEmail(value: string) {
  return value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function isPhone(value: string) {
  const digits = value.replace(/\D/g, "");
  return /^[+\d().\s-]+$/.test(value) && digits.length >= 10 && digits.length <= 15;
}

function includesValue<const T extends readonly string[]>(values: T, value: string): value is T[number] {
  return values.includes(value);
}

function parseAttribution(value: unknown): Attribution {
  if (!isRecord(value)) {
    return { source: "website", campaign: "", medium: "", eventId: "", landingPath: "", referrer: "" };
  }

  return {
    source: cleanText(value.source, 60),
    campaign: cleanText(value.campaign, 100),
    medium: cleanText(value.medium, 80),
    eventId: cleanText(value.eventId, 80),
    landingPath: cleanText(value.landingPath, 160),
    referrer: cleanText(value.referrer, 240),
  };
}

function referrerWithoutQuery(value: string) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:"
      ? `${url.origin}${url.pathname}`.slice(0, 240)
      : "";
  } catch {
    return "";
  }
}

function parseReviewCommon(value: Record<string, unknown>): ReviewCommon | null {
  const firstName = cleanText(value.firstName, 80);
  const lastName = cleanText(value.lastName, 80);
  const email = cleanText(value.email, 254).toLowerCase();
  const phone = cleanText(value.phone, 40);
  const state = cleanText(value.state, 40);
  const pathway = cleanText(value.pathway, 24);
  const website = cleanText(value.website, 200);
  const emailConsent = value.emailConsent === true;
  const smsConsent = value.smsConsent === true;
  const marketingEmailConsent = value.marketingEmailConsent === true;

  if (
    !firstName ||
    !lastName ||
    !isEmail(email) ||
    !includesValue(states, state) ||
    !includesValue(pathways, pathway) ||
    !isPhone(phone) ||
    !emailConsent
  ) {
    return null;
  }

  return {
    firstName,
    lastName,
    email,
    phone,
    state,
    pathway,
    emailConsent,
    smsConsent,
    marketingEmailConsent,
    website,
    attribution: parseAttribution(value.attribution),
  };
}

function parseCheckup(value: unknown): ReviewCompleteSubmission["checkup"] {
  if (!isRecord(value)) return null;

  const pathway = cleanText(value.pathway, 24);
  const learningInterest = cleanText(value.learningInterest, 100);
  const summaries = value.summaries;

  if (
    !includesValue(pathways, pathway) ||
    !includesValue(learningInterests, learningInterest) ||
    !isRecord(summaries)
  ) {
    return null;
  }

  const continuity = cleanText(summaries.continuity, 60);
  const certainty = cleanText(summaries.certainty, 60);
  const legacy = cleanText(summaries.legacy, 60);

  if (
    !includesValue(summaryLabels, continuity) ||
    !includesValue(summaryLabels, certainty) ||
    !includesValue(summaryLabels, legacy)
  ) {
    return null;
  }

  return {
    pathway,
    summaries: { continuity, certainty, legacy },
    learningInterest,
  };
}

function parseSubmission(value: unknown): LeadSubmission | null {
  if (!isRecord(value)) return null;

  const type = cleanText(value.type, 40);

  if (type === "event-change-request") {
    const firstName = cleanText(value.firstName, 80);
    const email = cleanText(value.email, 254).toLowerCase();
    const request = cleanText(value.request, 16);
    const details = cleanText(value.details, 500);
    if (!isEmail(email) || !includesValue(rieChangeRequestTypes, request)) return null;
    if ((request === "guest" || request === "other") && !details) return null;
    return { type, firstName, email, request, details, website: cleanText(value.website, 200) };
  }

  if (type === "family-continuity-map-optin") {
    const firstName = cleanText(value.firstName, 80);
    const email = cleanText(value.email, 254).toLowerCase();
    const phone = cleanText(value.phone, 40);
    const smsConsent = value.smsConsent === true;
    if (
      !firstName ||
      !isEmail(email) ||
      value.emailConsent !== true ||
      (phone !== "" && !/^\+?[\d\s().-]{10,40}$/.test(phone)) ||
      (phone !== "" && !/^\d{10,15}$/.test(phone.replace(/\D/g, ""))) ||
      (smsConsent && !phone)
    ) return null;

    return {
      type,
      firstName,
      email,
      phone,
      emailConsent: true,
      smsConsent,
      website: cleanText(value.website, 200),
      attribution: parseAttribution(value.attribution),
    };
  }

  if (type === "continuity-review-start") {
    const common = parseReviewCommon(value);
    return common ? { type, ...common } : null;
  }

  if (type === "continuity-review-complete") {
    const common = parseReviewCommon(value);
    if (!common) return null;

    const stage = cleanText(value.stage, 100);
    const primaryConcern = cleanText(value.primaryConcern, 120);
    const planStatus = cleanText(value.planStatus, 80);
    const whatWouldHelp = cleanText(value.whatWouldHelp, 500);
    const shareCheckup = value.shareCheckup === true;
    const checkup = shareCheckup ? parseCheckup(value.checkup) : null;

    if (
      !includesValue(reviewStages, stage) ||
      !includesValue(reviewConcerns, primaryConcern) ||
      !includesValue(reviewPlanStatuses, planStatus) ||
      (shareCheckup && !checkup)
    ) {
      return null;
    }

    return {
      type,
      ...common,
      stage,
      primaryConcern,
      planStatus,
      whatWouldHelp,
      shareCheckup,
      checkup,
    };
  }

  if (type === "event-registration") {
    const firstName = cleanText(value.firstName, 80);
    const lastName = cleanText(value.lastName, 80);
    const email = cleanText(value.email, 254).toLowerCase();
    const phone = cleanText(value.phone, 40);
    const state = cleanText(value.state, 40);
    const guestCount = cleanText(value.guestCount, 1);
    const rawGuests = Array.isArray(value.guests) ? value.guests : [];
    const guests = rawGuests.map((guest) => {
      if (!isRecord(guest)) return { firstName: "", lastName: "", relationship: "" };
      return {
        firstName: cleanText(guest.firstName, 80),
        lastName: cleanText(guest.lastName, 80),
        relationship: cleanText(guest.relationship, 40),
      };
    });
    const age50Plus = cleanText(value.age50Plus, 24);
    const industryProfessional = cleanText(value.industryProfessional, 3);
    const eventId = cleanText(value.eventId, 80);
    const website = cleanText(value.website, 200);
    const consent = value.consent === true;
    const smsConsent = value.smsConsent === true;
    const marketingConsent = value.marketingConsent === true;
    const sessionValue = cleanText(value.session, 16);
    const isRie = eventId === RIE_EVENT_ID;

    if (isRie) {
      // Session funnel: name, email, mobile and session are required; state and
      // qualification answers are optional; at most one guest.
      if (
        !firstName ||
        !lastName ||
        !isEmail(email) ||
        !isPhone(phone) ||
        !isRieSession(sessionValue) ||
        !(state === "" || includesValue(states, state)) ||
        !includesValue(["0", "1"] as const, guestCount) ||
        guests.length !== Number(guestCount) ||
        guests.some((guest) => !guest.firstName || !guest.lastName ||
          !includesValue(["", "Spouse/Partner", "Family member", "Friend", "Other"] as const, guest.relationship)) ||
        !includesValue(["", "yes", "no", "prefer-not-to-say"] as const, age50Plus) ||
        !includesValue(["", "yes", "no"] as const, industryProfessional) ||
        !consent
      ) {
        return null;
      }

      return {
        type,
        firstName,
        lastName,
        email,
        phone,
        state,
        guestCount,
        guests,
        age50Plus,
        industryProfessional,
        eventId,
        consent,
        smsConsent,
        website,
        session: sessionValue,
        marketingConsent,
        attribution: parseAttribution(value.attribution),
      };
    }

    if (
      !firstName ||
      !lastName ||
      !isEmail(email) ||
      !isPhone(phone) ||
      !includesValue(states, state) ||
      !includesValue(["0", "1", "2", "3"] as const, guestCount) ||
      guests.length !== Number(guestCount) ||
      guests.some((guest) =>
        !guest.firstName || !guest.lastName ||
        !includesValue(["", "Spouse/Partner", "Family member", "Friend", "Other"] as const, guest.relationship)
      ) ||
      !includesValue(["yes", "no", "prefer-not-to-say"] as const, age50Plus) ||
      !includesValue(["yes", "no"] as const, industryProfessional) ||
      !workshops.some((workshop) => workshop.id === eventId) ||
      !consent
    ) {
      return null;
    }

    return {
      type,
      firstName,
      lastName,
      email,
      phone,
      state,
      guestCount,
      guests,
      age50Plus,
      industryProfessional,
      eventId,
      consent,
      smsConsent,
      website,
      session: null,
      marketingConsent: false,
      attribution: parseAttribution(value.attribution),
    };
  }

  return null;
}

function sameOrigin(request: Request) {
  const origin = request.headers.get("origin");
  if (!origin) return true;

  try {
    const originUrl = new URL(origin);
    const forwardedHost = request.headers.get("x-forwarded-host")?.split(",")[0]?.trim();
    const requestHost = forwardedHost || request.headers.get("host");
    const forwardedProtocol = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();

    if (!requestHost) return originUrl.origin === new URL(request.url).origin;
    if (originUrl.host !== requestHost) return false;

    return !forwardedProtocol || originUrl.protocol === `${forwardedProtocol}:`;
  } catch {
    return false;
  }
}

async function ghlRequest(
  path: string,
  token: string,
  body: unknown,
  method: "POST" | "DELETE" | "GET" | "PUT" = "POST",
) {
  return fetch(`${GHL_API_ORIGIN}${path}`, {
    method,
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Version: GHL_API_VERSION,
    },
    ...(method === "GET" ? {} : { body: JSON.stringify(body) }),
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  });
}

function slug(value: string) {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 48);
}

function normalizedSource(value: string) {
  const source = value.toLowerCase();

  if (source.includes("checkup")) return "checkup";
  if (source.includes("retirement")) return "retirement";
  if (source.includes("family") || source.includes("estate")) return "family";
  if (source.includes("business")) return "business";
  if (source.includes("seminar") || source.includes("workshop") || source.includes("event")) return "seminar";
  if (source.includes("email")) return "email";
  if (source.includes("social") || source.includes("facebook") || source.includes("instagram")) return "social";
  if (source.includes("organic") || source.includes("google")) return "organic";
  if (source.includes("referral")) return "referral";
  if (source.includes("direct")) return "direct";
  if (source.includes("home")) return "homepage";
  return "website";
}

function reviewTags(submission: ReviewCommon) {
  const source = normalizedSource(submission.attribution.source || "website");
  const tags = [
    "llf - website",
    `llfg-path-${submission.pathway.toLowerCase()}`,
    `llfg-source-${source}`,
    "llfg-email-service-consent",
  ];

  if (submission.phone && submission.smsConsent) tags.push("llfg-sms-marketing-consent");
  if (submission.marketingEmailConsent) tags.push("llfg-email-education-consent");

  const eventId = submission.attribution.eventId;
  if (eventId && workshops.some((workshop) => workshop.id === eventId)) {
    tags.push(`llfg-event-${slug(eventId)}`);
  }

  return tags;
}

async function resetAndAddTags(
  contactId: string,
  token: string,
  tags: string[],
  resetTags: string[] = [],
) {
  if (resetTags.length) {
    const resetResponse = await ghlRequest(
      `/contacts/${contactId}/tags`,
      token,
      { tags: resetTags },
      "DELETE",
    );

    if (!resetResponse.ok && resetResponse.status !== 404) {
      console.error("GHL tag reset failed.", { status: resetResponse.status });
    }
  }

  const tagResponse = await ghlRequest(`/contacts/${contactId}/tags`, token, { tags });
  return tagResponse.ok;
}

async function addEventTags(contactId: string, token: string, tags: string[]) {
  const response = await ghlRequest(`/contacts/${contactId}/tags`, token, { tags });
  if (!response.ok) {
    console.error("GHL event tagging failed.", { status: response.status });
    return null;
  }
  const result = (await response.json()) as GhlTagsResponse;
  return Array.isArray(result.tags) ? result.tags : null;
}

// GHL matches existing contacts by email only (Settings > Business Profile > Contact
// Deduplication). A phone number that is already on file for a different email is not
// merged. The new contact is tagged instead so staff can review the connection.
const SHARED_PHONE_TAG = "llfg-shared-phone";
const FIRST_REGISTERED_FIELD_KEY = "llfg_first_registered_at";

function phoneToE164(phone: string) {
  const digits = phone.replace(/\D/g, "");
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  return digits ? `+${digits}` : "";
}

// Run before the upsert so the contact being created is not part of the result.
// Best effort: a failed lookup never blocks the submission.
async function findContactIdsByPhone(phone: string, token: string, locationId: string) {
  const e164 = phoneToE164(phone);
  if (!e164) return [];
  try {
    const response = await ghlRequest("/contacts/search", token, {
      locationId,
      pageLimit: 5,
      filters: [{ field: "phone", operator: "eq", value: e164 }],
    });
    if (!response.ok) {
      console.error("GHL phone lookup failed.", { status: response.status });
      return [];
    }
    const result = (await response.json()) as { contacts?: Array<{ id?: string }> };
    return (result.contacts ?? []).flatMap((contact) => (contact.id ? [contact.id] : []));
  } catch {
    console.error("GHL phone lookup failed.");
    return [];
  }
}

function centralDate(date = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(date);
}

// Records the first time this email registered and flags a phone number that was
// already on file for someone else. Best effort: failures are logged and never
// block the submission.
async function recordRegistrationHistory(
  contactId: string,
  isNewContact: boolean | undefined,
  otherPhoneContactIds: string[],
  token: string,
) {
  try {
    if (isNewContact === true) {
      const fieldResponse = await ghlRequest(`/contacts/${contactId}`, token, {
        customFields: [{ key: FIRST_REGISTERED_FIELD_KEY, field_value: centralDate() }],
      }, "PUT");
      if (!fieldResponse.ok) console.error("GHL first registered date failed.", { status: fieldResponse.status });

      const sharedWith = otherPhoneContactIds.filter((id) => id !== contactId);
      if (sharedWith.length) {
        await addEventTags(contactId, token, [SHARED_PHONE_TAG]);
        await ghlRequest(`/contacts/${contactId}/notes`, token, {
          title: "LLFG shared phone number",
          body: `This phone number was already on file for ${sharedWith.length === 1 ? "another contact" : "other contacts"} with a different email address (${sharedWith.join(", ")}). Contacts were not merged. Review whether this is the same household or person.`,
        });
        for (const id of sharedWith) await addEventTags(id, token, [SHARED_PHONE_TAG]);
      }
    } else if (isNewContact === undefined) {
      console.error("GHL upsert response did not say whether the contact was new.");
    }
  } catch {
    console.error("GHL registration history update failed.");
  }
}

const changeRequestLabels: Record<RieChangeRequest, string> = {
  cancel: "Cancel my registration",
  workshop: "Change to the Afternoon Workshop (2:00 PM to 5:00 PM)",
  seminar: "Change to the Evening Seminar (5:00 PM to 7:00 PM)",
  both: "Change to Both Sessions (2:00 PM to 7:00 PM)",
  guest: "Add, change, or remove a guest",
  other: "Something else",
};

// Same answer whether or not a registration exists, so the form cannot be used to
// discover who registered.
const CHANGE_REQUEST_RECEIVED = {
  ok: true,
  message: "Thank you. If this email address has a registration, we have received your request and will confirm the change by email or phone.",
};

async function handleChangeRequest(submission: EventChangeRequestSubmission, token: string, locationId: string) {
  try {
    const search = new URLSearchParams({ locationId, email: submission.email });
    const lookup = await ghlRequest(`/contacts/search/duplicate?${search.toString()}`, token, undefined, "GET");
    if (!lookup.ok) {
      console.error("GHL change request lookup failed.", { status: lookup.status });
      return Response.json(
        { ok: false, message: "We could not record your request online. Please call 972-764-8516 or reply to your confirmation email." },
        { status: 502 },
      );
    }
    const result = (await lookup.json()) as { contact?: { id?: string; tags?: string[] } | null };
    const contact = result.contact;
    const registered = Boolean(contact?.id && contact.tags?.some((tag) => tag.toLowerCase() === RIE_EVENT_TAG));
    if (!registered || !contact?.id) {
      return Response.json(CHANGE_REQUEST_RECEIVED, { status: 200 });
    }

    const note = await ghlRequest(`/contacts/${contact.id}/notes`, token, {
      title: "LLFG event change request: 2026-11-12",
      body: JSON.stringify({
        source: "LLFG Website · Change or cancel request (Nov 12)",
        submittedAt: new Date().toISOString(),
        request: submission.request,
        requestLabel: changeRequestLabels[submission.request],
        nameGiven: submission.firstName,
        details: submission.details,
        status: "Pending staff confirmation",
      }, null, 2),
    });
    // The tag stops reminders (GHL removes the contact from the event workflow)
    // and alerts staff. It is removed and re-added for each new request.
    await ghlRequest(`/contacts/${contact.id}/tags`, token, { tags: [RIE_CHANGE_REQUEST_TAG] }, "DELETE");
    const tagged = await addEventTags(contact.id, token, [RIE_CHANGE_REQUEST_TAG]);
    if (!note.ok || !tagged) {
      return Response.json(
        { ok: false, message: "We could not record your request online. Please call 972-764-8516 or reply to your confirmation email." },
        { status: 502 },
      );
    }
    return Response.json(CHANGE_REQUEST_RECEIVED, { status: 200 });
  } catch {
    console.error("GHL change request failed.", { reason: "network" });
    return Response.json(
      { ok: false, message: "We could not record your request online. Please call 972-764-8516 or reply to your confirmation email." },
      { status: 502 },
    );
  }
}

export async function POST(request: Request) {
  if (!sameOrigin(request)) {
    return Response.json({ ok: false, message: "Request origin was not accepted." }, { status: 403 });
  }

  let rawBody: unknown;
  try {
    rawBody = await readLeadJson(request);
  } catch (error) {
    return error instanceof LeadBodyTooLargeError
      ? Response.json({ ok: false, message: "Request was too large." }, { status: 413 })
      : Response.json({ ok: false, message: "Request could not be read." }, { status: 400 });
  }

  const submission = parseSubmission(rawBody);
  if (!submission) {
    return Response.json({ ok: false, message: "Check the form and try again." }, { status: 400 });
  }

  if (submission.website) {
    return Response.json({ ok: true });
  }

  if (submission.type === "event-registration") {
    const workshop = workshops.find((item) => item.id === submission.eventId)!;
    if ("cancelled" in workshop && workshop.cancelled) {
      return Response.json(
        { ok: false, message: "This event has been cancelled. Please choose another session." },
        { status: 422 },
      );
    }
    if (isRegistrationClosed(workshop)) {
      return Response.json(
        { ok: false, message: "Registration for this event has closed. Please choose another session." },
        { status: 422 },
      );
    }
    if (submission.session && isSessionClosed(submission.session)) {
      return Response.json(
        { ok: false, message: `The ${rieSessions[submission.session].label} has already started. Please choose the Evening Seminar.` },
        { status: 422 },
      );
    }
  }

  if (
    submission.type !== "event-registration" &&
    submission.type !== "family-continuity-map-optin" &&
    submission.type !== "event-change-request" &&
    !(licensedStates as readonly string[]).includes(submission.state)
  ) {
    return Response.json(
      { ok: false, message: "A Continuity Review is not available in that state." },
      { status: 422 },
    );
  }

  const token = process.env.GHL_PRIVATE_INTEGRATION_TOKEN;
  const locationId = process.env.GHL_LOCATION_ID;

  // GHL must have the PDF, trigger, suppression checks, and fields configured first.
  if (submission.type === "family-continuity-map-optin" && process.env.GHL_CMAP_DELIVERY_READY !== "true") {
    return Response.json(
      { ok: false, message: "Map email delivery is being prepared. Please check back shortly." },
      { status: 503 },
    );
  }

  if (!token || !locationId) {
    console.error("GHL lead capture is missing required server configuration.");
    return Response.json(
      { ok: false, message: "Online requests are temporarily unavailable. Please call or email LLFG." },
      { status: 503 },
    );
  }

  if (submission.type === "event-change-request") {
    return handleChangeRequest(submission, token, locationId);
  }

  let customFields: Array<{ key: string; fieldValue: string }> = [];
  let source = "LLFG Website";

  if (submission.type === "family-continuity-map-optin") {
    const submittedAt = new Date();
    customFields = [
      { key: "cmap_download_date", fieldValue: submittedAt.toISOString().slice(0, 10) },
      { key: "cmap_source", fieldValue: submission.attribution.source || "website" },
      { key: "cmap_utm_campaign", fieldValue: submission.attribution.campaign },
      { key: "cmap_utm_medium", fieldValue: submission.attribution.medium },
      { key: "cmap_landing_path", fieldValue: submission.attribution.landingPath },
      { key: "cmap_referrer", fieldValue: referrerWithoutQuery(submission.attribution.referrer) },
      { key: "cmap_email_consent_at", fieldValue: submittedAt.toISOString() },
      { key: "cmap_email_consent_version", fieldValue: MAP_CONSENT_VERSION },
      { key: "cmap_email_consent_text", fieldValue: MAP_EMAIL_CONSENT_TEXT },
    ];
    if (submission.smsConsent) {
      customFields.push(
        { key: "cmap_sms_consent_at", fieldValue: submittedAt.toISOString() },
        { key: "cmap_sms_consent_version", fieldValue: MAP_CONSENT_VERSION },
        { key: "cmap_sms_consent_text", fieldValue: MAP_SMS_CONSENT_TEXT },
      );
    }
    source = "LLFG Website · Family Continuity Map";
  } else if (submission.type === "event-registration") {
    customFields = [
      { key: "llfg_selected_pathway", fieldValue: "Retirement" },
    ];
    source = submission.session
      ? "LLFG Website · Retirement Income Explained (Nov 12)"
      : "LLFG Website · Event Registration";
  } else {
    customFields = [
      { key: "llfg_selected_pathway", fieldValue: submission.pathway },
    ];
    source = `LLFG Website · ${normalizedSource(submission.attribution.source || "website")}`;

    if (submission.type === "continuity-review-complete") {
      customFields.push({
        key: "llfg_learning_interest",
        fieldValue: submission.primaryConcern,
      });

      if (submission.shareCheckup && submission.checkup) {
        customFields.push(
          { key: "llfg_continuity_summary", fieldValue: submission.checkup.summaries.continuity },
          { key: "llfg_certainty_summary", fieldValue: submission.checkup.summaries.certainty },
          { key: "llfg_legacy_summary", fieldValue: submission.checkup.summaries.legacy },
        );
      }
    }
  }

  const contactBody = {
    ...(submission.firstName ? { firstName: submission.firstName } : {}),
    ...("lastName" in submission && submission.lastName ? { lastName: submission.lastName } : {}),
    ...(submission.phone ? { phone: submission.phone } : {}),
    email: submission.email,
    locationId,
    ...(submission.type !== "family-continuity-map-optin"
      ? { ...(submission.state ? { state: submission.state } : {}), country: "US" }
      : {}),
    source,
    customFields,
    createNewIfDuplicateAllowed: false,
  };

  const phoneMatchIds = submission.phone ? await findContactIdsByPhone(submission.phone, token, locationId) : [];

  try {
    const upsertResponse = await ghlRequest("/contacts/upsert", token, contactBody);
    if (!upsertResponse.ok) {
      console.error("GHL contact upsert failed.", { status: upsertResponse.status });
      return Response.json(
        { ok: false, message: "Your request could not be saved. Please try again or contact LLFG directly." },
        { status: 502 },
      );
    }

    const upsertResult = (await upsertResponse.json()) as GhlUpsertResponse;
    const contactId = upsertResult.contact?.id;
    if (!contactId) {
      console.error("GHL contact upsert returned no contact identifier.");
      return Response.json(
        { ok: false, message: "Your request could not be saved. Please try again or contact LLFG directly." },
        { status: 502 },
      );
    }

    await recordRegistrationHistory(contactId, upsertResult.new, phoneMatchIds, token);

    if (submission.type === "family-continuity-map-optin") {
      const contactResponse = await ghlRequest(`/contacts/${contactId}`, token, undefined, "GET");
      if (!contactResponse.ok) {
        console.error("GHL Map email permission lookup failed.", { status: contactResponse.status });
        return Response.json({ ok: false, message: "We could not confirm email delivery. Please contact LLFG for help." }, { status: 502 });
      }
      const contactResult = await contactResponse.json() as { contact?: unknown };
      const permission = emailPermission(contactResult.contact);
      if (permission !== "allowed") {
        console.error("GHL Map email permission unavailable.", { permission });
        return Response.json({ ok: false, message: "We cannot email the Map to this address right now. Please contact LLFG for help." }, { status: 422 });
      }

      // A separate Map SMS tag prevents an older unrelated consent tag from enrolling this request.
      // Resetting the request trigger also allows an existing contact to request another copy.
      const tagsToRemove = ["cmap:delivery-requested", ...(submission.smsConsent ? [] : ["cmap:sms-consent"])];
      const resetResponse = await ghlRequest(`/contacts/${contactId}/tags`, token, { tags: tagsToRemove }, "DELETE");
      if (!resetResponse.ok && resetResponse.status !== 404) {
        console.error("GHL Map tag reset failed.", { status: resetResponse.status });
        return Response.json({ ok: false, message: "Your Map request could not be completed. Please try again." }, { status: 502 });
      }

      const mapTags = ["lead-magnet:continuity-map", "cmap:downloaded", "cmap:delivery-requested"];
      if (submission.smsConsent) mapTags.push("cmap:sms-consent");
      const tagResponse = await ghlRequest(`/contacts/${contactId}/tags`, token, { tags: mapTags });
      if (!tagResponse.ok) {
        console.error("GHL Map delivery trigger failed.", { status: tagResponse.status });
        return Response.json({ ok: false, message: "Your Map request could not be completed. Please try again." }, { status: 502 });
      }
      return Response.json({ ok: true }, { status: 201 });
    }

    if (submission.type === "event-registration") {
      const workshop = workshops.find((item) => item.id === submission.eventId)!;
      const eventTag = `llfg-event-${workshop.id}`;
      const eventPrefix = `${eventTag}-`;
      const session = submission.session;
      const commonTags = [
        "llf - website",
        "llfg-event-registration",
        `llfg-event-guests-${submission.guestCount}`,
        "llfg-email-service-consent",
      ];
      if (submission.age50Plus) commonTags.push(`llfg-event-age-50-plus-${slug(submission.age50Plus)}`);
      if (submission.industryProfessional) commonTags.push(`llfg-event-industry-professional-${submission.industryProfessional}`);
      if (submission.age50Plus === "no") commonTags.push("llfg-under-50");
      if (submission.industryProfessional === "yes") commonTags.push("llfg-industry-professional");
      // Optional, separate education/marketing email permission. Never required to register.
      if (submission.marketingConsent) commonTags.push("llfg-email-education-consent");

      // The tag API returns the entire tag set. Check it before recording a second
      // registration or firing another confirmation for this contact and event.
      const currentTags = await addEventTags(contactId, token, commonTags);
      if (!currentTags) {
        return Response.json(
          { ok: false, message: "Your registration could not be completed. Please try again." },
          { status: 502 },
        );
      }

      if (currentTags.some((tag) => tag.toLowerCase() === eventTag)) {
        const smsTag = `${eventPrefix}sms-consent`;
        const previouslyConsented = currentTags.some((tag) => tag.toLowerCase() === smsTag);
        if (previouslyConsented && !submission.smsConsent) {
          const removal = await ghlRequest(`/contacts/${contactId}/tags`, token, { tags: session ? [smsTag, RIE_SMS_THANKYOU_TAG] : [smsTag] }, "DELETE");
          if (!removal.ok) {
            console.error("GHL event SMS opt-out failed.", { status: removal.status });
            return Response.json(
              { ok: false, message: "Your SMS preference could not be updated. Please contact LLFG directly." },
              { status: 502 },
            );
          }
        }
        if (!previouslyConsented && submission.smsConsent) {
          const consentNote = await ghlRequest(`/contacts/${contactId}/notes`, token, {
            title: `LLFG event SMS consent: ${workshop.id}`,
            body: `Website registrant explicitly opted in to SMS reminders for event ${workshop.id} on a repeat registration.`,
          });
          if (!consentNote.ok || !await addEventTags(contactId, token, session ? [smsTag, RIE_SMS_THANKYOU_TAG] : [smsTag])) {
            return Response.json(
              { ok: false, message: "Your SMS preference could not be updated. Please contact LLFG directly." },
              { status: 502 },
            );
          }
        }
        // A repeat submission never changes the session; the registrant is told
        // which session is on file and how to change it.
        return Response.json(
          { ok: true, alreadyRegistered: true, ...(session ? { session: sessionFromTags(currentTags) } : {}) },
          { status: 200 },
        );
      }

      const submittedAt = new Date().toISOString();
      const sessionDetails = session ? rieSessions[session] : null;

      // A contact may register for several events. Store each immutable event and
      // guest snapshot as a separate contact note, never as a mutable contact field.
      const note = await ghlRequest(`/contacts/${contactId}/notes`, token, {
        title: `LLFG event registration: ${workshop.id}`,
        body: JSON.stringify({
          source: sessionDetails ? "LLFG Website · Retirement Income Explained (Nov 12)" : "LLFG Website · Event Registration",
          submittedAt,
          eventId: workshop.id,
          ...(sessionDetails ? {
            session: session,
            sessionLabel: sessionDetails.label,
            sessionTime: sessionDetails.time,
            sessionStart: sessionDetails.start,
            sessionEnd: sessionDetails.end,
            seatsReserved: 1 + Number(submission.guestCount),
            marketingEmailConsent: submission.marketingConsent,
            ...(submission.marketingConsent ? { marketingEmailConsentText: RIE_MARKETING_CONSENT_TEXT } : {}),
            ...(submission.smsConsent ? { smsConsentText: RIE_SMS_CONSENT_TEXT, smsConsentVersion: RIE_SMS_CONSENT_VERSION } : {}),
            attribution: {
              source: submission.attribution.source,
              medium: submission.attribution.medium,
              campaign: submission.attribution.campaign,
              landingPath: submission.attribution.landingPath,
              referrer: referrerWithoutQuery(submission.attribution.referrer),
            },
          } : {}),
          title: workshop.title,
          subtitle: workshop.subtitle,
          date: workshop.date,
          startTime: workshop.dateTime,
          endTime: workshop.endDateTime,
          displayTime: workshop.time,
          location: workshop.location,
          address: workshop.address,
          eventType: workshop.eventType,
          guestCount: Number(submission.guestCount),
          guests: submission.guests,
          age50Plus: submission.age50Plus,
          industryProfessional: submission.industryProfessional,
          emailRegistrationConsent: submission.consent,
          smsEventConsent: submission.smsConsent,
          status: "Registered",
        }, null, 2),
      });

      if (!note.ok) {
        console.error("GHL event registration note failed.", { status: note.status });
        return Response.json(
          { ok: false, message: "Your registration could not be completed. Please try again." },
          { status: 502 },
        );
      }

      const statusTags = [`${eventPrefix}status-registered`];
      if (submission.age50Plus) statusTags.push(`${eventPrefix}age-50-plus-${slug(submission.age50Plus)}`);
      if (submission.industryProfessional) statusTags.push(`${eventPrefix}industry-professional-${submission.industryProfessional}`);
      if (submission.smsConsent) statusTags.push(`${eventPrefix}sms-consent`);
      if (sessionDetails) {
        // The session tag must exist before the trigger tag so the GHL workflow can branch on it.
        statusTags.push(sessionDetails.tag, `${eventPrefix}guests-${submission.guestCount}`);
        // Current SMS wording includes one post-event thank-you text.
        if (submission.smsConsent) statusTags.push(RIE_SMS_THANKYOU_TAG);
      }

      if (sessionDetails && session) {
        // Message merge fields must be saved before the trigger tag; the GHL
        // workflow sends the confirmation the moment that tag is added.
        const guest = submission.guests[0];
        const attribution = [submission.attribution.source, submission.attribution.medium, submission.attribution.campaign]
          .filter(Boolean).join(" / ");
        const fieldResponse = await ghlRequest(`/contacts/${contactId}`, token, {
          customFields: [
            { key: rieCustomFieldKeys.session, field_value: sessionDetails.fieldValue },
            { key: rieCustomFieldKeys.sessionName, field_value: sessionDetails.label },
            { key: rieCustomFieldKeys.sessionTime, field_value: sessionDetails.time },
            { key: rieCustomFieldKeys.startTime, field_value: startTimeLabel(session) },
            { key: rieCustomFieldKeys.calendarLink, field_value: calendarLink(session) },
            { key: rieCustomFieldKeys.guestCount, field_value: submission.guestCount },
            { key: rieCustomFieldKeys.guestName, field_value: guest ? `${guest.firstName} ${guest.lastName}` : "" },
            { key: rieCustomFieldKeys.attribution, field_value: attribution || "website" },
          ],
        }, "PUT");
        if (!fieldResponse.ok) {
          console.error("GHL event custom field update failed.", { status: fieldResponse.status });
          return Response.json(
            { ok: false, message: "Your registration could not be completed. Please try again." },
            { status: 502 },
          );
        }
      }

      // Trigger tags go last: the event's stable tag, plus the owner-requested date tag.
      const triggerTags = sessionDetails ? [eventTag, RIE_EVENT_TAG] : [eventTag];
      if (!await addEventTags(contactId, token, statusTags) ||
          !await addEventTags(contactId, token, triggerTags)) {
        return Response.json(
          { ok: false, message: "Your registration could not be completed. Please try again." },
          { status: 502 },
        );
      }

      return Response.json(
        { ok: true, alreadyRegistered: false, ...(session ? { session } : {}) },
        { status: 201 },
      );
    }

    if (submission.type === "continuity-review-start") {
      const ok = await resetAndAddTags(
        contactId,
        token,
        [...reviewTags(submission), "llfg-review-started"],
        ["llfg-review-started"],
      );

      if (!ok) {
        return Response.json(
          { ok: false, message: "Your Review request could not be completed. Please try again." },
          { status: 502 },
        );
      }

      return Response.json({ ok: true }, { status: 201 });
    }

    const prepTags = [
      ...reviewTags(submission),
      "llfg-review-prepared",
      "llfg-continuity-review-request",
      `llfg-stage-${slug(submission.stage)}`,
      `llfg-concern-${slug(submission.primaryConcern)}`,
      `llfg-plan-${slug(submission.planStatus)}`,
    ];

    if (submission.shareCheckup) prepTags.push("llfg-checkup-shared");

    const ok = await resetAndAddTags(
      contactId,
      token,
      prepTags,
      ["llfg-review-prepared", "llfg-continuity-review-request"],
    );

    if (!ok) {
      return Response.json(
        { ok: false, message: "Your Review preparation could not be completed. Please try again." },
        { status: 502 },
      );
    }

    return Response.json(
      {
        ok: true,
        bookingUrl: process.env.GHL_CONTINUITY_CALENDAR_URL ?? null,
      },
      { status: 201 },
    );
  } catch (error) {
    const reason = error instanceof Error && error.name === "TimeoutError" ? "timeout" : "network";
    console.error("GHL lead capture request failed.", { reason });
    return Response.json(
      { ok: false, message: "Your request could not be saved. Please try again or contact LLFG directly." },
      { status: 502 },
    );
  }
}
