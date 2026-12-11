// Bug properties of the report area: request validation, header checks, download classification, failure diagnostics.
// Node only (no browser). Generators and helpers come from prop.mjs and the invariant agent's proof-report-support.mjs.
// Records already proved by proof-report-*.test.mjs are not repeated here (see reports\bugs-report.md for the mapping).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, open, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { fc, RUNS } from './prop.mjs';
import { createHash } from 'node:crypto';
import { deflateRawSync, crc32 } from 'node:zlib';
import { validate, ReportError, programs, dateText, headerMatches, readExport, workbookVerdict, WORKBOOK_PARTS, MAX_EXPORT_BYTES } from './report.mjs';
import { reports, reportById } from './catalog.mjs';
import { key } from './store.mjs';
import { isBlankProgramRequest, isBlankProgramBatch } from './program-scope.mjs';
import { headerChecks, readCatalogHeader, MAX_MATCHES } from './report-header.mjs';
import { reportFailure, reportCode } from './report-diagnostics.mjs';
import { REFUSAL_CODES } from './auto-reconnect.mjs';
import { withFixedNow, addDays, daysInMonth, pad } from './proof-report-support.mjs';

const NOW = Date.UTC(2026, 11, 3, 20, 0, 0); // 2026-12-03 12:00 Pacific
const TODAY = '2026-12-03';
const V = x => withFixedNow(NOW, () => validate(x));
const outcome = x => { try { return { ok: V(x) }; } catch (e) { return { err: e }; } };
const ids = reports.map(r => r.id);
const KEYS = ['report', 'start_date', 'end_date', 'programs', 'format', 'date_basis'];
const realDate = d => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) && +d.slice(5, 7) >= 1 && +d.slice(5, 7) <= 12 && +d.slice(8) >= 1 && +d.slice(8) <= daysInMonth(+d.slice(0, 4), +d.slice(5, 7));
const days = (a, b) => (Date.parse(b) - Date.parse(a)) / 86400000;

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-213. Reference validator written from the README rules (unknown sites, reversed or over-long ranges, wrong bases and
// extra parameters are rejected; ALL alone; BLANK only where allowed). date_basis is generated as a string or absent only: an
// array basis is DEFECT-REPORT-01 (fixed Dec 3 2026; proof-report-validate.test.mjs INV-REPORT-07) and is not re-tested here.
function reference(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  if (Object.keys(v).some(k => !KEYS.includes(k))) return null;
  const spec = reportById(v.report); if (!spec) return null;
  if (spec.date_bases ? !(typeof v.date_basis === 'string' && Object.hasOwn(spec.date_bases, v.date_basis)) : v.date_basis !== undefined) return null;
  if (!realDate(v.start_date) || !realDate(v.end_date) || v.start_date > v.end_date) return null;
  if ((spec.end === null || spec.end_max_today) && v.end_date > TODAY) return null;
  if (days(v.start_date, v.end_date) + 1 > spec.max_days) return null;
  const p = v.programs;
  if (!Array.isArray(p) || !p.length || p.length > programs.length || new Set(p).size !== p.length) return null;
  const blank = spec.id === 'authorization-status' && p.length === 1 && p[0] === 'BLANK';
  if (!blank && !(p.length === 1 && p[0] === 'ALL') && !p.every(x => programs.includes(x))) return null;
  if (spec.agency_wide && !(p.length === 1 && p[0] === 'ALL')) return null;
  const format = v.format ?? 'csv'; if (!['csv', 'xlsx'].includes(format)) return null;
  return { report: v.report, start_date: v.start_date, end_date: v.end_date, programs: [...p], format, ...(spec.date_bases ? { date_basis: v.date_basis } : {}) };
}
const siteVariant = fc.constantFrom(...programs).chain(s => fc.constantFrom(s, s.toLowerCase(), s.toUpperCase(), ` ${s}`, `${s} `, s.replace(' ', '  '), s.replace('DIVI ', 'DIVI'), s + '.'));
const programList = fc.oneof(
  { weight: 3, arbitrary: fc.uniqueArray(fc.constantFrom(...programs), { minLength: 1, maxLength: programs.length }) },
  { weight: 2, arbitrary: fc.constantFrom(['ALL'], ['BLANK'], ['ALL', programs[0]], [programs[0], 'ALL'], ['BLANK', 'ALL'], ['all'], ['blank'], [], ['ALL', 'ALL'], [programs[1], programs[1]], [...programs, 'ALL']) },
  { weight: 2, arbitrary: fc.tuple(fc.uniqueArray(fc.constantFrom(...programs), { maxLength: 3 }), siteVariant).map(([a, s]) => [...a, s]) },
  { weight: 1, arbitrary: fc.constantFrom('ALL', null, undefined, {}, [1], [null]) });
const startDay = fc.constantFrom('2024-02-29', '2025-12-31', '2026-01-01', '2026-11-01', '2026-12-03', '1999-12-31', '2016-02-29');
const requestArb = fc.record({
  report: fc.oneof({ weight: 6, arbitrary: fc.constantFrom(...ids) }, { weight: 1, arbitrary: fc.constantFrom('Census', ' census', 'census ', 'authorization_status', '', 'toString') }),
  start: startDay, k: fc.oneof(fc.constantFrom(-1, 0, 1, 3658, 3659, 3660, 36523, 36524, 36525), fc.integer({ min: -2, max: 40000 })),
  programs: programList,
  format: fc.constantFrom(undefined, null, 'csv', 'xlsx', 'CSV', 'pdf', ''),
  basisPick: fc.constantFrom('own', 'own', 'other', 'none', 'bogus', 'case'),
  bad: fc.constantFrom(null, null, null, null, 'start_text', 'end_text', 'extra', 'feb30', 'month13')
}).map(r => {
  const spec = reportById(r.report), bases = spec?.date_bases ? Object.keys(spec.date_bases) : [];
  const k = r.k;
  const v = { report: r.report, start_date: r.start, end_date: addDays(r.start, k), programs: r.programs };
  if (r.format !== undefined) v.format = r.format;
  if (r.basisPick === 'own' && bases.length) v.date_basis = bases[Math.abs(k) % bases.length];
  if (r.basisPick === 'other') v.date_basis = ['next-review', 'authorization-end', 'diagnosis-date'][Math.abs(k) % 3];
  if (r.basisPick === 'bogus') v.date_basis = 'x';
  if (r.basisPick === 'case' && bases.length) v.date_basis = bases[0].toUpperCase();
  if (r.bad === 'start_text') v.start_date = dateText(r.start);
  if (r.bad === 'end_text') v.end_date = v.end_date.replaceAll('-', '/');
  if (r.bad === 'extra') v.site = programs[0];
  if (r.bad === 'feb30') v.end_date = v.end_date.slice(0, 5) + '02-30';
  if (r.bad === 'month13') v.start_date = r.start.slice(0, 5) + '13-01';
  return v;
});
const ORIGINAL_213 = [
  { report: 'census', start_date: '2026-11-01', end_date: '2026-11-30', programs: ['divi 1200 walnut ave'] },
  { report: 'census', start_date: '2026-11-30', end_date: '2026-11-01', programs: ['ALL'] },
  { report: 'progress-note-status', start_date: '2016-01-01', end_date: '2026-01-01', programs: ['ALL'] },
  { report: 'authorization-status', start_date: '2026-11-01', end_date: '2026-11-30', programs: ['ALL'], date_basis: 'diagnosis-date' },
  { report: 'diagnosis-history', start_date: '2026-11-01', end_date: '2026-11-30', programs: [programs[0]], date_basis: 'diagnosis-date' }
];
test('B-DOC-213 | validate agrees with the reference rules on every request: unknown or respelled sites, reversed or over-long ranges, wrong bases, bad formats and extra keys are rejected with a ReportError; an accepted request is the normalized input and validates to itself', () => {
  fc.assert(fc.property(requestArb, v => {
    const want = reference(v), got = outcome(v);
    if (want === null) { assert.ok(got.err instanceof ReportError, JSON.stringify(v)); assert.equal(got.err.status, 400); return; }
    assert.deepEqual(got.ok, want, JSON.stringify(v));
    assert.deepEqual(V(got.ok), got.ok);
  }), { examples: ORIGINAL_213.map(x => [x]) });
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-175. BLANK is its own scope: accepted only for authorization-status and only as exactly ['BLANK']; the job/snapshot
// identity (store.key) never equals the ALL identity; and isBlankProgramBatch recognises exactly the accepted BLANK requests.
// (The saved-data defaults in store.mjs that ignore BLANK belong to the store area; not re-tested here.)
const blankSpellings = [['BLANK'], ['blank'], [' BLANK'], ['BLANK', 'ALL'], ['ALL', 'BLANK'], ['BLANK', programs[0]], ['BLANK', 'BLANK'], 'BLANK', ['Blank']];
test('B-DOC-175 | programs BLANK is accepted only for authorization-status as exactly [BLANK], is keyed apart from ALL for every report, basis and range, and only accepted BLANK requests are BLANK batches', () => {
  fc.assert(fc.property(fc.constantFrom(...ids), fc.constantFrom(...blankSpellings), startDay, fc.integer({ min: 0, max: 400 }), fc.constantFrom('csv', 'xlsx'), (report, progs, start, k, format) => {
    const spec = reportById(report), end = addDays(start, k) > TODAY ? TODAY : addDays(start, k);
    const base = { report, start_date: start > end ? end : start, end_date: end, format, ...(spec.date_bases ? { date_basis: Object.keys(spec.date_bases)[k % Object.keys(spec.date_bases).length] } : {}) };
    const blank = outcome({ ...base, programs: progs }), all = outcome({ ...base, programs: ['ALL'] });
    const exact = Array.isArray(progs) && progs.length === 1 && progs[0] === 'BLANK';
    const accepted = !!blank.ok;
    assert.equal(accepted, exact && report === 'authorization-status' && !!all.ok, JSON.stringify(base) + JSON.stringify(progs));
    assert.equal(isBlankProgramRequest(report, progs), exact && report === 'authorization-status');
    assert.equal(isBlankProgramBatch({ report, filters: { programs: progs } }), exact && report === 'authorization-status');
    if (accepted) { assert.deepEqual(blank.ok.programs, ['BLANK']); assert.notEqual(key(blank.ok), key(all.ok)); assert.notEqual(key(blank.ok), key({ ...blank.ok, programs: ['ALL'] })); }
  }), { examples: [['authorization-status', ['BLANK'], '2026-11-01', 29, 'csv'], ['census', ['BLANK'], '2026-11-01', 29, 'csv']] });
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-214. Single-element header path (headerMatches). Headers print one ordered range (start' <= end') and one basis label, in
// every catalog layout, with or without leading zeros, with noise that carries no M/D/YYYY date. For a request with start < end,
// the header verifies iff it states exactly the requested range and basis. (A reversed range, an extra date, or a single-day
// request are DEFECT-REPORT-02, proof-report-header.test.mjs INV-REPORT-21; excluded here by the generator.)
const basisLabel = (spec, b) => b ? ({ 'diagnosis-date': 'Diagnosis Date', 'diagnosis-entry': 'Submission Date' })[b] || spec.date_bases[b] : '';
const loose = d => `${+d.slice(5, 7)}/${+d.slice(8, 10)}/${d.slice(0, 4)}`;
const LAYOUTS = [(a, b) => `Date Range: ${a} - ${b}`, (a, b) => `Provider Site Admission Dates: ${a} - ${b}`, (a, b) => `Parameters Selected: Begin Date: ${a} End Date: ${b}`, (a, b) => `Changes for ${a} through ${b}`, (a, b) => `Date Range:\n${a}\nto\n${b}`];
const NOISE = ['Run Time 10:42 AM', 'Page 1 of 3', 'Total Records 12', 'Divine Healthcare Services, Inc.', 'Select Program(s) All', ''];
const singleSpecs = reports.filter(s => !s.header_combine);
test('B-DOC-214 | headerMatches accepts a single-range header exactly when its range and basis are the requested ones, in every layout and date spelling', () => {
  fc.assert(fc.property(fc.constantFrom(...singleSpecs), startDay, fc.integer({ min: 1, max: 60 }), fc.constantFrom(-1, 0, 1), fc.constantFrom(-1, 0, 1, 31), fc.nat(9), fc.constantFrom(...LAYOUTS), fc.boolean(), fc.constantFrom(...NOISE), (spec, s, len, ds, de, bi, layout, zeroes, noise) => {
    const e = addDays(s, len), bases = spec.date_bases ? Object.keys(spec.date_bases) : [undefined];
    const v = { report: spec.id, start_date: s, end_date: e, programs: ['ALL'], format: 'csv', ...(bases[0] ? { date_basis: bases[bi % bases.length] } : {}) };
    const hs = addDays(s, ds), he = addDays(e, de); if (hs > he) return true;
    const hb = bases[(bi + (bi % 3 === 0 ? 1 : 0)) % bases.length], fmt = zeroes ? dateText : loose;
    const header = `${noise}\n${layout(fmt(hs), fmt(he))} ${basisLabel(spec, hb)}`;
    const want = hs === s && (he === e || spec.end === null) && (!v.date_basis || hb === v.date_basis);
    assert.equal(headerMatches(header, v), want, JSON.stringify({ header, v }));
  }), { examples: [[reportById('census'), '2026-09-01', 29, 0, -6, 0, LAYOUTS[1], true, ''], [reportById('authorization-status'), '2026-11-01', 29, 0, 0, 3, LAYOUTS[0], true, '']] });
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-199. Combined header path (headerChecks, header_combine reports). A valid header split into lines at any token boundary,
// with noise lines added, still verifies; a requested date glued to another digit or slash never counts; with the start date and
// the basis on different lines, no single line verifies alone.
const combineSpecs = reports.filter(s => s.header_combine);
test('B-DOC-199 | the combined header check is split-invariant, refuses glued dates, and needs facts that a single line alone does not hold; the viewer reader combines every heading', async () => {
  await fc.assert(fc.asyncProperty(fc.constantFrom(...combineSpecs), startDay, fc.integer({ min: 1, max: 90 }), fc.nat(1), fc.array(fc.nat(12), { maxLength: 6 }), fc.array(fc.constantFrom(...NOISE), { maxLength: 3 }), fc.constantFrom('none', 'none', 'start', 'end'), fc.constantFrom('1', '/', '9'), fc.boolean(), async (spec, s, len, bi, cuts, noise, glue, g, zeroes) => {
    const e = addDays(s, len), bases = spec.date_bases ? Object.keys(spec.date_bases) : [];
    const v = { report: spec.id, start_date: s, end_date: e, programs: ['ALL'], format: 'csv', ...(bases.length ? { date_basis: bases[bi % bases.length] } : {}) };
    const fmt = zeroes ? dateText : loose, gl = (d, on) => on ? (glue === 'start' ? g + d : d + g) : d;
    const tokens = ['Begin', 'Date:', gl(fmt(s), glue === 'start'), 'End', 'Date:', gl(fmt(e), glue === 'end'), ...(bases.length ? ['Report', 'Type:', spec.date_bases[v.date_basis]] : [])];
    const lines = []; let cur = [];
    tokens.forEach((t, i) => { cur.push(t); if (cuts.includes(i)) { lines.push(cur.join(' ')); cur = []; } });
    lines.push(cur.join(' '));
    const text = [...noise.slice(0, 1), ...lines, ...noise.slice(1)].join('\n');
    const want = glue === 'none';
    assert.equal(headerChecks(text, v, spec).ok, want, JSON.stringify({ text, v }));
    const one = [...lines].find(l => l.includes(fmt(s)));
    if (want && bases.length && !one.includes(spec.date_bases[v.date_basis])) assert.equal(lines.some(l => headerChecks(l, v, spec).ok), false);
    // Each line printed as its own heading element of the viewer: readCatalogHeader must combine them (the 0.18.48 fix).
    if (lines.length <= MAX_MATCHES) assert.equal((await readCatalogHeader(viewer(lines), spec, v)).ok, want, JSON.stringify({ lines }));
  }), { examples: [[reportById('problem-list-reminder'), '2026-12-10', 80, 0, [2, 5], [], 'none', '1', true], [reportById('problem-list-reminder'), '2026-11-01', 29, 0, [], [], 'end', '1', false]] });
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-193. A retained-date mismatch keeps only the field (start_date / end_date) and values of the exact MM/DD/YYYY shape; any
// other field drops the mismatch, any other value becomes null, and no other key survives.
const valueArb = fc.oneof(fc.constantFrom('11/19/2026', '1/19/2026', '11/19/26', '2026-11-19', '11/19/2026 ', 'SMITH, JANE (000999)', '', '99/99/9999'), fc.string({ maxLength: 20 }), fc.integer(), fc.constant(null));
test('B-DOC-193 | a filter-mismatch diagnostic carries only start_date/end_date and MM/DD/YYYY values, whatever the form held', () => {
  fc.assert(fc.property(fc.oneof(fc.constantFrom('start_date', 'end_date', 'patient', 'Start Date', 'program'), fc.string()), valueArb, valueArb, fc.dictionary(fc.string({ maxLength: 8 }), fc.string({ maxLength: 12 }), { maxKeys: 3 }), (field, expected, observed, extra) => {
    const out = reportFailure({ primary_code: 'FILTER_MISMATCH', primary_stage: 'report_filters', mismatch: { ...extra, field, expected, observed } }).mismatch;
    if (!['start_date', 'end_date'].includes(field)) { assert.equal(out, undefined); return; }
    const shown = x => typeof x === 'string' && /^\d{2}\/\d{2}\/\d{4}$/.test(x) ? x : null;
    assert.deepEqual(out, { field, expected: shown(expected), observed: shown(observed) });
  }), { examples: [['end_date', '11/19/2026', 'SMITH, JANE (000999)', { note: 'SMITH' }]] });
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-DOC-212 (and B-HIST-037, fixed Dec 3 2026). A downloaded file is accepted as XLSX only if it is at least 100 bytes, starts with
// "PK" and is a ZIP whose central directory lists both OOXML parts (before Dec 3: contains both part names anywhere); as CSV only if
// inspectCsv accepts it. Every HTML login or error page is rejected in both formats with INVALID_DOWNLOAD (502), whatever its BOM,
// leading whitespace or embedded part names.
let dir;
test.before(async () => { dir = await mkdtemp(path.join(tmpdir(), 'prop-report-pure-')); });
test.after(async () => { await rm(dir, { recursive: true, force: true }); });
let fileNo = 0;
const put = async bytes => { const f = path.join(dir, `f${fileNo++}`); await writeFile(f, bytes); return f; };
const tryRead = async (bytes, format, spec) => { try { return { ok: await readExport(await put(bytes), format, spec) }; } catch (e) { return { err: e }; } };
const htmlArb = fc.record({ bom: fc.boolean(), ws: fc.constantFrom('', ' ', '\r\n', '\t\n '), tag: fc.constantFrom('<!DOCTYPE html>', '<html>', '<HTML lang="en">', '<head>'), parts: fc.boolean(), pk: fc.boolean(), pad: fc.integer({ min: 0, max: 400 }) })
  .map(h => Buffer.concat([h.bom ? Buffer.from([0xef, 0xbb, 0xbf]) : Buffer.alloc(0), Buffer.from(`${h.ws}${h.tag}<title>Sign in</title><body>Login required${h.parts ? ' [Content_Types].xml xl/workbook.xml' : ''}${h.pk ? ' PK' : ''}${'x'.repeat(h.pad)}</body></html>`)]));
const bytesArb = fc.oneof(
  { weight: 3, arbitrary: htmlArb.map(b => ({ b, html: true })) },
  { weight: 2, arbitrary: fc.record({ pk: fc.boolean(), ct: fc.boolean(), wb: fc.boolean(), pad: fc.integer({ min: 0, max: 200 }) }).map(r => ({ b: Buffer.concat([Buffer.from(r.pk ? 'PK\x03\x04' : 'ZZ\x03\x04'), Buffer.from(r.ct ? '[Content_Types].xml' : '[Content_Typez].xml'), Buffer.alloc(r.pad), Buffer.from(r.wb ? 'xl/workbook.xml' : 'xl/workbook.xmI')]), html: false })) },
  { weight: 1, arbitrary: fc.uint8Array({ maxLength: 300 }).map(a => ({ b: Buffer.from(a), html: false })) },
  { weight: 2, arbitrary: fc.tuple(fc.subarray([0, 1, 2, 3], { minLength: 1 }), fc.boolean()).map(([keep, deflate]) => ({ b: zipBytes(keep.map(i => BASE_ENTRIES[i]), { deflate }), html: false })) });
const csvSpec = reportById('progress-note-status');
test('B-DOC-212 | readExport accepts XLSX only for a 100+ byte PK file whose ZIP directory lists both OOXML parts, and rejects every HTML page as INVALID_DOWNLOAD in both formats', async () => {
  await fc.assert(fc.asyncProperty(bytesArb, async ({ b, html }) => {
    const x = await tryRead(b, 'xlsx'), names = zipNames(b);
    const want = acceptedBefore(b) && !!names && names.includes('[Content_Types].xml') && names.includes('xl/workbook.xml');
    if (want) assert.equal(x.ok?.bytes, b.length); else assert.ok(x.err instanceof ReportError && x.err.code === 'INVALID_DOWNLOAD' && x.err.status === 502);
    if (html) {
      assert.ok(x.err?.code === 'INVALID_DOWNLOAD');
      const c = await tryRead(b, 'csv', csvSpec); assert.ok(c.err instanceof ReportError && c.err.code === 'INVALID_DOWNLOAD');
    }
  }), { examples: [[{ b: Buffer.from('<html><body>Sign in [Content_Types].xml xl/workbook.xml PK' + 'x'.repeat(120) + '</body></html>'), html: true }]] });
});

// B-HIST-037 -> DEFECT-REPORT-08 (fixed Dec 3 2026). An independent structural reader: a ZIP's end-of-central-directory record must be
// present and its central directory must list both OOXML parts. Before the fix readExport only looked for the two byte strings after "PK".
function zipNames(b) {
  const eocd = b.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0 || eocd + 22 > b.length) return null;
  const n = b.readUInt16LE(eocd + 10), size = b.readUInt32LE(eocd + 12), off = b.readUInt32LE(eocd + 16);
  if (off + size > eocd) return null;
  const names = []; let p = off;
  for (let i = 0; i < n; i++) {
    if (p + 46 > b.length || b.readUInt32LE(p) !== 0x02014b50) return null;
    const ln = b.readUInt16LE(p + 28), lx = b.readUInt16LE(p + 30), lc = b.readUInt16LE(p + 32);
    names.push(b.subarray(p + 46, p + 46 + ln).toString('latin1')); p += 46 + ln + lx + lc;
  }
  return names;
}
// A real ZIP writer (stored or deflated entries, data descriptors with or without their signature, ZIP64 end records and extra
// fields, an archive comment, extra fields, bytes before the first local header with offsets adjusted or not, bytes after the end
// record). Its archives were checked with Python's zipfile (testzip, CRC) on Dec 3 2026: 48 option combinations, all readable.
function zipBytes(entries, o = {}) {
  const { deflate = false, descriptor = false, descriptorSig = true, zip64 = false, comment = '', extra = 0, prefix = Buffer.alloc(0), adjusted = true, trailing = Buffer.alloc(0) } = o;
  const u16 = v => { const b = Buffer.alloc(2); b.writeUInt16LE(v); return b; }, u32 = v => { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0); return b; };
  const u64 = v => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; };
  const base = adjusted ? prefix.length : 0, locals = [], cens = [];
  let pos = prefix.length;
  for (const [name, text] of entries) {
    const nm = Buffer.from(name, 'utf8'), raw = Buffer.from(text, 'utf8'), data = deflate ? deflateRawSync(raw) : raw, crc = crc32(raw);
    const ex = extra ? Buffer.concat([u16(0x7875), u16(extra), Buffer.alloc(extra, 1)]) : Buffer.alloc(0);
    const flags = (descriptor ? 8 : 0) | 0x800, method = deflate ? 8 : 0, offset = pos - prefix.length + base;
    const lh = Buffer.concat([u32(0x04034b50), u16(zip64 ? 45 : 20), u16(flags), u16(method), u16(0), u16(0x21),
      u32(descriptor ? 0 : crc), u32(descriptor ? 0 : data.length), u32(descriptor ? 0 : raw.length), u16(nm.length), u16(ex.length), nm, ex]);
    const dd = descriptor ? Buffer.concat([descriptorSig ? u32(0x08074b50) : Buffer.alloc(0), u32(crc), u32(data.length), u32(raw.length)]) : Buffer.alloc(0);
    locals.push(lh, data, dd);
    const cx = Buffer.concat([zip64 ? Buffer.concat([u16(1), u16(24), u64(raw.length), u64(data.length), u64(offset)]) : Buffer.alloc(0), ex]);
    cens.push(Buffer.concat([u32(0x02014b50), u16(zip64 ? 45 : 20), u16(zip64 ? 45 : 20), u16(flags), u16(method), u16(0), u16(0x21), u32(crc),
      u32(zip64 ? 0xffffffff : data.length), u32(zip64 ? 0xffffffff : raw.length), u16(nm.length), u16(cx.length), u16(0), u16(0), u16(0), u32(0),
      u32(zip64 ? 0xffffffff : offset), nm, cx]));
    pos += lh.length + data.length + dd.length;
  }
  const cd = Buffer.concat(cens), cdOff = pos - prefix.length + base, n = entries.length, cm = Buffer.from(comment, 'latin1'), tail = [];
  if (zip64) {
    tail.push(Buffer.concat([u32(0x06064b50), u64(44), u16(45), u16(45), u32(0), u32(0), u64(n), u64(n), u64(cd.length), u64(cdOff)]));
    tail.push(Buffer.concat([u32(0x07064b50), u32(0), u64(cdOff + cd.length), u32(1)]));
  }
  tail.push(Buffer.concat([u32(0x06054b50), u16(0), u16(0), u16(zip64 ? 0xffff : n), u16(zip64 ? 0xffff : n), u32(zip64 ? 0xffffffff : cd.length),
    u32(zip64 ? 0xffffffff : cdOff), u16(cm.length), cm]));
  return Buffer.concat([prefix, ...locals, cd, ...tail, trailing]);
}
const CT = '[Content_Types].xml', WB = 'xl/workbook.xml';
const xml = s => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>${s}`;
const BASE_ENTRIES = [[CT, xml('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>')],
  ['_rels/.rels', xml('<Relationships/>')], [WB, xml('<workbook><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>')],
  ['xl/worksheets/sheet1.xml', xml('<worksheet><sheetData/></worksheet>')]];
// Frozen copy of the XLSX test readExport applied before Dec 3 2026 (after its 100-byte minimum): the guard's oracle.
const acceptedBefore = b => b.length >= 100 && b[0] === 0x50 && b[1] === 0x4b && b.includes(Buffer.from(CT)) && b.includes(Buffer.from(WB));
const OTHER_PARTS = ['xl/styles.xml', 'xl/sharedStrings.xml', 'xl/theme/theme1.xml', 'docProps/core.xml', 'docProps/app.xml', 'xl/_rels/workbook.xml.rels',
  'xl/worksheets/sheet2.xml', 'xl/worksheets/_rels/sheet1.xml.rels', 'xl/drawings/drawing1.xml', 'xl/media/image1.png', 'xl/printerSettings/printerSettings1.bin', 'customXml/item1.xml'];
const CELL_TEXT = ['SMITH, JOHN LCSW (12345)', 'Synthetic (1) note: call 555-0100', '405 W Manchester Blvd, Ste A+4', 'Seeking Safety group', 'Buprenorphine 8 mg SL daily',
  'Date Range: 11/01/2026 - 11/30/2026', 'PK\x05\x06', 'PK\x01\x02 [Content_Types].xml', 'xl/workbook.xml', 'Ñandú – 50%', '<c r="A1" t="s"><v>0</v></c>'];
const workbookArb = fc.record({
  others: fc.subarray(OTHER_PARTS), text: fc.array(fc.oneof(fc.constantFrom(...CELL_TEXT), fc.string({ maxLength: 60 }), fc.string({ unit: 'binary', maxLength: 20 })), { maxLength: 6 }),
  order: fc.array(fc.nat(), { minLength: 20, maxLength: 20 }), deflate: fc.boolean(), descriptor: fc.boolean(), descriptorSig: fc.boolean(), zip64: fc.boolean(),
  comment: fc.oneof(fc.constant(''), fc.string({ maxLength: 120 }), fc.constantFrom('Synthetic workbook comment', 'PK\x05\x06 inside a comment')), extra: fc.constantFrom(0, 4, 9),
  prefix: fc.constantFrom('', 'PK00', 'PK\x07\x08'), adjusted: fc.boolean(), trailing: fc.uint8Array({ maxLength: 200 }) })
  .map(r => {
    const entries = [...BASE_ENTRIES, ...r.others.map((p, i) => [p, xml(`<x>${r.text[i % (r.text.length || 1)] ?? ''}</x>`)])]
      .map((e, i) => [e, r.order[i] ?? i]).sort((a, b) => a[1] - b[1]).map(([e]) => e);
    return zipBytes(entries, { ...r, prefix: Buffer.from(r.prefix, 'latin1'), trailing: Buffer.from(r.trailing) });
  });
const NOT_WORKBOOK = 'The download is not an Excel workbook. It may be an error or login page.';
const refusedAsNotWorkbook = x => x.err instanceof ReportError && x.err.code === 'INVALID_DOWNLOAD' && x.err.status === 502 && x.err.message === NOT_WORKBOOK;
const fakeWorkbook = pad => Buffer.from('PK' + ' [Content_Types].xml xl/workbook.xml ' + 'x'.repeat(pad));
const sha = b => createHash('sha256').update(b).digest('hex');
// Byte shapes that are not workbooks although they start with "PK" and carry both names: the recorded counterexample, a real archive
// cut short (by up to 64 bytes, so its end record is lost), a real archive whose directory lists only one part (with the other's
// name in the data or the comment), and the two names followed by a forged end record that points nowhere.
const notWorkbookArb = fc.oneof(
  fc.integer({ min: 61, max: 400 }).map(pad => ({ b: fakeWorkbook(pad), reason: 'no_end_record' })),
  fc.tuple(workbookArb, fc.integer({ min: 1, max: 64 })).map(([b, cut]) => ({ b: b.subarray(0, Math.max(0, b.length - cut - 22 - 120 - 200 - 20)), reason: null })),
  fc.tuple(fc.constantFrom(CT, WB), fc.boolean(), fc.boolean()).map(([drop, inComment, deflate]) => {
    const kept = BASE_ENTRIES.filter(([n]) => n !== drop);
    return { b: zipBytes(inComment ? kept : [...kept, ['notes.txt', drop]], { deflate, comment: inComment ? drop : '' }), reason: 'parts_missing' };
  }),
  fc.integer({ min: 0, max: 0xffff }).map(off => ({ b: Buffer.concat([fakeWorkbook(61), Buffer.from([0x50, 0x4b, 0x05, 0x06, 0, 0, 0, 0, 1, 0, 1, 0, 46, 0, 0, 0]), Buffer.from([off & 0xff, off >> 8, 0, 0, 0, 0])]), reason: 'no_directory' })));
test('B-HIST-037 | TESTED, fixed Dec 3 2026 | readExport accepts an XLSX only if it is a ZIP whose central directory lists [Content_Types].xml and xl/workbook.xml', async () => {
  await fc.assert(fc.asyncProperty(notWorkbookArb, async ({ b, reason }) => {
    const v = workbookVerdict(b), names = zipNames(b);
    assert.equal(v.ok, false);
    if (reason) assert.equal(v.reason, reason);
    assert.ok(!(names && names.includes(CT) && names.includes(WB)), 'the independent reader finds both parts');
    if (b.length >= 100) assert.ok(refusedAsNotWorkbook(await tryRead(b, 'xlsx')));
  }), { numRuns: 120, examples: [[{ b: fakeWorkbook(61), reason: 'no_end_record' }]] });
});
test('DEFECT-REPORT-08 pin (fixed Dec 3 2026) | "PK" followed by the two part names and padding to 100 bytes is refused as not an Excel workbook; a real workbook archive is accepted with the same result as before', async () => {
  const b = fakeWorkbook(61); assert.equal(b.length, 100); assert.equal(zipNames(b), null); assert.equal(acceptedBefore(b), true);
  assert.deepEqual(workbookVerdict(b), { ok: false, reason: 'no_end_record' });
  assert.ok(refusedAsNotWorkbook(await tryRead(b, 'xlsx')));
  const real = zipBytes(BASE_ENTRIES);
  assert.deepEqual(workbookVerdict(real), { ok: true, reason: 'workbook' });
  assert.deepEqual(await readExport(await put(real), 'xlsx'), { bytes: real.length, csv: null, sha256: sha(real) }); // sha256: DEFECT-SURFACE-08
});
// GUARD (DEFECT-REPORT-08). Real workbook archives, written widely (see workbookArb), were all accepted before the fix; each must be
// accepted now with the identical result ({bytes, csv: null, sha256}). Over any bytes, nothing is accepted now that was refused before.
test('DEFECT-REPORT-08 GUARD | every real workbook archive (any part order, extra parts, stored or deflated, data descriptors, ZIP64, comment, bytes before or after) is accepted exactly as before', async () => {
  await fc.assert(fc.asyncProperty(workbookArb, async b => {
    assert.equal(acceptedBefore(b), true);
    assert.deepEqual(workbookVerdict(b), { ok: true, reason: 'workbook' });
    assert.deepEqual((await tryRead(b, 'xlsx')).ok, { bytes: b.length, csv: null, sha256: sha(b) });
  }), { numRuns: RUNS > 300 ? RUNS : 300 });
  fc.assert(fc.property(workbookArb, b => { assert.equal(workbookVerdict(b).ok, true); }), { numRuns: RUNS > 3000 ? RUNS : 3000 });
  assert.deepEqual(WORKBOOK_PARTS, [CT, WB]);
});
test('DEFECT-REPORT-08 GUARD | over arbitrary bytes, damaged archives and the B-DOC-212 shapes, workbookVerdict accepts nothing the old check refused (it starts with "PK" and carries both names; the 100-byte minimum stays in readExport)', () => {
  const damaged = fc.tuple(workbookArb, fc.nat(), fc.integer({ min: 0, max: 255 }), fc.nat()).map(([b, i, v, cut]) => { const c = Buffer.from(b); c[i % c.length] = v; return c.subarray(0, c.length - cut % 40); });
  fc.assert(fc.property(fc.oneof(damaged, bytesArb.map(x => x.b), fc.uint8Array({ maxLength: 400 }).map(a => Buffer.concat([Buffer.from('PK'), Buffer.from(a)]))), b => {
    const v = workbookVerdict(b);
    assert.ok(['workbook', 'not_pk', 'no_end_record', 'no_directory', 'parts_missing'].includes(v.reason));
    if (v.ok) { assert.ok(b[0] === 0x50 && b[1] === 0x4b && b.includes(Buffer.from(CT)) && b.includes(Buffer.from(WB))); }
  }), { numRuns: RUNS > 2000 ? RUNS : 2000 });
  assert.deepEqual(workbookVerdict(new Uint8Array(zipBytes(BASE_ENTRIES))), { ok: true, reason: 'workbook' });
  assert.deepEqual(workbookVerdict(Buffer.alloc(0)), { ok: false, reason: 'not_pk' });
});

test('readExport hashes a multi-chunk ZIP64 workbook with a directory outside the EOCD read window and rejects damaged metadata', async () => {
  const wide = zipBytes([
    BASE_ENTRIES[0],
    ['padding.txt', 'x'.repeat(2 * 1024 * 1024 + 13)],
    ...Array.from({ length: 400 }, (_, i) => [`extra/${i}-${'x'.repeat(140)}`, '']),
    ...BASE_ENTRIES.slice(1)
  ], { zip64: true, comment: 'x'.repeat(0xffff) });
  assert.deepEqual(await readExport(await put(wide)), { bytes: wide.length, csv: null, sha256: sha(wide) });
  const eocd = wide.length - 0xffff - 22;
  assert.ok(refusedAsNotWorkbook(await tryRead(wide.subarray(0, eocd + 21), 'xlsx')));
  const directory = Number(wide.readBigUInt64LE(eocd - 20 - 56 + 48));
  wide.writeUInt32LE(0, directory);
  assert.ok(refusedAsNotWorkbook(await tryRead(wide, 'xlsx')));
});

// A huge stat is simulated without reading a file; the real XLSX boundary is covered by the sparse workbook below.
const CAP = 512 * 1024 * 1024;
async function withFakeFs(size, fn, bytes = Buffer.from('PK [Content_Types].xml xl/workbook.xml')) {
  const fsp = createRequire(import.meta.url)('node:fs/promises'), real = { stat: fsp.stat, readFile: fsp.readFile, open: fsp.open }, calls = [];
  fsp.stat = async () => ({ size }); fsp.readFile = async f => { calls.push(f); return bytes; };
  fsp.open = async () => ({
    stat: fsp.stat,
    read: async () => { assert.fail('An out-of-range XLSX must not read any bytes'); },
    close: async () => {}
  });
  syncBuiltinESMExports();
  try { return await fn(calls); } finally { Object.assign(fsp, real); syncBuiltinESMExports(); }
}
const TOO_LARGE = 'PCNX returned a file larger than any report export (over 512 MiB). Nothing was imported.';
test('B-HIST-036 | TESTED, fixed Dec 3 2026 | a download larger than a size cap is rejected before its bytes are read into memory', async () => {
  assert.equal(MAX_EXPORT_BYTES, CAP);
  await fc.assert(fc.asyncProperty(fc.integer({ min: CAP + 1, max: 2 ** 40 }), fc.constantFrom('csv', 'xlsx'), async (size, format) => withFakeFs(size, async calls => {
    const r = await readExport('C:/synthetic/huge.' + format, format, csvSpec).then(x => ({ ok: x }), e => ({ err: e }));
    assert.equal(calls.length, 0, 'readFile was called for a file of ' + size + ' bytes');
    assert.ok(r.err instanceof ReportError && r.err.code === 'INVALID_DOWNLOAD' && r.err.status === 502 && r.err.message === TOO_LARGE);
  })), { numRuns: 10, examples: [[5 * 2 ** 30, 'xlsx'], [CAP + 1, 'csv']] });
});
test('DEFECT-REPORT-09 pin (fixed Dec 3 2026) | a 5 GiB stat no longer reaches readFile; a file of exactly the cap still does', async () => {
  await withFakeFs(5 * 2 ** 30, async calls => {
    await assert.rejects(readExport('C:/synthetic/huge.xlsx', 'xlsx'), e => e.code === 'INVALID_DOWNLOAD' && e.message === TOO_LARGE);
    assert.deepEqual(calls, []);
  });
  await withFakeFs(CAP, async calls => {
    await readExport('C:/synthetic/edge.csv', 'csv', csvSpec).catch(() => {});
    assert.deepEqual(calls, ['C:/synthetic/edge.csv']);
  });
  const wb = zipBytes(BASE_ENTRIES), prefix = Buffer.from('PK');
  const edge = await put(prefix);
  const file = await open(edge, 'r+');
  try { await file.write(wb, 0, wb.length, CAP - wb.length); } finally { await file.close(); }
  const hash = createHash('sha256').update(prefix), zeros = Buffer.alloc(1024 * 1024);
  for (let left = CAP - wb.length - prefix.length; left > 0; left -= zeros.length) hash.update(zeros.subarray(0, left));
  assert.deepEqual(await readExport(edge), { bytes: CAP, csv: null, sha256: hash.update(wb).digest('hex') });
});
test('DEFECT-REPORT-09 GUARD | CSV of any size up to the cap is still read once and XLSX smaller than 100 bytes is not read', async () => {
  const wb = zipBytes(BASE_ENTRIES);
  await fc.assert(fc.asyncProperty(fc.oneof(fc.integer({ min: 100, max: CAP }), fc.constantFrom(100, 1024 ** 2, 41 * 1024 ** 2, CAP - 1, CAP)), async size => withFakeFs(size, async calls => {
    const r = await readExport('C:/synthetic/f.csv', 'csv', csvSpec).then(x => ({ ok: x }), e => ({ err: e }));
    assert.deepEqual(calls, ['C:/synthetic/f.csv']);
    assert.ok(r.err?.code === 'INVALID_DOWNLOAD' && r.err.message !== TOO_LARGE);
  }, wb)), { numRuns: 60 });
  await withFakeFs(99, async calls => { await assert.rejects(readExport('C:/synthetic/small.xlsx', 'xlsx'), e => e.message === 'PCNX returned an empty or incomplete file.'); assert.deepEqual(calls, []); });
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-HIST-020. Every ReportError code that can reach run()'s catch (report.mjs:908) or acquireTaskPage's annotate (report.mjs:290)
// keeps its code in report_failure.primary_code / cleanup_code. The codes are read from the source of the functions on those paths;
// codes raised only by validate, the BUSY guard and session reuse never reach reportCode and are excluded by construction.
import { readFileSync, readdirSync } from 'node:fs';
const src = readFileSync(new URL('./report.mjs', import.meta.url), 'utf8');
const body = (start, end) => src.slice(src.indexOf(start), src.indexOf(end, src.indexOf(start)));
const PATHS = [body('export async function returnReportPage', 'export async function findReport'), body('export async function findReport', 'async function liveAuthenticated'),
  body('export async function readExport', 'export async function verifyFile'), body('async acquireReportPage', 'async unattendedSurfaceClear'), body('async modalError', 'async waitAuthenticated'),
  body('    let task;', '  async shutdownSurface')].join('\n');
const RUN_CODES = [...new Set([...PATHS.matchAll(/(?:fail\(|ReportError\()'([A-Z_]+)'/g)].map(m => m[1]))].filter(c => c !== 'BUSY');
test('B-HIST-020 | every ReportError code raised on the export and task paths of report.mjs is kept by reportCode; any other string maps to OTHER_REPORT_ERROR', () => {
  assert.ok(RUN_CODES.includes('WORKER_REVIEW_REQUIRED') && RUN_CODES.includes('WORKER_CLEANUP_FAILED') && RUN_CODES.length >= 12, RUN_CODES.join(' '));
  for (const c of RUN_CODES) assert.equal(reportCode(c), c, c);
  fc.assert(fc.property(fc.string(), s => { assert.ok(reportCode(s) === s || reportCode(s) === 'OTHER_REPORT_ERROR'); if (!/^[A-Z_]+$/.test(s)) assert.equal(reportCode(s), 'OTHER_REPORT_ERROR'); }));
});
// The auto-reconnect guard's refusals (auto-reconnect.mjs CODES) are thrown by the gated bootstrapTaskSession that findReport's
// recovery (report.mjs:131) and acquireTaskPage (report.mjs:349) call, propagation mode (auto-reconnect.mjs:739-749), so they reach
// run()'s catch as ReportErrors. -> DEFECT-REPORT-07, fixed Dec 3 2026: report-diagnostics.mjs keeps them like WORKER_*.
test('B-HIST-020 | TESTED | an auto-reconnect refusal that interrupts a report keeps its code in report_failure | DEFECT-REPORT-07 fixed Dec 3 2026', () => {
  for (const c of REFUSAL_CODES) assert.equal(reportFailure({ primary_code: reportCode(c), primary_stage: 'report_search' }).primary_code, c, c);
  for (const c of REFUSAL_CODES) assert.equal(reportFailure({ cleanup_code: reportCode(c) }).cleanup_code, c, c);
});
test('DEFECT-REPORT-07 pin | every auto-reconnect refusal code is kept by reportCode (it was stored as OTHER_REPORT_ERROR before the fix)', () => {
  assert.equal(REFUSAL_CODES.size, 5);
  for (const c of REFUSAL_CODES) assert.equal(reportCode(c), c, c);
  for (const c of ['AUTO_RECONNECT', 'AUTO_RECONNECT_', 'auto_reconnect_cooldown', 'AUTO_RECONNECT_COOLDOWN ', 'AUTO_RECONNECT_OTHER']) assert.equal(reportCode(c), 'OTHER_REPORT_ERROR', c);
});
// Guard for DEFECT-REPORT-07. Oracle: the kept-code list exactly as at commit 9ec381a, frozen here. For every input other than
// the five refusal codes, reportCode returns what it returned before, and reportFailure keeps primary_code / cleanup_code
// exactly when it did before (fields other than the two codes are not affected: they never read the list).
const OLD_KEPT = new Set(['PCNX_TIMEOUT','PCNX_ERROR','SIGN_IN_REQUIRED','FILTER_MISMATCH','FORM_OPEN','INVALID_DOWNLOAD','REPORT_MISMATCH','EXPORT_DIALOG_UNAVAILABLE','DOWNLOAD_FAILED','UNEXPECTED_OPEN_FORM','WORKER_REVIEW_REQUIRED','WORKER_CLEANUP_FAILED','REPORT_CLEANUP_FAILED','REPORT_RETURN_MISMATCH','REPORT_DATE_REVIEW_REQUIRED','BILLING_FORM_MISMATCH','BILLING_FORMAT_UNAVAILABLE','CHECK_LIST_TOO_LARGE','CHECK_LIST_INCOMPLETE','CHECK_LIST_CHANGED','JOB_TIME_BUDGET','BILLING_HOME_REVIEW_REQUIRED','BILLING_SESSION_FAILED','BILLING_SESSION_CLOSE_FAILED','EMPTY_CHECK_REPORT']);
const oldReportCode = code => OLD_KEPT.has(code) ? code : 'OTHER_REPORT_ERROR';
test('DEFECT-REPORT-07 guard | PROVED-EXHAUSTIVE over every code literal in the sources, TESTED over random values | reportCode and reportFailure codes are unchanged for every input except the five refusal codes', () => {
  const sources = readdirSync(new URL('.', import.meta.url)).filter(f => f.endsWith('.mjs') && !f.includes('.test.')).map(f => readFileSync(new URL('./' + f, import.meta.url), 'utf8')).join('\n');
  const literals = [...new Set([...sources.matchAll(/'([A-Z][A-Z0-9_]{2,60})'/g)].map(m => m[1]))];
  assert.ok(literals.length > 200 && [...REFUSAL_CODES].every(c => literals.includes(c)), String(literals.length));
  const check = c => {
    if (REFUSAL_CODES.has(c)) { assert.equal(reportCode(c), c); return; }
    assert.equal(reportCode(c), oldReportCode(c), String(c));
    const kept = v => OLD_KEPT.has(v) || v === 'OTHER_REPORT_ERROR';
    const r = reportFailure({ primary_code: c, cleanup_code: c, primary_stage: 'report_search' });
    assert.equal('primary_code' in r, kept(c), String(c)); assert.equal('cleanup_code' in r, kept(c), String(c));
  };
  for (const c of [...literals, ...OLD_KEPT, 'OTHER_REPORT_ERROR', '', null, undefined, 0, 'BUSY', 'TIMEOUT']) check(c);
  fc.assert(fc.property(fc.oneof(fc.string(), fc.stringMatching(/^[A-Z_]{1,30}$/), fc.constantFrom(...literals), fc.jsonValue({ maxDepth: 1 })), check), { numRuns: 4000 });
});

// ---------------------------------------------------------------------------------------------------------------------------
// B-HIST-039 (the safety half is DEFECT-REPORT-02, fixed Dec 3 2026). readCatalogHeader reads at most MAX_MATCHES heading elements,
// run against a fake viewer content locator (only the calls readCatalogHeader makes). Pinned: (a) a contradicting labelled range on
// any heading that is read (the first MAX_MATCHES) is now refused (before the fix it verified at every position: dates were a set);
// one beyond the cap is not read and so still verifies; (b) the cap makes the verdict depend on position: the requested header
// placed after heading 8 is refused (a false hold, not a safety issue; unchanged).
function viewer(headings) {
  const el = t => ({ innerText: async () => t, locator: () => ({ innerText: async () => t }) });
  return { getByText: (q, o) => typeof q === 'string' ? { count: async () => 0 } : { first: () => ({ waitFor: async () => {} }), count: async () => headings.length, nth: i => el(headings[i]) } };
}
const plr = reportById('problem-list-reminder'), plrV = { report: plr.id, start_date: '2026-12-10', end_date: '2027-02-28', date_basis: 'next-review', programs: ['ALL'], format: 'csv' };
const good = 'Begin Date: 12/10/2026 End Date: 02/28/2027 Report Type: Review', contra = 'Date Range: 01/01/2025 - 12/31/2025', blankHead = 'Date Range:';
test('B-HIST-039 pin (DEFECT-REPORT-02, fixed Dec 3 2026) | a contradicting range is refused at every heading position that is read and ignored beyond the cap; the requested header verifies only within the first MAX_MATCHES headings', async () => {
  for (const k of [0, 1, MAX_MATCHES - 1, MAX_MATCHES, 20, 39]) {
    const h = Array.from({ length: Math.max(k + 1, 2) }, (_, i) => i === k ? contra : blankHead); h[0] = k === 0 ? `${good}\n${contra}` : good;
    assert.equal((await readCatalogHeader(viewer(h), plr, plrV)).ok, k >= MAX_MATCHES, 'contradiction at ' + k);
  }
  for (const k of [1, MAX_MATCHES - 1, MAX_MATCHES, 39]) {
    const h = Array.from({ length: k + 1 }, (_, i) => i === k ? good : blankHead);
    assert.equal((await readCatalogHeader(viewer(h), plr, plrV)).ok, k < MAX_MATCHES, 'requested header at ' + k);
  }
});
