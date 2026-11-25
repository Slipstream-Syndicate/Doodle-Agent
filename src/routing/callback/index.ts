import crypto from "node:crypto";
import { resolveAgentIdentity } from "../../agent/identity";
import type { AppConfig } from "../../config/loadConfig";
import type { ReviewRecord } from "../../types";

/**
 * Pushes the finished reply back to the company's own system.
 *
 * The company owns the review surface, so a reply that only lives in this database is
 * useless to them. This is the delivery path that closes the loop. Delivery itself is
 * driven by the outbox (routing/outbox.ts), which retries with backoff and survives
 * restarts; this module builds and sends a single attempt.
 *
 * The destination comes from config, never from a request body -- a caller-supplied URL
 * would let anyone point this at internal addresses and turn the agent into an SSRF proxy.
 */

export type CallbackEvent = "reply.posted" | "reply.held" | "reply.rejected";

export interface CallbackPayload {
  /** Unique per event. Retries of the same event reuse it, so receivers can deduplicate. */
  eventId: string;
  event: CallbackEvent;
  createdAt: string;
  review: {
    id: number;
    externalId: string | null;
    rating: number;
    reviewerName: string | null;
    text: string;
    createdAt: string;
  };
  reply: {
    status: ReviewRecord["replyStatus"];
    /** Null unless the reply actually passed the guardrails (or a human cleared it) and was posted. */
    text: string | null;
    agent: ReturnType<typeof resolveAgentIdentity> | null;
  };
  escalation: {
    flagged: boolean;
    reasons: string[];
  };
}

function eventFor(record: ReviewRecord): CallbackEvent {
  if (record.replyStatus === "posted") return "reply.posted";
  if (record.replyStatus === "rejected") return "reply.rejected";
  return "reply.held";
}

export function buildCallbackPayload(record: ReviewRecord, config: AppConfig): CallbackPayload {
  const posted = record.replyStatus === "posted";
  return {
    eventId: crypto.randomUUID(),
    event: eventFor(record),
    createdAt: new Date().toISOString(),
    review: {
      id: record.id,
      externalId: record.externalId,
      rating: record.rating,
      reviewerName: record.reviewerName,
      text: record.text,
      createdAt: record.createdAt,
    },
    reply: {
      status: record.replyStatus,
      text: posted ? record.replyText : null,
      agent: posted ? resolveAgentIdentity(config.client) : null,
    },
    escalation: {
      flagged: record.escalationFlagged,
      reasons: record.escalationReasons,
    },
  };
}

/**
 * HMAC-SHA256 over the exact bytes sent, so the receiver can verify the payload came from
 * this deployment and was not altered in transit.
 */
export function signPayload(body: string, secret: string): string {
  return "sha256=" + crypto.createHmac("sha256", secret).update(body, "utf8").digest("hex");
}

export const CALLBACK_TIMEOUT_MS = 10_000;

/** One delivery attempt. Throws with a descriptive message on any failure. */
export async function sendCallback(url: string, body: string, config: AppConfig): Promise<void> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "user-agent": "ai-review-response-agent/1.0",
  };
  if (config.callbackSecret) {
    headers["x-review-agent-signature"] = signPayload(body, config.callbackSecret);
  }

  // Bounded so a hanging endpoint cannot pin a worker; redirects are not followed so a
  // compromised receiver cannot bounce the request to an internal address.
  const res = await fetch(url, {
    method: "POST",
    headers,
    body,
    redirect: "manual",
    signal: AbortSignal.timeout(CALLBACK_TIMEOUT_MS),
  });
  await res.body?.cancel();
  if (!res.ok) {
    throw new Error(`Callback endpoint responded ${res.status}`);
  }
}
