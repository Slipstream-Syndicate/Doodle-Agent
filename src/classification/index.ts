import type { ClassificationResult, EscalationResult, IncomingReview } from "../types";

/**
 * Keyword/shape-based escalation detection.
 *
 * Deliberately tuned toward over-flagging: a false positive costs a human one glance at
 * the dashboard, while a false negative means a lawsuit threat or a named-staff complaint
 * silently gets only an automated reply. The reply itself is unaffected either way -- a
 * flag adds a priority alert, it never changes what the reviewer sees.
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

/** A capitalized token that looks like a personal name (not a sentence-initial word). */
const NAME = "[A-Z][a-z]{1,20}";

const ESCALATION_PATTERNS: Array<{ reason: string; patterns: RegExp[] }> = [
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
      new RegExp(`\\b(?:${STAFF_ROLES})\\b[^.!?]{0,30}\\b(?:named|called)\\s+${NAME}`, ""),
      // "John, the manager", "Sarah the receptionist"
      new RegExp(`\\b${NAME}\\s*,?\\s+(?:the|a|an|your|our)?\\s*(?:${STAFF_ROLES})\\b`, ""),
      // "your manager John", "the technician Dave"
      new RegExp(`\\b(?:${STAFF_ROLES})\\s+${NAME}\\b`, ""),
      // "John at the front desk", "Sarah in support"
      new RegExp(`\\b${NAME}\\s+(?:at|in|on|from)\\s+(?:the\\s+)?[a-z]`, ""),
      // "John was rude", "Sarah hung up on me"
      new RegExp(`\\b${NAME}\\s+(?:was|is|were|seemed|got|kept)?\\s*(?:${NEGATIVE_CONDUCT})`, "i"),
      new RegExp(`\\b${NAME}\\s+(?:${NEGATIVE_CONDUCT})`, ""),
      // "spoke to / dealt with / served by John"
      new RegExp(`\\b(?:spoke (?:to|with)|talked to|dealt with|served by|helped by)\\s+${NAME}`, ""),
    ],
  },
  {
    reason: "Churn or competitor threat",
    patterns: [
      /\bcancel(l)?(ing|ed|led)?\b/i,
      /\b(switch(ing|ed)?|moving|moved|going)\s+(to|over to|back to)\b/i,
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

function detectEscalation(text: string): EscalationResult {
  const reasons = ESCALATION_PATTERNS.filter(({ patterns }) =>
    patterns.some((pattern) => pattern.test(text))
  ).map(({ reason }) => reason);

  return { flagged: reasons.length > 0, reasons };
}

export function classifyReview(review: IncomingReview): ClassificationResult {
  // The spec's tier boundary: 4-5 stars are "high", 3 and below are "low".
  const tier = review.rating >= 4 ? "high" : "low";
  return { tier, escalation: detectEscalation(review.text) };
}
