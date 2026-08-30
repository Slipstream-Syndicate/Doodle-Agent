import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import type {
  CallbackStatus,
  IncomingReview,
  Rating,
  ReplyStatus,
  ReviewRecord,
  ReviewTier,
  ShowcaseStatus,
  ValidationIssue,
} from "../types";

let db: DatabaseSync | null = null;

export function getDb(): DatabaseSync {
  if (db) return db;

  const dbPath = process.env.DB_PATH ?? path.resolve(process.cwd(), "data", "reviews.db");
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");

  db.exec(`
    CREATE TABLE IF NOT EXISTS reviews (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      external_id TEXT,
      reviewer_name TEXT,
      rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
      text TEXT NOT NULL,
      tier TEXT NOT NULL CHECK (tier IN ('high','low')),
      escalation_flagged INTEGER NOT NULL DEFAULT 0,
      escalation_reasons TEXT NOT NULL DEFAULT '[]',
      reply_text TEXT NOT NULL DEFAULT '',
      reply_status TEXT NOT NULL CHECK (reply_status IN ('posted','pending_approval','needs_review','rejected')),
      showcase_status TEXT NOT NULL CHECK (showcase_status IN ('published','pending_approval','not_eligible','excluded')),
      validation_issues TEXT NOT NULL DEFAULT '[]',
      generation_attempts INTEGER NOT NULL DEFAULT 0,
      callback_status TEXT NOT NULL DEFAULT 'not_configured',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);


  // Additive migration: existing deployments created this table before external_id and
  // callback_status existed, and CREATE TABLE IF NOT EXISTS will not add them.
  const existing = new Set(
    (db.prepare("PRAGMA table_info(reviews)").all() as Array<{ name: string }>).map((c) => c.name)
  );
  if (!existing.has("external_id")) {
    db.exec("ALTER TABLE reviews ADD COLUMN external_id TEXT");
  }
  if (!existing.has("callback_status")) {
    db.exec("ALTER TABLE reviews ADD COLUMN callback_status TEXT NOT NULL DEFAULT 'not_configured'");
  }

  db.exec("CREATE INDEX IF NOT EXISTS idx_reviews_showcase ON reviews (showcase_status, created_at DESC)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_reviews_reply_status ON reviews (reply_status, created_at DESC)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_reviews_escalation ON reviews (escalation_flagged, created_at DESC)");
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_reviews_external_id ON reviews (external_id) WHERE external_id IS NOT NULL");

  /**
   * Durable intake queue for async mode.
   *
   * A review accepted with 202 must survive a restart. It is written here before the
   * caller is acknowledged, and only removed once a reply has been generated and stored,
   * so a crash mid-generation resumes instead of silently dropping the review.
   */
  db.exec(`
    CREATE TABLE IF NOT EXISTS intake_queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      external_id TEXT,
      payload TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
  db.exec("CREATE INDEX IF NOT EXISTS idx_intake_queue_created ON intake_queue (created_at)");

  return db;
}

/** Test helper: drop the cached handle so a new DB_PATH takes effect. */
export function closeDb(): void {
  db?.close();
  db = null;
}

interface RawReviewRow {
  id: number;
  external_id: string | null;
  reviewer_name: string | null;
  rating: number;
  text: string;
  tier: string;
  escalation_flagged: number;
  escalation_reasons: string;
  reply_text: string;
  reply_status: string;
  showcase_status: string;
  validation_issues: string;
  generation_attempts: number;
  callback_status: string;
  created_at: string;
  updated_at: string;
}

function safeParseJson<T>(value: string, fallback: T): T {
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function toReviewRecord(row: RawReviewRow): ReviewRecord {
  return {
    id: row.id,
    externalId: row.external_id,
    reviewerName: row.reviewer_name,
    rating: row.rating as Rating,
    text: row.text,
    tier: row.tier as ReviewTier,
    escalationFlagged: Boolean(row.escalation_flagged),
    escalationReasons: safeParseJson<string[]>(row.escalation_reasons, []),
    replyText: row.reply_text,
    replyStatus: row.reply_status as ReplyStatus,
    showcaseStatus: row.showcase_status as ShowcaseStatus,
    validationIssues: safeParseJson<ValidationIssue[]>(row.validation_issues, []),
    generationAttempts: row.generation_attempts,
    callbackStatus: (row.callback_status ?? "not_configured") as CallbackStatus,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface NewReviewInput {
  externalId?: string;
  reviewerName?: string;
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
  callbackStatus?: CallbackStatus;
}

export function insertReview(input: NewReviewInput): ReviewRecord {
  const result = getDb()
    .prepare(
      `INSERT INTO reviews (
         external_id, reviewer_name, rating, text, tier, escalation_flagged, escalation_reasons,
         reply_text, reply_status, showcase_status, validation_issues, generation_attempts, callback_status
       ) VALUES (
         @externalId, @reviewerName, @rating, @text, @tier, @escalationFlagged, @escalationReasons,
         @replyText, @replyStatus, @showcaseStatus, @validationIssues, @generationAttempts, @callbackStatus
       )`
    )
    .run({
      externalId: input.externalId ?? null,
      reviewerName: input.reviewerName ?? null,
      rating: input.rating,
      text: input.text,
      tier: input.tier,
      escalationFlagged: input.escalationFlagged ? 1 : 0,
      escalationReasons: JSON.stringify(input.escalationReasons),
      replyText: input.replyText,
      replyStatus: input.replyStatus,
      showcaseStatus: input.showcaseStatus,
      validationIssues: JSON.stringify(input.validationIssues),
      generationAttempts: input.generationAttempts,
      callbackStatus: input.callbackStatus ?? "not_configured",
    });

  const record = getReviewById(Number(result.lastInsertRowid));
  if (!record) throw new Error("Failed to read back inserted review");
  return record;
}

export function getReviewById(id: number): ReviewRecord | null {
  const row = getDb().prepare("SELECT * FROM reviews WHERE id = ?").get(id) as
    | RawReviewRow
    | undefined;
  return row ? toReviewRecord(row) : null;
}


/** Idempotency lookup: a webhook retry must not create a second review. */

/** Max processing attempts before a queued item is parked, so a poison payload cannot loop. */
export const MAX_INTAKE_ATTEMPTS = 3;

export interface QueuedIntake {
  id: number;
  externalId: string | null;
  payload: IncomingReview;
  attempts: number;
  lastError: string | null;
  createdAt: string;
}

interface RawQueueRow {
  id: number;
  external_id: string | null;
  payload: string;
  attempts: number;
  last_error: string | null;
  created_at: string;
}

function toQueuedIntake(row: RawQueueRow): QueuedIntake {
  return {
    id: row.id,
    externalId: row.external_id,
    payload: JSON.parse(row.payload) as IncomingReview,
    attempts: row.attempts,
    lastError: row.last_error,
    createdAt: row.created_at,
  };
}

/** Persist an accepted review before acknowledging the caller. */
export function enqueueIntake(review: IncomingReview): number {
  const result = getDb()
    .prepare("INSERT INTO intake_queue (external_id, payload) VALUES (@externalId, @payload)")
    .run({ externalId: review.externalId ?? null, payload: JSON.stringify(review) });
  return Number(result.lastInsertRowid);
}

export function getQueuedIntake(id: number): QueuedIntake | null {
  const row = getDb().prepare("SELECT * FROM intake_queue WHERE id = ?").get(id) as
    | RawQueueRow
    | undefined;
  return row ? toQueuedIntake(row) : null;
}

/** Items still owed a reply -- everything left here after a restart needs resuming. */
export function listQueuedIntake(limit = 100): QueuedIntake[] {
  const rows = getDb()
    .prepare(
      `SELECT * FROM intake_queue WHERE attempts < ${MAX_INTAKE_ATTEMPTS} ORDER BY created_at ASC LIMIT ?`
    )
    .all(limit) as unknown as RawQueueRow[];
  return rows.map(toQueuedIntake);
}

/** Items that exhausted their attempts and need a human to look. */
export function listParkedIntake(limit = 100): QueuedIntake[] {
  const rows = getDb()
    .prepare(
      `SELECT * FROM intake_queue WHERE attempts >= ${MAX_INTAKE_ATTEMPTS} ORDER BY created_at ASC LIMIT ?`
    )
    .all(limit) as unknown as RawQueueRow[];
  return rows.map(toQueuedIntake);
}

export function recordIntakeAttempt(id: number, error: string): void {
  getDb()
    .prepare(
      `UPDATE intake_queue
       SET attempts = attempts + 1, last_error = @error, updated_at = datetime('now')
       WHERE id = @id`
    )
    .run({ id, error: error.slice(0, 500) });
}

/** Remove a queued item once its reply is safely stored. */
export function dequeueIntake(id: number): void {
  getDb().prepare("DELETE FROM intake_queue WHERE id = ?").run(id);
}

export function getReviewByExternalId(externalId: string): ReviewRecord | null {
  const row = getDb().prepare("SELECT * FROM reviews WHERE external_id = ?").get(externalId) as
    | RawReviewRow
    | undefined;
  return row ? toReviewRecord(row) : null;
}

export function setCallbackStatus(id: number, status: CallbackStatus): void {
  getDb()
    .prepare("UPDATE reviews SET callback_status = @status, updated_at = datetime('now') WHERE id = @id")
    .run({ id, status });
}

export function updateReviewStatus(
  id: number,
  updates: {
    replyStatus?: ReplyStatus;
    showcaseStatus?: ShowcaseStatus;
    replyText?: string;
    validationIssues?: ValidationIssue[];
  }
): ReviewRecord | null {
  const fields: string[] = [];
  const params: Record<string, string | number> = { id };

  if (updates.replyStatus) {
    fields.push("reply_status = @replyStatus");
    params.replyStatus = updates.replyStatus;
  }
  if (updates.showcaseStatus) {
    fields.push("showcase_status = @showcaseStatus");
    params.showcaseStatus = updates.showcaseStatus;
  }
  if (updates.replyText !== undefined) {
    fields.push("reply_text = @replyText");
    params.replyText = updates.replyText;
  }
  if (updates.validationIssues !== undefined) {
    fields.push("validation_issues = @validationIssues");
    params.validationIssues = JSON.stringify(updates.validationIssues);
  }
  if (fields.length === 0) return getReviewById(id);

  fields.push("updated_at = datetime('now')");
  getDb()
    .prepare(`UPDATE reviews SET ${fields.join(", ")} WHERE id = @id`)
    .run(params);

  return getReviewById(id);
}

function queryAll(sql: string, ...params: Array<string | number>): ReviewRecord[] {
  const rows = getDb().prepare(sql).all(...params) as unknown as RawReviewRow[];
  return rows.map(toReviewRecord);
}

export function listShowcaseReviews(limit = 20): ReviewRecord[] {
  return queryAll(
    "SELECT * FROM reviews WHERE showcase_status = 'published' ORDER BY created_at DESC LIMIT ?",
    limit
  );
}

export function listFlaggedReviews(limit = 50): ReviewRecord[] {
  return queryAll(
    "SELECT * FROM reviews WHERE escalation_flagged = 1 ORDER BY created_at DESC LIMIT ?",
    limit
  );
}

/** Everything a human still has to act on: held replies and guardrail failures. */
export function listPendingReviews(limit = 50): ReviewRecord[] {
  return queryAll(
    `SELECT * FROM reviews
     WHERE reply_status IN ('pending_approval','needs_review') OR showcase_status = 'pending_approval'
     ORDER BY created_at DESC LIMIT ?`,
    limit
  );
}

export function listAllReviews(limit = 100): ReviewRecord[] {
  return queryAll("SELECT * FROM reviews ORDER BY created_at DESC LIMIT ?", limit);
}

export interface ReviewStats {
  total: number;
  posted: number;
  pendingApproval: number;
  needsReview: number;
  escalated: number;
  published: number;
  averageRating: number | null;
}

export function getStats(): ReviewStats {
  const row = getDb()
    .prepare(
      `SELECT
         COUNT(*) AS total,
         SUM(CASE WHEN reply_status = 'posted' THEN 1 ELSE 0 END) AS posted,
         SUM(CASE WHEN reply_status = 'pending_approval' THEN 1 ELSE 0 END) AS pending_approval,
         SUM(CASE WHEN reply_status = 'needs_review' THEN 1 ELSE 0 END) AS needs_review,
         SUM(CASE WHEN escalation_flagged = 1 THEN 1 ELSE 0 END) AS escalated,
         SUM(CASE WHEN showcase_status = 'published' THEN 1 ELSE 0 END) AS published,
         AVG(rating) AS average_rating
       FROM reviews`
    )
    .get() as Record<string, number | null>;

  return {
    total: Number(row.total ?? 0),
    posted: Number(row.posted ?? 0),
    pendingApproval: Number(row.pending_approval ?? 0),
    needsReview: Number(row.needs_review ?? 0),
    escalated: Number(row.escalated ?? 0),
    published: Number(row.published ?? 0),
    averageRating: row.average_rating === null ? null : Number(row.average_rating),
  };
}
