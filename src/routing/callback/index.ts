import crypto from "node:crypto";
import { resolveAgentIdentity } from "../../agent/identity";
import type { AppConfig } from "../../config/loadConfig";
import { setCallbackStatus } from "../../db";
import type { CallbackStatus, ReviewRecord } from "../../types";

/**
 * Pushes the finished reply back to the company's own system.
 *
 * The company owns the review surface, so a reply that only lives in this database is
 * useless to them. This is the delivery path that closes the loop.
 *
 * The destination comes from config, never from a request body -- a caller-supplied URL
 * would let anyone point this at internal addresses and turn the agent into an SSRF proxy.
 */

export interface CallbackPayload {
  event: "reply.posted" | "reply.held";
  deliveredAt: string;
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
    /** Null unless the reply actually passed the guardrails and was posted. */
    text: string | null;
    agent: ReturnType<typeof resolveAgentIdentity> | null;
  };
  escalation: {
    flagged: boolean;
    reasons: string[];
  };
}

export function buildCallbackPayload(record: ReviewRecord, config: AppConfig): CallbackPayload {
  const posted = record.replyStatus === "posted";
  return {
    event: posted ? "reply.posted" : "reply.held",
    deliveredAt: new Date().toISOString(),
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

async function attemptDelivery(url: string, body: string, config: AppConfig): Promise<boolean> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "user-agent": "ai-review-response-agent/1.0",
  };
  if (config.callbackSecret) {
    headers["x-review-agent-signature"] = signPayload(body, config.callbackSecret);
  }

  // Bounded so a hanging endpoint cannot pin the process.
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetch(url, { method: "POST", headers, body, signal: controller.signal });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Deliver with a small bounded retry. Returns the status recorded against the review so an
 * operator can see, in the dashboard, whether the company's system actually received it.
 */
export async function deliverCallback(
  record: ReviewRecord,
  config: AppConfig
): Promise<CallbackStatus> {
  const url = config.client.integration.callbackUrl;
  if (!url) {
    return "not_configured";
  }

  const body = JSON.stringify(buildCallbackPayload(record, config));
  const attempts = config.client.integration.callbackRetries + 1;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (await attemptDelivery(url, body, config)) {
      setCallbackStatus(record.id, "delivered");
      return "delivered";
    }
    if (attempt < attempts) {
      await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
    }
  }

  console.error(`Callback delivery failed for review ${record.id} after ${attempts} attempt(s)`);
  setCallbackStatus(record.id, "failed");
  return "failed";
}
