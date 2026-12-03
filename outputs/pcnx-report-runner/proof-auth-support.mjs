// Shared fakes for the auth-area invariant proofs (proof-auth*.test.mjs). Development only.
// Everything here is a test double: an in-memory file system for AutoReconnect, an injectable clock, and small
// scriptable Playwright-shaped page/runner objects. No browser, no network, no real vault, no real home folder.
import path from 'node:path';
import { AutoReconnect, pacificDay } from './auto-reconnect.mjs';

export const MIN = 60000;
export const T0 = Date.parse('2026-11-07T18:00:00.000Z'); // 10:00 Pacific, a Saturday with no DST change nearby
export const DIR = path.join('X:', 'fake-private'); // never touched: the fs below is in memory

// ---- in-memory fs with the exact subset of node:fs/promises AutoReconnect uses ------------------------------------
export function memFs() {
  const files = new Map();
  const err = code => Object.assign(new Error('synthetic ' + code), { code });
  const fs = {
    files, failWrites: false, failJournal: false,
    async mkdir() {},
    async readFile(f) { if (!files.has(f)) throw err('ENOENT'); return files.get(f); },
    async writeFile(f, text, opts = {}) { if (fs.failWrites) throw err('EIO'); if (opts.flag === 'wx' && files.has(f)) throw err('EEXIST'); files.set(f, String(text)); },
    async appendFile(f, text) { if (fs.failJournal) throw err('EIO'); files.set(f, (files.get(f) ?? '') + text); },
    async open(f, flag) {
      if (fs.failWrites) throw err('EIO');
      if (flag === 'wx' && files.has(f)) throw err('EEXIST');
      let buf = '';
      return { async writeFile(t) { buf += t; }, async sync() {}, async close() { files.set(f, buf); } };
    },
    async rename(a, b) { if (fs.failWrites) throw err('EIO'); if (!files.has(a)) throw err('ENOENT'); files.set(b, files.get(a)); files.delete(a); },
    async unlink(f) { files.delete(f); },
  };
  return fs;
}

// wall: the machine's wall clock (can be moved); up: OS uptime seconds; mono: this process's performance.now();
// truth: real elapsed time, used only by the invariants, never by the code.
export function fakeClock(start = T0) {
  const t = { wall: start, up: 500000, mono: 1000, truth: 0 };
  return {
    t,
    clock: () => t.wall, uptime: () => t.up, monotonic: () => t.mono,
    advance(ms) { t.wall += ms; t.up += ms / 1000; t.mono += ms; t.truth += ms; },
    restartProcess() { t.mono = 1000 + (t.truth % 997); },
  };
}

export async function openGuard({ fs, c, config = {}, alerts = [] }) {
  return AutoReconnect.open({ dir: DIR, config, clock: c.clock, uptime: c.uptime, monotonic: c.monotonic, fs, alert: a => alerts.push(a) });
}
export const stateFile = path.join(DIR, 'auto-reconnect.json');
export const journalFile = path.join(DIR, 'auto-reconnect.jsonl');
export const journalLines = fs => (fs.files.get(journalFile) ?? '').split('\n').filter(Boolean).map(l => JSON.parse(l));

// A time relative to the wall clock, bucketed: every wait in the default config is at most 60 minutes, so two states
// that differ only in how far beyond 61 minutes a timestamp lies behave the same for the rest of a short exploration.
export const rel = (now, v) => { if (v === null || v === undefined) return null; const d = now - v; return d > 61 * MIN ? 'old' : d; };
export const relIso = (now, s) => s === null ? null : rel(now, Date.parse(s));
export function observeGuard(g, c, extra = {}) {
  const s = g.state, now = c.t.wall;
  if (!s) return { s: null, ...extra };
  return {
    v: s.version, in_flight: s.in_flight, src: s.in_flight_source, in_flight_since: relIso(now, s.in_flight_since),
    day: s.day === null ? null : s.day === pacificDay(now) ? 'today' : s.day < pacificDay(now) ? 'past' : 'future', attempts: s.attempts_day,
    last_attempt: relIso(now, s.last_attempt_at), up: s.last_attempt_uptime_s === null ? null : rel(c.t.up * 1000, s.last_attempt_uptime_s * 1000),
    outcome: s.last_outcome, verified: relIso(now, s.last_verified_auth_at), gen: s.failure_generation, cf: s.consecutive_failures, step: s.backoff_step,
    failing_since: relIso(now, s.failing_since), last_failure: relIso(now, s.last_failure_at), code: s.last_failure_code, person: s.person_needed,
    person_since: relIso(now, s.person_needed_since), af: s.alerted_failing, ap: s.alerted_person, reset_by: s.last_reset_by,
    mem_in_flight: g.inFlight, routes: g.routesOpen, lam: rel(c.t.mono, g.lastAttemptMono), lfm: rel(c.t.mono, g.lastFailureMono),
    ...extra,
  };
}

// ---- scriptable Playwright-shaped fakes ---------------------------------------------------------------------------
// A page whose surface is described by callbacks. Every action (click, fill, type, press, reload, close) is logged with
// the page's URL at the moment of the action, so a test can check where a value really went.
//   surface.url(): current URL;  surface.loc(selector) -> {count, visible, value, text};
//   surface.role(role, name) -> {visible, enabled};  surface.evaluate(fn, arg) -> value;  surface.onRead(): called on
//   every read (innerText/count/isVisible), so a test can change the page between a check and an action.
export function fakePage(surface, log = []) {
  const handlers = new Map();
  let closed = false;
  const read = () => surface.onRead?.();
  const act = (kind, name, value) => { log.push(value === undefined ? [kind, name, page.url()] : [kind, name, page.url(), value]); };
  const fromSpec = (name, spec) => {
    const loc = {
      async count() { read(); return spec().count ?? 0; },
      async isVisible() { read(); const s = spec(); return s.visible ?? (s.count ?? 0) > 0; },
      async isEnabled() { return spec().enabled ?? true; },
      async inputValue() { read(); return spec().value ?? ''; },
      async innerText() { read(); return spec().text ?? ''; },
      async allTextContents() { return []; },
      filter() { return loc; }, last() { return loc; }, first() { return loc; }, locator(s) { return fromSpec(name + ' ' + s, () => surface.loc(name + ' ' + s)); },
      async waitFor() {},
      async click() { act('click', name); surface.onAction?.('click', name); },
      async fill(v) { act('fill', name, v); }, async type(v) { act('type', name, v); }, async press(v) { act('press', name, v); },
      async evaluate() { act('evaluate', name); },
    };
    return loc;
  };
  const page = {
    log,
    url: () => surface.url(),
    isClosed: () => closed || !!surface.closed?.(),
    async close() { act('close', 'page'); closed = true; },
    async reload() { act('reload', 'page'); surface.onAction?.('reload', 'page'); },
    async bringToFront() {},
    async opener() { return surface.opener?.() ?? null; },
    on(ev, fn) { handlers.set(fn, ev); }, off(ev, fn) { handlers.delete(fn); },
    context() { return surface.context(); },
    mainFrame() { return page; },
    locator(sel) { return fromSpec(sel, () => surface.loc(sel)); },
    getByRole(role, opts = {}) { const name = `${role}:${opts.name}`; return fromSpec(name, () => surface.role(role, opts.name)); },
    getByText(t) { return fromSpec('text:' + t, () => surface.loc('text:' + t)); },
    async evaluate(fn, arg) { return surface.evaluate ? surface.evaluate(fn, arg) : undefined; },
    async exposeBinding() { throw new Error('fake page: exposeBinding not supported'); },
  };
  return page;
}
export const ACTION_KINDS_THAT_ENTER_OR_PRESS = new Set(['click', 'fill', 'type', 'press']);

