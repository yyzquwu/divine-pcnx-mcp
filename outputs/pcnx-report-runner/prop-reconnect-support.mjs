// Support for prop-reconnect*.test.mjs (property tests of auto-reconnect.mjs). Development-only.
// - memFs: an in-memory fs with the subset AutoReconnect uses, op tracing, fault and crash injection (fast, no disk).
// - clocks: true elapsed time T drives uptime and monotonic; the wall clock is T plus an offset that tests can jump.
// - pday / nextMid: an independent Pacific calendar (US rule: PDT from the second Sunday of March 02:00 local to the
//   first Sunday of November 02:00 local), not Intl, so it is a second opinion on pacificDay/nextPacificMidnight.
// - Model: a reference state machine of the documented rules (header of auto-reconnect.mjs and README 0.18.43-0.18.49).
// - runTrace: drives the real AutoReconnect and the model with the same actions and compares after every step.
import assert from 'node:assert/strict';
import path from 'node:path';
import { fc } from './prop.mjs';
import { AutoReconnect, CODES, FAILURE_CODES, PERSON_STATUS_MESSAGES, FAILING_STATUS_MESSAGE, validState, explicitRequest, isRefusal } from './auto-reconnect.mjs';

export const SEC = 1000, MIN = 60000, H = 3600000;
export const iso = ms => new Date(ms).toISOString();
const err = code => Object.assign(new Error(`synthetic ${code}`), { code });

// ---- in-memory fs -----------------------------------------------------------------------------------------------
export const DIR = Symbol('directory');
// fault(op, path, index) may return an error code to throw, or 'crash' (this op and every later op throw; the files
// stay exactly as they are, as if the process died). revive() ends a crash (the next process).
export function memFs({ fault = null } = {}) {
  const files = new Map(), trace = [];
  let n = 0, crashed = false;
  const fs = {
    files, trace, fault,
    get ops() { return n; },
    get crashed() { return crashed; },
    crash() { crashed = true; },
    revive() { crashed = false; },
    hit(op, p) {
      n++; trace.push([op, p]);
      if (crashed) throw err('EIO');
      const f = fs.fault?.(op, p, n);
      if (f === 'crash') { crashed = true; throw err('EIO'); }
      if (f) throw err(f);
    },
    async mkdir() {},
    async readFile(p) { fs.hit('readFile', p); if (!files.has(p)) throw err('ENOENT'); const v = files.get(p); if (v === DIR) throw err('EISDIR'); return v; },
    async open(p, flag) {
      fs.hit('open', p);
      if (flag === 'wx' && files.has(p)) throw err('EEXIST');
      files.set(p, '');
      return { writeFile: async t => { fs.hit('write', p); files.set(p, String(t)); }, sync: async () => { fs.hit('sync', p); }, close: async () => { fs.hit('close', p); } };
    },
    async rename(a, b) { fs.hit('rename', b); if (!files.has(a)) throw err('ENOENT'); files.set(b, files.get(a)); files.delete(a); },
    async unlink(p) { fs.hit('unlink', p); if (!files.delete(p)) throw err('ENOENT'); },
    async appendFile(p, t) { fs.hit('append', p); files.set(p, (files.get(p) ?? '') + t); },
    // A plain (non-atomic) write is two steps, so a crash between them leaves an empty file.
    async writeFile(p, t, o) { fs.hit('writeFile', p); if (o?.flag === 'wx' && files.has(p)) throw err('EEXIST'); files.set(p, ''); fs.hit('writeFile.data', p); files.set(p, String(t)); },
  };
  return fs;
}
export const STATE_FILE = dir => path.join(dir, 'auto-reconnect.json');
export const JOURNAL_FILE = dir => path.join(dir, 'auto-reconnect.jsonl');
export const readJournal = (fs, dir) => (fs.files.get(JOURNAL_FILE(dir)) ?? '').split('\n').filter(Boolean).map(l => JSON.parse(l));
export const readDisk = (fs, dir) => { const v = fs.files.get(STATE_FILE(dir)); return v === undefined ? undefined : JSON.parse(v); };

// ---- clocks -------------------------------------------------------------------------------------------------------
// Whole seconds only: uptime is reported in seconds, so whole-second steps keep (uptime difference * 1000) exact and
// the model and the code agree to the millisecond at every boundary.
export function clocks(start, { up = 500000 } = {}) {
  const c = { start, T: 0, off: 0, up, monoBase: 1000 };
  return {
    c,
    clock: () => c.start + c.T + c.off,
    uptime: () => c.up + c.T / 1000,
    monotonic: () => c.monoBase + c.T,
    get now() { return c.start + c.T + c.off; },
    advance(ms) { c.T += ms; },
    jumpWall(ms) { c.off += ms; },
    newProcess() { c.monoBase = 1000 + (c.T % 7919); },
  };
}

// ---- independent Pacific calendar ----------------------------------------------------------------------------------
const nthSundayUtc = (y, month, n) => { const first = new Date(Date.UTC(y, month, 1)).getUTCDay(); return 1 + ((7 - first) % 7) + 7 * (n - 1); };
export function pacificOffsetHours(ms) {
  const y = new Date(ms).getUTCFullYear();
  const start = Date.UTC(y, 2, nthSundayUtc(y, 2, 2), 10), end = Date.UTC(y, 10, nthSundayUtc(y, 10, 1), 9);
  return ms >= start && ms < end ? -7 : -8;
}
export const pday = ms => new Date(ms + pacificOffsetHours(ms) * H).toISOString().slice(0, 10);
export function nextMid(ms) {
  const d = new Date(Date.parse(pday(ms) + 'T00:00:00Z') + 24 * H);
  const c7 = d.getTime() + 7 * H, c8 = d.getTime() + 8 * H;
  return pacificOffsetHours(c7) === -7 ? c7 : c8;
}

// ---- reference model -----------------------------------------------------------------------------------------------
export const PERSON = new Set(['mfa_required', 'identity_unresolved', 'credentials_required', 'identifier_required', 'account_prompt']);
export const WATCH = new Set(['mfa_required', 'identity_unresolved']);
const BURST_MS = 60000, ALERT_AT = 3;
// cfg: {max, gap, backoff: [minutes], person, over} (all valid, so reconnectConfig returns them unchanged).
export class Model {
  constructor(cfg) {
    Object.assign(this, { cfg, n: 0, step: 0, code: null, lastFailureAt: null, failingSince: null, person: null, personSince: null, alertedFailing: false, alertedPerson: false, personGen: null,
      lastAttemptAt: null, day: null, attempts: 0, gen: 0, lastOutcome: null, lastVerified: null, resetBy: null, res: null, routes: [], alerts: [] });
  }
  get durable() { return this.routes.filter(r => r.durable).length; }
  get inFlight() { return !!this.res || this.durable > 0; }
  backoff(step) { const b = this.cfg.backoff; return step > 0 ? b[Math.min(step, b.length) - 1] * MIN : 0; }
  since(T) { return this.lastAttemptAt === null ? Infinity : Math.max(0, T - this.lastAttemptAt); }
  failureRemaining(T) {
    if (!this.n) return null;
    const f = this.person ? (WATCH.has(this.person) ? Infinity : this.cfg.person * MIN) : this.backoff(this.step);
    if (!(f > 0) || !Number.isFinite(f)) return null;
    const rem = f - Math.min(this.since(T), Math.max(0, T - this.lastFailureAt));
    return rem > 0 ? { rem, reason: this.person ? 'person_needed' : 'backoff' } : null;
  }
  attemptsToday(T) { return !this.day ? 0 : pday(T) > this.day ? 0 : this.attempts; }
  check(T, explicit) {
    const since = this.since(T), gap = this.cfg.gap * MIN;
    if (this.inFlight) return { code: CODES.COOLDOWN, reason: 'in_flight', next: T + Math.max(1000, gap - since) };
    if (this.person && WATCH.has(this.person)) return { code: CODES.VERIFICATION, reason: 'verification_required', next: null };
    let best = null;
    const consider = (rem, code, reason) => { if (rem > 0 && (!best || rem >= best.rem)) best = { rem, code, reason }; };
    consider(gap - since, CODES.COOLDOWN, 'gap');
    if (!explicit) {
      const f = this.failureRemaining(T);
      if (f) consider(f.rem, CODES.COOLDOWN, f.reason);
      if (this.attemptsToday(T) >= this.cfg.max) consider(Math.min(this.cfg.over * MIN - since, nextMid(T) - T), CODES.BUDGET, 'budget');
    }
    return best ? { code: best.code, reason: best.reason, next: T + Math.max(1000, best.rem) } : null;
  }
  propagationBlocked(T) {
    if (!this.n) return false;
    if (this.person && WATCH.has(this.person)) return true;
    return !!this.failureRemaining(T);
  }
  // tokenGen: the generation of the reservation or route whose outcome this is; null for a failure with none (latch,
  // restart). Dec 3 2026 (DEFECT-RECONNECT-01): while a person-needed wait holds, a failure whose token was not taken at
  // or after the generation that began the wait keeps the wait, unless it carries a stronger person code.
  fail(code, source, T, tokenGen = null) {
    code = FAILURE_CODES.has(code) ? code : 'unknown';
    const prop = source === 'propagation', mapped = prop && code === 'identifier_required';
    if (mapped) code = 'session_expired';
    const person = PERSON.has(code) ? code : null;
    const burst = prop && this.n > 0 && T - this.lastFailureAt >= 0 && T - this.lastFailureAt <= BURST_MS;
    this.step = Math.min(this.n + 1, burst ? Math.max(this.step, 1) : this.step + 1);
    const waiting = this.person !== null && this.n > 0, rank = c => !c ? 0 : WATCH.has(c) ? 2 : PERSON.has(c) ? 1 : 0;
    const fresh = tokenGen !== null && (this.personGen === null || tokenGen >= this.personGen);
    const keep = (mapped && waiting) || (waiting && !fresh && rank(person) < rank(this.person));
    this.gen++; this.n++; this.failingSince ??= T; this.lastFailureAt = T; this.code = code;
    if (!keep) {
      this.personSince = person ? (this.person === person && this.personSince !== null ? this.personSince : T) : null;
      this.alertedPerson = person ? this.alertedPerson && this.person === person : this.alertedPerson;
      this.person = person;
      if (person) this.personGen = this.gen;
    }
    if (this.person && !this.alertedPerson) { this.alerts.push(['auto_reconnect_needs_person', this.person, iso(this.personSince)]); this.alertedPerson = true; }
    if (this.n >= ALERT_AT && !this.alertedFailing) { this.alerts.push(['auto_reconnect_failing', this.code, iso(this.failingSince)]); this.alertedFailing = true; }
  }
  reset(by, T) {
    const had = this.n > 0 || this.person !== null, alerted = this.alertedFailing || this.alertedPerson;
    if (had && alerted) this.alerts.push(['auto_reconnect_recovered', this.code, iso(this.failingSince)]);
    Object.assign(this, { n: 0, step: 0, failingSince: null, person: null, personSince: null, alertedFailing: false, alertedPerson: false, lastVerified: T });
    if (had) this.resetBy = by;
    return had;
  }
  reserve(T, explicit) {
    const v = this.check(T, explicit);
    if (v) return v;
    const today = pday(T), day = this.day && this.day > today ? this.day : today;
    this.attempts = (this.day === day ? this.attempts : 0) + 1; this.day = day; this.lastAttemptAt = T;
    this.res = { gen: this.gen };
    return null;
  }
  settle(T, ok, code = 'unknown') {
    const res = this.res; this.res = null;
    ok = ok && this.gen === res.gen;
    this.lastOutcome = ok ? 'ok' : 'failed';
    if (ok) { this.lastVerified = T; if (this.n > 0 || this.person !== null) this.reset('success', T); return; }
    this.fail(code, null, T, res.gen);
  }
  home(T, by = 'verified_home') {
    if (this.inFlight || this.routes.length) return false;
    const had = this.n > 0 || this.person !== null;
    if (!had && this.lastVerified !== null && T - this.lastVerified < 60000) return false;
    return this.reset(by, T);
  }
  attended(T, clear) {
    const gen = this.gen;
    if (this.step > 0) this.step = 0;
    if (!clear || this.gen !== gen) return false;
    return this.home(T, 'attended');
  }
  routeOpen(T, idle) {
    const r = { gen: this.gen, durable: false };
    if (idle) { this.routes.push(r); return 'idle'; }
    if (this.propagationBlocked(T)) return 'backoff';
    r.durable = true; this.routes.push(r);
    return null;
  }
  routeClose(i, T, outcome) {
    const [r] = this.routes.splice(i, 1);
    if (!r.durable) return;
    const verified = outcome === 'ok' && this.gen === r.gen;
    this.lastOutcome = verified ? 'ok' : 'failed';
    if (verified) this.lastVerified = T;
    else this.fail(outcome === 'ok' ? 'not_ready' : outcome, 'propagation', T, r.gen);
  }
  restart(T) {
    const was = this.inFlight;
    this.res = null; this.routes = []; this.personGen = null; // a new process: nothing from before it can be open
    if (was) { this.lastOutcome = 'failed'; this.fail('interrupted', null, T); }
  }
  snapshot(T) {
    const v = this.check(T, false);
    return { stopped: false, retrying: this.n > 0, consecutive_failures: this.n, backoff_step: this.step, last_failure_code: this.code, last_failure_at: this.lastFailureAt === null ? null : iso(this.lastFailureAt),
      failing_since: this.failingSince === null ? null : iso(this.failingSince), needs_person: this.person !== null, person_needed: this.person, person_needed_since: this.personSince === null ? null : iso(this.personSince),
      in_flight: this.inFlight, attempts_today: this.attemptsToday(T), last_attempt_at: this.lastAttemptAt === null ? null : iso(this.lastAttemptAt), last_outcome: this.lastOutcome,
      last_verified_auth_at: this.lastVerified === null ? null : iso(this.lastVerified), next_allowed_at: v?.next ? iso(v.next) : null };
  }
  statusMessage() { return !this.n ? null : this.person ? PERSON_STATUS_MESSAGES[this.person] : FAILING_STATUS_MESSAGE; }
}
const SNAP_KEYS = ['stopped', 'retrying', 'consecutive_failures', 'backoff_step', 'last_failure_code', 'last_failure_at', 'failing_since', 'needs_person', 'person_needed', 'person_needed_since', 'in_flight', 'attempts_today', 'last_attempt_at', 'last_outcome', 'last_verified_auth_at', 'next_allowed_at'];
export const pickSnap = s => Object.fromEntries(SNAP_KEYS.map(k => [k, s[k]]));

// ---- generators ----------------------------------------------------------------------------------------------------
// Start instants (whole seconds): an ordinary day, both 2026 DST changes, and the minutes before Pacific midnight.
export const START_TIMES = ['2026-11-07T18:00:00Z', '2026-03-08T09:30:00Z', '2026-03-08T07:58:00Z', '2026-11-01T08:30:00Z', '2026-11-01T09:30:00Z', '2026-11-01T06:58:00Z', '2026-11-02T07:57:00Z', '2026-03-09T06:58:00Z', '2026-12-31T07:59:00Z'].map(Date.parse);
export const arbStart = fc.oneof({ weight: 4, arbitrary: fc.constantFrom(...START_TIMES) }, { weight: 1, arbitrary: fc.integer({ min: Date.parse('2025-01-01T00:00:00Z') / 1000, max: Date.parse('2028-12-31T00:00:00Z') / 1000 }).map(s => s * 1000) });
export const arbConfig = fc.record({
  max: fc.constant(60), gap: fc.constantFrom(5, 5, 6, 10),
  backoff: fc.oneof(fc.constant([5, 10, 20, 30]), fc.constant([1]), fc.array(fc.integer({ min: 1, max: 45 }), { minLength: 1, maxLength: 5 })),
  person: fc.constantFrom(60, 30, 90), over: fc.constantFrom(60, 30, 120),
});
export const toConfigJson = cfg => ({ auto_reconnect_max_per_day: cfg.max, auto_reconnect_min_gap_minutes: cfg.gap, auto_reconnect_backoff_minutes: cfg.backoff, auto_reconnect_person_retry_minutes: cfg.person, auto_reconnect_over_budget_minutes: cfg.over });
export const arbAdvance = fc.oneof(
  fc.constantFrom(1, 59, 60, 61, 119, 120, 121, 299, 300, 301, 600, 1200, 1800, 3600, 3 * 3600, 8 * 3600, 25 * 3600).map(s => s * SEC),
  fc.integer({ min: 0, max: 2 * 3600 }).map(s => s * SEC));
export const FAIL_CODES = [...FAILURE_CODES, 'whatever', 'identifier_required', 'identifier_required', 'mfa_required', 'timeout'];
export const arbCode = fc.constantFrom(...FAIL_CODES);
export const SOURCES_GEN = ['sign_in', 'session_reuse', 'session_reuse_cold', 'auto_sign_in', 'unscoped', 'verification', 'bogus'];
export function arbAction({ routes = true, latch = true, restart = true, home = true, attended = true, cycle = true } = {}) {
  const a = [
    { weight: 6, arbitrary: arbAdvance.map(ms => ({ t: 'adv', ms })) },
    { weight: 4, arbitrary: fc.constantFrom(-1000, 0, 0, 1000).map(d => ({ t: 'toNext', d })) },
    { weight: 8, arbitrary: fc.record({ t: fc.constant('reserve'), src: fc.constantFrom(...SOURCES_GEN), explicit: fc.boolean() }) },
    { weight: 8, arbitrary: fc.record({ t: fc.constant('settle'), ok: fc.boolean(), code: arbCode }) },
  ];
  if (latch) a.push({ weight: 3, arbitrary: fc.record({ t: fc.constant('latch'), code: arbCode, source: fc.constantFrom('propagation', 'propagation', 'sign_in') }) });
  if (home) a.push({ weight: 2, arbitrary: fc.constant({ t: 'home' }) });
  if (attended) a.push({ weight: 1, arbitrary: fc.record({ t: fc.constant('attended'), clear: fc.boolean() }) });
  if (restart) a.push({ weight: 2, arbitrary: fc.constant({ t: 'restart' }) });
  if (routes) {
    a.push({ weight: 3, arbitrary: fc.record({ t: fc.constant('routeOpen'), idle: fc.boolean() }) });
    a.push({ weight: 3, arbitrary: fc.record({ t: fc.constant('routeClose'), which: fc.nat(3), outcome: fc.oneof(fc.constant('ok'), fc.constant('ok'), arbCode) }) });
  }
  if (cycle) a.push({ weight: 1, arbitrary: fc.integer({ min: 1, max: 70 }).map(k => ({ t: 'cycle', k })) });
  return fc.oneof(...a);
}

// ---- the harness: real object and model side by side ------------------------------------------------------------------
export async function harness({ cfg, start, fs = memFs(), dir = 'mem-ar' }) {
  const h = clocks(start), alerts = [];
  const open = () => AutoReconnect.open({ dir, config: toConfigJson(cfg), clock: h.clock, uptime: h.uptime, monotonic: h.monotonic, fs, alert: p => alerts.push(p) });
  const H_ = { h, fs, dir, alerts, g: await open(), m: new Model(cfg), res: null, routes: [], log: [] };
  H_.T = () => h.c.start + h.c.T; // true time (the model's clock); equals the wall clock while no jump was made
  H_.reopen = async () => { h.newProcess(); H_.g = await open(); H_.res = null; H_.routes = []; };
  return H_;
}
const refusalOf = e => { if (!isRefusal(e)) throw e; return { code: e.code, reason: e.auto_reconnect_reason ?? null, next: e.next_allowed_at ?? null }; };

// One action on both sides. Returns a short label for the log.
export async function step(X, a, { compare = true } = {}) {
  const { h, m } = X, T = () => X.T();
  switch (a.t) {
    case 'adv': h.advance(a.ms); break;
    case 'toNext': { const v = m.check(T(), false); const target = (v?.next ?? T() + m.cfg.gap * MIN) + a.d; h.advance(Math.max(0, target - T())); break; }
    case 'reserve': {
      const want = m.reserve(T(), a.explicit);
      let got = null, r = null;
      try { r = await (a.explicit ? explicitRequest(() => X.g.reserve(a.src)) : X.g.reserve(a.src)); } catch (e) { got = refusalOf(e); }
      if (r) X.res = r;
      if (compare) assert.deepEqual(got, want ? { code: want.code, reason: want.reason, next: want.next === null ? null : iso(want.next) } : null, 'reserve verdict');
      break;
    }
    case 'settle': {
      if (!X.res) return 'skip';
      m.settle(T(), a.ok, a.ok ? 'unknown' : a.code); // settle({ok: true}) in a revoked generation records the default 'unknown'
      await X.g.settle(X.res, a.ok ? { ok: true } : { ok: false, stop_code: a.code }); X.res = null;
      break;
    }
    case 'latch': m.fail(a.code, a.source, T()); await X.g.latch(a.code, a.source); break;
    case 'home': { const want = m.home(T()); const got = await X.g.noteVerifiedHome(); if (compare) assert.equal(got, want, 'noteVerifiedHome result'); break; }
    case 'attended': {
      const want = m.attended(T(), a.clear);
      const auth = X.g.beginAttended();
      await X.g.noteAttendedConnect(auth, { outcome: a.clear ? 'authenticated' : 'not_ready' });
      const got = a.clear ? await X.g.clearAttended(auth) : false;
      if (compare) assert.equal(got, want, 'clearAttended result');
      break;
    }
    case 'restart': m.restart(T()); await X.reopen(); break;
    case 'routeOpen': {
      if (X.routes.length >= 3) return 'skip';
      const want = m.routeOpen(T(), a.idle);
      const route = X.g.openRoute();
      if (a.idle) { X.routes.push(route); break; }
      const got = await X.g.prepareRoute(route);
      if (compare) assert.equal(got, want, 'prepareRoute');
      if (got) await X.g.closeRoute(route, { issued: false, verified: false }); else X.routes.push(route);
      break;
    }
    case 'routeClose': {
      if (!X.routes.length) return 'skip';
      const i = a.which % X.routes.length, [route] = X.routes.splice(i, 1);
      m.routeClose(i, T(), a.outcome);
      const revoked = X.g.routeRevoked(route);
      // What propagationRoute passes: the scope's failure code (a revoked route records 'latched', which maps to not_ready).
      const ok = a.outcome === 'ok';
      await X.g.closeRoute(route, { issued: route.durable, verified: ok && !revoked, stop_code: ok ? 'not_ready' : a.outcome });
      break;
    }
    case 'cycle': {
      for (let i = 0; i < a.k; i++) {
        if (m.inFlight || (m.person && WATCH.has(m.person))) break;
        await step(X, { t: 'toNext', d: 0 }, { compare });
        await step(X, { t: 'reserve', src: 'sign_in', explicit: false }, { compare });
        if (X.res) await step(X, { t: 'settle', ok: true }, { compare });
        if (compare) await compareAll(X);
      }
      break;
    }
    default: throw new Error(`unknown action ${a.t}`);
  }
  return a.t;
}
export async function compareAll(X) {
  const { g, m } = X, T = X.T();
  assert.deepEqual(pickSnap(g.snapshot()), m.snapshot(T), 'snapshot');
  assert.equal(g.stopped, false);
  assert.equal(g.state.failure_generation, m.gen, 'failure generation');
  assert.equal(g.statusMessage(), m.statusMessage(), 'status message');
  assert.deepEqual(X.alerts.map(a => [a.event, a.code, a.since]), m.alerts, 'alerts');
  assert.ok(validState(g.state), 'in-memory state is valid');
  const disk = readDisk(X.fs, X.dir);
  if (disk !== undefined) assert.ok(validState(disk), 'state on disk is valid');
}
export async function runTrace({ cfg, start, actions, fs }) {
  const X = await harness({ cfg, start, fs });
  await compareAll(X);
  for (const a of actions) { const did = await step(X, a); X.log.push(did); if (did !== 'skip') await compareAll(X); }
  return X;
}
