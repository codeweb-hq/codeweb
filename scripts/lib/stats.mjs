// stats — the local outcome ledger: what codeweb actually DID during real work, counted where
// it happened. This is the value receipt ("3 regressions blocked before landing, 14 pre-edit
// cards, 87 queries served") — evidence from real use with a real denominator, not a lab.
//
// STRICTLY LOCAL: written beside the graph (<workspace>/stats.json), never transmitted,
// nothing identifying — counter names and integers only. CODEWEB_NO_STATS=1 disables all
// writes. Every operation is fail-open (a ledger must never break the tool it measures);
// concurrent writers are last-write-wins (counters may undercount under races — acceptable
// for a receipt, documented here).

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { safeWritePath, safeRemove } from './trust.mjs'; // SEC-06 (no symlink is followed); finding #42: crash-safe writes for the local receipts (bytes unchanged)
import { placementsSuppressed } from './product-copy.mjs'; // D6: the placement levers live with the claim strings
import { isStatsWorkspace } from './trust.mjs'; // MCP-05: the ledger lives only in a .codeweb workspace

const statsPathOf = (graphPath) => join(dirname(graphPath), 'stats.json');
const monthNow = () => new Date().toISOString().slice(0, 7);
// RETENTION §4.2: ISO-week key (e.g. 2026-W30) — month buckets hide the weekly rhythm the
// product actually lives on; the week series is the user's own local retention curve.
function isoWeekNow() {
  const d = new Date();
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((t - yearStart) / 86400000 + 1) / 7);
  return `${t.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

/** Read the ledger beside a graph.json, or null. Never throws. */
export function readStats(graphPath) {
  try { return cleanLedger(JSON.parse(readFileSync(statsPathOf(graphPath), 'utf8'))); } catch { return null; }
}

// SEC-02: stats.json is local by contract, but `git add -f` can commit one, so what is read is
// typed before anything renders it: months and weeks keyed by their date forms, counter names
// codeweb itself writes (knownCounter), counts that are finite non-negative numbers, timestamps in
// ISO form. Anything else is dropped (the writers read the raw file and keep what they find).
const MONTH_KEY = /^\d{4}-\d{2}$/;
const WEEK_KEY = /^\d{4}-W\d{2}$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const isCount = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const isPlain = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
function cleanLedger(s) {
  if (!isPlain(s)) return null;
  const out = {};
  if (typeof s.since === 'string' && MONTH_KEY.test(s.since)) out.since = s.since;
  out.months = {};
  if (isPlain(s.months)) {
    for (const [m, counters] of Object.entries(s.months)) {
      if (!MONTH_KEY.test(m) || !isPlain(counters)) continue;
      const c = {};
      for (const [k, v] of Object.entries(counters)) if (knownCounter(k) && isCount(v)) c[k] = v;
      out.months[m] = c;
    }
  }
  if (isPlain(s.weeks)) {
    out.weeks = {};
    for (const [w, v] of Object.entries(s.weeks)) if (WEEK_KEY.test(w) && isCount(v)) out.weeks[w] = v;
  }
  for (const k of ['firstMapAt', 'lastMapAt', 'lastSessionAt', 'lastSponsorAskAt']) if (typeof s[k] === 'string' && ISO_TIME.test(s[k])) out[k] = s[k];
  if (isCount(s.mapCount)) out.mapCount = s.mapCount;
  return out;
}

/**
 * MCP-05: the ledger to update, or null when nothing may be written. stats.json is written only
 * beside a graph.json inside a .codeweb workspace, and never over a file that is not a ledger
 * (unparseable, null, an array): a receipt must not destroy what it finds. create:false also
 * refuses when no ledger exists yet.
 */
function ledgerForWrite(graphPath, { create = true } = {}) {
  if (!isStatsWorkspace(graphPath)) return null;
  let text;
  try { text = readFileSync(statsPathOf(graphPath), 'utf8'); }
  catch (e) { return e.code === 'ENOENT' && create ? { since: monthNow(), months: {} } : null; }
  try {
    const s = JSON.parse(text);
    return s && typeof s === 'object' && !Array.isArray(s) && s.months && typeof s.months === 'object' && !Array.isArray(s.months) ? s : null;
  } catch { return null; }
}

/** The JSON receipt payload: the ledger, or the empty-note shape. THE one place the empty note lives
 *  (finding #33: stats.mjs --json and the MCP codeweb_stats fast path both serve this, byte-identical). */
export function receiptPayload(graphPath) {
  return readStats(graphPath) || { empty: true, note: 'no activity recorded yet — counters accrue as the hooks and MCP server run (CODEWEB_NO_STATS=1 disables)' };
}

/** Increment a counter in the current month's bucket. Silent no-op on opt-out or any error. */
export function bump(graphPath, counter, n = 1) {
  if (process.env.CODEWEB_NO_STATS === '1' || !graphPath || !counter) return;
  try {
    const s = ledgerForWrite(graphPath);
    if (!s) return;
    const m = monthNow();
    if (!s.months[m]) s.months[m] = {};
    s.months[m][counter] = (s.months[m][counter] || 0) + n;
    // RETENTION §4: sessions get the two extra grains the nudges and the local retention curve
    // need — a lastSessionAt stamp and an ISO-week bucket (sessions/week is the real rhythm).
    if (counter === 'briefInjected') {
      s.lastSessionAt = new Date().toISOString();
      if (!s.weeks) s.weeks = {};
      const w = isoWeekNow();
      s.weeks[w] = (s.weeks[w] || 0) + n;
    }
    safeWritePath(statsPathOf(graphPath), JSON.stringify(s));
  } catch { /* a receipt must never break the tool */ }
}

// REVENUE §3.2: the one honest in-product ask — computed ONLY from local counters, at a success
// high point, throttled hard. Due when codeweb has demonstrably delivered (3+ regressions caught
// before landing, or 200+ queries served) and no ask has fired in 30 days. Fail-open to FALSE:
// any doubt means silence, never a nag. The opt-out levers answer here rather than at the print
// site, so the throttle stamp is never burned by an ask the user opted out of seeing.
const ASK_INTERVAL_MS = 30 * 24 * 60 * 60 * 1000;
export function sponsorAskDue(graphPath) {
  try {
    if (placementsSuppressed()) return false;
    const s = readStats(graphPath);
    if (!s) return false;
    if (s.lastSponsorAskAt && Date.now() - Date.parse(s.lastSponsorAskAt) < ASK_INTERVAL_MS) return false;
    const life = lifetimeTotals(s);
    return (life.regressionsFlagged || 0) >= 3 || (life.queriesServed || 0) >= 200;
  } catch { return false; }
}
export function recordSponsorAsk(graphPath) {
  if (process.env.CODEWEB_NO_STATS === '1' || !graphPath) return;
  try {
    const s = ledgerForWrite(graphPath, { create: false });
    if (!s) return;
    s.lastSponsorAskAt = new Date().toISOString();
    safeWritePath(statsPathOf(graphPath), JSON.stringify(s));
  } catch { /* a receipt must never break the tool */ }
}

/** RETENTION §4: stamp a completed FULL map — firstMapAt (once), lastMapAt, mapCount, and the
 *  monthly fullMaps counter (the refresh-vs-remap ratio's denominator). Dates and integers only;
 *  same locality/fail-open contract as bump(). Reused (memo-hit) runs must NOT call this — the
 *  map did not change, so "when did I last map?" keeps its honest answer. */
export function recordMap(graphPath) {
  if (process.env.CODEWEB_NO_STATS === '1' || !graphPath) return;
  try {
    const s = ledgerForWrite(graphPath);
    if (!s) return;
    const now = new Date().toISOString();
    if (!s.firstMapAt) s.firstMapAt = now;
    s.lastMapAt = now;
    s.mapCount = (s.mapCount || 0) + 1;
    const m = monthNow();
    if (!s.months[m]) s.months[m] = {};
    s.months[m].fullMaps = (s.months[m].fullMaps || 0) + 1;
    safeWritePath(statsPathOf(graphPath), JSON.stringify(s));
  } catch { /* a receipt must never break the tool */ }
}

const LABELS = [
  ['briefInjected', (v) => `${v} session brief(s)`],
  ['cardsDelivered', (v) => `${v} pre-edit card(s)`],
  ['cardCallersFollowed', (v) => `${v} card-named caller(s) followed`],
  ['postEditChecks', (v) => `${v} post-edit check(s)`],
  ['regressionsFlagged', (v) => `${v} regression(s) flagged before landing`],
  ['queriesServed', (v) => `${v} quer${v === 1 ? 'y' : 'ies'} served`],
  ['autoRefreshes', (v) => `${v} auto-refresh(es)`],
];

// ---- pending card (docs/specs/card-correlation.md) ---------------------------------------------
// The pre-edit hook records which caller files the card WARNED about; when a later edit touches
// one, the ledger records that the advice steered real work. One pending card at a time (a new
// card replaces it), 30-minute expiry, each file counts once. Same rules as the ledger it feeds:
// local-only, fail-open, CODEWEB_NO_STATS=1 disables.
const PENDING_TTL_MS = 30 * 60 * 1000;
const PENDING_NAME = 'pending-card.json';
const pendingPathOf = (graphPath) => join(dirname(graphPath), PENDING_NAME);
const dropPending = (graphPath) => { try { safeRemove(dirname(graphPath), PENDING_NAME); } catch { /* receipt only */ } };

/** Record the card's named caller files as the active pending set (replaces any previous). */
export function recordPendingCard(graphPath, symbol, files) {
  if (process.env.CODEWEB_NO_STATS === '1' || !graphPath || !files || !files.length) return;
  try { safeWritePath(pendingPathOf(graphPath), JSON.stringify({ t: Date.now(), symbol, files })); }
  catch { /* receipt only */ }
}

/**
 * An edit landed on `editedRel` — if the pending card named it (and the card is fresh, and the
 * edit is not the card's own subject file), count it once and consume it. Never throws.
 */
export function correlateEdit(graphPath, editedRel) {
  if (process.env.CODEWEB_NO_STATS === '1' || !graphPath || !editedRel) return;
  try {
    const p = pendingPathOf(graphPath);
    const card = JSON.parse(readFileSync(p, 'utf8'));
    if (Date.now() - card.t > PENDING_TTL_MS) { dropPending(graphPath); return; }
    const ix = (card.files || []).indexOf(editedRel);
    if (ix === -1) return;
    card.files.splice(ix, 1);
    bump(graphPath, 'cardCallersFollowed');
    if (card.files.length) safeWritePath(p, JSON.stringify(card));
    else dropPending(graphPath);
  } catch { /* no pending card / unreadable — fine */ }
}

/** One line for a month's counters, or null when the bucket is empty. */
// Bookkeeping counters that are NOT delivered value — the receipt line must stay a value
// receipt (and run.mjs's first-contact `next:` block keys off the receipt being empty).
const RECEIPT_SILENT = new Set(['fullMaps']);
// Counters with no receipt label that still print by name (post-edit-diff's in-process fallback).
const BOOKKEEPING = new Set(['hookInprocFallbacks']);
// SEC-02: a counter NAME read from stats.json is repository text when the file is committed, so
// the ledger keeps, and the receipt names, only the counters codeweb writes.
const knownCounter = (k) => RECEIPT_SILENT.has(k) || BOOKKEEPING.has(k) || LABELS.some(([l]) => l === k);
export function monthLine(counters) {
  if (!counters) return null;
  const parts = LABELS.filter(([k]) => counters[k] > 0).map(([k, f]) => f(counters[k]));
  for (const k of BOOKKEEPING) if (counters[k] > 0) parts.push(`${counters[k]} ${k}`);
  return parts.length ? parts.join(' · ') : null;
}

/** #10: sum every month — the receipt should never zero out on the 1st of a month. */
export function lifetimeTotals(s) {
  const out = {};
  for (const m of Object.keys(s?.months || {})) {
    for (const [k, v] of Object.entries(s.months[m])) out[k] = (out[k] || 0) + v;
  }
  return out;
}

/**
 * Attach activity to a brief object (mutates + returns it). #10: carries BOTH the lifetime
 * totals (never empty once codeweb has done anything here) and the current month's bucket —
 * a returning user's receipt no longer resets to silence every calendar month.
 */
export function attachActivity(brief, graphPath) {
  const s = readStats(graphPath);
  if (!s) return brief;
  const life = lifetimeTotals(s);
  if (!monthLine(life)) return brief;
  const m = monthNow();
  brief.activity = { since: s.since || null, lifetime: life, month: m, counters: s.months?.[m] || {} };
  return brief;
}
