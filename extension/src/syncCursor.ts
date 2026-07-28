// Where sync's "how far have I already uploaded?" cursor lives, and how it is
// validated. Deliberately free of any `vscode` import so it can be unit-tested by
// scripts/verify-edge-cases.js against out/syncCursor.js (the same reason usage.ts
// stays vscode-free).
//
// The cursor is a count of complete lines already synced, persisted in a sidecar file
// NEXT TO THE LOG (~/.claude/team-usage/sync-cursor.json) rather than in VS Code's
// context.globalState.
//
// Why this exists: globalState is wiped on extension reinstall / .vsix upgrade. Every
// wipe sent the cursor back to 0 and re-uploaded the ENTIRE local log. Because neither
// side was idempotent, each reset appended a full duplicate copy of history to
// Supabase — by the time this was found, 60% of usage_snapshots (25,055 of 41,735
// rows) were exact duplicates and one snapshot existed 36 times. The re-uploads also
// manufactured out-of-order rows (old recorded_at, new id), which is what makes
// server-side cost-delta computation awkward. See supabase/schema.sql Phase 13.
//
// The log's directory is a stable user-level path that survives reinstalls, so the
// cursor now survives with it. Supabase also dedupes defensively (Phase 13's
// before-insert trigger), so a lost cursor is now merely wasted bandwidth rather than
// data corruption — but the point of this module is to not lose it in the first place.

import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';

export const CURSOR_FILE_NAME = 'sync-cursor.json';
export const CURSOR_FILE_VERSION = 1;
// Enough to pin the log's identity, small enough to hash on every 30s tick.
export const FINGERPRINT_BYTES = 4096;

export interface StoredCursor {
  version: number;
  syncedLines: number;
  // Byte offset just past the last synced line. Lets us notice the log shrinking.
  syncedBytes: number;
  // Hash of the first min(FINGERPRINT_BYTES, syncedBytes) bytes — a region that lies
  // entirely inside the already-synced prefix, so it is immutable under append-only
  // writes. Catches the log being rotated out and replaced by a same-or-larger file,
  // which a size check alone would miss.
  headFingerprint: string;
}

export interface LogContents {
  lines: string[];
  raw: string;
}

/**
 * Reads only newline-terminated lines so a write-in-progress on the log file never
 * gets split mid-line; the number of "\n" bytes is the true count of complete lines
 * regardless of whether the file currently ends with a trailing newline. The raw text
 * comes back alongside so byte offsets can be derived without a second read.
 */
export function readCompleteLines(logFile: string): LogContents {
  const raw = fs.readFileSync(logFile, 'utf8');
  const newlineCount = (raw.match(/\n/g) || []).length;
  return { lines: raw.split('\n').slice(0, newlineCount), raw };
}

export function cursorPathFor(logFile: string): string {
  return path.join(path.dirname(logFile), CURSOR_FILE_NAME);
}

/** Byte offset immediately after the nth complete (newline-terminated) line. */
export function byteOffsetAfterLines(raw: string, lineCount: number): number {
  if (lineCount <= 0) return 0;
  let idx = -1;
  for (let i = 0; i < lineCount; i++) {
    const next = raw.indexOf('\n', idx + 1);
    // Fewer complete lines than asked for: the whole string is the synced prefix.
    if (next === -1) return Buffer.byteLength(raw, 'utf8');
    idx = next;
  }
  return Buffer.byteLength(raw.slice(0, idx + 1), 'utf8');
}

/**
 * Hashes the first min(FINGERPRINT_BYTES, upToBytes) bytes. Deliberately bounded by
 * upToBytes rather than by the file's current length: a fixed 4 KB window over a log
 * still smaller than 4 KB would change on every append and read as a rotation.
 */
export function fingerprintPrefix(raw: string, upToBytes: number): string {
  const take = Math.min(FINGERPRINT_BYTES, Math.max(upToBytes, 0));
  const head = Buffer.from(raw, 'utf8').subarray(0, take);
  return crypto.createHash('sha256').update(head).digest('hex');
}

export function readStoredCursor(logFile: string): StoredCursor | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(cursorPathFor(logFile), 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object') return null;
    const c = parsed as Record<string, unknown>;
    if (c.version !== CURSOR_FILE_VERSION) return null;
    if (typeof c.syncedLines !== 'number' || !Number.isInteger(c.syncedLines) || c.syncedLines < 0) return null;
    if (typeof c.syncedBytes !== 'number' || !Number.isInteger(c.syncedBytes) || c.syncedBytes < 0) return null;
    if (typeof c.headFingerprint !== 'string') return null;
    return {
      version: c.version,
      syncedLines: c.syncedLines,
      syncedBytes: c.syncedBytes,
      headFingerprint: c.headFingerprint,
    };
  } catch {
    // Missing, unreadable or corrupt — treated as "no cursor", same as a fresh install.
    return null;
  }
}

/** Written temp-then-rename so a crash mid-write can never leave a torn cursor. */
export function writeStoredCursor(logFile: string, log: LogContents, syncedLines: number): void {
  const syncedBytes = byteOffsetAfterLines(log.raw, syncedLines);
  const payload: StoredCursor = {
    version: CURSOR_FILE_VERSION,
    syncedLines,
    syncedBytes,
    headFingerprint: fingerprintPrefix(log.raw, syncedBytes),
  };
  const target = cursorPathFor(logFile);
  const tmp = `${target}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(payload), 'utf8');
    fs.renameSync(tmp, target);
  } catch (err) {
    // Non-fatal: the rows are already in Supabase. Next tick re-sends them and the
    // server-side dedupe trigger drops them, so the cost is bandwidth, not integrity.
    console.warn(`[claude-team-usage] could not persist sync cursor: ${String(err)}`);
  }
}

/**
 * Resolves how many lines have already been synced, rejecting a cursor that no longer
 * describes this file.
 *
 * The asymmetry here is deliberate and is the whole safety argument: re-syncing is
 * harmless (the server dedupes), whereas SKIPPING rows loses usage data permanently.
 * So every ambiguous case resolves to 0 and re-uploads rather than advancing blindly.
 *
 * `legacyCursor` is the retired context.globalState value, passed in as a plain number
 * to keep this module vscode-free. It is adopted only when no sidecar exists, so that
 * upgrading to this version does not itself trigger the very full-log re-upload this
 * change exists to prevent.
 */
export function resolveCursor(logFile: string, log: LogContents, legacyCursor: number): number {
  const stored = readStoredCursor(logFile);
  if (stored) {
    const currentBytes = Buffer.byteLength(log.raw, 'utf8');
    // Log shrank: rotated or truncated. The old line count would skip live rows.
    if (currentBytes < stored.syncedBytes) return 0;
    // Same size or bigger, but a different file underneath.
    if (fingerprintPrefix(log.raw, stored.syncedBytes) !== stored.headFingerprint) return 0;
    return Math.min(stored.syncedLines, log.lines.length);
  }

  if (typeof legacyCursor !== 'number' || !Number.isFinite(legacyCursor) || legacyCursor < 0) return 0;
  return Math.min(Math.floor(legacyCursor), log.lines.length);
}
