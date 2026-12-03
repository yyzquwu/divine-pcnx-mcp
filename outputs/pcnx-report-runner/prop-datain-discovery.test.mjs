// Datain bug properties: read-only report discovery (discovery.mjs, discovery-expected.mjs, report-title-overrides.mjs).
// Browser interaction is replaced by small synthetic page objects that answer exactly the calls the code makes; the property
// is about the code's decision on what it observes. Invented data only. Node-only.
import test from 'node:test';
import assert from 'node:assert/strict';
import {fc} from './prop.mjs';
import {normalize, EXPECTED} from './discovery-expected.mjs';
import {validReportTitle, discoveryFilters, discoveryTargetIds, readVocabulary, vocabularyResult, VOCAB_MAX, MAX_SCAN, settleHome, bindForm, openForm} from './discovery.mjs';
import {validReportTitle as overrideTitle} from './report-title-overrides.mjs';
import {origin} from './report.mjs';

// ---- B-DOC-102: tolerated decorations only ----------------------------------------------------------------------------
const LABELS = [...new Set(Object.values(EXPECTED).flat().flatMap(g => g.variants))];
const WS = [' ', '  ', '\t', '\n', ' ', ' ', ' \t '];
const decorated = fc.record({
  label: fc.constantFrom(...LABELS), caseMask: fc.nat(), ws: fc.array(fc.constantFrom(...WS), {maxLength: 12}),
  lead: fc.constantFrom('', ' ', '\t'), colon1: fc.boolean(), star1: fc.nat({max: 2}), marker: fc.constantFrom('', ' (Required)', '(Optional)', ' (Conditionally Required)', ' (REQUIRED)'), star2: fc.nat({max: 2}), colon2: fc.boolean(), tail: fc.constantFrom('', ' ', '\n')
});
function decorate(d) {
  let i = 0;
  const body = [...d.label].map((c, k) => c === ' ' ? (d.ws[i++] ?? ' ') : (d.caseMask >> (k % 30)) & 1 ? c.toUpperCase() : c.toLowerCase()).join('');
  return d.lead + body + (d.colon1 ? ':' : '') + (d.star1 ? ' ' + '*'.repeat(d.star1) : '') + d.marker + '*'.repeat(d.star2) + (d.colon2 ? ' :' : '') + d.tail;
}
const edit = fc.record({label: fc.constantFrom(...LABELS), at: fc.nat(), ch: fc.constantFrom('x', 'Q', '7', '.', ',', ';', '(', ')', '/', '-', "'", '#')});
test('B-DOC-102 | for every expected label, case changes, whitespace changes (including NBSP and em space), a trailing colon, trailing asterisks and one trailing (Required)/(Optional)/(Conditionally Required) leave normalize unchanged, while inserting one letter, digit or punctuation mark inside the label, or a leading asterisk, changes it', () => {
  fc.assert(fc.property(decorated, d => { assert.equal(normalize(decorate(d)), normalize(d.label), JSON.stringify(decorate(d))); }),
    {examples: [[{label: 'Start Date', caseMask: 5, ws: [' '], lead: ' ', colon1: true, star1: 1, marker: ' (Required)', star2: 1, colon2: true, tail: ' '}]]});
  fc.assert(fc.property(edit, fc.boolean(), (e, leadingStar) => {
    const at = e.at % e.label.length, changed = leadingStar ? '*' + e.label : e.label.slice(0, at) + e.ch + e.label.slice(at);
    assert.notEqual(normalize(changed), normalize(e.label), changed);
  }));
});

// ---- B-DOC-103: vocabulary labels ---------------------------------------------------------------------------------------
const VOCAB_CHARS = new Set([...'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz', ' ', '&', '/', '(', ')', "'", '.', '_', '–', '-']);
const isAsciiLetter = c => /^[A-Za-z]$/.test(c);
const allowedLabel = t => typeof t === 'string' && t.length >= 1 && t.length <= 60 && isAsciiLetter(t[0]) && [...t].every(c => VOCAB_CHARS.has(c));
const optionText = fc.oneof(
  fc.constantFrom('Draft', 'Routed for Approval', 'Co-Signature – Draft Ready to Submit', 'Draft', 'Example, Alpha', 'a.b@example.invalid', '000999', 'Draft 2', '', '   ', 'Final', 'R&D / Other (x)', "O'Neil.", 'x'.repeat(60), 'y'.repeat(61), ' Spaced   label ', 'Ünder'),
  fc.string({unit: fc.constantFrom('a', 'B', ' ', '\t', '-', '1', ',', '–', '_', 'é', '@'), maxLength: 70})
);
test('B-DOC-103 | for every list of option texts the page holds (any characters, lengths, duplicates, more than the scan bound), the vocabulary that leaves discovery is exactly the first VOCAB_MAX distinct whitespace-normalised texts of the scanned options made of a letter then letters, spaces and & / ( ) \' . _ – - (at most 60 characters), and a forged page answer can only lose labels, never add one', () => {
  fc.assert(fc.property(fc.array(optionText, {maxLength: 240}), texts => {
    const scanned = texts.slice(0, MAX_SCAN).map(t => t.replace(/\s+/g, ' ').trim()), labels = [];
    let redacted = 0;
    for (const t of scanned) if (allowedLabel(t)) { if (!labels.includes(t) && labels.length < VOCAB_MAX) labels.push(t); } else if (t) redacted++;
    const got = vocabularyResult(readVocabulary(texts.map(t => ({textContent: t})), {scan: MAX_SCAN}));
    assert.deepEqual(got, {labels, redacted, total: texts.length});
  }));
  // The Node side re-validates whatever the page answers: the result is the allowed subsequence, at most VOCAB_MAX long.
  fc.assert(fc.property(fc.array(fc.oneof(optionText, fc.anything()), {maxLength: 40}), forged => {
    const got = vocabularyResult({labels: forged, redacted: 0, total: forged.length});
    assert.deepEqual(got.labels, forged.filter(allowedLabel).slice(0, VOCAB_MAX));
  }));
});

// ---- B-DOC-104: exact report titles -----------------------------------------------------------------------------------
const TITLE_CHARS = new Set([...'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789', ' ', '_', '/', '&', '(', ')', '.', '+', '-']);
const refTitle = t => typeof t === 'string' && t.length >= 3 && t.length <= 80 && [...t].every(c => TITLE_CHARS.has(c)) && t === t.trim() && !t.includes('  ') && /[A-Za-z]/.test(t);
const titleText = fc.oneof(
  fc.string({unit: fc.constantFrom('A', 'z', '2', ' ', '+', '_', '/', '&', '(', ')', '.', '-', '[', ']', ',', ':', '#', "'", 'é', '\t', ' '), minLength: 0, maxLength: 84}),
  fc.integer({min: 1, max: 4}).chain(k => fc.constantFrom(2, 3, 80, 81).map(n => 'Ab+'.repeat(30).slice(0, n - (k % 2)))),
  fc.constantFrom('FY2023+ Contract Performance', 'Documents Requiring Co_Signature', 'Report [Draft]', ' Leading', 'Trailing ', 'Two  spaces', '123', '+++', 'Abc'),
  fc.anything()
);
test('B-DOC-104 | for every input, the discovery title rule accepts it iff it is a string of 3 to 80 characters from letters, digits, space and _ / & ( ) . + -, has a letter, no leading, trailing or double space; and the title-override validator agrees on every input', () => {
  fc.assert(fc.property(titleText, t => {
    assert.equal(validReportTitle(t), refTitle(t), JSON.stringify(t));
    assert.equal(overrideTitle(t), validReportTitle(t));
  }), {examples: [['FY2023+ Contract Performance'], ['Report [Draft]']]});
});

// ---- B-DOC-108: request bodies ------------------------------------------------------------------------------------------
const reqValue = fc.oneof(fc.constantFrom(...discoveryTargetIds), fc.constantFrom('CHECK-EFT', 'check-eft ', '', 'Problem List Reminder Report', 'FY2023+ Report', 'Bad [title]'), fc.anything());
const body = fc.oneof(
  fc.record({report: reqValue, title: reqValue, diagnose_labels: fc.oneof(fc.boolean(), fc.anything()), other: fc.anything()}, {requiredKeys: []}),
  fc.anything()
);
function refFilters(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  if ('diagnose_labels' in v && typeof v.diagnose_labels !== 'boolean') return null;
  const keys = Object.keys(v).filter(k => k !== 'diagnose_labels');
  if (keys.length !== 1) return null;
  const extra = v.diagnose_labels === true ? {diagnose_labels: true} : {};
  if (keys[0] === 'report') return discoveryTargetIds.includes(v.report) ? {report: 'report-discovery', target: v.report, programs: ['ALL'], format: 'json', ...extra} : null;
  if (keys[0] === 'title') return refTitle(v.title) ? {report: 'report-discovery', target: 'title', title: v.title, programs: ['ALL'], format: 'json', ...extra} : null;
  return null;
}
test('B-DOC-108 | for every request body, discovery accepts it iff it has exactly one of a catalogued report id or a valid exact title, no other key besides a boolean diagnose_labels, and then returns exactly those job filters; everything else is INVALID_REQUEST', () => {
  fc.assert(fc.property(body, v => {
    let got; try { got = discoveryFilters(v); } catch (e) { assert.equal(e.code, 'INVALID_REQUEST'); got = null; }
    assert.deepEqual(got, refFilters(v));
  }), {examples: [[{report: 'check-eft', title: 'Problem List Reminder Report'}], [{}], [{title: 'FY2023+ Report', diagnose_labels: true}]]});
});

// Synthetic Home search: each result row has the name of its Undock button and its cell texts. The fake answers the calls
// openForm makes (fill, row filter by Undock button, count, exact getByText count, click) and records clicks.
function searchPage(results, form) {
  const log = {clicks: 0, fills: []};
  const rows = has => results.filter(r => r.undock === has.button);
  const p = {
    getByRole(role, o = {}) {
      if (role === 'textbox') return {fill: async v => { log.fills.push(v); }};
      if (role === 'button') return {button: o.name.replace(/^Undock /, '')};
      if (role === 'row') return {filter: ({has}) => {
        const m = () => rows(has);
        return {first: () => ({waitFor: async () => {}}), count: async () => m().length,
          getByText: (t, {exact}) => ({count: async () => m().flatMap(r => r.cells).filter(c => exact ? c === t : c.includes(t)).length, click: async () => { log.clicks++; }})};
      }};
      throw new Error(`unexpected role ${role}`);
    },
    locator: () => ({first: () => ({waitFor: async () => {}, getAttribute: async () => 'nxSubmitButton_USER_Report114'}), count: async () => 1, waitFor: async () => {}})
  };
  return {p, log};
}
const FORM = 'Documents in Draft and for Co Signature';
const resultRow = fc.record({undock: fc.constantFrom(FORM, FORM + ' Report', 'Problem List Reminder Report'), cells: fc.array(fc.constantFrom(FORM, FORM.toUpperCase(), FORM + ' Report', 'Report', FORM + ' (copy)'), {minLength: 1, maxLength: 2})});
test('B-DOC-108 | for every list of Home search results, strict title discovery clicks a result iff exactly one row carries the form\'s own Undock button and exactly one of its cells is the exact title; otherwise nothing is clicked and the error is REPORT_TITLE_AMBIGUOUS for several matches and REPORT_NOT_FOUND for none', async () => {
  await fc.assert(fc.asyncProperty(fc.array(resultRow, {maxLength: 3}), async results => {
    const {p, log} = searchPage(results, FORM), matched = results.filter(r => r.undock === FORM), exact = matched.flatMap(r => r.cells).filter(c => c === FORM).length;
    let code = null; try { await openForm(p, FORM, {strict: true}); } catch (e) { code = e.code; }
    const want = matched.length === 1 && exact === 1 ? null : matched.length > 1 || (matched.length === 1 && exact > 1) ? 'REPORT_TITLE_AMBIGUOUS' : 'REPORT_NOT_FOUND';
    assert.equal(code, want, JSON.stringify(results));
    assert.equal(log.clicks, want === null ? 1 : 0);
  }), {examples: [[[{undock: FORM, cells: [FORM]}, {undock: FORM, cells: [FORM]}]], [[]]]});
});

// ---- B-DOC-105: Home is polled after Discard ----------------------------------------------------------------------------
// One state per probe of the page; the last state persists. Reasons as discovery.mjs names them.
const REASON = {form: 'form still open', discard: 'form still open', dialog: 'dialog open', notHome: 'not at Home', signedOut: 'not signed in', changed: 'changed', closed: 'changed', origin: 'changed', unreadable: 'page unreadable', hang: 'read timed out'};
const FATAL = new Set(['changed', 'closed', 'origin', 'unreadable', 'hang']);
function homePage(states) {
  let k = -1;
  const st = () => states[Math.min(k, states.length - 1)];
  const p = {isClosed: () => st() === 'closed', url: () => st() === 'origin' ? 'https://other.invalid/#/home' : st() === 'notHome' ? `${origin}/#/forms` : `${origin}/#/home`,
    locator: () => ({count: async () => st() === 'dialog' ? 1 : 0})};
  const other = {};
  const r = {get page() { k++; return st() === 'changed' ? other : p; }, ctx: 'ctx', isAuthenticated: async () => st() !== 'signedOut'};
  const anySubmit = {count: () => st() === 'hang' ? new Promise(() => {}) : st() === 'unreadable' ? Promise.reject(new Error('detached')) : Promise.resolve(st() === 'form' ? 1 : 0)};
  const discard = {count: async () => st() === 'discard' ? 1 : 0};
  return {r, p, anySubmit, discard, probes: () => k + 1};
}
const nonFatal = fc.constantFrom('form', 'discard', 'dialog', 'notHome', 'signedOut');
const homeCase = fc.oneof(
  fc.tuple(fc.array(nonFatal, {maxLength: 6}), fc.constantFrom('home', 'changed', 'closed', 'origin', 'unreadable')).map(([pre, last]) => ({pre, last, settleMs: 5000})),
  fc.tuple(fc.array(nonFatal, {maxLength: 2}), fc.constantFrom('form', 'dialog', 'notHome', 'signedOut', 'hang')).map(([pre, last]) => ({pre, last, settleMs: 120}))
);
test('B-DOC-105 | for every sequence of page states after Discard, settleHome returns success iff a clean Home is observed before any fatal state and before the deadline, a fatal state (page or origin changed, closed, unreadable, a read that never settles) ends it with that reason, and a state that never clears is reported by its own reason at the deadline', async () => {
  await fc.assert(fc.asyncProperty(homeCase, async ({pre, last, settleMs}) => {
    const {r, p, anySubmit, discard, probes} = homePage([...pre, last]);
    const began = performance.now(), got = await settleHome(r, p, 'ctx', anySubmit, discard, {settleMs, pollMs: 1});
    assert.equal(got, last === 'home' ? null : REASON[last], JSON.stringify({pre, last}));
    if (last === 'home' || FATAL.has(last)) assert.equal(probes(), pre.length + 1);
    else assert.ok(performance.now() - began >= settleMs - 5);
    assert.ok(performance.now() - began < settleMs + 1000);
  }), {numRuns: Number(process.env.PCNX_PROP_TIMED_RUNS ?? 40), examples: [[{pre: ['form', 'dialog'], last: 'home', settleMs: 5000}]]});
});

// ---- B-DOC-106: Discard ownership is bound to the element instance discovery opened -------------------------------------
test('B-DOC-106 | for every sequence of page changes after a form is opened (replaced by a new form with the same id, hidden, removed, shown again), the ownership check is true exactly while the element discovery opened is the one the Process locator resolves to and is still attached', async () => {
  const change = fc.constantFrom('replace', 'remove', 'hide', 'restoreOriginal', 'detachOriginal', 'none');
  await fc.assert(fc.asyncProperty(fc.array(change, {maxLength: 8}), async changes => {
    const original = {isConnected: true, id: 'nxSubmitButton_USER_Report114'};
    let current = original;
    const handleOf = el => ({el, evaluate: async fn => fn(el)});
    const process = {elementHandle: async () => handleOf(current), count: async () => current ? 1 : 0,
      evaluate: async (fn, h) => { if (!current) throw new Error('no element'); return fn(current, h.el); }};
    const owned = await bindForm(process);
    assert.equal(await owned(), true);
    for (const c of changes) {
      if (c === 'replace') { if (current) current.isConnected = false; current = {isConnected: true, id: original.id}; }
      if (c === 'remove') { if (current) current.isConnected = false; current = null; }
      if (c === 'hide') current = null;
      if (c === 'restoreOriginal') { if (original.isConnected) current = original; }
      if (c === 'detachOriginal') { original.isConnected = false; if (current === original) current = null; }
      assert.equal(await owned(), current === original && original.isConnected, JSON.stringify(changes));
    }
  }), {examples: [[['replace']], [['hide', 'restoreOriginal']]]});
});
