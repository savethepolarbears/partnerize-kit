import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { resolveStateDbPath } from "./config.js";

export const DEFAULT_READ_CACHE_TTL_MS = 30 * 60 * 1000;
export const REFERENCE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

export interface RateLimitTelemetryRow {
  bucketKey: string;
  limitTokens: number | null;
  remainingTokens: number | null;
  resetSeconds: number | null;
  nextAllowedUtc: string;
  updatedAtUtc: string;
}

export interface MutationAuditRow {
  id: number;
  createdAtUtc: string;
  operation: string;
  method: string;
  path: string;
  publisherId: string | null;
  dryRun: boolean;
  httpStatus: number | null;
  requestJson: string;
  responseJson: string | null;
}

export class PartnerizeSqliteStore {
  private readonly db: DatabaseSync;

  constructor(dbPath: string = resolveStateDbPath()) {
    const dir = dirname(dbPath);
    if (dbPath !== ":memory:" && !existsSync(dir)) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }

    this.db = new DatabaseSync(dbPath, { timeout: 5000 });

    if (dbPath !== ":memory:" && existsSync(dbPath)) {
      try {
        chmodSync(dbPath, 0o600);
      } catch {
        // Ignore chmod errors on non-POSIX mounts
      }
    }

    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS rate_limits (
        bucket_key TEXT PRIMARY KEY,
        next_allowed_ms INTEGER NOT NULL,
        limit_tokens INTEGER,
        remaining_tokens INTEGER,
        reset_seconds INTEGER,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS api_cache (
        cache_key TEXT PRIMARY KEY,
        endpoint TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        fetched_at_ms INTEGER NOT NULL,
        expires_at_ms INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_pz_cache_expires ON api_cache(expires_at_ms);

      CREATE TABLE IF NOT EXISTS mutation_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at_utc TEXT NOT NULL,
        operation TEXT NOT NULL,
        method TEXT NOT NULL,
        path TEXT NOT NULL,
        publisher_id TEXT,
        dry_run INTEGER NOT NULL,
        http_status INTEGER,
        request_json TEXT NOT NULL,
        response_json TEXT
      );
    `);

    // Backfill telemetry columns smoothly if upgrading from partnerize-kit v1.0.0
    const existingCols = new Set(
      (
        this.db.prepare("PRAGMA table_info(rate_limits)").all() as Array<{ name: string }>
      ).map((c) => c.name)
    );
    if (!existingCols.has("limit_tokens")) {
      this.db.exec("ALTER TABLE rate_limits ADD COLUMN limit_tokens INTEGER;");
    }
    if (!existingCols.has("remaining_tokens")) {
      this.db.exec("ALTER TABLE rate_limits ADD COLUMN remaining_tokens INTEGER;");
    }
    if (!existingCols.has("reset_seconds")) {
      this.db.exec("ALTER TABLE rate_limits ADD COLUMN reset_seconds INTEGER;");
    }
    if (!existingCols.has("updated_at_ms")) {
      this.db.exec("ALTER TABLE rate_limits ADD COLUMN updated_at_ms INTEGER NOT NULL DEFAULT 0;");
    }
  }

  async acquireRateLimitSlot(bucketKey: string, tpsLimit: number): Promise<void> {
    const minIntervalMs = Math.ceil(1000 / Math.max(0.1, tpsLimit));
    const nowMs = Date.now();
    let scheduledMs = nowMs;

    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const row = this.db
        .prepare("SELECT next_allowed_ms FROM rate_limits WHERE bucket_key = ?")
        .get(bucketKey) as { next_allowed_ms: number } | undefined;

      const currentNext = row?.next_allowed_ms ?? nowMs;
      scheduledMs = Math.max(nowMs, currentNext);
      const updatedNext = scheduledMs + minIntervalMs;

      this.db
        .prepare(
          `INSERT INTO rate_limits (bucket_key, next_allowed_ms, updated_at_ms)
           VALUES (?, ?, ?)
           ON CONFLICT(bucket_key) DO UPDATE SET
             next_allowed_ms = excluded.next_allowed_ms,
             updated_at_ms = excluded.updated_at_ms`
        )
        .run(bucketKey, updatedNext, nowMs);

      this.db.exec("COMMIT;");
    } catch (err) {
      this.db.exec("ROLLBACK;");
      throw err;
    }

    const waitMs = scheduledMs - Date.now();
    if (waitMs > 0) {
      await delay(waitMs);
    }
  }

  /**
   * Syncs Partnerize X-RateLimit-Limit / Remaining / Reset / Retry-After headers into SQLite.
   * When X-RateLimit-Remaining drops to <= 1, proactively delays next_allowed_ms until reset.
   */
  syncRateLimitHeaders(
    bucketKey: string,
    headers: {
      limit: number | null;
      remaining: number | null;
      resetSeconds: number | null;
      retryAfterSeconds: number | null;
    }
  ): void {
    const nowMs = Date.now();
    let throttleBackoffMs = 0;

    if (headers.retryAfterSeconds !== null && headers.retryAfterSeconds > 0) {
      throttleBackoffMs = headers.retryAfterSeconds * 1000;
    } else if (
      headers.remaining !== null &&
      headers.remaining <= 1 &&
      headers.resetSeconds !== null &&
      headers.resetSeconds > 0
    ) {
      throttleBackoffMs = headers.resetSeconds * 1000;
    }

    const minNextAllowed = nowMs + throttleBackoffMs;

    this.db.exec("BEGIN IMMEDIATE;");
    try {
      this.db
        .prepare(
          `INSERT INTO rate_limits (
             bucket_key, next_allowed_ms, limit_tokens, remaining_tokens, reset_seconds, updated_at_ms
           ) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(bucket_key) DO UPDATE SET
             next_allowed_ms = MAX(rate_limits.next_allowed_ms, excluded.next_allowed_ms),
             limit_tokens = COALESCE(excluded.limit_tokens, rate_limits.limit_tokens),
             remaining_tokens = COALESCE(excluded.remaining_tokens, rate_limits.remaining_tokens),
             reset_seconds = COALESCE(excluded.reset_seconds, rate_limits.reset_seconds),
             updated_at_ms = excluded.updated_at_ms`
        )
        .run(
          bucketKey,
          minNextAllowed,
          headers.limit,
          headers.remaining,
          headers.resetSeconds,
          nowMs
        );
      this.db.exec("COMMIT;");
    } catch (err) {
      this.db.exec("ROLLBACK;");
      throw err;
    }
  }

  getRateLimitTelemetry(): RateLimitTelemetryRow[] {
    const rows = this.db
      .prepare(
        `SELECT bucket_key, next_allowed_ms, limit_tokens, remaining_tokens, reset_seconds, updated_at_ms
         FROM rate_limits
         ORDER BY bucket_key ASC`
      )
      .all() as Array<{
      bucket_key: string;
      next_allowed_ms: number;
      limit_tokens: number | null;
      remaining_tokens: number | null;
      reset_seconds: number | null;
      updated_at_ms: number;
    }>;

    return rows.map((r) => ({
      bucketKey: r.bucket_key,
      limitTokens: r.limit_tokens,
      remainingTokens: r.remaining_tokens,
      resetSeconds: r.reset_seconds,
      nextAllowedUtc: new Date(r.next_allowed_ms).toISOString(),
      updatedAtUtc: new Date(r.updated_at_ms).toISOString(),
    }));
  }

  getCached<TPayload>(
    cacheKey: string,
    nowMs: number = Date.now()
  ): { payload: TPayload; fetchedAtMs: number } | null {
    const row = this.db
      .prepare("SELECT payload_json, fetched_at_ms, expires_at_ms FROM api_cache WHERE cache_key = ?")
      .get(cacheKey) as
      | { payload_json: string; fetched_at_ms: number; expires_at_ms: number }
      | undefined;

    if (!row) return null;
    if (row.expires_at_ms <= nowMs) {
      this.db.prepare("DELETE FROM api_cache WHERE cache_key = ?").run(cacheKey);
      return null;
    }

    return {
      payload: JSON.parse(row.payload_json) as TPayload,
      fetchedAtMs: row.fetched_at_ms,
    };
  }

  setCached(
    cacheKey: string,
    endpoint: string,
    payload: unknown,
    ttlMs: number = DEFAULT_READ_CACHE_TTL_MS
  ): void {
    const nowMs = Date.now();
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      this.db
        .prepare(
          `INSERT INTO api_cache (cache_key, endpoint, payload_json, fetched_at_ms, expires_at_ms)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(cache_key) DO UPDATE SET
             payload_json = excluded.payload_json,
             fetched_at_ms = excluded.fetched_at_ms,
             expires_at_ms = excluded.expires_at_ms`
        )
        .run(cacheKey, endpoint, JSON.stringify(payload), nowMs, nowMs + ttlMs);
      this.db.exec("COMMIT;");
    } catch (err) {
      this.db.exec("ROLLBACK;");
      throw err;
    }
  }

  invalidateCachePrefix(prefix: string): void {
    this.db.prepare("DELETE FROM api_cache WHERE cache_key LIKE ?").run(`${prefix}%`);
  }

  recordMutation(params: {
    operation: string;
    method: string;
    path: string;
    publisherId?: string | null;
    dryRun: boolean;
    httpStatus: number | null;
    requestBody: unknown;
    responseBody: unknown;
  }): number {
    const createdAtUtc = new Date().toISOString();
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const res = this.db
        .prepare(
          `INSERT INTO mutation_log (
             created_at_utc, operation, method, path, publisher_id, dry_run, http_status, request_json, response_json
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          createdAtUtc,
          params.operation,
          params.method,
          params.path,
          params.publisherId ?? null,
          params.dryRun ? 1 : 0,
          params.httpStatus,
          JSON.stringify(params.requestBody ?? {}),
          params.responseBody !== undefined ? JSON.stringify(params.responseBody) : null
        );
      this.db.exec("COMMIT;");
      return Number(res.lastInsertRowid);
    } catch (err) {
      this.db.exec("ROLLBACK;");
      throw err;
    }
  }

  listMutations(limit: number = 25): MutationAuditRow[] {
    const rows = this.db
      .prepare(
        `SELECT id, created_at_utc, operation, method, path, publisher_id, dry_run, http_status, request_json, response_json
         FROM mutation_log
         ORDER BY id DESC
         LIMIT ?`
      )
      .all(limit) as Array<{
      id: number;
      created_at_utc: string;
      operation: string;
      method: string;
      path: string;
      publisher_id: string | null;
      dry_run: number;
      http_status: number | null;
      request_json: string;
      response_json: string | null;
    }>;

    return rows.map((r) => ({
      id: r.id,
      createdAtUtc: r.created_at_utc,
      operation: r.operation,
      method: r.method,
      path: r.path,
      publisherId: r.publisher_id,
      dryRun: r.dry_run === 1,
      httpStatus: r.http_status,
      requestJson: r.request_json,
      responseJson: r.response_json,
    }));
  }

  close(): void {
    this.db.close();
  }
}
