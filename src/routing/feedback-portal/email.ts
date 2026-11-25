import nodemailer, { type Transporter } from "nodemailer";
import type { AppConfig } from "../../config/loadConfig";
import type { ReviewRecord } from "../../types";

export interface FeedbackEmail {
  from: string;
  to: string;
  subject: string;
  text: string;
}

/** The subset of a nodemailer transport this module uses -- also the test seam. */
export type MailTransport = Pick<Transporter, "sendMail">;

let transporter: MailTransport | null = null;

/**
 * Without an SMTP_HOST the feedback emails are written to the log instead. That keeps a
 * local or evaluation deployment usable; startup prints a warning so it is not mistaken
 * for a working inbox in production.
 */
const logTransport: MailTransport = {
  async sendMail(message: FeedbackEmail) {
    console.log(`[feedback email, SMTP not configured] to=${message.to} subject=${message.subject}`);
    return { messageId: "logged" };
  },
} as unknown as MailTransport;

function getTransport(config: AppConfig): MailTransport {
  if (!transporter) {
    transporter = config.smtp.host
      ? nodemailer.createTransport({
          host: config.smtp.host,
          port: config.smtp.port,
          secure: config.smtp.port === 465,
          ...(config.smtp.user && config.smtp.pass
            ? { auth: { user: config.smtp.user, pass: config.smtp.pass } }
            : {}),
          // nodemailer's defaults are minutes long; a dead mail server must fail fast so
          // the outbox can schedule a retry.
          connectionTimeout: 10_000,
          greetingTimeout: 10_000,
          socketTimeout: 20_000,
        })
      : logTransport;
  }
  return transporter;
}

/** Test seam: inject a stub transport instead of opening a real SMTP connection. */
export function setTransport(custom: MailTransport | null): void {
  transporter = custom;
}

/**
 * Strip CR/LF from anything that lands in a header. Reviewer-supplied text reaches the
 * subject line, and a newline there would let a reviewer inject arbitrary mail headers.
 */
function headerSafe(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

export function buildFeedbackEmail(review: ReviewRecord, config: AppConfig): FeedbackEmail {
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
    `Source: ${review.source === "public" ? "public review form (unverified)" : "company API"}`,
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

export async function sendEmail(message: FeedbackEmail, config: AppConfig): Promise<void> {
  await getTransport(config).sendMail(message);
}
