// 0.18.43 durable auto-reconnect guard; 0.18.45 (workstream H): automatic reconnect is always on.
// The connector is the authority for unattended saved-session routing.
//
// A "routing attempt" is any run of saved-session routing (Enterprise / DIVI / Next on the hash-matched prefilled ID,
// autoSignIn, bootstrapTaskSession, or a session-restore probe that may route). Reusing an already authenticated page
// without routing is not an attempt, and finishVerification only observes.
//
// Before an unattended attempt: refuse inside the retry wait (AUTO_RECONNECT_COOLDOWN, with next_allowed_at), over the
// soft daily budget (AUTO_RECONNECT_BUDGET, next_allowed_at), or while a verification prompt may be waiting
// (AUTO_RECONNECT_VERIFICATION_PENDING: another attempt could send another prompt); otherwise durably reserve
// (in_flight, count, last attempt) before routing. If the reservation cannot be persisted nothing routes
// (AUTO_RECONNECT_STATE_UNWRITABLE).
//
// 0.18.45: there is no stop that only a person can clear. A failed or uncertain attempt is recorded as one failure of a
// streak and schedules the next attempt with backoff (auto_reconnect_backoff_minutes, default 5, 10, 20, then 30
// repeating), indefinitely, across midnight and restarts. Within one attempt failure still dominates: the first negative
// or uncertain result is sticky, revokes the attempt's further actions and every other open route at once, and a later
// authenticated-looking page cannot turn that attempt into success. Any verified clean authenticated Home (an attempt, a
// person signing in by hand, an attended Connect) ends the streak.
// States only a person can finish: a verification (MFA) prompt is watch-only (another attempt could send another prompt);
// a password, account-picker or Netsmart ID prompt retries at most once per auto_reconnect_person_retry_minutes (60).
// Automation never types a credential or answers a prompt in any state.
// Dec 3 2026 (DEFECT-RECONNECT-01): such a wait ends only on a verified Home (by anyone, including an attended Connect),
// a successful attempt, or the outcome of an attempt or route that started after the wait began (only the hourly person
// retry or an explicit Connect can start one). A failure that is not such an outcome (a route or attempt revoked by the
// person failure, a late result of an older attempt, a wall clock moving back, a restart finding something in flight)
// never ends or weakens it; a person code from it can still set or strengthen it.
//
// Propagation routes (task tabs, workers, search reloads, background handoff) are not budgeted, but they take a durable
// in-flight reservation immediately before their first Enterprise/DIVI/Next action, are refused inside a failure wait,
// and re-check revocation before every action. Once an action has been issued, anything except verified success is a
// failure. A route that issues no action is not an attempt.
// 0.18.49: propagation failures in one burst (each within 60 s of the previous failure) raise the backoff step to at most
// 1; a propagation failure after that escalates like any other. A Netsmart ID prompt seen by propagation (which has no ID hash) is session_expired, retryable: the main window signs in.
//
// State and journal carry codes, booleans, counts and ISO times: no PHI, URLs or message text.
import { AsyncLocalStorage } from 'node:async_hooks';
import * as nodeFs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { ReportError } from './report.mjs';
import { SIGNIN_INERT, quickAttemptWait } from './signin-inert.mjs';

export const CODES = Object.freeze({
  // Structural refusals only (no guard installed, or an attended request's single pass already used). Never a failure state.
  STOPPED: 'AUTO_RECONNECT_STOPPED',
  BUDGET: 'AUTO_RECONNECT_BUDGET',
  COOLDOWN: 'AUTO_RECONNECT_COOLDOWN',
  UNWRITABLE: 'AUTO_RECONNECT_STATE_UNWRITABLE',
  VERIFICATION: 'AUTO_RECONNECT_VERIFICATION_PENDING',
});
export const REFUSAL_CODES = new Set(Object.values(CODES));
// Every routing failure reason bootstrapTaskSession (auth.mjs) can return, mapped to a failure code.
export const REASON_STOP_CODES = Object.freeze({
  mfa_required: 'mfa_required',
  identity_unresolved: 'identity_unresolved',
  credentials_required: 'credentials_required',
  identifier_required: 'identifier_required',
  identifier_changed: 'identifier_required',
  account_prompt: 'account_prompt',
  timeout: 'timeout',
  popup_limit: 'popup_limit',
  bootstrap_unavailable: 'exception',
  task_closed: 'not_ready',
  ownership_changed: 'not_ready',
  not_ready: 'not_ready',
  surface_changed: 'not_ready',
  latched: 'not_ready',
  backoff: 'not_ready',
  authority_ended: 'not_ready',
  failure_recorded: 'not_ready',
  state_unwritable: 'not_ready',
  exception: 'exception',
});
// session_expired (0.18.49): a propagation route (task tab or worker context) reached the Netsmart ID prompt. It is given
// no ID hash, so the prompt there only means the shared session expired and the main window must sign in again (the main
// window can continue the ID step by itself). An ordinary retryable failure, never a person-needed wait.
export const STOP_CODES = new Set(['mfa_required', 'identity_unresolved', 'credentials_required', 'identifier_required', 'account_prompt', 'timeout', 'popup_limit', 'exception', 'not_ready', 'unknown', 'interrupted', 'state_invalid', 'clock_invalid', 'session_expired']);
export const FAILURE_CODES = STOP_CODES;
// Failure codes a propagation route maps to a retryable code: only the main window's sign-in (source sign_in and the
// other unattended sources) can mean "the pinned Netsmart ID does not match".
export const PROPAGATION_CODE_MAP = Object.freeze({ identifier_required: 'session_expired' });
export const PROPAGATION_SOURCE = 'propagation';
// 0.18.49 review: propagation failures this close to the previous failure of the streak are one burst (see #applyFailure).
export const PROPAGATION_BURST_MS = 60000;
// Failure codes that only a person can finish. mfa_required is watch-only; the others retry at the long interval.
export const PERSON_CODES = new Set(['mfa_required', 'identity_unresolved', 'credentials_required', 'identifier_required', 'account_prompt']);
export const WATCH_ONLY_CODES = new Set(['mfa_required', 'identity_unresolved']);
// How strong a person-needed wait is: watch-only 2, hourly retry 1, none 0. A stale failure never lowers it.
export const personWaitRank = code => !code ? 0 : WATCH_ONLY_CODES.has(code) ? 2 : PERSON_CODES.has(code) ? 1 : 0;
export const SOURCES = new Set(['sign_in', 'session_reuse', 'session_reuse_cold', 'verification', 'auto_sign_in', 'unscoped', 'propagation']);
export const FUTURE_TOLERANCE_MS = 120000;
// Dec 3 2026 (DEFECT-RECONNECT-02): beside the state file, the system uptime at the last failure, so a restarted connector
// measures the failure wait in real elapsed time like the attempt wait (last_attempt_uptime_s). A separate file, so the
// state file keeps exactly its keys and an older release still reads it; an older release ignores this file.
export const FAILURE_ANCHOR_FILE = 'auto-reconnect-anchor.json';
export const ATTENDED_MAX_MS = 600000;
export const FAILURE_ALERT_AT = 3;
const SKEW_MS = 120000;
const REFUSE_JOURNAL_MS = 60000;
// Dec 3 2026 (DEFECT-RECONNECT-04): the refusal throttle remembers each (code, source) it journaled, at most this many
// (5 refusal codes x 7 sources = 35 are possible; the least recently journaled is forgotten first).
const REFUSE_JOURNAL_KEYS = 64;

export const FAILING_STATUS_MESSAGE = 'Automatic sign-in did not finish. It retries by itself on its schedule (see auto_reconnect.next_allowed_at); queued work resumes after PCNX Home is verified. A person can click Connect PCNX at any time.';
export const PERSON_STATUS_MESSAGES = Object.freeze({
  mfa_required: 'A Microsoft verification prompt may be waiting in the PCNX window. Automatic sign-in does not start another attempt, because that could send another prompt. It keeps watching and resumes queued work by itself as soon as PCNX Home is verified: approve the prompt or sign in in the window, or click Connect PCNX.',
  identity_unresolved: 'PCNX sign-in sent the saved Netsmart ID and the sign-in window then stopped on a page the connector does not recognize, which may be a verification step. Automatic sign-in does not start another attempt, because that could send another prompt. It keeps watching and resumes queued work by itself as soon as PCNX Home is verified: finish or close the sign-in window, or click Connect PCNX.',
  credentials_required: 'PCNX sign-in is asking for a password. Automation never types one. It keeps watching, retries at most once an hour, and resumes queued work by itself as soon as PCNX Home is verified: sign in in the window, or click Connect PCNX.',
  identifier_required: 'PCNX sign-in is asking for the Netsmart ID. Automation never types one. It keeps watching, retries at most once an hour, and resumes queued work by itself as soon as PCNX Home is verified: sign in in the window, or click Connect PCNX.',
  account_prompt: 'Microsoft sign-in is asking which account to use. Automation never chooses one. It keeps watching, retries at most once an hour, and resumes queued work by itself as soon as PCNX Home is verified: sign in in the window, or click Connect PCNX.',
});
const MESSAGES = {
  [CODES.STOPPED]: 'Automatic sign-in is not available on this path. Nothing was clicked. A person can click Connect PCNX on the connector page.',
  [CODES.BUDGET]: 'Automatic sign-in is over its daily budget and slowed down. Nothing was clicked. It tries again by itself at next_allowed_at, or a person can click Connect PCNX on the connector page.',
  [CODES.COOLDOWN]: 'Automatic sign-in is waiting before its next attempt. Nothing was clicked. It tries again by itself at next_allowed_at, or a person can click Connect PCNX on the connector page.',
  [CODES.UNWRITABLE]: 'Automatic sign-in state could not be saved, so no sign-in was attempted. It tries again later, or a person can click Connect PCNX on the connector page.',
  [CODES.VERIFICATION]: PERSON_STATUS_MESSAGES.mfa_required,
};

const iso = ms => new Date(ms).toISOString();
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const isoOrNull = v => v === null || (typeof v === 'string' && ISO_RE.test(v) && Number.isFinite(Date.parse(v)));
const numOrNull = v => v === null || (typeof v === 'number' && Number.isFinite(v) && v >= 0);

const pacific = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' });
export function pacificDay(ms) {
  const p = Object.fromEntries(pacific.formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}
// The first instant of the next Pacific calendar day (DST-safe: searched, never computed from a fixed offset).
export function nextPacificMidnight(ms) {
  const day = pacificDay(ms);
  let lo = ms, hi = ms + 27 * 3600000;
  while (hi - lo > 1000) { const mid = Math.floor((lo + hi) / 2); if (pacificDay(mid) === day) lo = mid; else hi = mid; }
  const whole = Math.floor(hi / 1000) * 1000;
  return pacificDay(whole) !== day ? whole : whole + 1000;
}

const clampInt = (v, def, lo, hi) => typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.floor(v))) : def;
export const RECONNECT_DEFAULTS = Object.freeze({ max_per_day: 60, min_gap_minutes: 5, backoff_minutes: Object.freeze([5, 10, 20, 30]), person_retry_minutes: 60, over_budget_minutes: 60 });
// config.json keys (all optional; absent or invalid means the default):
// auto_reconnect_max_per_day 60..144 (60): a value below 60 (the 0.18.43/44 live 12) is raised to 60, so the budget
//   always covers ~11 routine re-sign-ins a day plus retries. Over the budget attempts slow to one per
//   auto_reconnect_over_budget_minutes 30..240 (60) until the Pacific day rolls over; they never stop.
// auto_reconnect_min_gap_minutes 5..60 (5): the floor between any two unattended attempts.
// auto_reconnect_backoff_minutes: 1..10 integers, each 1..240 (5,10,20,30): wait after the 1st, 2nd, ... failure in a
//   row; the last value repeats. A single integer is accepted as a one-step schedule.
// auto_reconnect_person_retry_minutes 30..1440 (60): retry interval while a password, account or ID prompt is shown.
export function reconnectConfig(cfg = {}) {
  const raw = cfg?.auto_reconnect_backoff_minutes, list = typeof raw === 'number' ? [raw] : raw;
  const backoff = Array.isArray(list) && list.length >= 1 && list.length <= 10 && list.every(v => Number.isInteger(v) && v >= 1 && v <= 240) ? [...list] : [...RECONNECT_DEFAULTS.backoff_minutes];
  return {
    max_per_day: clampInt(cfg?.auto_reconnect_max_per_day, RECONNECT_DEFAULTS.max_per_day, RECONNECT_DEFAULTS.max_per_day, 144),
    min_gap_minutes: clampInt(cfg?.auto_reconnect_min_gap_minutes, RECONNECT_DEFAULTS.min_gap_minutes, 5, 60),
    backoff_minutes: backoff,
    person_retry_minutes: clampInt(cfg?.auto_reconnect_person_retry_minutes, RECONNECT_DEFAULTS.person_retry_minutes, 30, 1440),
    over_budget_minutes: clampInt(cfg?.auto_reconnect_over_budget_minutes, RECONNECT_DEFAULTS.over_budget_minutes, 30, 240),
  };
}

const KEYS = ['version', 'in_flight', 'in_flight_since', 'in_flight_source', 'day', 'attempts_day', 'last_attempt_at', 'last_attempt_uptime_s', 'last_outcome', 'last_verified_auth_at',
  'failure_generation', 'consecutive_failures', 'backoff_step', 'failing_since', 'last_failure_at', 'last_failure_code', 'person_needed', 'person_needed_since', 'alerted_failing', 'alerted_person', 'last_reset_by', 'updated_at'];
// 0.18.43/44 state file (version 1). Still readable: it migrates to version 2 and never brings a stop back.
const V1_KEYS = ['version', 'stopped', 'stopped_since', 'stop_code', 'stop_generation', 'in_flight', 'in_flight_since', 'in_flight_source', 'day', 'attempts_day', 'last_attempt_at', 'last_attempt_uptime_s', 'last_outcome', 'last_verified_auth_at', 'cleared_at', 'cleared_by', 'updated_at'];
export function freshState(now) {
  return { version: 2, in_flight: false, in_flight_since: null, in_flight_source: null, day: null, attempts_day: 0, last_attempt_at: null, last_attempt_uptime_s: null, last_outcome: null, last_verified_auth_at: null,
    failure_generation: 0, consecutive_failures: 0, backoff_step: 0, failing_since: null, last_failure_at: null, last_failure_code: null, person_needed: null, person_needed_since: null, alerted_failing: false, alerted_person: false, last_reset_by: null, updated_at: iso(now) };
}
const commonValid = s => {
  if (typeof s.in_flight !== 'boolean') return false;
  for (const k of ['in_flight_since', 'last_attempt_at', 'last_verified_auth_at']) if (!isoOrNull(s[k])) return false;
  if (s.updated_at === null || !isoOrNull(s.updated_at)) return false;
  if (!numOrNull(s.last_attempt_uptime_s)) return false;
  if (!Number.isSafeInteger(s.attempts_day) || s.attempts_day < 0 || s.attempts_day > 100000) return false;
  if (s.day === null ? s.attempts_day !== 0 : !(typeof s.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s.day))) return false;
  if (s.in_flight ? !(s.in_flight_since && SOURCES.has(s.in_flight_source)) : (s.in_flight_since !== null || s.in_flight_source !== null)) return false;
  if (![null, 'ok', 'failed'].includes(s.last_outcome)) return false;
  if ((s.last_attempt_at === null) !== (s.last_attempt_uptime_s === null)) return false;
  return true;
};
const exactKeys = (s, keys, extra = []) => keys.every(k => Object.hasOwn(s, k)) && Object.keys(s).every(k => keys.includes(k) || extra.includes(k));
export function validStateV1(s) {
  if (!s || typeof s !== 'object' || Array.isArray(s) || s.version !== 1 || !exactKeys(s, V1_KEYS, ['stop_id', 'attended_recovery']) || !commonValid(s)) return false;
  if (typeof s.stopped !== 'boolean' || !isoOrNull(s.stopped_since) || !isoOrNull(s.cleared_at)) return false;
  if (s.stopped ? !(s.stopped_since && STOP_CODES.has(s.stop_code)) : (s.stopped_since !== null || s.stop_code !== null)) return false;
  return Number.isSafeInteger(s.stop_generation) && s.stop_generation >= 0;
}
// Strict: exactly the known keys with valid types and consistent pairs. Anything else is state_invalid (one failure, not a stop).
export function validState(s) {
  if (!s || typeof s !== 'object' || Array.isArray(s) || s.version !== 2 || !exactKeys(s, KEYS) || !commonValid(s)) return false;
  for (const k of ['failing_since', 'last_failure_at', 'person_needed_since']) if (!isoOrNull(s[k])) return false;
  if (!Number.isSafeInteger(s.failure_generation) || s.failure_generation < 0) return false;
  if (!Number.isSafeInteger(s.consecutive_failures) || s.consecutive_failures < 0 || s.consecutive_failures > 1000000) return false;
  if (!Number.isSafeInteger(s.backoff_step) || s.backoff_step < 0 || s.backoff_step > s.consecutive_failures) return false;
  if (s.consecutive_failures === 0 ? (s.failing_since !== null || s.person_needed !== null) : !(s.failing_since && s.last_failure_at && FAILURE_CODES.has(s.last_failure_code))) return false;
  if (s.last_failure_code !== null && !FAILURE_CODES.has(s.last_failure_code)) return false;
  if (s.person_needed === null ? s.person_needed_since !== null : !(PERSON_CODES.has(s.person_needed) && s.person_needed_since)) return false;
  if (typeof s.alerted_failing !== 'boolean' || typeof s.alerted_person !== 'boolean') return false;
  return [null, 'success', 'verified_home', 'attended'].includes(s.last_reset_by);
}
// Version 1 to version 2. A 0.18.43/44 stop becomes one ordinary failure (never a person-needed wait), so the first
// attempt after an upgrade waits at most the first backoff step from that file's last attempt.
export function migrateV1(s, now) {
  const next = { ...freshState(now), day: s.day, attempts_day: s.attempts_day, last_attempt_at: s.last_attempt_at, last_attempt_uptime_s: s.last_attempt_uptime_s, last_outcome: s.last_outcome, last_verified_auth_at: s.last_verified_auth_at,
    in_flight: s.in_flight, in_flight_since: s.in_flight_since, in_flight_source: s.in_flight_source, failure_generation: s.stop_generation };
  if (s.stopped) Object.assign(next, { consecutive_failures: 1, backoff_step: 1, failing_since: s.stopped_since, last_failure_at: s.stopped_since, last_failure_code: s.stop_code });
  return next;
}

export function refusalError(r, now = Date.now()) {
  const e = new ReportError(r.code, MESSAGES[r.code] ?? MESSAGES[CODES.COOLDOWN], 409);
  e.auto_reconnect_refusal = true;
  if (r.reason) e.auto_reconnect_reason = r.reason;
  if (r.next_allowed_at) {
    e.next_allowed_at = r.next_allowed_at;
    const s = Math.ceil((Date.parse(r.next_allowed_at) - now) / 1000);
    if (Number.isSafeInteger(s) && s > 0) e.retry_after_seconds = s;
  }
  return e;
}
export const isRefusal = e => !!e?.auto_reconnect_refusal && REFUSAL_CODES.has(e?.code);

async function writeAtomic(fs, file, text) {
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  let h;
  try { h = await fs.open(tmp, 'wx', 0o600); await h.writeFile(text, 'utf8'); await h.sync(); }
  catch (e) { await h?.close().catch(() => {}); h = null; await fs.unlink(tmp).catch(() => {}); throw e; }
  finally { await h?.close().catch(() => {}); }
  let last;
  for (let i = 0; i < 4; i++) {
    try { await fs.rename(tmp, file); return; }
    catch (e) { last = e; if (!['EPERM', 'EBUSY', 'EACCES'].includes(e?.code)) break; await new Promise(r => setTimeout(r, 25 * (i + 1))); }
  }
  await fs.unlink(tmp).catch(() => {});
  throw last;
}

// An explicit unattended Connect request (MCP pcnx_connect, /api/session/open without attended): it is not refused
// because of an earlier failure. It skips the failure backoff, the person-prompt interval and the daily budget, but keeps
// the minimum gap between attempts and never starts an attempt while a verification prompt may be waiting.
const explicitRequests = new AsyncLocalStorage();
export const explicitRequest = fn => explicitRequests.run(true, fn);
const isExplicit = () => explicitRequests.getStore() === true;

export class AutoReconnect {
  constructor({ dir, config = {}, simulator = false, clock = () => Date.now(), uptime = () => os.uptime(), monotonic = () => performance.now(), fs = nodeFs, alert = () => {} } = {}) {
    if (typeof dir !== 'string' || !dir) throw new Error('AutoReconnect requires a private directory.');
    Object.assign(this, { dir, clock, uptime, monotonic, fs, alert });
    this.file = path.join(dir, 'auto-reconnect.json');
    this.journalFile = path.join(dir, 'auto-reconnect.jsonl');
    // DEFECT-RECONNECT-01: the failure generation at which the current person-needed wait began (null: it was loaded).
    this.personGeneration = null;
    // DEFECT-RECONNECT-02: the failure anchor (see FAILURE_ANCHOR_FILE). Best effort: missing, stale, unreadable or from
    // an earlier boot (uptime below it) means the wall clock alone, as before.
    this.anchorFile = path.join(dir, FAILURE_ANCHOR_FILE);
    this.failureAnchor = null; this.anchorWritten = null; this.loadedFailureUptime = null;
    this.config = reconnectConfig(config);
    // Synthetic sign-in has no external prompts to rate-limit between attempts.
    if (simulator === true) this.config.min_gap_minutes = 0;
    this.state = null; this.loaded = false;
    this.inFlight = 0; this.attemptSeq = 0;
    this.routesOpen = 0; this.lastAttemptMono = null; this.authorities = new WeakSet(); this.revokers = new Set();
    this.writes = Promise.resolve(); this.refusalsJournaled = new Map(); this.skewJournaled = false; this.pendingAnnounce = null; this.lastFailureMono = null;
    // Dec 8 2026 (signin_inert_recovery): in memory only (a restart forgets it, so the schedule is then today's).
    // failedAt: reservation or route -> the failure generation its own failure produced. inertEpisode: null, or
    // {generation, failures, quick} for the failure a main-window pass recorded on an inert sign-in page.
    this.failedAt = new WeakMap(); this.inertEpisode = null;
  }
  // Dec 8 2026 (signin_inert_recovery). auth.mjs (signInRouted) calls this when an unattended attempt's main-window pass
  // left an inert sign-in page (signin-inert.mjs inertVerdict). It makes ONE quick attempt available: the next automatic
  // attempt may start INERT_QUICK_RETRY_MS (30 s) after the failure instead of after the normal gap and backoff. Only for
  // the failure this very reservation produced, while it is still the latest failure of the streak and no person-needed
  // wait holds. Once per inert episode: an episode ends on a success, on a failure that is not inert, or after its one quick
  // attempt; an inert failure right after another inert failure of the same streak (generation and streak count both one
  // apart) gets no quick attempt, so a page that stays inert falls back to today's schedule unchanged.
  // Why a quick second click on Enterprise is acceptable: the quick attempt routes the freshly reloaded page from the start,
  // so it clicks Enterprise again (one more identity-provider round trip). The inert rule requires that the failed pass
  // ended with no own popup open and no challenge (verification, credentials, identifier, account prompt) seen, and at
  // least 15 s after its last action: the provider had already finished, so no prompt can be pending that a second
  // Enterprise click would repeat.
  noteInertFailure(token) {
    const s = this.state;
    if (SIGNIN_INERT.enabled !== true || !s || !token || typeof token !== 'object' || token.failed !== true) return false;
    const g = this.failedAt.get(token);
    if (g !== s.failure_generation || !s.consecutive_failures || s.person_needed !== null) return false;
    const prev = this.inertEpisode, inRow = !!prev && prev.generation === g - 1 && prev.failures === s.consecutive_failures - 1;
    this.inertEpisode = { generation: g, failures: s.consecutive_failures, quick: !inRow };
    return !inRow;
  }
  // The quick attempt's facts for quickAttemptWait, or null when none is available (switch off, no inert episode, its one
  // quick attempt used, or any failure, success or person-needed wait since).
  #inertQuick(now) {
    const e = this.inertEpisode, s = this.state;
    if (SIGNIN_INERT.enabled !== true || !e || e.quick !== true || !s || e.generation !== s.failure_generation || e.failures !== s.consecutive_failures || !s.consecutive_failures || s.person_needed !== null || !s.last_failure_at) return null;
    let since = Math.max(0, now - Date.parse(s.last_failure_at));
    if (this.lastFailureMono !== null && this.lastFailureMono !== undefined) since = Math.min(since, Math.max(0, this.monotonic() - this.lastFailureMono));
    return Number.isFinite(since) ? { since_failure_ms: Math.floor(since) } : null;
  }
  static async open(options) { const a = new AutoReconnect(options); await a.load(); return a; }
  get gapMs() { return this.config.min_gap_minutes * 60000; }
  // 0.18.45: never stopped. Kept as a property so older readers (status, health, merges) see false.
  get stopped() { return false; }
  get failures() { return this.state?.consecutive_failures ?? 0; }
  get personNeeded() { return this.state?.person_needed ?? null; }
  backoffMs(n) { const b = this.config.backoff_minutes; return n > 0 ? b[Math.min(n, b.length) - 1] * 60000 : 0; }

  async journal(entry) {
    try { await this.fs.appendFile(this.journalFile, JSON.stringify({ at: iso(this.clock()), ...entry }) + '\n', { mode: 0o600 }); } catch { /* best effort, never fatal */ }
  }
  #alert(payload) { try { this.alert({ ...payload, report: null }); } catch { /* alert delivery never throws */ } }
  #persist() {
    const run = async () => { this.state.updated_at = iso(this.clock()); await writeAtomic(this.fs, this.file, JSON.stringify(this.state, null, 2) + '\n'); await this.#writeAnchor(); };
    const p = this.writes.then(run, run);
    this.writes = p.catch(() => {});
    return p;
  }
  // After a state write: the anchor of the failure that state records, once. Never throws, never journals.
  async #writeAnchor() {
    const a = this.failureAnchor, s = this.state;
    if (!a || a === this.anchorWritten || !s.consecutive_failures || s.last_failure_at !== a.last_failure_at || s.failure_generation !== a.failure_generation) return;
    try { await this.fs.writeFile(this.anchorFile, JSON.stringify(a) + '\n', { mode: 0o600 }); this.anchorWritten = a; } catch { /* best effort */ }
  }
  // At load: adopt the anchor only when it belongs to the loaded state's last failure.
  async #readAnchor() {
    const s = this.state;
    if (!s?.consecutive_failures) return;
    try {
      const a = JSON.parse(await this.fs.readFile(this.anchorFile, 'utf8'));
      if (a && a.version === 1 && a.last_failure_at === s.last_failure_at && a.failure_generation === s.failure_generation && typeof a.uptime_s === 'number' && Number.isFinite(a.uptime_s) && a.uptime_s >= 0) this.loadedFailureUptime = a.uptime_s;
    } catch { /* missing or unreadable: the wall clock alone */ }
  }
  // Records one failure in memory: a new failure generation (revoking every open route and scope action), the streak
  // count, the code and, for a person-only prompt, the person-needed wait. Synchronous, so a dispatched action that has
  // not reached the page yet is cancelled from here.
  // 0.18.49: a propagation failure (source 'propagation') in the same burst as the previous failure does not escalate the
  // backoff: it raises backoff_step to at most 1 (several workers failing in the same second must not jump the wait to 30
  // minutes before the main window has tried once). A propagation failure in a later event escalates normally. It still counts in the streak, the generation, revocation and alerts. A Netsmart ID
  // prompt seen by propagation is session_expired: retryable, never a person-needed wait, and it neither sets nor clears
  // a person-needed wait an earlier main-window failure recorded.
  // Dec 3 2026 (DEFECT-RECONNECT-01): token is the reservation or route whose outcome this is (null: none, such as a
  // clock correction, a restart finding something in flight, latch()). While a person-needed wait holds, a failure is
  // stale unless its token was taken at or after the generation at which the wait began. A stale failure counts in the
  // streak, the generation, revocation and alerts like any other, but keeps the wait (code, since, alert flag) unless it
  // carries a stronger person code (watch-only over hourly), which replaces it as before.
  #startedAfterPersonWait(token) {
    return !!token && typeof token === 'object' && Number.isSafeInteger(token.generation) && (this.personGeneration === null || token.generation >= this.personGeneration);
  }
  #applyFailure(code, source = null, token = null) {
    code = FAILURE_CODES.has(code) ? code : 'unknown';
    const propagation = source === PROPAGATION_SOURCE, mapped = propagation && Object.hasOwn(PROPAGATION_CODE_MAP, code);
    if (mapped) code = PROPAGATION_CODE_MAP[code];
    const now = iso(this.clock()), s = this.state, person = PERSON_CODES.has(code) ? code : null;
    // 0.18.49 review: the propagation exemption covers one burst only. A propagation failure keeps the step (at least 1)
    // when the previous failure of this streak was at most PROPAGATION_BURST_MS ago (several workers failing together);
    // a later one escalates like any other failure, so a main page that still looks signed in while every worker hits
    // the ID prompt does not retry at the first backoff forever. Monotonic when known, else the persisted wall time.
    const since = s.consecutive_failures > 0 ? (this.lastFailureMono !== null && this.lastFailureMono !== undefined ? this.monotonic() - this.lastFailureMono : this.clock() - Date.parse(s.last_failure_at)) : NaN;
    const burst = propagation && Number.isFinite(since) && since >= 0 && since <= PROPAGATION_BURST_MS;
    const step = Math.min(s.consecutive_failures + 1, burst ? Math.max(s.backoff_step, 1) : s.backoff_step + 1);
    const waiting = s.person_needed !== null && s.consecutive_failures > 0;
    const keep = (mapped && waiting) || (waiting && !this.#startedAfterPersonWait(token) && personWaitRank(person) < personWaitRank(s.person_needed));
    this.state = { ...s, failure_generation: s.failure_generation + 1, consecutive_failures: s.consecutive_failures + 1, backoff_step: step, failing_since: s.failing_since ?? now, last_failure_at: now, last_failure_code: code,
      ...(keep ? {} : { person_needed: person, person_needed_since: person ? (s.person_needed === person && s.person_needed_since ? s.person_needed_since : now) : null, alerted_person: person ? s.alerted_person && s.person_needed === person : s.alerted_person }) };
    if (!keep && person) this.personGeneration = this.state.failure_generation;
    this.lastFailureMono = this.monotonic();
    if (token && typeof token === 'object') this.failedAt.set(token, this.state.failure_generation);
    this.failureAnchor = { version: 1, last_failure_at: now, failure_generation: this.state.failure_generation, uptime_s: this.uptime() };
    for (const fn of this.revokers) { try { fn(); } catch { /* one page's revocation never blocks the others */ } }
    return code;
  }
  // One alert line at the third failure in a row, and one when a person-only prompt is first seen. Never repeated for
  // the same streak (the flags are durable, so a restart does not repeat them either).
  #alertsFor() {
    const s = this.state, out = [];
    if (s.person_needed && !s.alerted_person) { out.push({ event: 'auto_reconnect_needs_person', kind: 'sign_in_needs_person', code: s.person_needed, since: s.person_needed_since }); this.state = { ...this.state, alerted_person: true }; }
    if (s.consecutive_failures >= FAILURE_ALERT_AT && !s.alerted_failing) { out.push({ event: 'auto_reconnect_failing', kind: 'sign_in_retrying', code: s.last_failure_code, since: s.failing_since }); this.state = { ...this.state, alerted_failing: true }; }
    return out;
  }
  async #announceFailure(source, op = 'failure') {
    const alerts = this.#alertsFor();
    let persisted = true;
    try { await this.#persist(); } catch { persisted = false; await this.journal({ event: 'persist_failed', op }); }
    await this.journal({ event: 'failure', code: this.state.last_failure_code, source, consecutive_failures: this.state.consecutive_failures, person_needed: this.state.person_needed, next_allowed_at: this.check(source, { explicit: false })?.next_allowed_at ?? null, persisted });
    for (const a of alerts) this.#alert(a);
  }
  // A scope's first failure, in the same turn: the revocation is synchronous and the durable record follows. The
  // token (reservation or route) makes each attempt count once however many gates inside it report the failure.
  failRouting(code, source, token = null) {
    if (token) { if (token.failed) return; token.failed = true; }
    this.#applyFailure(code, source, token);
    const p = this.#announceFailure(source).catch(() => {});
    this.pendingAnnounce = p;
    p.then(() => { if (this.pendingAnnounce === p) this.pendingAnnounce = null; });
  }
  onRevoke(fn) { this.revokers.add(fn); return () => this.revokers.delete(fn); }

  // A verified clean authenticated Home ends the streak, whoever produced it. Not while anything is routing: a route
  // still in flight settles itself. Returns true when a streak was ended.
  async noteVerifiedHome(by = 'verified_home') {
    if (!this.state || this.inFlight || this.routesOpen || this.state.in_flight) return false;
    const s = this.state, had = s.consecutive_failures > 0 || s.person_needed !== null;
    const now = iso(this.clock());
    // Persist at most once a minute when nothing changed (pollers call this every few seconds).
    if (!had && s.last_verified_auth_at && this.clock() - Date.parse(s.last_verified_auth_at) < 60000) return false;
    const alerted = s.alerted_failing || s.alerted_person;
    this.state = { ...s, consecutive_failures: 0, backoff_step: 0, failing_since: null, person_needed: null, person_needed_since: null, alerted_failing: false, alerted_person: false, last_verified_auth_at: now, ...(had ? { last_reset_by: by } : {}) };
    try { await this.#persist(); } catch { await this.journal({ event: 'persist_failed', op: 'reset' }); }
    if (had) {
      await this.journal({ event: 'reset', by, after_failures: s.consecutive_failures, last_failure_code: s.last_failure_code });
      if (alerted) this.#alert({ event: 'auto_reconnect_recovered', kind: 'reconnected', code: s.last_failure_code, since: s.failing_since });
    }
    return had;
  }

  async load() {
    const now = this.clock();
    await this.fs.mkdir(this.dir, { recursive: true }).catch(() => {});
    let raw, missing = false;
    try { raw = await this.fs.readFile(this.file, 'utf8'); }
    catch (e) { if (e?.code === 'ENOENT') missing = true; }
    if (missing) { this.state = freshState(now); this.loaded = true; await this.journal({ event: 'load', result: 'fresh' }); return; }
    let parsed = null;
    if (typeof raw === 'string') { try { parsed = JSON.parse(raw); } catch { parsed = null; } }
    let migrated = false;
    if (validStateV1(parsed)) { parsed = migrateV1(parsed, now); migrated = true; }
    if (!validState(parsed)) {
      if (typeof raw === 'string') await this.fs.writeFile(`${this.file}.invalid-${now}`, raw, { flag: 'wx', mode: 0o600 }).catch(() => {});
      // Anchor the wait at now: an unreadable file is one failure, retried on the normal schedule.
      this.state = { ...freshState(now), last_attempt_at: iso(now), last_attempt_uptime_s: this.uptime() };
      return this.#failOnLoad('state_invalid');
    }
    this.state = parsed;
    await this.#readAnchor();
    if (parsed.in_flight) {
      this.state = { ...parsed, in_flight: false, in_flight_since: null, in_flight_source: null, last_outcome: 'failed' };
      return this.#failOnLoad('interrupted');
    }
    const future = ['last_attempt_at', 'last_failure_at', 'last_verified_auth_at', 'failing_since', 'person_needed_since'].some(k => parsed[k] && Date.parse(parsed[k]) > now + FUTURE_TOLERANCE_MS);
    if (future) { this.#reanchor(now); return this.#failOnLoad('clock_invalid'); }
    this.loaded = true;
    if (migrated) { try { await this.#persist(); } catch { await this.journal({ event: 'persist_failed', op: 'load' }); } }
    await this.journal({ event: 'load', result: migrated ? 'migrated' : parsed.consecutive_failures ? 'retrying' : 'ok', ...(parsed.consecutive_failures ? { consecutive_failures: parsed.consecutive_failures, code: parsed.last_failure_code } : {}) });
  }
  // A wall clock that moved backwards: every stored time is re-anchored at now, so waits are measured from now.
  #reanchor(now) {
    const s = this.state, at = iso(now), fix = k => s[k] && Date.parse(s[k]) > now + FUTURE_TOLERANCE_MS ? at : s[k];
    this.state = { ...s, last_attempt_at: at, last_attempt_uptime_s: this.uptime(), last_failure_at: fix('last_failure_at'), last_verified_auth_at: fix('last_verified_auth_at'), failing_since: fix('failing_since'), person_needed_since: fix('person_needed_since') };
    this.lastAttemptMono = this.monotonic();
  }
  async #failOnLoad(code) {
    this.loaded = true;
    this.#applyFailure(code);
    await this.journal({ event: 'load', result: 'failure', code });
    await this.#announceFailure('load', 'load');
  }

  #effective(now) {
    const s = this.state;
    if (!s?.last_attempt_at) return { now, elapsed: Infinity };
    const last = Date.parse(s.last_attempt_at), wall = now - last;
    let mono = Infinity;
    if (s.last_attempt_uptime_s !== null) { const u = this.uptime(); mono = (u >= s.last_attempt_uptime_s ? u - s.last_attempt_uptime_s : u) * 1000; }
    if (this.lastAttemptMono !== null) mono = Math.min(mono, this.monotonic() - this.lastAttemptMono);
    if (Number.isFinite(mono) && Math.abs(wall - mono) > SKEW_MS && !this.skewJournaled) { this.skewJournaled = true; this.journal({ event: 'clock_skew' }); }
    const elapsed = Math.min(wall, mono);
    return { now: Number.isFinite(mono) ? Math.min(now, last + mono) : now, elapsed };
  }
  #attemptsToday(effNow) {
    const s = this.state;
    if (!s?.day) return 0;
    return pacificDay(effNow) > s.day ? 0 : s.attempts_day;
  }
  // A last attempt more than two minutes in the future means the wall clock moved back: re-anchor and count one failure.
  #checkClock(source) {
    const s = this.state;
    if (!s || !s.last_attempt_at || this.inFlight || s.in_flight) return;
    if (Date.parse(s.last_attempt_at) > this.clock() + FUTURE_TOLERANCE_MS) { this.#reanchor(this.clock()); this.failRouting('clock_invalid', source); }
  }
  // The wait a failure streak imposes on unattended routing, in ms after the last attempt; Infinity is watch-only.
  #failureWait() {
    const s = this.state;
    if (!s?.consecutive_failures) return 0;
    if (s.person_needed && WATCH_ONLY_CODES.has(s.person_needed)) return Infinity;
    if (s.person_needed) return this.config.person_retry_minutes * 60000;
    return s.backoff_step ? this.backoffMs(s.backoff_step) : 0;
  }
  // Synchronous verdict for an unattended attempt: null (allowed) or {code, reason, next_allowed_at?}. Never records anything.
  // explicit: an explicit Connect request (see explicitRequest); defaults to the current async context.
  check(source = 'unscoped', { explicit = isExplicit() } = {}) {
    const now = this.clock();
    if (!this.loaded || !this.state) return { code: CODES.COOLDOWN, reason: 'not_loaded', next_allowed_at: iso(now + 60000) };
    this.#checkClock(source);
    const s = this.state, eff = this.#effective(now);
    const since = Math.max(0, eff.elapsed); // since the last attempt (Infinity when there was none)
    if (this.inFlight > 0 || s.in_flight) return { code: CODES.COOLDOWN, reason: 'in_flight', next_allowed_at: iso(now + Math.max(1000, this.gapMs - since)) };
    if (s.person_needed && WATCH_ONLY_CODES.has(s.person_needed)) return { code: CODES.VERIFICATION, reason: 'verification_required' };
    // The longest remaining wait wins; on a tie the later (more specific) reason is reported.
    let best = null;
    const consider = (remaining, code, reason) => { if (remaining > 0 && (!best || remaining >= best.remaining)) best = { remaining, code, reason }; };
    consider(this.gapMs - since, CODES.COOLDOWN, 'gap');
    let budget = null;
    if (!explicit) {
      const f = this.#failureRemaining(now, since);
      if (f) consider(f.remaining, CODES.COOLDOWN, f.reason);
      if (this.#attemptsToday(eff.now) >= this.config.max_per_day) {
        // Over the budget: slowed, never stopped. Allowed again at the slow interval or the Pacific rollover, whichever is first.
        const remaining = Math.min(this.config.over_budget_minutes * 60000 - since, nextPacificMidnight(eff.now) - eff.now);
        if (remaining > 0) budget = { remaining, code: CODES.BUDGET, reason: 'budget' };
      }
    }
    // Dec 8 2026 (signin_inert_recovery): the budget is considered last, as before (it wins a tie). With no quick attempt
    // available (every non-inert input, or the switch off) quickAttemptWait is exactly that rule; with one, the gap and
    // backoff wait is cut to 30 s after the inert failure (never lengthened). The in-flight and verification refusals
    // above, and the budget, still apply.
    best = quickAttemptWait(best, budget, this.#inertQuick(now));
    return best ?{ code: best.code, reason: best.reason, next_allowed_at: iso(now + Math.max(1000, best.remaining)) } : null;
  }
  // The failure streak's remaining wait, measured from the later of the last attempt and the last failure (a
  // propagation failure has no attempt of its own). Null when nothing is left to wait.
  #failureRemaining(now, sinceAttempt) {
    const s = this.state, f = this.#failureWait();
    if (!(f > 0) || !Number.isFinite(f)) return null;
    let sinceFailure = Infinity;
    if (s.last_failure_at) {
      sinceFailure = Math.max(0, now - Date.parse(s.last_failure_at));
      if (this.lastFailureMono !== null && this.lastFailureMono !== undefined) sinceFailure = Math.min(sinceFailure, Math.max(0, this.monotonic() - this.lastFailureMono));
      // DEFECT-RECONNECT-02: after a restart in the same boot, the uptime since the anchored failure (never longer than
      // the wall clock says, so a backward wall step behaves as before; the wait stays at most the configured one).
      else if (this.loadedFailureUptime !== null) { const u = this.uptime(); if (u >= this.loadedFailureUptime) sinceFailure = Math.min(sinceFailure, (u - this.loadedFailureUptime) * 1000); }
    }
    const remaining = f - Math.min(sinceAttempt, sinceFailure);
    return remaining > 0 ? { remaining, reason: s.person_needed ? 'person_needed' : 'backoff' } : null;
  }
  // Propagation (a new tab of a verified session) does not act while a failure streak is waiting: the session has not
  // been verified since. Null, or the refusal.
  propagationBlocked() {
    const s = this.state, now = this.clock();
    if (!this.loaded || !s) return { code: CODES.COOLDOWN, reason: 'not_loaded' };
    if (!s.consecutive_failures) return null;
    if (s.person_needed && WATCH_ONLY_CODES.has(s.person_needed)) return { code: CODES.VERIFICATION, reason: 'verification_required' };
    const f = this.#failureRemaining(now, Math.max(0, this.#effective(now).elapsed));
    return f ? { code: CODES.COOLDOWN, reason: f.reason, next_allowed_at: iso(now + Math.max(1000, f.remaining)) } : null;
  }
  // One journal line per (code, source) per minute. Until Dec 3 2026 only the last (code, source) was remembered, so two
  // callers alternating each wrote a line every time (DEFECT-RECONNECT-04). For one (code, source) the lines are as before.
  async noteRefusal(code, source) {
    const now = this.clock(), key = `${typeof code}:${code}\u0000${typeof source}:${source}`, at = this.refusalsJournaled.get(key);
    if (at !== undefined && now - at < REFUSE_JOURNAL_MS) return;
    this.refusalsJournaled.delete(key);
    if (this.refusalsJournaled.size >= REFUSE_JOURNAL_KEYS) this.refusalsJournaled.delete(this.refusalsJournaled.keys().next().value);
    this.refusalsJournaled.set(key, now);
    await this.journal({ event: 'refuse', code, source });
  }
  // Reserve one unattended attempt before any routing. Throws a clean refusal; never routes on failure to persist.
  async reserve(source, { quiet = false } = {}) {
    source = SOURCES.has(source) ? source : 'unscoped';
    if (this.pendingAnnounce) await this.pendingAnnounce;
    const verdict = this.check(source);
    if (verdict) {
      if (!quiet) await this.noteRefusal(verdict.code, source);
      throw refusalError(verdict, this.clock());
    }
    // Dec 8 2026: a quick attempt available now is used by this reservation, whenever it happens (once per inert episode).
    const quick = this.#inertQuick(this.clock()) !== null;
    if (quick) this.inertEpisode = { ...this.inertEpisode, quick: false };
    const now = this.clock(), eff = this.#effective(now), today = pacificDay(eff.now), prev = this.state;
    const day = prev.day && prev.day > today ? prev.day : today;
    const attempts = (prev.day === day ? prev.attempts_day : 0) + 1;
    const saved = { day: prev.day, attempts_day: prev.attempts_day, last_attempt_at: prev.last_attempt_at, last_attempt_uptime_s: prev.last_attempt_uptime_s, mono: this.lastAttemptMono };
    this.state = { ...prev, in_flight: true, in_flight_since: iso(now), in_flight_source: source, day, attempts_day: attempts, last_attempt_at: iso(now), last_attempt_uptime_s: this.uptime() };
    this.inFlight++; this.lastAttemptMono = this.monotonic(); this.attemptSeq++;
    try { await this.#persist(); }
    catch {
      this.inFlight--;
      this.state = { ...this.state, day: saved.day, attempts_day: saved.attempts_day, last_attempt_at: saved.last_attempt_at, last_attempt_uptime_s: saved.last_attempt_uptime_s, ...(this.inFlight ? {} : { in_flight: false, in_flight_since: null, in_flight_source: null }) };
      this.lastAttemptMono = saved.mono;
      if (quick && this.inertEpisode) this.inertEpisode = { ...this.inertEpisode, quick: true }; // nothing routed: not used
      await this.journal({ event: 'persist_failed', op: 'reserve' });
      await this.noteRefusal(CODES.UNWRITABLE, source);
      throw refusalError({ code: CODES.UNWRITABLE }, this.clock());
    }
    await this.journal({ event: 'reserve', source, attempts_today: attempts, explicit: isExplicit(), consecutive_failures: this.state.consecutive_failures, ...(quick ? { inert_quick: true } : {}) });
    return { id: randomUUID(), source, settled: false, failed: false, generation: this.state.failure_generation };
  }
  // Settle before the caller releases its mutex. Never throws. A failed write keeps the in-memory verdict and leaves
  // in_flight on disk, so a restart counts the attempt as one `interrupted` failure.
  async settle(reservation, { ok, stop_code = 'unknown' } = {}) {
    if (!reservation || reservation.settled) return;
    if (this.pendingAnnounce) await this.pendingAnnounce;
    ok = ok && !reservation.failed && this.state.failure_generation === reservation.generation;
    reservation.settled = true;
    this.inFlight = Math.max(0, this.inFlight - 1);
    const now = this.clock(), busy = this.inFlight > 0;
    this.state = { ...this.state, in_flight: busy, in_flight_since: busy ? this.state.in_flight_since : null, in_flight_source: busy ? this.state.in_flight_source : null, last_outcome: ok ? 'ok' : 'failed', ...(ok ? { last_verified_auth_at: iso(now) } : {}) };
    if (ok) {
      const s = this.state, had = s.consecutive_failures > 0, alerted = s.alerted_failing || s.alerted_person;
      if (had) this.state = { ...s, consecutive_failures: 0, backoff_step: 0, failing_since: null, person_needed: null, person_needed_since: null, alerted_failing: false, alerted_person: false, last_reset_by: 'success' };
      let persisted = true;
      try { await this.#persist(); } catch { persisted = false; await this.journal({ event: 'persist_failed', op: 'settle' }); }
      await this.journal({ event: 'outcome', source: reservation.source, outcome: 'ok', persisted });
      if (had) { await this.journal({ event: 'reset', by: 'success', after_failures: s.consecutive_failures, last_failure_code: s.last_failure_code }); if (alerted) this.#alert({ event: 'auto_reconnect_recovered', kind: 'reconnected', code: s.last_failure_code, since: s.failing_since }); }
      return;
    }
    let alerts = [];
    if (!reservation.failed) { reservation.failed = true; this.#applyFailure(stop_code, null, reservation); }
    alerts = this.#alertsFor();
    let persisted = true;
    try { await this.#persist(); } catch { persisted = false; await this.journal({ event: 'persist_failed', op: 'settle' }); }
    await this.journal({ event: 'outcome', source: reservation.source, outcome: 'failed', code: this.state.last_failure_code, consecutive_failures: this.state.consecutive_failures, next_allowed_at: this.check(reservation.source, { explicit: false })?.next_allowed_at ?? null, persisted });
    for (const a of alerts) this.#alert(a);
  }
  // A failure with no reservation behind it (tests, and callers that observed a failure outside routing).
  async latch(stop_code, source = 'propagation') {
    if (!this.state) return false;
    this.#applyFailure(stop_code, source);
    await this.#announceFailure(source);
    return true;
  }

  // ---- propagation routes: not budgeted, durable before their first action -----------------------------------------
  // Open costs nothing. It only records the generation so a later failure is seen.
  openRoute() { this.routesOpen++; return { generation: this.state?.failure_generation ?? -1, durable: false, closed: false, failed: false }; }
  routeRevoked(route) { return route.closed || !this.loaded || this.state.failure_generation !== route.generation; }
  // Called before each action. Null means go. The first call persists in_flight, so a crash after the action counts as
  // one `interrupted` failure on load.
  async prepareRoute(route) {
    if (this.routeRevoked(route)) return 'latched';
    if (route.durable) return null;
    if (this.propagationBlocked()) return 'backoff';
    route.durable = true; this.inFlight++;
    if (!this.state.in_flight) this.state = { ...this.state, in_flight: true, in_flight_since: iso(this.clock()), in_flight_source: 'propagation' };
    try { await this.#persist(); }
    catch {
      route.durable = false; this.inFlight--;
      if (!this.inFlight) this.state = { ...this.state, in_flight: false, in_flight_since: null, in_flight_source: null };
      await this.journal({ event: 'persist_failed', op: 'reserve' });
      await this.noteRefusal(CODES.UNWRITABLE, 'propagation');
      return 'state_unwritable';
    }
    await this.journal({ event: 'reserve', source: 'propagation' });
    return this.routeRevoked(route) ? 'latched' : null;
  }
  // issued: at least one action really went out. No action means no attempt, whatever the result was.
  async closeRoute(route, { issued, verified, stop_code = 'unknown' }) {
    if (route.closed) return;
    route.closed = true; this.routesOpen = Math.max(0, this.routesOpen - 1);
    if (!route.durable) return;
    if (this.pendingAnnounce) await this.pendingAnnounce;
    verified = verified && !route.failed && this.state.failure_generation === route.generation;
    this.inFlight = Math.max(0, this.inFlight - 1);
    const busy = this.inFlight > 0, failed = issued && !verified;
    this.state = { ...this.state, in_flight: busy, in_flight_since: busy ? this.state.in_flight_since : null, in_flight_source: busy ? this.state.in_flight_source : null, ...(issued ? { last_outcome: verified ? 'ok' : 'failed' } : {}), ...(issued && verified ? { last_verified_auth_at: iso(this.clock()) } : {}) };
    if (failed && !route.failed) { route.failed = true; this.#applyFailure(stop_code, PROPAGATION_SOURCE, route); }
    const alerts = failed ? this.#alertsFor() : [];
    let persisted = true;
    try { await this.#persist(); } catch { persisted = false; await this.journal({ event: 'persist_failed', op: 'settle' }); }
    await this.journal({ event: 'outcome', source: 'propagation', outcome: !issued ? 'no_action' : verified ? 'ok' : 'failed', ...(failed ? { code: this.state.last_failure_code, consecutive_failures: this.state.consecutive_failures } : {}), persisted });
    for (const a of alerts) this.#alert(a);
  }

  // ---- attended authority: one request, one routing pass, the failure generation at arrival ---------------------------
  beginAttended() {
    const a = { generation: this.state?.failure_generation ?? -1, startedMono: this.monotonic(), startedWall: this.clock(), active: !!this.state, passClaimed: false, actions: 0, page: undefined, ctx: undefined, hold: undefined };
    this.authorities.add(a);
    return a;
  }
  // One value-free line for every attended Connect, whatever happened: activation uses it as proof the click happened.
  // authority is null for an attended request refused before it could begin (for example BUSY).
  async noteAttendedConnect(authority, { outcome, cleared = false }) {
    // A person's Connect restarts the backoff whatever its outcome: the next automatic attempt waits only the minimum
    // gap. The streak, its alerts and any person-only prompt stay until Home is verified.
    if (authority && this.state?.backoff_step > 0) {
      this.state = { ...this.state, backoff_step: 0 };
      try { await this.#persist(); } catch { await this.journal({ event: 'persist_failed', op: 'backoff_restart' }); }
      await this.journal({ event: 'backoff_restart', by: 'attended', consecutive_failures: this.state.consecutive_failures });
    }
    await this.journal({ event: 'attended_connect', outcome, routed: !!authority && authority.actions > 0, cleared: cleared === true, failure_generation: authority ? authority.generation : (this.state?.failure_generation ?? -1) });
  }
  isAuthority(a) { return !!a && typeof a === 'object' && this.authorities.has(a); }
  attendedActive(a) {
    if (!this.isAuthority(a) || !a.active) return false;
    if (Math.max(this.monotonic() - a.startedMono, this.clock() - a.startedWall) > ATTENDED_MAX_MS) { a.active = false; return false; }
    return true;
  }
  // The single routing pass of this request. routingAttempt claims it at scope entry; callers only ask whether one is left.
  attendedPassAvailable(a) { return this.attendedActive(a) && !a.passClaimed; }
  claimAttendedPass(a) { if (!this.attendedPassAvailable(a)) return false; a.passClaimed = true; return true; }
  endAttended(a) { if (a && typeof a === 'object') a.active = false; }
  // The authority is still active, for the failure generation at its arrival, and its own binding (page, context, hold) holds.
  attendedBound(a) {
    if (!this.attendedActive(a) || this.state?.failure_generation !== a.generation) return false;
    try { if (a.bound && a.bound() !== true) { this.endAttended(a); return false; } }
    catch { this.endAttended(a); return false; }
    return true;
  }
  // A person's Connect that ended at verified clean Home ends the failure streak (resets the backoff), with nothing
  // routing. a.refreshHome, when present, re-proves Home just before the write. Returns true when a streak was ended.
  async clearAttended(a) {
    if (!this.state || !this.attendedBound(a) || this.inFlight || this.routesOpen || this.state.in_flight) return false;
    try { if (a.refreshHome && !await a.refreshHome()) return false; } catch { return false; }
    if (!this.attendedBound(a)) return false;
    return this.noteVerifiedHome('attended');
  }
  // The `auto_reconnect` status field.
  snapshot() {
    const base = { version: 2, stopped: false, stop_code: null, max_per_day: this.config.max_per_day, min_gap_minutes: this.config.min_gap_minutes, backoff_minutes: [...this.config.backoff_minutes], person_retry_minutes: this.config.person_retry_minutes };
    if (!this.state) return { ...base, retrying: false, consecutive_failures: 0, backoff_step: 0, last_failure_code: null, last_failure_at: null, failing_since: null, needs_person: false, person_needed: null, person_needed_since: null, in_flight: false, attempts_today: 0, last_attempt_at: null, last_outcome: null, last_verified_auth_at: null, next_allowed_at: null };
    const s = this.state, verdict = this.check('unscoped', { explicit: false }), eff = this.#effective(this.clock());
    return {
      ...base, retrying: s.consecutive_failures > 0, consecutive_failures: s.consecutive_failures, backoff_step: s.backoff_step, last_failure_code: s.last_failure_code, last_failure_at: s.last_failure_at, failing_since: s.failing_since,
      needs_person: s.person_needed !== null, person_needed: s.person_needed, person_needed_since: s.person_needed_since,
      in_flight: s.in_flight || this.inFlight > 0, attempts_today: this.#attemptsToday(eff.now),
      last_attempt_at: s.last_attempt_at, last_outcome: s.last_outcome, last_verified_auth_at: s.last_verified_auth_at,
      // When the next automatic attempt is allowed. Null: allowed now, or (needs_person mfa_required) watch-only.
      next_allowed_at: verdict?.next_allowed_at ?? null,
    };
  }
  // A plain status message while a streak or person-only prompt is waiting; null otherwise.
  statusMessage() {
    const s = this.state;
    if (!s?.consecutive_failures) return null;
    return s.person_needed ? PERSON_STATUS_MESSAGES[s.person_needed] : FAILING_STATUS_MESSAGE;
  }
}

// ---- Routing scopes and the single choke point -------------------------------------------------------------------
const scopes = new AsyncLocalStorage();
let installed = null;
// The server installs its instance process-wide, so a Runner built anywhere in the process (for example the historical
// inquiry's own Runner) is gated. A Runner's own `autoReconnect` wins. With none installed, routing is refused: only a
// test can opt out, explicitly, through allowUngatedRoutingForTests (test-routing-exemption.mjs).
export function installAutoReconnect(guard) { installed = guard; return () => { if (installed === guard) installed = null; }; }
export const currentAutoReconnect = () => installed;
export const guardFor = runner => runner?.autoReconnect ?? installed;
let ungatedForTests = false;
export function allowUngatedRoutingForTests() { ungatedForTests = true; }
export const routingExempt = () => ungatedForTests;
const noGuardRefusal = () => refusalError({ code: CODES.STOPPED });
// The live scope only: attended, a propagation route, or an unattended reservation that has not settled yet.
export const routingScope = () => { const s = scopes.getStore(); return s && (s.mode !== 'unattended' || !s.reservation.settled) ? s : null; };
export const REFUSED = Symbol('auto_reconnect_refusal');
// Failure dominates. A scope is one object shared by every nested gate and attempt, so the first negative or uncertain
// result anywhere inside it is sticky, is never overridden by a later success, and revokes the scope's further actions now.
function recordFailure(scope, reason) {
  if (!scope || scope.failure !== null) return;
  scope.failure = reason || 'unknown';
  if (scope.mode === 'unattended') scope.guard.failRouting(stopCodeFor(scope.failure), scope.source ?? 'unscoped', scope.reservation);
  else if (scope.mode === 'propagation' && scope.capability?.actions > 0) scope.guard.failRouting(stopCodeFor(scope.failure), 'propagation', scope.route);
  for (const fn of scope.revokers) { try { fn(); } catch { /* see #applyFailure */ } }
}
export function noteRoutingFailure(reason) { recordFailure(routingScope(), reason); }
export const routingFailure = () => routingScope()?.failure ?? null;
const noteResult = (scope, r) => { if (!(r?.ready === true && r.clean !== false)) recordFailure(scope, typeof r?.reason === 'string' && r.reason !== 'authenticated' ? r.reason : 'not_ready'); };
const noteException = (scope, e) => recordFailure(scope, e?.routing_exception ? 'exception' : stopCodeFor(null, e));

export function stopCodeFor(reason, error) {
  // Dec 3 2026 (DEFECT-RECONNECT-03): own keys only, so an Object.prototype name ('constructor', 'toString', '__proto__')
  // is 'unknown' like any other unmapped reason (it already was by the time #applyFailure stored it).
  if (reason && reason !== 'authenticated') return Object.hasOwn(REASON_STOP_CODES, reason) ? REASON_STOP_CODES[reason] : 'unknown';
  if (error?.routing_exception) return 'exception';
  if (error) return error instanceof ReportError && ['SIGN_IN_REQUIRED', 'SESSION_REUSE_UNAVAILABLE'].includes(error.code) ? 'not_ready' : 'exception';
  return 'not_ready';
}

// The right to act, handed to the routing loop.
// prepare(): awaited before each action; persists what the action needs. validate(): synchronous; the router calls it with
// no await between it, issued() and the dispatch, so a failure that landed during any earlier await is seen. Both return
// null or the reason to stop. onRevoke(fn): fn runs synchronously on a failure, to cancel an action already dispatched but
// not yet delivered. fenced: unattended routing also re-checks the page surface.
function capability(scope, { fenced, guard = null, validate, prepare = async () => validate(), onIssued = () => {} }) {
  const cap = {
    fenced, actions: 0, validate, prepare,
    issued() { cap.actions++; onIssued(); },
    onRevoke(fn) {
      let active = true;
      const revoke = () => { if (active) { active = false; fn(); } };
      scope.revokers.add(revoke); const off = guard?.onRevoke(revoke);
      return () => { active = false; scope.revokers.delete(revoke); off?.(); };
    },
  };
  return scope.capability = cap;
}
const exemptCapability = () => { const cap = { fenced: false, actions: 0, validate: () => null, prepare: async () => null, issued() { cap.actions++; }, onRevoke: () => () => {} }; return cap; };
const newScope = fields => ({ ...fields, failure: null, revokers: new Set(), capability: null });
// One request, one generation, its bound page, context, hold and ownership. Checked on every action, not only at entry.
function attendedCapability(guard, scope, runner) {
  const a = scope.authority, ended = () => { guard.endAttended(a); return 'authority_ended'; };
  const validate = () => {
    if (!guard.attendedActive(a)) return 'authority_ended';
    if (guard.state?.failure_generation !== a.generation || a.page !== runner?.page || a.ctx !== runner?.ctx || (a.bound && a.bound() !== true)) return ended();
    return scope.failure !== null ? 'failure_recorded' : null;
  };
  return capability(scope, { fenced: false, guard, validate, onIssued: () => { a.actions++; } });
}
function reservationCapability(guard, scope) {
  const validate = () => scope.failure !== null ? 'failure_recorded' : !guard.state || guard.state.failure_generation !== scope.generation || scope.reservation.settled ? 'latched' : null;
  return capability(scope, { fenced: true, guard, validate });
}
function propagationCapability(guard, scope) {
  const route = scope.route;
  const validate = () => scope.failure !== null ? 'failure_recorded' : guard.routeRevoked(route) ? 'latched' : route.durable ? null : 'state_unwritable';
  return capability(scope, { fenced: true, guard, validate, prepare: async () => (scope.failure !== null ? 'failure_recorded' : guard.prepareRoute(route)) });
}

// One routing attempt. attended (an authority object from guard.beginAttended): no budget, no wait, and it consumes
// the request's single pass here, at scope entry. Unattended: reserve, route inside a scope that records the routing
// result, verify, settle; the settle completes before this returns or throws. Any recorded failure wins over the verifier.
// A nested attempt joins the scope it is in, so its exception counts even when its caller catches it.
// quiet: a refusal returns REFUSED without journaling.
export async function routingAttempt(runner, { attended = null, source = 'unscoped', quiet = false, verify = async () => false } = {}, fn) {
  const guard = guardFor(runner);
  if (!guard) { if (routingExempt()) return fn(); if (quiet) return REFUSED; throw noGuardRefusal(); }
  const outer = routingScope();
  if (outer) { try { return await fn(); } catch (e) { noteException(outer, e); throw e; } }
  if (attended && guard.isAuthority(attended)) {
    if (!guard.claimAttendedPass(attended)) { if (quiet) return REFUSED; throw refusalError({ code: CODES.STOPPED }); }
    Object.assign(attended, { page: runner?.page, ctx: runner?.ctx });
    const scope = newScope({ guard, mode: 'attended', source, authority: attended });
    attendedCapability(guard, scope, runner);
    return scopes.run(scope, async () => { try { return await fn(); } catch (e) { noteException(scope, e); throw e; } });
  }
  let reservation;
  try { reservation = await guard.reserve(source, { quiet }); }
  catch (e) { if (quiet && isRefusal(e)) return REFUSED; throw e; }
  const inner = newScope({ guard, mode: 'unattended', source, reservation, generation: reservation.generation ?? guard.state.failure_generation });
  reservationCapability(guard, inner);
  let result, error, ok = false;
  try { result = await scopes.run(inner, fn); } catch (e) { error = e; noteException(inner, e); }
  if (!error && inner.failure === null) { try { ok = (await verify(result)) === true; } catch { ok = false; } }
  ok = ok && inner.failure === null && guard.state.failure_generation === inner.generation;
  if (!ok) recordFailure(inner, 'not_ready');
  await guard.settle(reservation, ok ? { ok: true } : { ok: false, stop_code: stopCodeFor(inner.failure, error) });
  if (error) throw error;
  return result;
}

async function propagationRoute(guard, instrumented, call) {
  const scope = newScope({ guard, mode: 'propagation', route: guard.openRoute() }), cap = propagationCapability(guard, scope);
  let r, error;
  const refusal = stop => refusalError(stop === 'state_unwritable' ? { code: CODES.UNWRITABLE } : stop === 'backoff' ? (guard.propagationBlocked() ?? { code: CODES.COOLDOWN }) : { code: CODES.COOLDOWN, reason: 'revoked' });
  try {
    // A callee that cannot report its actions is assumed to act, so it is reserved before it runs.
    if (!instrumented) { const stop = await cap.prepare(); if (stop) throw refusal(stop); cap.issued(); }
    r = await scopes.run(scope, () => call(cap));
    noteResult(scope, r);
  } catch (e) { error = e; noteException(scope, e); }
  // The failure is durable before this returns: nothing can treat the route as released while it is unwritten.
  const issued = cap.actions > 0;
  await guard.closeRoute(scope.route, { issued, verified: scope.failure === null, stop_code: stopCodeFor(scope.failure, error) });
  if (error) { if (isRefusal(error)) await guard.noteRefusal(error.code, 'propagation'); throw error; }
  if (!issued && ['latched', 'backoff', 'state_unwritable'].includes(r?.reason)) {
    const e = refusal(r.reason);
    await guard.noteRefusal(e.code, 'propagation');
    throw e;
  }
  return r;
}

// The gate. Every routing call passes through here and receives its capability:
// - no guard: refused, unless a test opted out;
// - inside any live scope (attended, reservation, propagation): route with that scope's one capability, and record the
//   result or exception on that scope's one failure;
// - propagate (a new page/context of an already verified session): lazy durable reservation, no budget, all-failure;
// - anything else is an unscoped unattended attempt: reserved, budgeted and counted (fail closed for a future caller).
// instrumented: the callee reports its actions through the capability. Otherwise it is assumed to act.
export async function gateRoute(runner, { propagate = false, instrumented = false } = {}, call) {
  const guard = guardFor(runner);
  if (!guard) { if (routingExempt()) return call(exemptCapability()); throw noGuardRefusal(); }
  const scope = routingScope();
  if (scope) {
    const cap = scope.capability;
    let r;
    try {
      if (!instrumented) { const stop = await cap.prepare(); if (stop) { recordFailure(scope, stop); return { ready: false, reason: stop, popups: [], diagnostics: {} }; } cap.issued(); }
      r = await call(cap);
    } catch (e) { noteException(scope, e); throw e; }
    noteResult(scope, r);
    return r;
  }
  if (propagate) return propagationRoute(guard, instrumented, call);
  return routingAttempt(runner, { source: 'unscoped', verify: async r => r?.ready === true && r.clean !== false }, () => gateRoute(runner, { instrumented }, call));
}
// Wraps a Runner's routing dependency. The real exported router gates itself and only needs to know its Runner.
export function gatedBootstrap(runner, raw) {
  if (raw.__autoReconnectGated) return raw;
  if (raw.__routesWithCapability) return Object.assign((page, ready, options = {}) => raw(page, ready, { ...options, runner }), { __autoReconnectGated: true });
  return Object.assign((page, ready, options = {}) => gateRoute(runner, { propagate: options?.propagate === true }, () => raw(page, ready, options)), { __autoReconnectGated: true });
}
