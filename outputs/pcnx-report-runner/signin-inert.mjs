// Dec 8 2026 (signin_inert_recovery). Seen live on Dec 8, 1:29 to 1:36 AM: after the laptop woke, the main window's
// signed-out PCNX sign-in page rendered without its stylesheet. On that page the Enterprise button is disabled, the system
// chooser heading (#niam-system-code-header) is visible and the chooser's PrimeNG dropdown trigger has no size, so the
// sign-in router finds nothing to act on: each 45 second pass ended `timeout`, restartOwnSignIn judged the page `routable`
// and never reloaded it, and every retry (5, 10, 20, 30 minutes) repeated the same nothing until a person clicked.
//
// This module holds the parts of the fix that are decisions, as pure functions (facts in, verdict out), plus the switch:
//  - inertVerdict: did a finished main-window routing pass leave an "inert" sign-in page (one routing cannot act on)?
//  - inertPageFacts: runs in the page, once, at the end of a pass that timed out; value-free facts only.
//  - inertFactsRecord: the Node-side sanitizer of what the page returned.
//  - quickAttemptWait: the retry timing with the one quick attempt after an inert failure.
// auth.mjs (the private router, signInRouted, restartOwnSignIn) and auto-reconnect.mjs (AutoReconnect.check / reserve)
// use them. Nothing here reads or writes a page except inertPageFacts, which only reads.
//
// Nobody has checked these rules against a real PCNX page in this state: the facts the decision used are recorded in the
// routing diagnostics (auth_session.last_task: inert, inert_why, inert_facts, action_ms, chooser_first_visible_ms) so the
// next live occurrence shows whether the real page matches.

// config.json signin_inert_recovery (boolean, default ON when absent): exactly false turns the recovery off (no reload of
// an inert page, no quick attempt); absent, true or any other value leaves it on. Every call sets the switch afresh (a later
// service or test never inherits an earlier setting), modelled on hold-policy.mjs configureSigninCluster. With it off the
// diagnostics are still recorded.
export const SIGNIN_INERT = { enabled: true };
export function configureSigninInert(cfg) {
  let on = true; try { on = cfg?.signin_inert_recovery !== false; } catch { on = true; }
  SIGNIN_INERT.enabled = on; return on;
}

// The last action a pass dispatched must be at least this long before the pass ended: a page that has just been acted on
// may still be changing (a popup opening, the provider replying); fifteen quiet seconds of nothing means nothing is coming.
export const INERT_ACTION_QUIET_MS = 15000;
// After a failed pass that left an inert page, the next automatic attempt may start this long after the failure instead of
// the normal gap and backoff, once per inert episode.
export const INERT_QUICK_RETRY_MS = 30000;
export const PCNX_HOME_URL = 'https://lasapcpcnx.netsmartcloud.com/#/home';
// Why a pass is not inert: the first rule (in this order) that failed. 'none' = inert.
export const INERT_WHY = Object.freeze(['route', 'reason', 'facts', 'home', 'authenticated', 'popup', 'other_page', 'dialog', 'login_overlay', 'form', 'discard', 'challenge', 'chooser', 'dropdown', 'choice', 'enterprise', 'recent_action', 'none']);

const nat = v => Number.isSafeInteger(v) && v >= 0;
// Follow-up 1 (Dec 8 2026): the system chooser is very likely itself a PrimeNG dialog (p-dialog-mask > p-dialog) that the
// routing fence exempts (auth.mjs surfaceFence: a dialog holding #niam-system-code-header is benign), so "no dialog at all"
// would make the rule a no-op on the real page. A dialog blocks the verdict only when the fence would refuse the page:
// no visible dialog, or the fence (the same page.evaluate(surfaceFence) === true that classify() and fenceClear() use)
// accepts it. Unknown or unreadable fence: refused, as before.
const dialogsAccepted = p => p.dialogs === 0 || (nat(p.dialogs) && p.fence_clear === true);
// Pure. f: value-free facts of one finished routing pass (see the private router in auth.mjs):
//   route 'main' | 'propagate'; reason: the pass's result reason; page: inertFactsRecord(...) or null when unreadable;
//   authenticated: true/false, anything else is unknown; own_popups_open, other_pages: counts; challenge_seen: boolean;
//   action_ms: dispatch times (ms from the start of the pass) of the actions the pass dispatched; end_ms: when it ended.
// Returns {inert, why}. Every rule must hold; anything unknown is not inert.
export function inertVerdict(f, { quietMs = INERT_ACTION_QUIET_MS } = {}) {
  const no = why => ({ inert: false, why });
  try {
    if (f?.route !== 'main') return no('route');
    if (f.reason !== 'timeout') return no('reason');
    const p = f.page;
    if (!p || typeof p !== 'object' || p.read !== true) return no('facts');
    if (p.home !== true) return no('home');
    if (f.authenticated !== false || p.logout_visible !== false) return no('authenticated');
    if (f.own_popups_open !== 0) return no('popup');
    if (f.other_pages !== 0) return no('other_page');
    if (!dialogsAccepted(p)) return no('dialog');
    if (p.login_overlay !== false) return no('login_overlay');
    if (p.form !== false) return no('form');
    if (p.discard !== false) return no('discard');
    if (f.challenge_seen !== false) return no('challenge');
    if (p.chooser_heading !== true) return no('chooser');
    if (p.dropdown_visible !== false) return no('dropdown');
    if (p.choice_visible !== false) return no('choice');
    if (p.enterprise_actionable !== false) return no('enterprise');
    const acts = f.action_ms;
    if (!Array.isArray(acts) || !acts.every(nat) || !nat(f.end_ms)) return no('facts');
    if (acts.length && f.end_ms - Math.max(...acts) < quietMs) return no('recent_action');
    return { inert: true, why: 'none' };
  } catch { return no('facts'); }
}

// Runs in the page, in one evaluation, at the end of a main-window pass that timed out. Never during the routing loop and
// never awaited by an action. Returns only booleans and small counts: no text, value, label, URL or name leaves the page.
// a: {enterprise: the Enterprise button's exact name, divine: [source, flags] of the DIVI choice pattern, home: Home URL}.
// Visibility follows Playwright's isVisible (a non-empty bounding box and not visibility:hidden), so the facts describe what
// the router's own locators saw. Selectors pierce open shadow roots like Playwright's CSS engine.
export function inertPageFacts(a) {
  const out = { read: false };
  try {
    const all = (root, selector) => {
      const found = [...root.querySelectorAll(selector)];
      for (const host of [root, ...root.querySelectorAll('*')]) if (host.shadowRoot) found.push(...all(host.shadowRoot, selector));
      return found;
    };
    const sized = e => { if (!e || !e.isConnected) return false; const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    const vis = e => sized(e) && getComputedStyle(e).visibility !== 'hidden';
    const norm = s => String(s || '').replace(/[​­]/g, '').replace(/\s+/g, ' ').trim();
    const named = (e, n) => { const l = e.getAttribute('aria-label'); return l !== null && norm(l) ? norm(l) === n : norm(e.matches('input') ? e.value : e.textContent) === n; };
    const enabled = e => !e.matches(':disabled') && e.getAttribute('aria-disabled') !== 'true' && !e.closest('[aria-disabled="true"],[inert]');
    const buttons = n => all(document, 'button,[role="button"],input[type="button" i],input[type="submit" i]').filter(e => named(e, n));
    const cap = (n, max = 9) => Math.min(max, n);
    const enterprise = [...buttons(a.enterprise), ...all(document, '#app-login-niam-unlock-button').filter(e => norm(e.textContent) === a.enterprise)];
    const dropdown = buttons('dropdown trigger');
    const re = new RegExp(a.divine[0], a.divine[1]);
    const matching = all(document, '*').filter(e => !e.matches('html,head,body,script,style,template,title,noscript') && re.test(norm(e.textContent)));
    const choices = matching.filter(e => !matching.some(o => o !== e && e.contains(o)));
    const dialogs = all(document, '[role="dialog"],[role="alertdialog"],dialog[open],.p-dialog,.p-dialog-mask,.p-confirm-dialog,.modal.show').filter(d => d.matches('dialog[open]') || vis(d));
    const heading = all(document, '#niam-system-code-header');
    // Follow-up 1: PCNX's "Logging you in..." overlay means a sign-in, possibly a person's, is completing. restartOwnSignIn
    // has its own rule for it (reload only when seen again LOGIN_TRANSITION_STUCK_MS later); the inert path never overrides it.
    const loginOverlay = dialogs.some(d => /Logging you in/i.test(norm(d.textContent)));
    const links = [...document.querySelectorAll('link[rel~="stylesheet" i]')];
    Object.assign(out, {
      home: location.href === a.home,
      enterprise_present: enterprise.length > 0,
      enterprise_visible: enterprise.some(vis),
      enterprise_enabled: enterprise.some(enabled),
      enterprise_actionable: enterprise.some(e => vis(e) && enabled(e)),
      chooser_heading: heading.some(vis),
      chooser_in_dialog: heading.some(h => dialogs.some(d => d.contains(h))),
      dropdown_present: dropdown.length > 0,
      dropdown_sized: dropdown.some(sized),
      dropdown_visible: dropdown.some(vis),
      choice_visible: choices.some(vis),
      dialogs: cap(dialogs.filter(d => !dialogs.some(o => o !== d && o.contains(d))).length),
      login_overlay: loginOverlay,
      form: all(document, '[id^="nxSubmitButton_"]').some(vis),
      discard: buttons('Discard').some(vis),
      logout_visible: buttons('Logout').some(vis),
      stylesheets: cap(document.styleSheets.length, 99),
      stylesheet_links: cap(links.length, 99),
      stylesheet_links_unloaded: cap(links.filter(l => l.sheet === null).length, 99),
      // Chromium keeps a sheet object for a stylesheet whose load failed, and reading its rules throws (SecurityError,
      // probed Dec 8 2026 on local fixtures; a cross-origin sheet throws too). Empty: readable with no rules.
      stylesheet_links_unreadable: cap(links.filter(l => { try { return !!l.sheet && (l.sheet.cssRules, false); } catch { return true; } }).length, 99),
      stylesheet_links_empty: cap(links.filter(l => { try { return !!l.sheet && l.sheet.cssRules.length === 0; } catch { return false; } }).length, 99),
    });
    out.read = true;
  } catch { out.read = false; }
  return out;
}

const BOOL_FACTS = ['home', 'enterprise_present', 'enterprise_visible', 'enterprise_enabled', 'enterprise_actionable', 'chooser_heading', 'chooser_in_dialog', 'dropdown_present', 'dropdown_sized', 'dropdown_visible', 'choice_visible', 'form', 'discard', 'logout_visible', 'login_overlay'];
const COUNT_FACTS = { dialogs: 9, stylesheets: 99, stylesheet_links: 99, stylesheet_links_unloaded: 99, stylesheet_links_unreadable: 99, stylesheet_links_empty: 99 };
// Node-side sanitizer: whatever the page returned, only these booleans and capped counts leave this function. A fact that
// is missing or of the wrong type is null (unknown), which inertVerdict reads as "not inert".
// fence: the routing fence's verdict on the same page (auth.mjs page.evaluate(surfaceFence)); fence_clear is true or false
// only when that call returned exactly a boolean, otherwise null (unknown).
export function inertFactsRecord(raw, fence) {
  const ok = !!raw && typeof raw === 'object' && raw.read === true;
  const out = { read: ok, fence_clear: ok && typeof fence === 'boolean' ? fence : null };
  for (const k of BOOL_FACTS) out[k] = ok && typeof raw[k] === 'boolean' ? raw[k] : null;
  for (const [k, max] of Object.entries(COUNT_FACTS)) out[k] = ok && nat(raw[k]) ? Math.min(max, raw[k]) : null;
  return out;
}

// Pure. The page half of the inert rule on a fresh inertFactsRecord: exact Home, no Logout, no dialog the fence refuses, no
// "Logging you in" overlay, no form or Discard, the
// chooser heading visible, neither the dropdown trigger nor the DIVI choice visible, Enterprise not visible-and-enabled.
// restartOwnSignIn re-reads it immediately before reloading a page marked inert.
export function inertPageHolds(p) {
  return !!p && p.read === true && p.home === true && p.logout_visible === false && dialogsAccepted(p) && p.login_overlay === false && p.form === false && p.discard === false &&
    p.chooser_heading === true && p.dropdown_visible === false && p.choice_visible === false && p.enterprise_actionable === false;
}

// Pure: the retry timing. today: the verdict AutoReconnect.check computes without this rule, before the daily budget, as
// {remaining, code, reason} or null (nothing to wait for); budget: the over-budget wait {remaining, code, reason} or null;
// quick: null (no quick attempt available, which is every non-inert input) or {since_failure_ms} for the one quick attempt
// of an inert episode. Returns the verdict to report, or null when an attempt is allowed now.
// Without `quick` this is exactly today's rule: the longer of today's wait and the budget's, the budget winning a tie.
// With `quick` the gap and backoff wait is cut to INERT_QUICK_RETRY_MS after the failure (never lengthened); the budget,
// and every refusal check() makes before it (in flight, verification pending), still apply.
export function quickAttemptWait(today, budget, quick, { quickMs = INERT_QUICK_RETRY_MS } = {}) {
  let best = today;
  // Only ever shortens today's wait: with nothing to wait for today, the quick rule adds no wait.
  if (best && quick && nat(quick.since_failure_ms)) {
    const remaining = quickMs - quick.since_failure_ms;
    if (remaining < best.remaining) best = remaining > 0 ? { remaining, code: best.code, reason: 'inert_retry' } : null;
  }
  if (budget && budget.remaining > 0 && (!best || budget.remaining >= best.remaining)) best = budget;
  return best;
}
