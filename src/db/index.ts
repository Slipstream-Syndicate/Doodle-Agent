import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { appRoot } from "../paths";
import type {
  CallbackStatus,
  IncomingReview,
  Rating,
  ReplyStatus,
  ReviewRecord,
  ReviewSource,
  ReviewTier,
  ShowcaseStatus,
  ValidationIssue,
} from "../types";

let db: DatabaseSync | null = null;

function addColumnIfMissing(handle: DatabaseSync, table: string, column: string, definition: string): void {
  const existing = new Set(
    (handle.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name)
  );
  if (!existing.has(column)) {
    handle.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

export function getDb(): DatabaseSync {
  if (db) return db;

  const dbPath = process.env.DB_PATH ?? path.join(appRoot(), "data", "reviews.db");
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const handle = new DatabaseSync(dbPath);
  handle.exec("PRAGMA journal_mode = WAL");
  handle.exec("PRAGMA foreign_keys = ON");
  handle.exec("PRAGMA busy_timeout = 5000");

  handle.exec(`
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
      source TEXT NOT NULL DEFAULT 'api',
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f','now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f','now'))
    );
  `);

  // Additive migrations: CREATE TABLE IF NOT EXISTS never adds columns to an older table.
  addColumnIfMissing(handle, "reviews", "external_id", "TEXT");
  addColumnIfMissing(handle, "reviews", "callback_status", "TEXT NOT NULL DEFAULT 'not_configured'");
  addColumnIfMissing(handle, "reviews", "source", "TEXT NOT NULL DEFAULT 'api'");

  handle.exec("CREATE INDEX IF NOT EXISTS idx_reviews_showcase ON reviews (showcase_status, created_at DESC)");
  handle.exec("CREATE INDEX IF NOT EXISTS idx_reviews_reply_status ON reviews (reply_status, created_at DESC)");
  handle.exec("CREATE INDEX IF NOT EXISTS idx_reviews_escalation ON reviews (escalation_flagged, created_at DESC)");
  handle.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_reviews_external_id ON reviews (external_id) WHERE external_id IS NOT NULL"
  );

  /**
   * Durable intake queue for async mode.
   *
   * A review accepted with 202 must survive a restart. It is written here before the
   * caller is acknowledged and removed in the same transaction that stores the reply,
   * so a crash at any point either resumes the work or finds it already done.
   */
  handle.exec(`
    CREATE TABLE IF NOT EXISTS intake_queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      external_id TEXT,
      payload TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      next_attempt_at INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f','now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f','now'))
    );
  `);
  addColumnIfMissing(handle, "intake_queue", "next_attempt_at", "INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing(handle, "intake_queue", "source", "TEXT NOT NULL DEFAULT 'api'");
  handle.exec("CREATE INDEX IF NOT EXISTS idx_intake_queue_due ON intake_queue (next_attempt_at)");
  handle.exec("CREATE INDEX IF NOT EXISTS idx_intake_queue_external ON intake_queue (external_id)");

  /**
   * Outbox for everything that leaves the process after a review is stored: feedback
   * emails and callbacks. Rows are written in the same transaction as the review they
   * describe, so a reply can never be stored without its notifications being owed, and
   * a slow SMTP server or callback endpoint never holds an HTTP request open.
   */
  handle.exec(`
    CREATE TABLE IF NOT EXISTS outbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      review_id INTEGER NOT NULL REFERENCES reviews(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('email','callback')),
      payload TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','delivered','failed')),
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL,
      next_attempt_at INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f','now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f','now'))
    );
  `);
  handle.exec("CREATE INDEX IF NOT EXISTS idx_outbox_due ON outbox (status, next_attempt_at)");

  /** Who-did-what for every human decision on a reply. */
  handle.exec(`
    CREATE TABLE IF NOT EXISTS admin_actions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      review_id INTEGER NOT NULL REFERENCES reviews(id) ON DELETE CASCADE,
      action TEXT NOT NULL,
      overridden INTEGER NOT NULL DEFAULT 0,
      detail TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f','now'))
    );
  `);
  handle.exec("CREATE INDEX IF NOT EXISTS idx_admin_actions_review ON admin_actions (review_id)");

  db = handle;
  return handle;
}

/** Test/shutdown helper: close the handle so a new DB_PATH takes effect. */
export function closeDb(): void {
  db?.close();
  db = null;
}

/**
 * Run `fn` atomically. node:sqlite is synchronous, so nothing else can interleave on
 * this connection between BEGIN and COMMIT.
 */
export function transaction<T>(fn: () => T): T {
  const handle = getDb();
  if (handle.isTransaction) return fn();
  handle.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    handle.exec("COMMIT");
    return result;
  } catch (error) {
    handle.exec("ROLLBACK");
    throw error;
  }
}

// ---------------------------------------------------------------------------- reviews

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
  source: string;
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
    source: (row.source ?? "api") as ReviewSource,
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
  source?: ReviewSource;
}

export function insertReview(input: NewReviewInput): ReviewRecord {
  const result = getDb()
    .prepare(
      `INSERT INTO reviews (
         external_id, reviewer_name, rating, text, tier, escalation_flagged, escalation_reasons,
         reply_text, reply_status, showcase_status, validation_issues, generation_attempts,
         callback_status, source
       ) VALUES (
         @externalId, @reviewerName, @rating, @text, @tier, @escalationFlagged, @escalationReasons,
         @replyText, @replyStatus, @showcaseStatus, @validationIssues, @generationAttempts,
         @callbackStatus, @source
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
      source: input.source ?? "api",
    });

  const record = getReviewById(Number(result.lastInsertRowid));
  if (!record) throw new Error("Failed to read back inserted review");
  return record;
}

export function getReviewById(id: number): ReviewRecord | null {
  const row = getDb().prepare("SELECT * FROM reviews WHERE id = ?").get(id) as RawReviewRow | undefined;
  return row ? toReviewRecord(row) : null;
}

/** Idempotency lookup: a webhook retry must not create a second review. */
export function getReviewByExternalId(externalId: string): ReviewRecord | null {
  const row = getDb().prepare("SELECT * FROM reviews WHERE external_id = ?").get(externalId) as
    | RawReviewRow
    | undefined;
  return row ? toReviewRecord(row) : null;
}

export function setCallbackStatus(id: number, status: CallbackStatus): void {
  getDb()
    .prepare(
      "UPDATE reviews SET callback_status = @status, updated_at = strftime('%Y-%m-%d %H:%M:%f','now') WHERE id = @id"
    )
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

  fields.push("updated_at = strftime('%Y-%m-%d %H:%M:%f','now')");
  getDb()
    .prepare(`UPDATE reviews SET ${fields.join(", ")} WHERE id = @id`)
    .run(params);

  return getReviewById(id);
}

function queryAll(sql: string, ...params: Array<string | number>): ReviewRecord[] {
  const rows = getDb()
    .prepare(sql)
    .all(...params) as unknown as RawReviewRow[];
  return rows.map(toReviewRecord);
}

export function listShowcaseReviews(limit = 20): ReviewRecord[] {
  return queryAll(
    "SELECT * FROM reviews WHERE showcase_status = 'published' ORDER BY created_at DESC, id DESC LIMIT ?",
    limit
  );
}

export function listFlaggedReviews(limit = 50): ReviewRecord[] {
  return queryAll(
    "SELECT * FROM reviews WHERE escalation_flagged = 1 ORDER BY created_at DESC, id DESC LIMIT ?",
    limit
  );
}

/** Everything a human still has to act on: held replies, guardrail failures, showcase approvals. */
export function listPendingReviews(limit = 50): ReviewRecord[] {
  return queryAll(
    `SELECT * FROM reviews
     WHERE reply_status IN ('pending_approval','needs_review')
        OR (reply_status = 'posted' AND showcase_status = 'pending_approval')
     ORDER BY created_at DESC, id DESC LIMIT ?`,
    limit
  );
}

export function listAllReviews(limit = 100): ReviewRecord[] {
  return queryAll("SELECT * FROM reviews ORDER BY created_at DESC, id DESC LIMIT ?", limit);
}

// ------------------------------------------------------------------------ intake queue

/** Max processing attempts before a queued item is parked, so a poison payload cannot loop. */
export const MAX_INTAKE_ATTEMPTS = 5;

export interface QueuedIntake {
  id: number;
  externalId: string | null;
  payload: IncomingReview;
  source: ReviewSource;
  attempts: number;
  lastError: string | null;
  nextAttemptAt: number;
  createdAt: string;
}

interface RawQueueRow {
  id: number;
  external_id: string | null;
  payload: string;
  source: string;
  attempts: number;
  last_error: string | null;
  next_attempt_at: number;
  created_at: string;
}

function toQueuedIntake(row: RawQueueRow): QueuedIntake | null {
  const payload = safeParseJson<IncomingReview | null>(row.payload, null);
  if (!payload) return null;
  return {
    id: row.id,
    externalId: row.external_id,
    payload,
    source: (row.source ?? "api") as ReviewSource,
    attempts: row.attempts,
    lastError: row.last_error,
    nextAttemptAt: row.next_attempt_at,
    createdAt: row.created_at,
  };
}

function toQueueList(rows: RawQueueRow[]): QueuedIntake[] {
  return rows.map(toQueuedIntake).filter((item): item is QueuedIntake => item !== null);
}

/** Persist an accepted review before acknowledging the caller. */
export function enqueueIntake(review: IncomingReview, source: ReviewSource = "api"): number {
  const result = getDb()
    .prepare("INSERT INTO intake_queue (external_id, payload, source) VALUES (@externalId, @payload, @source)")
    .run({ externalId: review.externalId ?? null, payload: JSON.stringify(review), source });
  return Number(result.lastInsertRowid);
}

export function getQueuedIntake(id: number): QueuedIntake | null {
  const row = getDb().prepare("SELECT * FROM intake_queue WHERE id = ?").get(id) as RawQueueRow | undefined;
  return row ? toQueuedIntake(row) : null;
}

export function getQueuedIntakeByExternalId(externalId: string): QueuedIntake | null {
  const row = getDb()
    .prepare("SELECT * FROM intake_queue WHERE external_id = ? ORDER BY id LIMIT 1")
    .get(externalId) as RawQueueRow | undefined;
  return row ? toQueuedIntake(row) : null;
}

/** Items owed a reply whose next attempt is due. */
export function listDueIntake(now = Date.now(), limit = 100): QueuedIntake[] {
  const rows = getDb()
    .prepare(
      `SELECT * FROM intake_queue WHERE attempts < ? AND next_attempt_at <= ? ORDER BY id ASC LIMIT ?`
    )
    .all(MAX_INTAKE_ATTEMPTS, now, limit) as unknown as RawQueueRow[];
  return toQueueList(rows);
}

/** Items still owed a reply, regardless of schedule. */
export function listQueuedIntake(limit = 100): QueuedIntake[] {
  const rows = getDb()
    .prepare(`SELECT * FROM intake_queue WHERE attempts < ? ORDER BY id ASC LIMIT ?`)
    .all(MAX_INTAKE_ATTEMPTS, limit) as unknown as RawQueueRow[];
  return toQueueList(rows);
}

/** Items that exhausted their attempts and need a human to look. */
export function listParkedIntake(limit = 100): QueuedIntake[] {
  const rows = getDb()
    .prepare(`SELECT * FROM intake_queue WHERE attempts >= ? ORDER BY id ASC LIMIT ?`)
    .all(MAX_INTAKE_ATTEMPTS, limit) as unknown as RawQueueRow[];
  return toQueueList(rows);
}

export function recordIntakeAttempt(id: number, error: string, nextAttemptAt: number): void {
  getDb()
    .prepare(
      `UPDATE intake_queue
       SET attempts = attempts + 1, last_error = @error, next_attempt_at = @next,
           updated_at = strftime('%Y-%m-%d %H:%M:%f','now')
       WHERE id = @id`
    )
    .run({ id, error: error.slice(0, 500), next: nextAttemptAt });
}

/** Give a parked item a fresh set of attempts (admin action). */
export function resetIntake(id: number): boolean {
  const result = getDb()
    .prepare(
      `UPDATE intake_queue SET attempts = 0, next_attempt_at = 0, updated_at = strftime('%Y-%m-%d %H:%M:%f','now')
       WHERE id = ?`
    )
    .run(id);
  return Number(result.changes) > 0;
}

/** Remove a queued item once its reply is safely stored. */
export function dequeueIntake(id: number): void {
  getDb().prepare("DELETE FROM intake_queue WHERE id = ?").run(id);
}

// ------------------------------------------------------------------------------ outbox

export type OutboxKind = "email" | "callback";
export type OutboxStatus = "pending" | "delivered" | "failed";

export interface OutboxItem {
  id: number;
  reviewId: number;
  kind: OutboxKind;
  payload: string;
  status: OutboxStatus;
  attempts: number;
  maxAttempts: number;
  nextAttemptAt: number;
  lastError: string | null;
  createdAt: string;
}

interface RawOutboxRow {
  id: number;
  review_id: number;
  kind: string;
  payload: string;
  status: string;
  attempts: number;
  max_attempts: number;
  next_attempt_at: number;
  last_error: string | null;
  created_at: string;
}

function toOutboxItem(row: RawOutboxRow): OutboxItem {
  return {
    id: row.id,
    reviewId: row.review_id,
    kind: row.kind as OutboxKind,
    payload: row.payload,
    status: row.status as OutboxStatus,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    nextAttemptAt: row.next_attempt_at,
    lastError: row.last_error,
    createdAt: row.created_at,
  };
}

export function enqueueOutbox(reviewId: number, kind: OutboxKind, payload: string, maxAttempts: number): number {
  const result = getDb()
    .prepare(
      "INSERT INTO outbox (review_id, kind, payload, max_attempts) VALUES (@reviewId, @kind, @payload, @maxAttempts)"
    )
    .run({ reviewId, kind, payload, maxAttempts });
  return Number(result.lastInsertRowid);
}

export function getOutboxItem(id: number): OutboxItem | null {
  const row = getDb().prepare("SELECT * FROM outbox WHERE id = ?").get(id) as RawOutboxRow | undefined;
  return row ? toOutboxItem(row) : null;
}

export function listDueOutbox(now = Date.now(), limit = 100): OutboxItem[] {
  const rows = getDb()
    .prepare("SELECT * FROM outbox WHERE status = 'pending' AND next_attempt_at <= ? ORDER BY id ASC LIMIT ?")
    .all(now, limit) as unknown as RawOutboxRow[];
  return rows.map(toOutboxItem);
}

export function listFailedOutbox(limit = 100): OutboxItem[] {
  const rows = getDb()
    .prepare("SELECT * FROM outbox WHERE status = 'failed' ORDER BY id DESC LIMIT ?")
    .all(limit) as unknown as RawOutboxRow[];
  return rows.map(toOutboxItem);
}

export function listOutboxForReview(reviewId: number): OutboxItem[] {
  const rows = getDb()
    .prepare("SELECT * FROM outbox WHERE review_id = ? ORDER BY id ASC")
    .all(reviewId) as unknown as RawOutboxRow[];
  return rows.map(toOutboxItem);
}

export function markOutboxDelivered(id: number): void {
  getDb()
    .prepare(
      `UPDATE outbox SET status = 'delivered', attempts = attempts + 1, last_error = NULL,
         updated_at = strftime('%Y-%m-%d %H:%M:%f','now') WHERE id = ?`
    )
    .run(id);
}

/** Record a failed attempt; returns the resulting status. */
export function markOutboxAttemptFailed(id: number, error: string, nextAttemptAt: number): OutboxStatus {
  getDb()
    .prepare(
      `UPDATE outbox
       SET attempts = attempts + 1, last_error = @error, next_attempt_at = @next,
           status = CASE WHEN attempts + 1 >= max_attempts THEN 'failed' ELSE 'pending' END,
           updated_at = strftime('%Y-%m-%d %H:%M:%f','now')
       WHERE id = @id`
    )
    .run({ id, error: error.slice(0, 500), next: nextAttemptAt });
  return getOutboxItem(id)?.status ?? "failed";
}

/** Give a failed delivery a fresh set of attempts (admin action). */
export function resetOutbox(id: number): boolean {
  const result = getDb()
    .prepare(
      `UPDATE outbox SET status = 'pending', attempts = 0, next_attempt_at = 0,
         updated_at = strftime('%Y-%m-%d %H:%M:%f','now') WHERE id = ? AND status = 'failed'`
    )
    .run(id);
  return Number(result.changes) > 0;
}

// ----------------------------------------------------------------------- admin actions

export interface AdminAction {
  id: number;
  reviewId: number;
  action: string;
  overridden: boolean;
  detail: string | null;
  createdAt: string;
}

export function recordAdminAction(reviewId: number, action: string, overridden = false, detail?: string): void {
  getDb()
    .prepare(
      "INSERT INTO admin_actions (review_id, action, overridden, detail) VALUES (@reviewId, @action, @overridden, @detail)"
    )
    .run({ reviewId, action, overridden: overridden ? 1 : 0, detail: detail ?? null });
}

export function listAdminActions(reviewId: number): AdminAction[] {
  const rows = getDb()
    .prepare("SELECT * FROM admin_actions WHERE review_id = ? ORDER BY id ASC")
    .all(reviewId) as unknown as Array<{
    id: number;
    review_id: number;
    action: string;
    overridden: number;
    detail: string | null;
    created_at: string;
  }>;
  return rows.map((row) => ({
    id: row.id,
    reviewId: row.review_id,
    action: row.action,
    overridden: Boolean(row.overridden),
    detail: row.detail,
    createdAt: row.created_at,
  }));
}

// ------------------------------------------------------------------------------- stats

export interface ReviewStats {
  total: number;
  posted: number;
  pendingApproval: number;
  needsReview: number;
  escalated: number;
  published: number;
  averageRating: number | null;
  queued: number;
  parked: number;
  failedDeliveries: number;
}

export function getStats(): ReviewStats {
  const handle = getDb();
  const row = handle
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

  const queue = handle
    .prepare(
      `SELECT SUM(CASE WHEN attempts < ? THEN 1 ELSE 0 END) AS queued,
              SUM(CASE WHEN attempts >= ? THEN 1 ELSE 0 END) AS parked
       FROM intake_queue`
    )
    .get(MAX_INTAKE_ATTEMPTS, MAX_INTAKE_ATTEMPTS) as Record<string, number | null>;

  const failed = handle.prepare("SELECT COUNT(*) AS c FROM outbox WHERE status = 'failed'").get() as {
    c: number;
  };

  return {
    total: Number(row.total ?? 0),
    posted: Number(row.posted ?? 0),
    pendingApproval: Number(row.pending_approval ?? 0),
    needsReview: Number(row.needs_review ?? 0),
    escalated: Number(row.escalated ?? 0),
    published: Number(row.published ?? 0),
    averageRating: row.average_rating === null ? null : Number(row.average_rating),
    queued: Number(queue.queued ?? 0),
    parked: Number(queue.parked ?? 0),
    failedDeliveries: Number(failed.c ?? 0),
  };
}
