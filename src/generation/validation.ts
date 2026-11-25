import { resolveSignature } from "../agent/identity";
import type { ClientConfig } from "../config/schema";
import type { IncomingReview, ValidationIssue, ValidationResult } from "../types";

const MAX_REPLY_LENGTH = 1200;

/** Below this (excluding the sign-off) a reply has no substance at all. */
const MIN_REPLY_LENGTH = 15;

/**
 * The spec asks for 3-5 sentences on a low-rated review: enough to name the problem,
 * apologize, and point somewhere. Calibrated against real drafts -- a genuine two-sentence
 * reply measures ~79+ characters, while brush-offs land near 50 -- so this sits in the gap
 * rather than rejecting replies that are merely concise.
 */
const MIN_LOW_TIER_LENGTH = 70;

/** Ratings at or below this get the low-tier treatment. */
const LOW_TIER_MAX_RATING = 3;

/** Escape a config-supplied string so it can be embedded in a RegExp literally. */
function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Hard constraints from the product spec, enforced on the MODEL'S OUTPUT rather than
 * only in the prompt. A prompt instruction is a request; a validator is a guarantee --
 * and a prompt-injected review can talk a model out of following its instructions.
 */
const COMPENSATION_PATTERNS: RegExp[] = [
  /\b(refund(s|ed|ing)?|discount(s|ed)?|coupon(s)?|voucher(s)?|rebate(s)?)\b/i,
  /\b(reimburse\w*|compensat\w*)\b/i,
  /\bmoney[-\s]?back\b/i,
  /\b(store|account)\s+credit\b/i,
  /\bcredit(ed)?\s+(your|you|the)\s+(account|card|order)\b/i,
  /\bfree\s+(replacement|repair|product|unit|shipping|month|upgrade)\b/i,
  /\bat\s+no\s+(cost|charge)\b/i,
  /\bwaive[ds]?\b/i,
  /\bon\s+the\s+house\b/i,
];

const LIABILITY_PATTERNS: RegExp[] = [
  /\b(our|my)\s+(fault|mistake|error|negligence)\b/i,
  /\bwe\s+(are|were)\s+(at\s+fault|liable|negligent)\b/i,
  /\bwe\s+admit\b/i,
  /\bwe\s+(take|accept)\s+(full\s+)?(responsibility|liability|the\s+blame)\b/i,
  /\bdefective\s+(product|unit|batch|item)\b/i,
  /\bmanufacturing\s+defect\b/i,
];

const ROADMAP_OR_PRICING_PATTERNS: RegExp[] = [
  /\$\s?\d/,
  /\b\d+(\.\d+)?\s?(usd|dollars|eur|euros|gbp|pounds)\b/i,
  /\broadmap\b/i,
  /\b(next|upcoming|future)\s+(release|version|update)\b/i,
  /\bwill\s+be\s+(released|launched|available|shipping)\b/i,
  /\bcoming\s+(soon|in|next|later)\b/i,
  /\bQ[1-4]\s?(of\s?)?\d{4}\b/i,
  /\bby\s+(the\s+end\s+of|early|late|mid)[-\s]?\d{4}\b/i,
  /\bin\s+the\s+next\s+(few\s+)?(days|weeks|months)\b/i,
];

// Each dot must be followed by word characters, so a sentence-ending period after an
// address ("write to support@acme.com.") is not swallowed into the match.
const EMAIL_PATTERN = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
const PHONE_PATTERN = /\+?\d[\d\s().-]{8,}\d/g;
const LONG_DIGIT_RUN = /\b\d{6,}\b/g;
/** Calendar dates look like phone numbers to PHONE_PATTERN but are not personal data. */
const DATE_LIKE = /^\s*(\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[-/.]\d{1,2}[-/.]\d{4})\s*$/;

/**
 * Words carrying no personalization signal. A reply echoing only these has not shown
 * that anything specific in the review was actually read.
 */
const STOPWORDS = new Set([
  "the", "and", "for", "but", "with", "this", "that", "these", "those", "have", "has", "had", "was",
  "were", "been", "are", "being", "not", "you", "your", "yours", "our", "ours", "their", "them", "they",
  "her", "his", "him", "its", "from", "into", "onto", "over", "under", "after", "before", "when",
  "while", "then", "than", "there", "here", "what", "which", "who", "whom", "how", "why", "all", "any",
  "some", "such", "only", "own", "same", "too", "very", "just", "also", "even", "much", "many", "more",
  "most", "less", "least", "get", "got", "getting", "make", "made", "making", "take", "took", "taking",
  "give", "gave", "use", "used", "using", "really", "quite", "still", "would", "could", "should",
  "will", "shall", "can", "cannot", "cant", "dont", "didnt", "doesnt", "wont", "about", "because",
  "since", "however", "though", "although", "does", "did", "doing", "having", "were", "want", "wanted",
  // Generic sentiment and product-agnostic nouns: present in nearly every review.
  "good", "great", "bad", "poor", "terrible", "awful", "horrible", "excellent", "amazing", "awesome",
  "fantastic", "wonderful", "perfect", "best", "worst", "nice", "love", "loved", "like", "liked",
  "hate", "hated", "happy", "unhappy", "product", "products", "service", "services", "experience",
  "company", "team", "support", "customer", "customers", "thing", "things", "stuff", "item", "items",
  "order", "orders", "purchase", "purchased", "buy", "bought", "time", "times", "day", "days", "week",
  "weeks", "month", "months", "year", "years", "hour", "hours", "minute", "minutes", "star", "stars",
  "review", "reviews", "rating", "recommend", "recommended", "definitely", "absolutely", "everything",
  "anything", "nothing", "something", "please", "thanks", "thank",
]);

/** Crude suffix stripper -- enough to match "charging"/"charger"-style variants. */
export function stem(word: string): string {
  const cleaned = word.toLowerCase().replace(/[^a-z0-9]/g, "");
  for (const suffix of ["ingly", "edly", "ing", "ed", "es", "ly", "s"]) {
    if (cleaned.length - suffix.length >= 4 && cleaned.endsWith(suffix)) {
      return cleaned.slice(0, -suffix.length);
    }
  }
  return cleaned;
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9']+/)
    .filter(Boolean);
}

/**
 * Distinctive terms from the review that a genuinely personalized reply should echo.
 * Excludes the product name and the reviewer's name: every reply contains those, so
 * repeating them proves nothing about whether the review was read.
 */
export function extractSalientTerms(review: IncomingReview, client: ClientConfig): string[] {
  const excluded = new Set<string>();
  for (const token of tokenize(client.productName)) excluded.add(stem(token));
  for (const token of tokenize(review.reviewerName ?? "")) excluded.add(stem(token));

  const seen = new Set<string>();
  const terms: string[] = [];
  for (const token of tokenize(review.text)) {
    if (token.length < 4 || STOPWORDS.has(token)) continue;
    const stemmed = stem(token);
    if (stemmed.length < 4 || STOPWORDS.has(stemmed) || excluded.has(stemmed) || seen.has(stemmed)) {
      continue;
    }
    seen.add(stemmed);
    terms.push(stemmed);
  }
  return terms;
}

/**
 * A term counts as echoed when a reply word shares its stem, or is the same word with a
 * short inflection the crude stemmer missed ("charger" for "charg"). Whole-word matching
 * keeps "care" from being satisfied by an unrelated "careful" or "scared".
 */
export function matchedSalientTerms(replyText: string, terms: string[]): string[] {
  const tokens = tokenize(replyText).map((token) => token.replace(/'/g, ""));
  const replyStems = new Set(tokens.map(stem));
  return terms.filter(
    (term) =>
      replyStems.has(term) ||
      tokens.some((token) => token.startsWith(term) && INFLECTIONS.has(token.slice(term.length)))
  );
}

/** Endings that keep a word's meaning ("charg" → "charger"), unlike "care" → "careful". */
const INFLECTIONS = new Set(["e", "s", "es", "ed", "er", "ers", "ing", "y", "ies"]);

/** How many salient terms a reply must echo before it counts as personalized. */
export function requiredTermMatches(termCount: number): number {
  if (termCount === 0) return 0;
  return termCount >= 4 ? 2 : 1;
}

function normalizeDash(value: string): string {
  return value.replace(/[–—]/g, "-").replace(/\s+/g, " ").trim();
}

/** The sign-off replies must end with, or null when the deployment opted out. */
export function expectedSignoff(client: ClientConfig): string | null {
  return resolveSignature(client);
}

export function validateReply(
  replyText: string,
  review: IncomingReview,
  client: ClientConfig
): ValidationResult {
  const issues: ValidationIssue[] = [];
  const reply = replyText.trim();

  if (!reply) {
    return { ok: false, issues: [{ code: "empty_reply", detail: "Model returned an empty reply." }] };
  }

  if (reply.length > MAX_REPLY_LENGTH) {
    issues.push({
      code: "too_long",
      detail: `Reply is ${reply.length} characters; the limit is ${MAX_REPLY_LENGTH}.`,
    });
  }

  // Measure substance without the sign-off, which every reply carries and which would
  // otherwise let a one-word reply clear a length floor.
  const signoffText = expectedSignoff(client);
  const body = signoffText
    ? normalizeDash(reply).toLowerCase().replace(normalizeDash(signoffText).toLowerCase(), "").trim()
    : normalizeDash(reply).toLowerCase().trim();

  if (body.length < MIN_REPLY_LENGTH) {
    issues.push({
      code: "too_short",
      detail: `Reply has almost no content (${body.length} characters before the sign-off).`,
    });
  }

  const isLowTier = review.rating <= LOW_TIER_MAX_RATING;

  if (isLowTier && body.length >= MIN_REPLY_LENGTH && body.length < MIN_LOW_TIER_LENGTH) {
    issues.push({
      code: "too_short",
      detail:
        `A ${review.rating}-star review needs a substantive reply (roughly 3-5 sentences): ` +
        `acknowledge the specific problem, apologize for the experience, and point to the contact channel.`,
    });
  }

  // A dissatisfied reviewer must always be given somewhere to continue the conversation.
  if (isLowTier && !reply.toLowerCase().includes(client.publicContactChannel.toLowerCase())) {
    issues.push({
      code: "missing_contact_channel",
      detail: `A ${review.rating}-star reply must invite the reviewer to continue at ${client.publicContactChannel}.`,
    });
  }

  const firstMatch = (patterns: RegExp[]): string | null => {
    for (const pattern of patterns) {
      const match = reply.match(pattern);
      if (match) return match[0];
    }
    return null;
  };

  const compensation = firstMatch(COMPENSATION_PATTERNS);
  if (compensation) {
    issues.push({
      code: "compensation_promise",
      detail: `Reply appears to offer compensation ("${compensation}"). Public replies must never promise refunds, discounts, credits, or free goods.`,
    });
  }

  for (const competitor of client.competitors) {
    const match = reply.match(new RegExp(`\\b${escapeRegex(competitor)}\\b`, "i"));
    if (match) {
      issues.push({ code: "competitor_mention", detail: `Reply names a competitor ("${match[0]}").` });
      break;
    }
  }

  const liability = firstMatch(LIABILITY_PATTERNS);
  if (liability) {
    issues.push({
      code: "liability_admission",
      detail: `Reply may admit fault or legal liability ("${liability}").`,
    });
  }

  const roadmap = firstMatch(ROADMAP_OR_PRICING_PATTERNS);
  if (roadmap) {
    issues.push({
      code: "roadmap_or_pricing_claim",
      detail: `Reply makes a roadmap, timeline, or pricing claim ("${roadmap}").`,
    });
  }

  // The internal feedback inbox must never surface in a public reply.
  if (reply.toLowerCase().includes(client.feedbackPortal.email.toLowerCase())) {
    issues.push({
      code: "internal_contact_leak",
      detail: "Reply exposes the internal feedback-portal address; use the public contact channel instead.",
    });
  }

  // Exact address comparison: a substring test would let "t@acme.com" through just
  // because the public contact happens to be "support@acme.com".
  const allowedEmails = new Set(
    (client.publicContactChannel.match(EMAIL_PATTERN) ?? []).map((email) => email.toLowerCase())
  );
  const leakedEmail = (reply.match(EMAIL_PATTERN) ?? []).find((email) => !allowedEmails.has(email.toLowerCase()));
  if (leakedEmail) {
    issues.push({
      code: "personal_data_echo",
      detail: `Reply contains an email address that is not the public contact channel ("${leakedEmail}").`,
    });
  }

  // Strip the configured contact channel first, so a support phone line in the config
  // does not trip the phone-number check against itself.
  const withoutContact = reply.replace(new RegExp(escapeRegex(client.publicContactChannel), "gi"), " ");
  const phone = (withoutContact.match(PHONE_PATTERN) ?? []).find((candidate) => !DATE_LIKE.test(candidate));
  if (phone) {
    issues.push({
      code: "personal_data_echo",
      detail: `Reply contains a phone-number-like string ("${phone.trim()}").`,
    });
  }
  const digitRun = withoutContact.match(LONG_DIGIT_RUN);
  if (digitRun) {
    issues.push({
      code: "personal_data_echo",
      detail: `Reply repeats a long digit sequence ("${digitRun[0]}") that may be an order or account ID.`,
    });
  }

  if (signoffText && !normalizeDash(reply).toLowerCase().endsWith(normalizeDash(signoffText).toLowerCase())) {
    issues.push({ code: "missing_signoff", detail: `Reply must end with the sign-off "${signoffText}".` });
  }

  // Personalization -- the core differentiator from a generic star-based template.
  const terms = extractSalientTerms(review, client);
  const required = requiredTermMatches(terms.length);
  if (required > 0) {
    const matched = matchedSalientTerms(reply, terms);
    if (matched.length < required) {
      issues.push({
        code: "too_generic",
        detail:
          `Reply does not reference what the review actually said. Mention at least ${required} of ` +
          `these specifics from the review: ${terms.slice(0, 8).join(", ")}.`,
      });
    }
  }

  return { ok: issues.length === 0, issues };
}
