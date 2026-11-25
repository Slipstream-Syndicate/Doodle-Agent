import type { ClassificationResult, EscalationResult, IncomingReview } from "../types";

/**
 * Keyword/shape-based escalation detection.
 *
 * Tuned toward catching real escalations: a false negative means a lawsuit threat or a
 * named-staff complaint silently gets only an automated reply. But every flag also sends
 * a [PRIORITY] email, so patterns that fire on ordinary English ("going to", "Arrived on
 * time") are excluded -- alert fatigue makes the real alerts invisible. The reply itself
 * is unaffected either way: a flag adds a priority alert, it never changes what the
 * reviewer sees.
 *
 * This is still a heuristic and will miss creative phrasing. Replacing it with an LLM
 * classifier is the main planned upgrade once there is real review volume to evaluate on.
 */

/** Job titles that indicate the reviewer is talking about a specific person. */
const STAFF_ROLES =
  "employee|staff|manager|supervisor|rep|representative|agent|technician|engineer|driver|" +
  "cashier|clerk|associate|receptionist|operator|installer|contractor|waiter|waitress|" +
  "server|barista|assistant|consultant|advisor|attendant|dispatcher|salesperson";

/** Behaviour words that turn a mentioned name into a complaint about that person. */
const NEGATIVE_CONDUCT =
  "rude|unhelpful|unprofessional|dismissive|hostile|aggressive|condescending|obnoxious|" +
  "yelled|shouted|hung up|lied|refused|ignored|laughed|rolled (?:his|her|their) eyes|" +
  "argued|snapped|swore|cursed|incompetent|useless|clueless|disrespectful";

/** A capitalized token that may be a personal name. Captured so it can be vetted. */
const NAME = "([A-Z][a-z]{1,20})";

/**
 * Capitalized words that are never a person's name in a review: pronouns, determiners,
 * and the verbs and nouns reviews most often open a sentence with. Without this list,
 * "Arrived on time" reads as an employee called Arrived.
 */
const NOT_A_NAME = new Set(
  (
    "i it its this that these those the a an he she they we you me my our your their his her him them " +
    "there here then now today yesterday tomorrow when while after before during since until also " +
    "and but or so yet if because although though however overall honestly sadly unfortunately " +
    "arrived delivered shipped bought ordered purchased received got works worked working used using " +
    "installed setup set returned tried called emailed contacted waited spoke talked dealt " +
    "everything nothing something someone anyone everyone nobody service support delivery shipping " +
    "product app item order quality price customer staff team store shop website site company " +
    "installation instructions manual battery packaging refund return checkout account interface " +
    "update software hardware device screen setup thanks thank please wow ok okay yes no " +
    "great good bad poor terrible awful excellent amazing very really just still even only " +
    "monday tuesday wednesday thursday friday saturday sunday " +
    "january february march april may june july august september october november december"
  ).split(/\s+/)
);

function isName(word: string): boolean {
  return !NOT_A_NAME.has(word.toLowerCase());
}

/** A name-bearing pattern: the first capture group must be a plausible personal name. */
function namePattern(source: string, extraCheck?: (sentence: string) => boolean) {
  const regex = new RegExp(source, "g");
  return (text: string): boolean => {
    for (const sentence of text.split(/(?<=[.!?])\s+|\n+/)) {
      for (const match of sentence.matchAll(regex)) {
        if (isName(match[1]) && (!extraCheck || extraCheck(sentence))) return true;
      }
    }
    return false;
  };
}

const CONDUCT_RE = new RegExp(`\\b(?:${NEGATIVE_CONDUCT})\\b`, "i");
const hasConduct = (sentence: string) => CONDUCT_RE.test(sentence);

type Detector = RegExp | ((text: string) => boolean);

const ESCALATION_PATTERNS: Array<{ reason: string; patterns: Detector[] }> = [
  {
    reason: "Legal or security threat",
    patterns: [
      /\b(lawsuit|law suit|suing|litigation|class action)\b/i,
      /\b(sue|sued)\s+(you|them|this|the)\b/i,
      /\b(lawyer|attorney|solicitor|barrister|legal team|legal action|legal advice|legal counsel)\b/i,
      /\b(take|taking|took)\s+(you|them|this)\s+to\s+court\b/i,
      /\bsmall claims\b/i,
      /\b(attorney general|consumer protection|trading standards|ombudsman|regulator)\b/i,
      /\b(report(ing)?\s+(you|them|this)\s+to)\b/i,
      /\b(data breach|security breach|privacy violation|leaked my (data|information|details))\b/i,
      /\b(gdpr|ccpa)\b/i,
      /\bidentity theft\b/i,
    ],
  },
  {
    reason: "Named-employee complaint",
    patterns: [
      // "an employee named John", "a manager called Sarah"
      namePattern(`\\b(?:${STAFF_ROLES})\\b[^.!?]{0,30}\\b(?:named|called)\\s+${NAME}`),
      // "John, the manager", "Sarah the receptionist" -- a comma or article is required,
      // so an adjective ("Friendly staff") is not mistaken for a name.
      namePattern(`\\b${NAME}\\s*,\\s*(?:the|a|an|your|our)?\\s*(?:${STAFF_ROLES})\\b`),
      namePattern(`\\b${NAME}\\s+(?:the|a|an|your|our)\\s+(?:${STAFF_ROLES})\\b`),
      // "your manager John", "the technician Dave"
      namePattern(`\\b(?:${STAFF_ROLES})\\s+${NAME}\\b`),
      // "John at the front desk was rude" -- only with misconduct in the same sentence,
      // otherwise "Delivered in two days" would count.
      namePattern(`\\b${NAME}\\s+(?:at|in|on|from)\\s+(?:the\\s+)?[a-z]`, hasConduct),
      // "John was rude", "Sarah hung up on me" -- the name stays case-sensitive.
      namePattern(`\\b${NAME}\\s+(?:was|is|were|seemed|got|kept)?\\s*(?:${NEGATIVE_CONDUCT})\\b`),
      // "spoke to / dealt with / served by John"
      namePattern(`\\b(?:spoke (?:to|with)|talked to|dealt with|served by|helped by)\\s+${NAME}`),
    ],
  },
  {
    reason: "Churn or competitor threat",
    patterns: [
      /\bcancel(?:l?ing|l?ed)?\s+(?:my|our)\s+(?:subscription|account|membership|plan|service|contract|order)s?\b/i,
      /\b(?:i'?m|i am|i will|i'll|we are|we're|we will|we'll)\s+(?:going to\s+|about to\s+)?(?:cancel|switch|leave|quit)\w*/i,
      /\b(switch(ing|ed)?|mov(e|ing|ed))\s+(over\s+)?to\s+(a\s+|an\s+)?(competitor|another|different|rival)\b/i,
      /\b(going|went|go)\s+back\s+to\s+(?:my\s+old|the\s+old|a\s+competitor|another)\b/i,
      /\b(taking|took)\s+my\s+business\s+elsewhere\b/i,
      /\b(never|not)\s+(using|buying|shopping|ordering)\s+(from\s+)?(you|here|this|again)\b/i,
      /\b(closing|closed|delete[d]?|deleting)\s+my\s+account\b/i,
      /\b(uninstall(ing|ed)?|unsubscrib(e|ing|ed))\b/i,
      /\b(done with|finished with|through with)\s+(you|this|them)\b/i,
      /\blast (time|order|purchase)\b/i,
      /\bcompetitor\b/i,
    ],
  },
  {
    reason: "Billing dispute",
    patterns: [
      /\b(overcharg|undercharg)\w*/i,
      /\b(charged|billed)\s+(me\s+)?(twice|two times|multiple times|again)\b/i,
      /\bdouble[-\s]?(charged|billed)\b/i,
      /\b(billing|payment|invoice)\s+\w{0,12}\s?(error|mistake|dispute|problem|issue)\b/i,
      /\b(unauthorized|unauthorised|fraudulent)\s+(charge|payment|transaction)\b/i,
      /\bstill\s+(being\s+)?(charged|billed)\b/i,
      /\b(wrong|incorrect)\s+(amount|price|charge)\b/i,
      /\b(never|not|no)\s+(got|received|issued)\s+(my\s+)?refund\b/i,
      /\brefund\b[^.!?]{0,40}\b(never|still|refused|denied)\b/i,
      /\bcharge(d)?\s+after\s+(i\s+)?cancel/i,
    ],
  },
];

function matches(detector: Detector, text: string): boolean {
  return typeof detector === "function" ? detector(text) : detector.test(text);
}

function detectEscalation(text: string): EscalationResult {
  const reasons = ESCALATION_PATTERNS.filter(({ patterns }) =>
    patterns.some((pattern) => matches(pattern, text))
  ).map(({ reason }) => reason);

  return { flagged: reasons.length > 0, reasons };
}

export function classifyReview(review: IncomingReview): ClassificationResult {
  // The spec's tier boundary: 4-5 stars are "high", 3 and below are "low".
  const tier = review.rating >= 4 ? "high" : "low";
  return { tier, escalation: detectEscalation(review.text) };
}
