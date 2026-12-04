// Datain invariants for report discovery and catalog plumbing: discovery.mjs (pure parts), discovery-expected.mjs,
// catalog-plans-drafts.mjs, report-plans-drafts.mjs, derived-columns.mjs. Invented data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {fc, product, RUNS} from './prop.mjs';
import {discoveryFilters, discoveryTargetIds, historyForms, billingForms, titleForms, titleAliases, validReportTitle, exportFormatHints,
  readOptions, readVocabulary, readSelectVocabulary, readForm, readDropdownNames, vocabularyResult, VOCAB_LABEL, VOCAB_MAX, SUBMIT_ID} from './discovery.mjs';
import {EXPECTED, expectedFor, allowedOptions, normalize, BUTTONS} from './discovery-expected.mjs';
import {newReports, rowColumns, requiredColumns, endDateReports, todayPacific, patientDomainDefinitions, patientNameFields} from './catalog-plans-drafts.mjs';
import {SUBMIT_ID as PLAN_SUBMIT_ID, pinFormId, scopeField} from './report-plans-drafts.mjs';
import {derivedSources, derivedValue, fallbackSql, fallbackValue, registerReadFunctions} from './derived-columns.mjs';
import {reports} from './catalog.mjs';
import {ReportError, provider, programs} from './report.mjs';

// ---- discovery request classification ---------------------------------------------------------------------------------
// Argument (discovery.mjs:42-53): a non-object is refused; diagnose_labels must be boolean; exactly one other key, report or
// title; report must be one of discoveryTargetIds; title must pass validReportTitle. Every other input throws INVALID_REQUEST,
// so the classification is total and nothing unknown is guessed into a target.
test('INV-DATAIN-60 | PROVED-BY-ARGUMENT | discovery request classification is total and fail-closed: any input becomes a known target or a validated exact title, or is refused', () => {
  const inArb = fc.oneof(fc.anything(), fc.record({report: fc.oneof(fc.constantFrom(...discoveryTargetIds, 'census', 'title', ''), fc.anything())}, {requiredKeys: []}),
    fc.record({title: fc.oneof(fc.constantFrom(...Object.values(billingForms), 'Problem List Reminder Report', 'x', ' Batch Status Report', 'A  B report'), fc.string({maxLength: 90})), diagnose_labels: fc.oneof(fc.boolean(), fc.anything())}, {requiredKeys: ['title']}));
  fc.assert(fc.property(inArb, v => {
    let r;
    try { r = discoveryFilters(v); } catch (e) { assert.ok(e instanceof ReportError && e.code === 'INVALID_REQUEST'); return; }
    assert.equal(r.report, 'report-discovery'); assert.deepEqual(r.programs, ['ALL']); assert.equal(r.format, 'json');
    if (r.target === 'title') assert.ok(validReportTitle(r.title) && r.title === v.title); else assert.ok(discoveryTargetIds.includes(r.target) && r.target === v.report);
    assert.ok(!('diagnose_labels' in r) || r.diagnose_labels === true);
  }));
});

test('INV-DATAIN-61 | PROVED-EXHAUSTIVE | every catalogued form title and alias is a valid exact title, and every alias points at a catalogued title form', () => {
  // Domain: the 2 history, 11 billing, 2 title forms and 3 aliases.
  const titles = [...Object.values(historyForms), ...Object.values(billingForms), ...Object.values(titleForms), ...Object.keys(titleAliases)];
  assert.equal(titles.length, 18);
  for (const t of titles) assert.ok(validReportTitle(t), t);
  for (const k of Object.values(titleAliases)) assert.ok(k in titleForms);
  assert.equal(new Set(titles).size, titles.length);
});

// Domain: every key of EXPECTED (16 report layouts), every label variant. expectedFor maps each normalised phrase to the FIRST
// group that lists it (discovery-expected.mjs:64), so a phrase listed by two groups would be silently attributed to one of them.
// No layout has such a phrase, so the label->parameter classification is a function. An unknown key has no phrases at all
// (:62), so title discovery of an uncatalogued layout matches no control and opens no list (discovery.mjs:539).
test('INV-DATAIN-62 | PROVED-EXHAUSTIVE | label classification is unambiguous for every catalogued report layout and empty for an unknown one (an unknown layout is never guessed)', () => {
  let n = 0;
  for (const [key, groups] of Object.entries(EXPECTED)) {
    const owner = new Map();
    groups.forEach((g, i) => g.variants.forEach(v => { const p = normalize(v); assert.ok(!owner.has(p) || owner.get(p) === i, `${key}: "${p}" in groups ${owner.get(p)} and ${i}`); owner.set(p, i); n++; }));
    const e = expectedFor(key);
    assert.equal(e.phrases.length, e.groupOf.length);
    assert.equal(new Set(e.phrases).size, e.phrases.length);
    e.phrases.forEach((p, i) => assert.equal(owner.get(p), e.groupOf[i]));
    assert.equal(e.phrases.length, owner.size);
    assert.equal(new Set(groups.map(g => g.name)).size, groups.length, `${key}: duplicate group name`);
  }
  // Unknown keys give no phrases; Object.prototype names make expectedFor throw (a refusal, not a guess). The only caller path that
  // can see such a name is a title alias lookup (discovery.mjs:57), which yields a function and so no phrases.
  for (const k of [null, undefined, '', 'title', 'census', 'no-such-report']) assert.deepEqual(expectedFor(k).phrases, [], String(k));
  for (const k of ['toString', '__proto__', 'constructor', 'hasOwnProperty']) { let ph = []; try { ph = expectedFor(k).phrases; } catch (e) { assert.ok(e instanceof TypeError); } assert.deepEqual(ph, [], k); if (validReportTitle(k)) assert.deepEqual(expectedFor(titleAliases[k]).phrases, [], k); }
  assert.ok(n > 300);
});

// Domain: every policy used in EXPECTED plus 'field', 'never', 'count', 'vocabulary', 'provider', 'program'. Only the agency
// name, the connector's own site list or the group's fixed choices can ever be returned as an option; lists that are only
// counted or never opened return nothing. Each allowed option is distinct after normalisation and matchable by the in-page
// option normaliser (readOptions lower-cases and collapses whitespace only).
test('INV-DATAIN-63 | PROVED-EXHAUSTIVE | an opened list can only ever return the agency, a catalogued site or a fixed choice, and each allowed option is distinct and matchable', () => {
  const policies = [...new Set([...Object.values(EXPECTED).flat().map(g => JSON.stringify(g.policy)), ...['field', 'never', 'count', 'vocabulary', 'provider', 'program'].map(p => JSON.stringify(p))])].map(s => JSON.parse(s));
  for (const pol of policies) {
    const a = allowedOptions(pol), universe = Array.isArray(pol) ? pol : [provider, ...programs];
    if (['field', 'never', 'count', 'vocabulary'].includes(pol)) assert.deepEqual(a.canon, []);
    if (pol === 'provider') assert.deepEqual(a.canon, [provider]);
    for (const c of a.canon) assert.ok(universe.includes(c));
    assert.equal(new Set(a.norm).size, a.norm.length);
    for (const [i, c] of a.canon.entries()) {
      const r = readOptions([{textContent: `  ${c.toUpperCase()} \n`}], {allowed: a.norm, scan: 200});
      assert.deepEqual(r.hits, [i], c);
    }
  }
});

// Argument (discovery.mjs:397-406): readOptions touches at most max.scan elements, pushes an index k only when the element text
// normalises to allowed[k] and k is not yet listed, and counts everything else. So hits are distinct valid indexes in first-seen
// page order and no page text leaves; total is the element count. Cross-check on random option lists.
test('INV-DATAIN-64 | PROVED-BY-ARGUMENT | reading an opened list returns only indexes of allowed options, each once, in page order, within the scan bound', () => {
  const allowed = allowedOptions('program').norm;
  const textArb = fc.oneof(fc.constantFrom(...[provider, ...programs]), fc.constantFrom('Sample,Ana (000999)', '', ' ', 'DIVI', '000999'), fc.string({maxLength: 12}));
  fc.assert(fc.property(fc.array(textArb, {maxLength: 30}), fc.integer({min: 0, max: 40}), (texts, scan) => {
    const r = readOptions(texts.map(textContent => ({textContent})), {allowed, scan});
    assert.equal(r.total, texts.length);
    assert.ok(r.hits.every(k => Number.isInteger(k) && k >= 0 && k < allowed.length));
    assert.equal(new Set(r.hits).size, r.hits.length);
    const seen = texts.slice(0, scan).map(t => allowed.indexOf(t.replace(/\s+/g, ' ').trim().toLowerCase()));
    assert.deepEqual(r.hits, [...new Set(seen.filter(k => k >= 0))]);
    assert.equal(r.other, seen.filter(k => k < 0).length);
  }));
});

// Argument (discovery.mjs:411-430): readVocabulary and readSelectVocabulary keep a label only when it passes the same regex as
// VOCAB_LABEL (a letter, then letters, spaces and & / ( ) ' . _ - and the en dash; at most 60 characters) and at most 20 of them;
// vocabularyResult re-applies VOCAB_LABEL and the bounds in Node to whatever the page returned. So no returned vocabulary label
// can hold a digit (date, id) or a comma ("Last, First"), whatever the page or a tampered page answer contains.
test('INV-DATAIN-65 | PROVED-BY-ARGUMENT | vocabulary labels that leave the page never contain a digit or comma, are at most 60 characters and at most 20 in number, even from a tampered page answer', () => {
  const textArb = fc.oneof(fc.constantFrom('Draft', 'Routed for Approval', 'Co-Signature – Draft Ready to Submit', 'Sample, Ana', 'Final 2026', '01/02/2026', '000999', 'A'.repeat(61), "O'Draft (x)"), fc.string({maxLength: 70}));
  fc.assert(fc.property(fc.array(textArb, {maxLength: 40}), fc.anything(), (texts, junk) => {
    const els = texts.map(textContent => ({textContent}));
    for (const got of [readVocabulary(els, {scan: 200}), vocabularyResult(readVocabulary(els, {scan: 200})), vocabularyResult(junk), vocabularyResult({labels: texts, redacted: -1, total: 1e9})]) {
      assert.ok(got.labels.length <= VOCAB_MAX);
      for (const l of got.labels) { assert.ok(typeof l === 'string' && VOCAB_LABEL.test(l) && !/[\d,]/.test(l) && l.length <= 60, l); }
    }
    const v = vocabularyResult(junk);
    assert.ok(Number.isSafeInteger(v.redacted) && v.redacted >= 0 && v.redacted <= 1000 && Number.isSafeInteger(v.total) && v.total >= 0 && v.total <= 100000);
  }));
  // The in-page copy uses the same pattern as the Node constant (it must be self-contained, so it is a copy).
  for (const f of [readVocabulary, readSelectVocabulary]) assert.ok(f.toString().includes(VOCAB_LABEL.source.replace(/\//g, '\\/')) || f.toString().includes(VOCAB_LABEL.source));
});

// The in-page label normaliser (copied into readForm, readDropdownNames and readSelectVocabulary because they run inside the
// page) must be the same function as discovery-expected.mjs normalize, or a label would match in one place and not the other.
// readSelectVocabulary exposes it: a select is matched exactly when normalize(label) is among the names.
test('INV-DATAIN-66 | TESTED | the in-page label normaliser agrees with the Node normaliser on arbitrary label text (colons, asterisks, required/optional markers, whitespace)', () => {
  const piece = fc.constantFrom('Document Status', ' ', ':', '*', '**', ' (Required)', '(Optional)', ' (Conditionally Required)', '\n', 'A', 'select', ': *');
  fc.assert(fc.property(fc.array(piece, {maxLength: 7}).map(a => a.join('')), fc.array(piece, {maxLength: 7}).map(a => a.join('')), (label, other) => {
    const sel = t => ({labels: [{textContent: t}], getAttribute: () => null, options: [{textContent: 'Draft'}]});
    fc.pre(normalize(other) !== ''); // group variants are never blank
    const want = normalize(label) === normalize(other);
    const r = readSelectVocabulary([sel(label)], {names: [normalize(other)], scan: 200});
    assert.equal(r.matched === 1, want, JSON.stringify([label, other]));
  }), {numRuns: RUNS > 200 ? RUNS : 2000});
  // readForm and readDropdownNames carry the identical expression (report-discovery.test.mjs also compares the bind blocks).
  const expr = /const norm = s => String\(s == null \? '' : s\)[^\n]*;/;
  const src = [readSelectVocabulary, readForm, readDropdownNames].map(f => f.toString().match(expr)?.[0]);
  assert.ok(src[0]); assert.equal(src[1], src[0]); assert.equal(src[2], src[0]);
});

// Argument: SUBMIT_ID's character classes are letters, digits, '_', '[' and ']' only (discovery.mjs:433), so an id it accepts
// cannot contain a quote, backslash or whitespace and is safe inside [id="..."] selectors (discovery.mjs:454, 463). The copy in
// report-plans-drafts.mjs must stay identical (it cannot import discovery.mjs).
test('INV-DATAIN-67 | PROVED-BY-ARGUMENT | a pinned Process control id can never break out of the attribute selector it is used in, and both copies of the grammar are identical', () => {
  assert.equal(PLAN_SUBMIT_ID.source, SUBMIT_ID.source); assert.equal(PLAN_SUBMIT_ID.flags, SUBMIT_ID.flags);
  fc.assert(fc.property(fc.oneof(fc.string({maxLength: 40}), fc.constantFrom('nxSubmitButton_USER_Report100', 'nxSubmitButton_[MSO]USER_Report79', 'nxSubmitButton_x1"]', 'nxSubmitButton_Report1 ', 'nxSubmitButton_Report1234567')).map(s => s.startsWith('nxSubmitButton_') ? s : 'nxSubmitButton_' + s), id => {
    if (SUBMIT_ID.test(id)) assert.match(id, /^nxSubmitButton_[A-Za-z0-9_[\]]+$/);
  }), {numRuns: RUNS > 200 ? RUNS : 2000});
});

// Domain: visible submit controls {0, 1, 2} x their id {valid, valid with [MSO] prefix, quote-injected, too many digits, null}
// x the wait for a first control {resolves, times out}: 30 cases. Only one visible control with a valid id yields a form id
// (the suffix); everything else is UNEXPECTED_OPEN_FORM and nothing is clicked (the fake page has no click method).
test('INV-DATAIN-68 | PROVED-EXHAUSTIVE | a catalog form id is pinned only from exactly one visible Process control with a well-formed id; anything else is refused without a click', async () => {
  let n = 0;
  for (const [count, id, waits] of product([0, 1, 2], ['nxSubmitButton_USER_Report114', 'nxSubmitButton_[MSO]USER_Report79', 'nxSubmitButton_x"] , *', 'nxSubmitButton_Report1234567', null], [true, false])) {
    const loc = {first: () => ({waitFor: async () => { if (!waits || count === 0) throw new Error('timeout'); }, getAttribute: async () => id}), count: async () => count};
    const p = {locator: sel => { assert.equal(sel, '[id^="nxSubmitButton_"]:visible'); return loc; }};
    const ok = waits && count === 1 && id !== null && SUBMIT_ID.test(id);
    if (ok) assert.equal(await pinFormId(p, {timeout: 1}), id.slice('nxSubmitButton_'.length));
    else await assert.rejects(pinFormId(p, {timeout: 1}), e => e instanceof ReportError && e.code === 'UNEXPECTED_OPEN_FORM');
    n++;
  }
  assert.equal(n, 30);
});

// Domain: every catalog report and every date basis it accepts (catalog.mjs; report.mjs:48 accepts exactly the keys of
// date_bases). For each report with a date_field, every accepted basis has a scope column, so dateScope is never silently
// skipped for a basis the catalog offers.
test('INV-DATAIN-69 | PROVED-EXHAUSTIVE | every accepted date basis of a report with a spec-driven date field has a date-scope column', () => {
  let n = 0;
  for (const spec of reports.filter(s => s.date_field)) {
    for (const basis of spec.date_bases ? Object.keys(spec.date_bases) : [undefined]) { const f = scopeField(spec, {date_basis: basis}); assert.ok(typeof f === 'string' && f.length, `${spec.id}/${basis}`); n++; }
    if (typeof spec.date_field === 'object') assert.deepEqual(Object.keys(spec.date_field).sort(), Object.keys(spec.date_bases).sort());
  }
  assert.equal(n, 3);
});

test('INV-DATAIN-70 | PROVED-EXHAUSTIVE | the plans/drafts catalog tables agree: each new report is in the catalog, derived status columns are required columns, patient domains name a new report and only their own fields as dates', () => {
  // Domain: the constant tables of catalog-plans-drafts.mjs (2 reports, 2 domains).
  const ids = newReports.map(r => r.id);
  for (const r of newReports) { const c = reports.find(x => x.id === r.id); assert.ok(c, r.id); assert.equal(c.form, r.form); }
  for (const [rep, cols] of Object.entries(rowColumns)) { assert.ok(ids.includes(rep)); for (const s of cols.status) assert.ok(requiredColumns[rep].includes(s), `${rep} status ${s}`); }
  for (const b of ['next-review', 'next-update']) for (const c of rowColumns['problem-list-reminder'].end_date({date_basis: b})) assert.ok(requiredColumns['problem-list-reminder'].includes(c));
  assert.deepEqual([...endDateReports].sort(), Object.keys(rowColumns).sort());
  for (const d of Object.values(patientDomainDefinitions)) { assert.ok(ids.includes(d.report)); for (const k of d.dates) assert.ok(k in d.fields); }
  for (const k of Object.keys(patientNameFields)) assert.ok(ids.includes(k));
});

// Domain: every whole hour of 2026 and 2027 (17,520 instants). Independent reference: US Pacific time is UTC-8, except UTC-7
// from 2 AM local on the second Sunday of March to 2 AM local on the first Sunday of November (rule in force since 2007).
test('INV-DATAIN-71 | PROVED-EXHAUSTIVE | todayPacific gives the Pacific calendar date for every hour of 2026-2027, including both daylight-saving switch days', () => {
  const nthSunday = (y, m, k) => { const d = new Date(Date.UTC(y, m, 1)); return 1 + ((7 - d.getUTCDay()) % 7) + 7 * (k - 1); };
  let n = 0;
  for (const y of [2026, 2027]) {
    const dstStart = Date.UTC(y, 2, nthSunday(y, 2, 2), 10), dstEnd = Date.UTC(y, 10, nthSunday(y, 10, 1), 9);
    for (let t = Date.UTC(y, 0, 1); t < Date.UTC(y + 1, 0, 1); t += 36e5) {
      const off = t >= dstStart && t < dstEnd ? 7 : 8;
      assert.equal(todayPacific(new Date(t)), new Date(t - off * 36e5).toISOString().slice(0, 10), new Date(t).toISOString());
      n++;
    }
  }
  assert.equal(n, 17520);
});

test('INV-DATAIN-72 | PROVED-BY-ARGUMENT | export format hints are a sorted, duplicate-free subset of the known format words, whatever text the form shows', () => {
  // Argument (discovery.mjs:32-36): only regex captures of the fixed word list are added to a Set, lower-cased, then sorted.
  const words = ['pdf', 'csv', 'xls', 'xlsx', 'excel', 'html', 'rtf', 'doc', 'docx', 'word', 'xml', 'tif', 'tiff'];
  fc.assert(fc.property(fc.array(fc.oneof(fc.string(), fc.constantFrom('Export to PDF', 'csv,XLSX', 'Word/Excel', 'Sample, Ana'), fc.anything()), {maxLength: 6}), texts => {
    const r = exportFormatHints(texts).offered_by_form;
    assert.deepEqual(r, [...new Set(r)].sort());
    assert.ok(r.every(w => words.includes(w)));
  }));
});

// ---- derived-columns.mjs ----------------------------------------------------------------------------------------------
// Domain: report in {the 4 derived reports, census, an unknown id} x field {status, site, loc} x current {'', 'Open'} x for each
// source column named anywhere in derivedSources, its value in {absent, '', '  ', ' Closed ', 'A  B'} (2 distinct columns:
// 5^2 = 25): 6 x 3 x 2 x 25 = 900 cases. The derived value is the generic value when present, else the first listed column
// with a non-blank value (whitespace-normalised), else the generic value; the row is never changed (frozen) and the same
// input always gives the same output.
test('INV-DATAIN-73 | PROVED-EXHAUSTIVE | derivation is deterministic, never changes a source column, prefers the generic value and otherwise takes the first non-blank listed column', () => {
  const cols = [...new Set(Object.values(derivedSources).flatMap(f => Object.values(f).flat()))];
  assert.deepEqual(cols.sort(), ['Contracting Provider Program', 'Form Status', 'Status']);
  const vals = [undefined, '', '  ', ' Closed ', 'A  B'];
  let n = 0;
  for (const [report, field, current, ...vs] of product([...Object.keys(derivedSources), 'census', 'no-such-report'], ['status', 'site', 'loc'], ['', 'Open'], ...cols.map(() => vals))) {
    const row = Object.freeze(Object.fromEntries(cols.map((c, i) => [c, vs[i]]).filter(([, v]) => v !== undefined)));
    const before = JSON.stringify(row), got = derivedValue(report, field, row, current);
    const listed = derivedSources[report]?.[field] ?? [], first = listed.map(c => String(row[c] ?? '').replace(/\s+/g, ' ').trim()).find(Boolean);
    assert.equal(got, current || first || current);
    assert.equal(derivedValue(report, field, row, current), got);
    assert.equal(JSON.stringify(row), before);
    n++;
  }
  assert.equal(n, 6 * 3 * 2 * 125);
});

const sqlDerived = (db, report, field, stored, row) => {
  db.exec('DELETE FROM rows');
  db.prepare('INSERT INTO rows VALUES (?,?,?)').run(field === 'status' ? stored : '', field === 'site' ? stored : '', JSON.stringify(row));
  return db.prepare(`SELECT ${fallbackSql(report, field)} v FROM rows`).get().v;
};
const fallbackDb = () => { const db = registerReadFunctions(new DatabaseSync(':memory:')); db.exec('CREATE TABLE rows(status TEXT, site TEXT, d TEXT)'); return db; };

// Domain: the 4 derived reports x their listed fields (6 report/field pairs) x stored column {'', 'Open'} x each listed column's
// value in {absent, '', '  ', 'Closed', ' Closed ', 'A B'} (values whose only whitespace is single spaces): 6 x 2 x 6^k cases.
// The read-time SQL fallback equals what ingest would have derived. Run in real node:sqlite.
test('INV-DATAIN-74 | PROVED-EXHAUSTIVE | for values whose only whitespace is single spaces, the read-time SQL fallback returns exactly what ingest derives', () => {
  const db = fallbackDb(), vals = [undefined, '', '  ', 'Closed', ' Closed ', 'A B'];
  let n = 0;
  try {
    for (const [report, f] of Object.entries(derivedSources)) for (const [field, listed] of Object.entries(f)) for (const stored of ['', 'Open']) for (const vs of product(...listed.map(() => vals))) {
      const row = Object.fromEntries(listed.map((c, i) => [c, vs[i]]).filter(([, v]) => v !== undefined));
      assert.equal(sqlDerived(db, report, field, stored, row), derivedValue(report, field, row, stored) ?? '', JSON.stringify({report, field, stored, row}));
      n++;
    }
  } finally { db.close(); }
  assert.equal(n, 6 * 2 * 6);
  assert.equal(fallbackSql('census', 'status'), 'status'); // no listed source: the stored column as is
});

// DEFECT-DATAIN-08 (fixed Dec 3 2026): ingest normalises with /\s+/ -> ' ' and trim (derived-columns.mjs norm). Before the
// fix the read-time fallback used SQLite TRIM, which removes only spaces at the ends, so a legacy row whose 'Form Status' was
// "Closed\t", "A  B" or "\n" was read as "Closed\t" / "A  B" / "\n" and a status filter for "Closed" missed it. The fallback
// now calls the same norm through the connection function pcnx_norm (registerReadFunctions), so it returns what ingest
// derives for any stored text. Domain (exhaustive): the 6 (report, field) pairs x stored column {'', 'Open'} x every string of
// length 0 to 4 over {a, b, space, tab, LF, NBSP} (1,555 strings) as the listed column's value, plus an absent column:
// 6 x 2 x 1,556 = 18,672 cases. Each SQL result equals derivedValue (?? '') and the exported replay function fallbackValue.
// Random cross-check: any Unicode text with mixed whitespace (CR, LF, tab, NBSP, U+2028, BOM, ideographic space).
test('INV-DATAIN-75 | PROVED-BOUNDED | fixed Dec 3 2026 | the read-time SQL fallback returns what ingest would have derived for every source value', () => {
  const db = fallbackDb(), alphabet = ['a', 'b', ' ', '\t', '\n', ' '], strings = [''];
  for (let len = 1, layer = ['']; len <= 4; len++) { layer = layer.flatMap(p => alphabet.map(c => p + c)); strings.push(...layer); }
  assert.equal(strings.length, 1555);
  let n = 0;
  try {
    for (const [report, f] of Object.entries(derivedSources)) for (const [field, listed] of Object.entries(f)) for (const stored of ['', 'Open']) for (const value of [undefined, ...strings]) {
      const row = value === undefined ? {} : {[listed[0]]: value};
      const sql = sqlDerived(db, report, field, stored, row);
      assert.equal(sql, derivedValue(report, field, row, stored) ?? '', JSON.stringify({report, field, stored, row}));
      assert.equal(sql, fallbackValue(report, field, row, stored));
      n++;
    }
    const ws = fc.constantFrom(' ', '  ', '\t', '\n', '\r\n', ' ', ' ', '﻿', '　', '\v', '\f');
    const text = fc.array(fc.oneof(fc.string({unit: 'grapheme', maxLength: 6}), ws), {maxLength: 6}).map(a => a.join(''));
    fc.assert(fc.property(fc.constantFrom(...Object.entries(derivedSources).flatMap(([r, f]) => Object.keys(f).map(k => [r, k]))), fc.constantFrom('', 'Open'), text, ([report, field], stored, value) => {
      const row = {[derivedSources[report][field][0]]: value};
      const sql = sqlDerived(db, report, field, stored, row);
      assert.equal(sql, derivedValue(report, field, row, stored) ?? '');
      assert.equal(sql, fallbackValue(report, field, row, stored));
    }));
  } finally { db.close(); }
  assert.equal(n, 6 * 2 * 1556);
  for (const v of ['Closed\t', 'A  B', '\n']) { const db2 = fallbackDb(); try { assert.equal(sqlDerived(db2, 'discharge-reason', 'status', '', {'Form Status': v}), derivedValue('discharge-reason', 'status', {'Form Status': v}, '') ?? ''); } finally { db2.close(); } }
});
test('DEFECT-DATAIN-08 pin | fixed Dec 3 2026: the SQL fallback now removes tabs, newlines and double spaces the way ingest does', () => {
  const db = fallbackDb();
  try {
    assert.deepEqual(['Closed\t', 'A  B', '\n'].map(v => sqlDerived(db, 'discharge-reason', 'status', '', {'Form Status': v})), ['Closed', 'A B', '']);
    assert.deepEqual(['Closed\t', 'A  B', '\n'].map(v => derivedValue('discharge-reason', 'status', {'Form Status': v}, '')), ['Closed', 'A B', '']);
    assert.deepEqual(['Closed\t', 'A  B', '\n'].map(v => fallbackValue('discharge-reason', 'status', {'Form Status': v}, '')), ['Closed', 'A B', '']);
  } finally { db.close(); }
});

// Frozen copy of derived-columns.mjs fallbackSql at 2df5613 (before DEFECT-DATAIN-08), the guard's oracle. Plain SQLite: no
// connection function needed.
const frozenLit = c => `'$.${JSON.stringify(c).replace(/'/g, "''")}'`;
const frozenFallbackSql = (report, field) => {
  const cols = derivedSources[report]?.[field];
  return cols?.length ? `COALESCE(NULLIF(${field},''),${cols.map(c => `NULLIF(TRIM(json_extract(d,${frozenLit(c)})),'')`).join(',')},'')` : field;
};
const frozenDerived = (db, report, field, stored, row) => {
  db.exec('DELETE FROM rows');
  db.prepare('INSERT INTO rows VALUES (?,?,?)').run(field === 'status' ? stored : '', field === 'site' ? stored : '', JSON.stringify(row));
  return db.prepare(`SELECT ${frozenFallbackSql(report, field)} v FROM rows`).get().v;
};
// Guard for DEFECT-DATAIN-08: every value that the pre-fix fallback already read correctly (its only whitespace is the space
// character, with no run of two or more spaces between other characters; leading and trailing spaces of any length) reads
// exactly as before, for all 12 (report, field) pairs including reports and fields without a listed column, both stored
// values, and the stored column itself. Exhaustive over strings of length 0 to 5 from {a, space, comma, '(', '0'} that meet
// the condition, plus random clinical-looking text (staff names with credentials and numbers, dates, phone numbers,
// addresses, dosage lines, parentheses) joined by single spaces.
test('DEFECT-DATAIN-08 guard | PROVED-BOUNDED | values whose only whitespace the pre-fix fallback handled (single spaces inside, any spaces at the ends) read exactly as before the fix', () => {
  const now = fallbackDb(), before = new DatabaseSync(':memory:'); before.exec('CREATE TABLE rows(status TEXT, site TEXT, d TEXT)');
  const covered = s => !/[^\S ]/.test(s) && !/\S {2,}\S/.test(s);
  const pairs = [...product([...Object.keys(derivedSources), 'census', 'unknown'], ['status', 'site'])];
  const check = (report, field, stored, row) => assert.equal(sqlDerived(now, report, field, stored, row), frozenDerived(before, report, field, stored, row), JSON.stringify({report, field, stored, row}));
  const listedCol = (report, field) => derivedSources[report]?.[field]?.[0] ?? 'Form Status';
  let n = 0, domain = [];
  try {
    const alphabet = ['a', ' ', ',', '(', '0'], strings = [''];
    for (let len = 1, layer = ['']; len <= 5; len++) { layer = layer.flatMap(p => alphabet.map(c => p + c)); strings.push(...layer); }
    domain = strings.filter(covered);
    for (const [report, field] of pairs) for (const stored of ['', 'Open', ' Open ']) for (const value of domain) { check(report, field, stored, {[listedCol(report, field)]: value}); n++; }
    const token = fc.oneof(
      fc.constantFrom('Closed', 'Draft', 'Final', 'Routed for Approval', 'SMITH, JANE LCSW', 'DOE, JOHN (000999)', 'ACSW #12', '01/05/2026', '(555) 010-0000',
        '405 W Sample Blvd, Ste A+4', 'Group: Relapse Prevention', 'Buprenorphine 8 mg SL BID', '[000999]', 'Ph.D.', 'N/A', '-', '#', 'é', '中文'),
      fc.string({unit: 'grapheme', minLength: 1, maxLength: 5}).filter(s => !/\s/.test(s)));
    const value = fc.tuple(fc.array(token, {maxLength: 5}), fc.nat({max: 3}), fc.nat({max: 3})).map(([ts, l, r]) => ' '.repeat(l) + ts.join(' ') + ' '.repeat(r));
    fc.assert(fc.property(fc.constantFrom(...pairs), fc.constantFrom('', 'Open'), value, ([report, field], stored, v) => {
      assert.ok(covered(v)); check(report, field, stored, {[listedCol(report, field)]: v});
    }));
  } finally { now.close(); before.close(); }
  assert.equal(n, 12 * 3 * domain.length);
  assert.ok(domain.length > 2000 && domain.includes(' a(0 ') && domain.includes('  a  ') && !domain.includes('a  0'), String(domain.length));
});

test('INV-DATAIN-76 | PROVED-EXHAUSTIVE | the fallback SQL is built only from constant column names: every listed column is a plain label and each expression is a fixed string per (report, field)', () => {
  // Domain: all (report, field) pairs of derivedSources plus two reports without sources, for status and site (12 pairs).
  for (const [report, field] of product([...Object.keys(derivedSources), 'census', 'unknown'], ['status', 'site'])) {
    const s = fallbackSql(report, field);
    assert.equal(fallbackSql(report, field), s);
    assert.ok(s === field || s.startsWith(`COALESCE(NULLIF(${field},''),`), s);
  }
  for (const c of Object.values(derivedSources).flatMap(f => Object.values(f).flat())) assert.match(c, /^[A-Za-z ]+$/);
  void BUTTONS;
});
