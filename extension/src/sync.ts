// Uploads locally-logged snapshots to Supabase, additively — the local log
// (local-log.jsonl) stays the source of truth for everything in Phase 2. Sync only
// ever reads that file and pushes rows forward; nothing here changes local behavior,
// and if Supabase isn't configured (or is unreachable) local features are unaffected.

import * as vscode from 'vscode';
import * as os from 'os';
import { insertRows, isSupabaseConfigured } from './supabaseClient';
import { resolveIdentity } from './identity';
import { readClaudeAccountEmail } from './claudeAccount';
import { LogContents, readCompleteLines, resolveCursor, writeStoredCursor } from './syncCursor';

// The sync cursor used to live here in context.globalState, which VS Code wipes on
// extension reinstall / .vsix upgrade — sending it back to 0 and re-uploading the whole
// local log every time. That is what filled usage_snapshots with duplicates. It now
// lives in a sidecar file beside the log; see syncCursor.ts for the full story. This
// key is retained only so the old value can be adopted once and then retired.
const LEGACY_SYNC_CURSOR_KEY = 'claudeUsage.syncCursorLines';
const TABLE = 'usage_snapshots';

function epochSecondsToIso(v: unknown): string | null {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  return new Date(v * 1000).toISOString();
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

/**
 * Maps a parsed local-log line to usage_snapshots columns. Null if it lacks a valid
 * recorded_at (NOT NULL column) — including when `ts` is present but unparseable,
 * since insertRows sends the whole pending batch as one request; a single row that
 * Postgres's timestamptz parser rejects would fail the entire batch, and because the
 * sync cursor only advances on success, that one row would permanently block sync for
 * this machine (every retry re-includes it) rather than just being skipped once.
 */
function mapToRow(parsed: unknown, userName: string, machine: string): Record<string, unknown> | null {
  if (!parsed || typeof parsed !== 'object') return null;
  const p = parsed as Record<string, unknown>;
  const recordedAt = str(p.ts);
  if (!recordedAt) return null;
  if (!Number.isFinite(Date.parse(recordedAt))) {
    console.warn(`[claude-team-usage] skipping sync of a row with an unparseable ts: ${JSON.stringify(recordedAt)}`);
    return null;
  }

  return {
    user_name: userName,
    machine,
    session_id: str(p.session_id),
    cost_usd: num(p.cost_usd),
    five_hour_pct: num(p.five_hour_pct),
    five_hour_resets_at: epochSecondsToIso(p.five_hour_resets_at),
    seven_day_pct: num(p.seven_day_pct),
    seven_day_resets_at: epochSecondsToIso(p.seven_day_resets_at),
    model: str(p.model),
    input_tokens: num(p.total_input_tokens),
    output_tokens: num(p.total_output_tokens),
    context_used_pct: num(p.context_used_pct),
    recorded_at: recordedAt,
  };
}

export async function syncLocalLog(context: vscode.ExtensionContext, logFile: string): Promise<void> {
  const cfg = vscode.workspace.getConfiguration('claudeUsage');
  const url = (cfg.get<string>('supabaseUrl') || '').trim();
  const anonKey = (cfg.get<string>('supabaseAnonKey') || '').trim();
  if (!isSupabaseConfigured(url, anonKey)) return;

  let log: LogContents;
  try {
    log = readCompleteLines(logFile);
  } catch {
    return;
  }

  const cursor = resolveCursor(logFile, log, context.globalState.get<number>(LEGACY_SYNC_CURSOR_KEY, 0));
  if (cursor >= log.lines.length) return;

  const pending = log.lines.slice(cursor);
  const userName = resolveIdentity();
  const machine = os.hostname();
  // Rows with no readable Claude account email are tagged 'unknown' so they land in
  // an unknown bucket rather than being silently mixed into a real Room.
  const accountEmail = readClaudeAccountEmail() || 'unknown';

  const rows: Record<string, unknown>[] = [];
  for (const line of pending) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const row = mapToRow(JSON.parse(trimmed), userName, machine);
      if (row) rows.push({ ...row, account_email: accountEmail });
    } catch {
      // Skip malformed lines; they still count toward the cursor advance below.
    }
  }

  if (rows.length === 0) {
    await commitCursor(context, logFile, log);
    return;
  }

  const ok = await insertRows(url, anonKey, TABLE, rows);
  if (ok) {
    await commitCursor(context, logFile, log);
  }
  // On failure, leave the cursor in place so the same rows are retried next tick.
}

/**
 * Persists the cursor at the current end of the log, then retires the legacy
 * globalState key so there is exactly one source of truth going forward. Order
 * matters: the sidecar is written first, so a failure here can only ever leave the
 * old key behind (harmless — it is only consulted when no sidecar exists, and it can
 * only ever be behind the truth, which re-sends rows the server then dedupes).
 */
async function commitCursor(
  context: vscode.ExtensionContext,
  logFile: string,
  log: LogContents
): Promise<void> {
  writeStoredCursor(logFile, log, log.lines.length);
  if (context.globalState.get<number>(LEGACY_SYNC_CURSOR_KEY) !== undefined) {
    await context.globalState.update(LEGACY_SYNC_CURSOR_KEY, undefined);
  }
}
