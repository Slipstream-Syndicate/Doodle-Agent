import nodemailer, { type Transporter } from "nodemailer";
import type { AppConfig } from "../../config/loadConfig";
import type { ReviewRecord } from "../../types";

let transporter: Transporter | null = null;

function getTransport(config: AppConfig): Transporter {
  if (!transporter) {
    transporter = nodemailer.createTransport({
      host: config.smtp.host,
      port: config.smtp.port,
      secure: config.smtp.port === 465,
      auth: { user: config.smtp.user, pass: config.smtp.pass },
    });
  }
  return transporter;
}

/** Test seam: inject a stub transport instead of opening a real SMTP connection. */
export function setTransport(custom: Transporter | null): void {
  transporter = custom;
}

/**
 * Strip CR/LF from anything that lands in a header. Reviewer-supplied text reaches the
 * subject line, and a newline there would let a reviewer inject arbitrary mail headers.
 */
function headerSafe(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

export function buildFeedbackEmail(review: ReviewRecord, config: AppConfig) {
  const priority = review.escalationFlagged || review.replyStatus === "needs_review";
  const reviewer = review.reviewerName ? headerSafe(review.reviewerName) : "(not given)";

  const subjectParts = [
    priority ? "[PRIORITY]" : "[Feedback]",
    `${review.rating}-star review`,
    review.escalationFlagged ? `- ${headerSafe(review.escalationReasons.join(", "))}` : "",
    review.replyStatus === "needs_review" ? "- reply held, needs a human" : "",
  ].filter(Boolean);

  const lines = [
    `Review #${review.id}`,
    `Rating: ${review.rating}/5`,
    `Reviewer: ${reviewer}`,
    `Received: ${review.createdAt}`,
    `Reply status: ${review.replyStatus}`,
    "",
    "--- Review ---",
    review.text,
    "",
  ];

  if (review.replyStatus === "posted") {
    lines.push("--- Reply posted publicly ---", review.replyText);
  } else if (review.replyStatus === "needs_review") {
    lines.push(
      "--- Draft reply NOT posted (failed automated compliance checks) ---",
      review.replyText,
      "",
      "Blocking issues:",
      ...review.validationIssues.map((issue) => `  - [${issue.code}] ${issue.detail}`)
    );
  } else {
    lines.push(`--- Draft reply (status: ${review.replyStatus}) ---`, review.replyText);
  }

  if (review.escalationFlagged) {
    lines.push(
      "",
      "--- Escalation ---",
      `Flagged for: ${review.escalationReasons.join(", ")}`,
      "This review needs priority human attention regardless of its rating."
    );
  }

  return {
    from: config.smtp.from,
    to: config.client.feedbackPortal.email,
    subject: headerSafe(subjectParts.join(" ")),
    text: lines.join("\n"),
  };
}

export async function sendToFeedbackPortal(review: ReviewRecord, config: AppConfig): Promise<void> {
  await getTransport(config).sendMail(buildFeedbackEmail(review, config));
}
