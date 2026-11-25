export type Rating = 1 | 2 | 3 | 4 | 5;

export type ReviewTier = "high" | "low";

/**
 * Lifecycle of the generated reply.
 * - posted:            auto-posted, publicly visible
 * - pending_approval:  the deployment's approval gate is on for this tier
 * - needs_review:      generation could not produce a compliant reply; never auto-posted
 * - rejected:          a human declined it
 */
export type ReplyStatus = "posted" | "pending_approval" | "needs_review" | "rejected";

/**
 * Whether the review is visible on the client's public website feed.
 * Only ever "published" for high-tier reviews whose reply is posted.
 */
export type ShowcaseStatus = "published" | "pending_approval" | "not_eligible" | "excluded";

export interface IncomingReview {
  reviewerName?: string;
  rating: Rating;
  text: string;
  /** The company's own identifier for this review, used to correlate the reply back. */
  externalId?: string;
}

export interface EscalationResult {
  flagged: boolean;
  reasons: string[];
}

export interface ClassificationResult {
  tier: ReviewTier;
  escalation: EscalationResult;
}

export interface ValidationIssue {
  code:
    | "compensation_promise"
    | "competitor_mention"
    | "liability_admission"
    | "roadmap_or_pricing_claim"
    | "personal_data_echo"
    | "internal_contact_leak"
    | "missing_signoff"
    | "too_generic"
    | "too_short"
    | "missing_contact_channel"
    | "empty_reply"
    | "too_long";
  detail: string;
}

export interface ValidationResult {
  ok: boolean;
  issues: ValidationIssue[];
}

export interface GenerationOutcome {
  replyText: string;
  attempts: number;
  /** Present when every attempt failed validation; replyText is then the last rejected draft. */
  failedValidation?: ValidationIssue[];
}

/** Outcome of pushing the finished reply back to the company system. */
export type CallbackStatus = "not_configured" | "pending" | "delivered" | "failed";

/**
 * Where a review came from.
 * - api:    an authenticated server-to-server submission from the company's own system
 * - public: an anonymous browser submission through the embeddable review form
 */
export type ReviewSource = "api" | "public";

export interface ReviewRecord {
  id: number;
  externalId: string | null;
  reviewerName: string | null;
  rating: Rating;
  text: string;
  tier: ReviewTier;
  escalationFlagged: boolean;
  escalationReasons: string[];
  replyText: string;
  replyStatus: ReplyStatus;
  showcaseStatus: ShowcaseStatus;
  validationIssues: ValidationIssue[];
  generationAttempts: number;
  callbackStatus: CallbackStatus;
  source: ReviewSource;
  createdAt: string;
  updatedAt: string;
}
