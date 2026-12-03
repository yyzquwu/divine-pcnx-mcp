// Datain bug properties: patient identity (identity-match.mjs name keys, sage-client-search.mjs request, match and hold).
// Invented names and ids only. Node-only; the Sage lookup runs against a synthetic page and runner.
import test, {after, before} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fc} from './prop.mjs';
import {inputNameKey, sourceNameKey} from './identity-match.mjs';
import {validateSageRequest, sageCriteria, sageIdentityMatch, sageClientLookup} from './sage-client-search.mjs';
import {ReportError, origin} from './report.mjs';

let dir;
before(async () => { dir = await mkdtemp(path.join(tmpdir(), 'prop-datain-identity-')); });
after(async () => { await rm(dir, {recursive: true, force: true}); });

// ---- B-DOC-141: pcnx_match name keys -------------------------------------------------------------------------------------
// Letters that decompose under NFKD to an ASCII letter plus marks (the documented accent rule), and plain ASCII.
const PLAIN = ['a', 'b', 'd', 'e', 'i', 'l', 'n', 'o', 'r', 's', 't', 'u', 'y'];
const ACCENT = {'é': 'e', 'è': 'e', 'ñ': 'n', 'ü': 'u', 'Å': 'A', 'ó': 'o', 'Ç': 'C', 'ã': 'a'};
// Letters with no NFKD decomposition: real name letters (Danish/Norwegian, Polish, Vietnamese, German, Icelandic).
const OPAQUE = ['ø', 'Ø', 'ł', 'Ł', 'đ', 'Đ', 'ß', 'æ', 'þ'];
const word = alphabet => fc.array(fc.constantFrom(...alphabet), {minLength: 2, maxLength: 7}).map(a => a.join(''));
// A person: first name, optional middle names, a surname of one or two parts joined by a hyphen or a space.
const person = alphabet => fc.record({first: word(alphabet), middle: fc.array(word(alphabet), {maxLength: 2}), last: fc.array(word(alphabet), {minLength: 1, maxLength: 2}), joint: fc.constantFrom('-', ' ')});
// Reference folding: decompose, drop combining marks, lower case, drop spaces, hyphens and apostrophes. Other letters are kept.
const fold = s => s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[\s'-]/g, '');
const stripAccents = s => [...s].map(c => ACCENT[c] ?? c).join('');
const flip = (s, m) => [...s].map((c, i) => (m >> (i % 30)) & 1 ? c.toUpperCase() : c.toLowerCase()).join('');
const spaced = (s, n) => s.replace(/ /g, ' '.repeat(1 + (n % 3)));
// Every documented way of typing the same person.
function forms(x, m, n) {
  const last = x.last.join(x.joint), firstPlus = [x.first, ...x.middle].join(' ');
  const out = [{last_name: last, first_name: firstPlus}, {last_name: x.last.join(''), first_name: x.first}, {name: `${last}, ${firstPlus}`}, {name: `${flip(stripAccents(last), m)},${spaced(flip(firstPlus, m), n)}`}];
  if (x.last.length === 1 || x.joint === '-') out.push({name: `  ${spaced(flip(firstPlus, m), n)} ${flip(last, m >> 3)} `});
  return out;
}
test('B-DOC-141 | for every person (accented first, middle and hyphenated or two-part surnames), every documented input form (fields, "Last, First", "First Middle Last", any case, accents dropped, extra spaces) gives the same name key as the saved "LAST,FIRST MIDDLE"; and two people whose folded first given name or surname differ never share a key', () => {
  const alphabet = [...PLAIN, ...Object.keys(ACCENT)];
  fc.assert(fc.property(person(alphabet), fc.nat(), fc.nat(), (x, m, n) => {
    const saved = sourceNameKey(`${x.last.join(x.joint).toUpperCase()},${[x.first, ...x.middle].join(' ').toUpperCase()}`);
    assert.ok(saved);
    for (const f of forms(x, m, n)) assert.equal(inputNameKey(f), saved, JSON.stringify(f));
  }), {examples: [[{first: 'José', middle: ['Ann'], last: ['Pérez', 'Lóp'], joint: '-'}, 3, 1]]});
  fc.assert(fc.property(person(alphabet), person(alphabet), (x, y) => {
    fc.pre(fold(x.first) !== fold(y.first) || fold(x.last.join('')) !== fold(y.last.join('')));
    assert.notEqual(inputNameKey({last_name: x.last.join(x.joint), first_name: x.first}), inputNameKey({last_name: y.last.join(y.joint), first_name: y.first}));
  }));
});
// Reference folding with the explicit table for letters that have no decomposition (the fix's rule, written independently
// of identity-match.mjs): two names that differ after this folding are different names.
const OPAQUE_FOLD = {ø: 'o', Ø: 'o', ł: 'l', Ł: 'l', đ: 'd', Đ: 'd', ß: 'ss', æ: 'ae', þ: 'th'};
const foldT = s => fold([...s].map(c => OPAQUE_FOLD[c] ?? c).join(''));
// Other scripts: whole letters (Cyrillic including й and ё, Greek, Han, Arabic, Hebrew, Hangul, Devanagari with vowel signs).
const OTHER = ['д', 'и', 'й', 'е', 'ё', 'α', 'β', 'ά', '李', '王', '娜', 'ب', 'س', 'ש', 'ל', '김', '민', 'क', 'कि', 'का'];
test('B-DOC-141 DEFECT-DATAIN-13 | PROVED-BOUNDED (fixed Dec 3 2026) | two people whose names differ after folding (accents removed; ø, ł, đ, ß, æ, þ folded to o, l, d, ss, ae, th) never share a name key, and a name and its folded spelling always do', () => {
  fc.assert(fc.property(person([...PLAIN, ...OPAQUE]), person([...PLAIN, ...OPAQUE]), (x, y) => {
    fc.pre(foldT(x.first) !== foldT(y.first) || foldT(x.last.join('')) !== foldT(y.last.join('')));
    assert.notEqual(inputNameKey({last_name: x.last.join(x.joint), first_name: x.first}), inputNameKey({last_name: y.last.join(y.joint), first_name: y.first}));
  }), {examples: [[{first: 'ana', middle: [], last: ['Đang'], joint: '-'}, {first: 'ana', middle: [], last: ['ang'], joint: '-'}]]});
  fc.assert(fc.property(person([...PLAIN, ...OPAQUE, ...Object.keys(ACCENT)]), x => {
    const k = inputNameKey({last_name: x.last.join(x.joint), first_name: x.first});
    assert.ok(k);
    assert.equal(sourceNameKey(`${foldT(stripAccents(x.last.join(x.joint))).toUpperCase()},${foldT(stripAccents(x.first)).toUpperCase()}`), k);
  }));
});
test('B-DOC-141 DEFECT-DATAIN-13 | PROVED-BOUNDED (fixed Dec 3 2026) | names in other scripts are kept as letters: such a name has a key, equals only itself (any case), and never equals a name that differs in a letter', () => {
  fc.assert(fc.property(person(OTHER), person(OTHER), (x, y) => {
    const kx = inputNameKey({last_name: x.last.join(x.joint), first_name: x.first}), ky = inputNameKey({last_name: y.last.join(y.joint), first_name: y.first});
    assert.ok(kx && ky);
    assert.equal(sourceNameKey(`${x.last.join(x.joint).toUpperCase()},${x.first.toUpperCase()}`), kx);
    assert.equal(kx === ky, x.first.toLowerCase() === y.first.toLowerCase() && x.last.join('').toLowerCase() === y.last.join('').toLowerCase());
  }), {examples: [[{first: 'на', middle: [], last: ['ли'], joint: '-'}, {first: 'на', middle: [], last: ['лй'], joint: '-'}]]});
  assert.notEqual(inputNameKey({name: '李, 娜'}), inputNameKey({name: '王, 伟'}));
  assert.equal(inputNameKey({name: '李, 娜'}), '李|娜');
});
// Guard for the DEFECT-DATAIN-13 fix: a frozen copy of the pcnx_match name keys as they were before Dec 3 2026
// (identity-match.mjs:15-28 at 7d0cf98). For every ASCII input (letters, digits, spaces, tabs, commas, hyphens, apostrophes,
// periods, a trailing "(PATID)") the saved-name key and both input keys must be byte-for-byte the old ones, null included.
const OLD_LETTERS = s => String(s ?? '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z\s,-]/g, '');
const OLD_TOKENS = s => OLD_LETTERS(s).split(/[\s-]+/).filter(Boolean);
const OLD_SOURCE = raw => { const s = String(raw ?? '').replace(/\(\s*\d+\s*\)\s*$/, ''), i = s.indexOf(','); if (i < 1) return null; const last = OLD_TOKENS(s.slice(0, i)).join(''), first = OLD_TOKENS(s.slice(i + 1))[0]; return last && first ? `${last}|${first}` : null; };
const OLD_INPUT = r => {
  if (r.last_name !== undefined || r.first_name !== undefined) { const last = OLD_TOKENS(r.last_name).join(''), first = OLD_TOKENS(r.first_name)[0]; return last && first ? `${last}|${first}` : null; }
  if (r.name === undefined) return null; if (String(r.name).includes(',')) return OLD_SOURCE(r.name);
  const w = OLD_LETTERS(r.name).split(/\s+/).filter(x => x.replace(/-/g, '')); if (w.length < 2) return null;
  const last = w.at(-1).replace(/-/g, ''), first = OLD_TOKENS(w[0])[0]; return last && first ? `${last}|${first}` : null;
};
const A_WORD = fc.stringMatching(/^[A-Za-z]{1,9}$/);
const A_SURNAME = fc.oneof(fc.constantFrom('Doe', 'SMITH', "O'Brien", 'De La Cruz', 'VAN DYKE', 'Smith-Jones', 'Mc Donald', 'St. John', "D'Angelo", 'Lee', 'del Rio', 'Le', 'Ng'), A_WORD, fc.tuple(A_WORD, fc.constantFrom('-', ' ', "'"), A_WORD).map(([a, j, b]) => a + j + b));
const A_GIVEN = fc.oneof(fc.constantFrom('Ana', 'MARY ANN', 'Jo Ann', 'John Q.', 'Anne-Marie', 'J.', 'Maria del Carmen', 'JR'), A_WORD, fc.tuple(A_WORD, A_WORD).map(([a, b]) => `${a} ${b}`));
const A_SUFFIX = fc.constantFrom('', ' JR', ' Jr.', ' SR', ' II', ' III', ' (000999)', ' ( 000999 )', ' 2nd');
const A_GAP = fc.constantFrom(' ', '  ', '\t', ', ', ',');
const A_ANY = fc.stringMatching(/^[A-Za-z0-9 \t,\-'.()]{0,30}$/);
const A_TEXT = fc.oneof(A_ANY, fc.tuple(A_SURNAME, A_GAP, A_GIVEN, A_SUFFIX, fc.boolean()).map(([l, g, f, s, firstLast]) => firstLast ? `${f} ${l}${s}` : `${l}${g}${f}${s}`));
test('B-DOC-141 DEFECT-DATAIN-13 | guard: for every ASCII name (particles, hyphens, apostrophes, suffixes, middle names, any case, extra spaces and tabs, both name orders, digits, punctuation, a trailing chart number) the saved-name key and both input keys are byte-for-byte the pre-fix keys', () => {
  fc.assert(fc.property(A_TEXT, fc.oneof(A_SURNAME, A_ANY), fc.oneof(A_GIVEN, A_ANY), (text, last, first) => {
    assert.equal(sourceNameKey(text), OLD_SOURCE(text), text);
    assert.equal(inputNameKey({name: text}), OLD_INPUT({name: text}), text);
    assert.equal(inputNameKey({last_name: last, first_name: first}), OLD_INPUT({last_name: last, first_name: first}), `${last} | ${first}`);
    assert.equal(inputNameKey({last_name: last}), OLD_INPUT({last_name: last}));
  }), {examples: [["O'Brien, Jo Ann (000999)", 'De La Cruz', 'Ana Maria'], ['  ana   sample ', 'St. John', 'J.'], ['Doe,,', '-', ',']]});
});
test('DEFECT-DATAIN-13 pin | fixed Dec 3 2026: "Đang, Ana" and "Ang, Ana" have different pcnx_match keys; "Søren" and "Sren" too; and "Ørsted" matches a saved "ORSTED"', () => {
  assert.equal(inputNameKey({name: 'Đang, Ana'}), 'dang|ana');
  assert.equal(inputNameKey({name: 'Ang, Ana'}), 'ang|ana');
  assert.notEqual(inputNameKey({last_name: 'Lee', first_name: 'Søren'}), inputNameKey({last_name: 'Lee', first_name: 'Sren'}));
  assert.equal(inputNameKey({last_name: 'Lee', first_name: 'Søren'}), sourceNameKey('LEE,SOREN'));
  assert.equal(inputNameKey({name: 'Ørsted, Ana'}), sourceNameKey('ORSTED,ANA'));
  assert.equal(inputNameKey({name: 'Đang, Ana'}), sourceNameKey('DANG,ANA'));
  assert.equal(inputNameKey({name: 'Strauß, Æsa'}), sourceNameKey('STRAUSS,AESA'));
});

// ---- B-DOC-232: Admission Client Search request and strict identity -------------------------------------------------------
const nameWord = fc.array(fc.constantFrom('A', 'n', 'a', 'e', 'L', 'o', "'", '-'), {minLength: 1, maxLength: 6}).map(a => a.join('')).filter(w => /[A-Za-z]/.test(w));
const multi = fc.array(nameWord, {minLength: 1, maxLength: 3});
const gap = fc.constantFrom(' ', '  ', '\t', ' \t ');
const dob = fc.date({min: new Date('1940-01-01T00:00:00Z'), max: new Date('2010-12-31T00:00:00Z'), noInvalidDate: true}).map(d => d.toISOString().slice(0, 10));
test('B-DOC-232 | for every request whose names contain inner spaces, the lookup request is accepted with trimmed names, PCNX is searched by the first word of each name only, and a candidate carrying only those first words is never a unique match, while the candidate carrying the full names and DOB as "LAST,FIRST" on one Patient ID is', () => {
  fc.assert(fc.property(multi, multi, gap, dob, fc.integer({min: 1, max: 999999}), (last, first, g, d, id) => {
    const v = validateSageRequest({action: 'sage_lookup', last_name: ` ${last.join(g)} `, first_name: first.join(g), dob: d});
    assert.deepEqual(v, {action: 'sage_lookup', last_name: last.join(g), first_name: first.join(g), dob: d});
    const c = sageCriteria(v);
    assert.deepEqual(c, {last_name: last[0], first_name: first[0], dob: d});
    const patid = String(id), row = name => ({name, source_patid: patid.padStart(6, '0'), patid, dob: d, source_dob: d});
    const full = sageIdentityMatch(v, [row(`${last.join(' ').toUpperCase()},${first.join(' ').toUpperCase()}`)], true);
    assert.equal(full.status, 'unique_name_dob_match'); assert.equal(full.source_patid, patid.padStart(6, '0'));
    const dropped = [...last.slice(1), ...first.slice(1)].some(w => /[A-Za-z0-9]/.test(w));
    if (dropped) assert.notEqual(sageIdentityMatch(v, [row(`${c.last_name.toUpperCase()},${c.first_name.toUpperCase()}`)], true).status, 'unique_name_dob_match');
  }), {examples: [[['De', 'Leon'], ['Ana', 'Maria'], ' ', '1990-01-02', 999]]});
});

// ---- B-DOC-233: a retained cleanup hold keeps the original search error code ----------------------------------------------
// Synthetic runner and task page: the page is on clean Home, then the injected failure is thrown by the first browser read of
// the search, and every later read (the cleanup's) fails too, so the task must be released with requiredHome.
function lookupRig(failure, releaseError) {
  const page = () => {
    const throwing = new Proxy({}, {get: () => async () => { throw failure; }});
    return {url: () => `${origin}/#/home`, isClosed: () => false, getByRole: () => throwing, locator: () => throwing};
  };
  const released = [];
  const r = {page: null, busy: false, ctx: {},
    async open() { r.page = page(); }, async status() { return {state: 'ready'}; }, async guardReportForm() {},
    async acquireTaskPage() { return {page: page(), async release(o) { released.push(o); if (releaseError) throw releaseError; }}; }};
  return {r, released};
}
const code = fc.oneof(fc.constantFrom('SAGE_GRID_CHANGED', 'SAGE_GRID_INCOMPLETE', 'SAGE_GRID_UNSTABLE', 'SAGE_ID_UNVERIFIED', 'SAGE_SEARCH_SURFACE_CHANGED', 'SAGE_SEARCH_NOT_EMPTY', 'SAGE_PAGINATION_STALLED', 'SAGE_SEARCH_RESPONSE_FAILED', 'SAGE_SEARCH_COMPLETION_UNVERIFIED', 'SAGE_FORM_AMBIGUOUS', 'SEARCH_CHANGED', 'FORM_OPEN'),
  fc.stringMatching(/^[A-Z][A-Z_]{2,24}$/));
test('B-DOC-233 | for every search failure (any bounded Sage code, or an unexpected error) and every release outcome, the lookup releases the task once with requiredHome, clears busy, and rethrows the original error; when the release must hold the window, the hold error is thrown and carries the original search code', async () => {
  await fc.assert(fc.asyncProperty(code, fc.boolean(), fc.constantFrom('ok', 'report', 'plain'), async (c, isReport, rel) => {
    const failure = isReport ? new ReportError(c, 'search failed', 409) : new Error(`unexpected ${c}`);
    const holdMsg = 'The task page was preserved for review.';
    const releaseError = rel === 'ok' ? null : rel === 'report' ? new ReportError('TASK_PAGE_HELD', holdMsg, 409) : new Error(holdMsg);
    const {r, released} = lookupRig(failure, releaseError);
    let thrown; try { await sageClientLookup(r, {action: 'sage_lookup', last_name: 'Example', first_name: 'Alpha', dob: '2000-01-02'}, 'prop-233', dir, () => {}); } catch (e) { thrown = e; }
    assert.deepEqual(released, [{requiredHome: true}]); assert.equal(r.busy, false);
    if (!releaseError) { assert.equal(thrown, failure); return; }
    assert.equal(thrown, releaseError);
    assert.equal(thrown.message, isReport ? `${holdMsg} Search stopped: ${c}.` : holdMsg);
    if (rel === 'report') assert.equal(thrown.code, 'TASK_PAGE_HELD');
  }), {examples: [['SAGE_GRID_INCOMPLETE', true, 'report']]});
});
