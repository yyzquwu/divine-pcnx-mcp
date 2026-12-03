// Support for proof-report*.test.mjs (invariants of the report area). Development-only; nothing in the service imports it.

// Independent model of America/Los_Angeles civil date (US rules since 2007): PDT (UTC-7) from the second Sunday of March at
// 10:00 UTC (02:00 PST) to the first Sunday of November at 09:00 UTC (02:00 PDT); PST (UTC-8) otherwise. Written from the rule,
// not from Intl, so it can check the Intl-based todayPacific.
const nthSunday = (y, month, n) => { const first = new Date(Date.UTC(y, month, 1)).getUTCDay(); return 1 + ((7 - first) % 7) + 7 * (n - 1); };
export function pacificDate(ms) {
  const y = new Date(ms).getUTCFullYear();
  const start = Date.UTC(y, 2, nthSunday(y, 2, 2), 10), end = Date.UTC(y, 10, nthSunday(y, 10, 1), 9);
  const offset = ms >= start && ms < end ? 7 : 8;
  return new Date(ms - offset * 3600000).toISOString().slice(0, 10);
}

// Runs fn with the global Date's no-argument constructor and Date.now fixed at ms (both used by todayPacific's default).
export function withFixedNow(ms, fn) {
  const Real = globalThis.Date;
  class Fixed extends Real { constructor(...a) { if (a.length) super(...a); else super(ms); } static now() { return ms; } }
  globalThis.Date = Fixed;
  try { return fn(); } finally { globalThis.Date = Real; }
}

export const isLeap = y => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
export const daysInMonth = (y, m) => [31, isLeap(y) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];
export const pad = (n, w = 2) => String(n).padStart(w, '0');
export const addDays = (iso, k) => new Date(Date.parse(iso) + k * 86400000).toISOString().slice(0, 10);

// Calls fn with console.error silenced (configureTitleOverrides logs every rejected entry).
export function quiet(fn) { const e = console.error; console.error = () => {}; try { return fn(); } finally { console.error = e; } }

// Every string leaf of a JSON-like value.
export function* strings(v) {
  if (typeof v === 'string') yield v;
  else if (Array.isArray(v)) for (const x of v) yield* strings(x);
  else if (v && typeof v === 'object') for (const x of Object.values(v)) yield* strings(x);
}
// Every number leaf.
export function* numbers(v) {
  if (typeof v === 'number') yield v;
  else if (Array.isArray(v)) for (const x of v) yield* numbers(x);
  else if (v && typeof v === 'object') for (const x of Object.values(v)) yield* numbers(x);
}

// A fake Playwright page for report-date-confirmation.mjs's Node-side logic. The browser-side functions passed to evaluate /
// evaluateAll are NOT run: env.known stands for what the in-page recognizer returned and env.browser for what the in-page
// activation returned. Every activation call (page.evaluate with an argument carrying `known`) is recorded with the env at that
// moment, so a test can check which Node-side conditions held when the acknowledgement was attempted.
export function fakeConfirmationPage(spec, request, dateText) {
  const env = { dialog: 'absent', form: true, dates: true, patient: true, basis: true, browser: true };
  const calls = [];
  const listeners = new Set();
  const textbox = name => ({
    count: async () => 1, isVisible: async () => true, elementHandle: async () => ({ name }),
    inputValue: async () => name === spec.patient ? (env.patient ? '' : 'X') : name === spec.start ? (env.dates ? dateText(request.start_date) : '01/01/1999') : name === spec.end ? (env.dates ? dateText(request.end_date) : '01/01/1999') : ''
  });
  const page = {
    env, calls,
    on: (ev, fn) => { if (ev === 'dialog') listeners.add(fn); },
    off: (ev, fn) => { listeners.delete(fn); },
    fireNative: () => { for (const fn of listeners) fn({}); },
    isClosed: () => false,
    url: () => 'https://lasapcpcnx.netsmartcloud.com/#/form/report',
    getByRole: (role, opts = {}) => role === 'textbox' ? textbox(opts.name) : { role },
    evaluateHandle: async () => ({ dispose: async () => {} }),
    evaluate: async (fn, arg) => {
      if (arg && Object.hasOwn(arg, 'known')) { calls.push({ known: arg.known, submission: arg.submission, env: { ...env } }); return env.browser; }
      return undefined;
    },
    locator: sel => {
      if (sel === '[role="dialog"]:visible,[role="alertdialog"]:visible') return {
        count: async () => env.dialog === 'absent' ? 0 : 1,
        evaluateAll: async (fn, arg) => env.dialog === 'warning' ? 'warning' : env.dialog === 'completion' && arg?.submission ? 'completion' : false,
        first: () => ({ waitFor: async () => {} })
      };
      if (sel === '[id^="nxSubmitButton_"]:visible') return { count: async () => env.form ? 1 : 2 };
      if (sel.startsWith('[id="nxSubmitButton_')) return { count: async () => sel === `[id="nxSubmitButton_${spec.form_id}"]:visible` ? 1 : 0 };
      if (sel === '.p-dropdown') return { filter: () => ({ locator: () => ({ innerText: async () => env.basis ? spec.date_bases?.[request.date_basis] ?? '' : 'Other basis', elementHandle: async () => ({}) }) }) };
      throw new Error('fake page: unexpected selector ' + sel);
    }
  };
  return page;
}
