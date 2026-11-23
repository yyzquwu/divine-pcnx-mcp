import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { crc32 } from 'node:zlib';
import os from 'node:os';
import path from 'node:path';
import { verifyFile, billingFilters, exportBilling } from './billing-export.mjs';
import { BILLING_EXPORTS } from './billing-expected.mjs';
import { configureCheckGroups } from './billing-check-groups.mjs';
import { sharedFixture } from './billing-fixture.mjs';

// Workstream I: the second live empty Check/EFT layout (billing_file.py EMPTY_LAYOUT_PADDED), behind config.json
// check_eft_accept_padded_empty (default false), and the review-item-4 parser guards. Invented data only: fictional dates and check
// numbers; the labels are PCNX layout labels.
const def = BILLING_EXPORTS['check-eft'], filters = { start_date: '2026-07-01', end_date: '2026-07-07' };
const SML = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const meta = ({ range = '07/01/2026 - 07/07/2026', number = '', amount = '', provider = '' } = {}) =>
  ['s', `Check/EFT Date Range: ${range}\nCheck/EFT Number: ${number}\nCheck/EFT Amount: ${amount}\nProvider(s): ${provider}`];
const LAYOUT = ['Batch #', 'EOB Number', 'Total Billed', 'Total Approved', 'Total Denied', '', 'Grand Total:', 'Batch #', 'EOB Number', 'Program',
  'Client ID', 'Date of Service', 'CPT Code', 'Claim Status', 'Explanation of Coverage', 'Billed Amount', 'Approved Amount', 'Denied \nAmount', '', '', '', '', '', ''].map(v => ['s', v]);
const FIRST = LAYOUT.filter(([, v]) => v !== ''); // the first (headers-only) empty layout
const x = t => String(t).replaceAll('&', '&amp;').replaceAll('<', '&lt;');
// One cell per row. ['s', text] inline string, ['n', number], ['f', formula] (cached 0), ['fnc', formula] (no cached value),
// ['raw', xml] a literal <c> element.
const cellXml = ([k, v]) => k === 's' ? `<c t="inlineStr"><is><t xml:space="preserve">${x(v)}</t></is></c>` : k === 'n' ? `<c><v>${v}</v></c>`
  : k === 'f' ? `<c><f>${x(v)}</f><v>0</v></c>` : k === 'fnc' ? `<c><f>${x(v)}</f></c>` : v;
const sheetXml = (cells, { ns = SML, extra = '', outside = '' } = {}) => `<worksheet xmlns="${ns}"><sheetData>${cells.map((c, i) => `<row r="${i + 1}">${cellXml(c)}</row>`).join('')}${outside}</sheetData>${extra}</worksheet>`;
const zip = parts => {
  const chunks = [], central = []; let off = 0;
  for (const [name, text] of Object.entries(parts)) { const n = Buffer.from(name), d = Buffer.from(text), h = Buffer.alloc(30), c = Buffer.alloc(46); h.writeUInt32LE(0x04034b50); h.writeUInt16LE(20, 4); h.writeUInt32LE(crc32(d), 14); h.writeUInt32LE(d.length, 18); h.writeUInt32LE(d.length, 22); h.writeUInt16LE(n.length, 26); c.writeUInt32LE(0x02014b50); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt32LE(crc32(d), 16); c.writeUInt32LE(d.length, 20); c.writeUInt32LE(d.length, 24); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(off, 42); chunks.push(h, n, d); central.push(c, n); off += h.length + n.length + d.length; }
  const cd = Buffer.concat(central), tail = Buffer.alloc(22), k = Object.keys(parts).length; tail.writeUInt32LE(0x06054b50); tail.writeUInt16LE(k, 8); tail.writeUInt16LE(k, 10); tail.writeUInt32LE(cd.length, 12); tail.writeUInt32LE(off, 16);
  return Buffer.concat([...chunks, cd, tail]);
};
const xlsx = (cells, { parts = {}, sheet = {}, sheetName = 'xl/worksheets/sheet1.xml' } = {}) => zip({ '[Content_Types].xml': '<Types/>', 'xl/workbook.xml': '<workbook/>', [sheetName]: sheetXml(cells, sheet), ...parts });
const outcomeOf = async (t, bytes, check = '1001', opts) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pcnx-empty-layout-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'f.xlsx'); await writeFile(file, bytes);
  try { await verifyFile(file, 'xlsx', def, filters, check, opts); return 'verified'; } catch (e) { return e.code; }
};
const ON = { acceptPadded: true }, OFF = { acceptPadded: false };
const outcome = (t, cells, check, opts = ON) => outcomeOf(t, xlsx(cells), check, opts);

test('switch off (the default): the padded layout stays REPORT_MISMATCH exactly as in a8476c1', async t => {
  configureCheckGroups({});
  assert.equal(await outcome(t, [meta(), ...LAYOUT], '1001', {}), 'REPORT_MISMATCH', 'configured default (false)');
  assert.equal(await outcome(t, [meta(), ...LAYOUT], '1001', OFF), 'REPORT_MISMATCH');
  assert.equal(await outcome(t, [meta(), ...FIRST], '1001', OFF), 'EMPTY_CHECK_REPORT', 'the first layout does not depend on the switch');
});

test('switch on: the blank-padded empty layout is an empty report for that check (EMPTY_CHECK_REPORT)', async t => {
  assert.equal(await outcome(t, [meta(), ...LAYOUT]), 'EMPTY_CHECK_REPORT');
  assert.equal(await outcome(t, [meta({ amount: '0.00' }), ...LAYOUT]), 'EMPTY_CHECK_REPORT', 'a zero amount');
  assert.equal(await outcome(t, [meta({ amount: '$0' }), ...LAYOUT]), 'EMPTY_CHECK_REPORT', 'a zero amount with a dollar sign');
  try { configureCheckGroups({ check_eft_accept_padded_empty: true }); assert.equal(await outcome(t, [meta(), ...LAYOUT], '1001', {}), 'EMPTY_CHECK_REPORT', 'from config.json'); }
  finally { configureCheckGroups({}); }
});

test('the first empty layout (headers only, no padding) is unchanged', async t => {
  assert.equal(await outcome(t, [meta(), ...FIRST]), 'EMPTY_CHECK_REPORT');
  assert.equal(await outcome(t, [meta(), ...FIRST, ['n', '0']]), 'EMPTY_CHECK_REPORT', 'a zero number is still explained in the first layout');
});

test('near-misses of the padded layout stay REPORT_MISMATCH with the switch on (a real check is never recorded empty)', async t => {
  const cases = {
    'one extra text cell (a data value)': [meta(), ...LAYOUT, ['s', 'FICTIONAL SITE']],
    'a non-zero number cell': [meta(), ...LAYOUT, ['n', '125.5']],
    'a zero number cell (not part of this layout)': [meta(), ...LAYOUT.slice(0, -1), ['n', '0']],
    'a formula cell with a cached value': [meta(), ...LAYOUT.slice(0, -1), ['f', 'SUM(A1:A2)']],
    'a formula with no cached value in a blank slot': [meta(), ...LAYOUT.slice(0, -1), ['fnc', 'SUM(A1:A2)']],
    'a non-blank check number': [meta({ number: '2002' }), ...LAYOUT],
    'a wrong date range': [meta({ range: '01/01/2020 - 01/31/2020' }), ...LAYOUT],
    'a non-blank provider': [meta({ provider: 'FICTIONAL PROVIDER' }), ...LAYOUT],
    'a non-zero amount': [meta({ amount: '25.00' }), ...LAYOUT],
    'one padding cell missing': [meta(), ...LAYOUT.slice(0, -1)],
    'one padding cell too many': [meta(), ...LAYOUT, ['s', '']],
    'a padding cell holding a value': [meta(), ...LAYOUT.slice(0, -1), ['s', '1 2']],
    'cells out of order': [meta(), ...LAYOUT.slice(1), LAYOUT[0]],
    'a label changed': [meta(), ...LAYOUT.map(([k, v]) => [k, v === 'Program' ? 'Program X' : v])],
    'a label differing only in case': [meta(), ...LAYOUT.map(([k, v]) => [k, v === 'Batch #' ? 'batch #' : v])],
    'the meta block not first': [LAYOUT[0], meta(), ...LAYOUT.slice(1)],
    'two meta blocks': [meta(), ...LAYOUT, meta()]
  };
  for (const [why, cells] of Object.entries(cases)) assert.equal(await outcome(t, cells), 'REPORT_MISMATCH', why);
});

test('review item 4: content the cell scan cannot see blocks both empty layouts', async t => {
  const data = '<si><t>FICTIONAL DATA 999</t></si>';
  for (const [name, cells] of [['first', [meta(), ...FIRST]], ['padded', [meta(), ...LAYOUT]]]) {
    const cases = {
      'a worksheet not named sheetN.xml': xlsx(cells, { parts: { 'xl/worksheets/data.xml': sheetXml([['s', 'FICTIONAL DATA']]) } }),
      'a worksheet in a sub-folder': xlsx(cells, { parts: { 'xl/worksheets/sub/sheet2.xml': sheetXml([['s', 'FICTIONAL DATA']]) } }),
      'a comments part': xlsx(cells, { parts: { 'xl/comments1.xml': `<comments><commentList><comment ref="A1"><text>${data}</text></comment></commentList></comments>` } }),
      'a drawing part': xlsx(cells, { parts: { 'xl/drawings/drawing1.xml': '<wsDr><sp><txBody><p>FICTIONAL TEXT BOX</p></txBody></sp></wsDr>' } }),
      'a VML part': xlsx(cells, { parts: { 'xl/drawings/vmlDrawing1.vml': '<xml>FICTIONAL</xml>' } }),
      'a worksheet relationships part': xlsx(cells, { parts: { 'xl/worksheets/_rels/sheet1.xml.rels': '<Relationships/>' } }),
      'a sheet <drawing> reference': xlsx(cells, { sheet: { extra: '<drawing/>' } }),
      'header/footer text': xlsx(cells, { sheet: { extra: '<headerFooter><oddHeader>FICTIONAL HEADER</oddHeader></headerFooter>' } }),
      'the strict OOXML namespace': xlsx(cells, { sheet: { ns: 'http://purl.oclc.org/ooxml/spreadsheetml/main' } }),
      'text in <is> without t="inlineStr"': xlsx([...cells.slice(0, -1), ['raw', '<c><is><t>FICTIONAL</t></is></c>']]),
      'a t="s" cell with <is> and no <v>': xlsx([...cells.slice(0, -1), ['raw', '<c t="s"><is><t>FICTIONAL</t></is></c>']]),
      'an unknown cell type': xlsx([...cells.slice(0, -1), ['raw', '<c t="zz"><v>FICTIONAL</v></c>']]),
      'a cell outside any row': xlsx(cells, { sheet: { outside: '<c t="inlineStr"><is><t>FICTIONAL</t></is></c>' } })
    };
    for (const [why, bytes] of Object.entries(cases)) assert.equal(await outcomeOf(t, bytes, '1001', ON), 'REPORT_MISMATCH', `${name} layout: ${why}`);
  }
  // What the live exports carry, and what carries nothing, still classifies empty: properties, theme, styles, shared strings, an empty
  // header/footer element, a styled blank cell, a worksheet named Sheet1.xml.
  const live = { 'docProps/core.xml': '<coreProperties/>', 'docProps/app.xml': '<Properties/>', 'xl/theme/theme1.xml': '<theme/>', 'xl/styles.xml': '<styleSheet/>', '_rels/.rels': '<Relationships/>', 'xl/_rels/workbook.xml.rels': '<Relationships/>' };
  assert.equal(await outcomeOf(t, xlsx([meta(), ...LAYOUT, ['raw', '<c s="1"/>']], { parts: live, sheet: { extra: '<pageMargins/><headerFooter><oddHeader></oddHeader></headerFooter>' }, sheetName: 'xl/worksheets/Sheet1.xml' }), '1001', ON), 'EMPTY_CHECK_REPORT');
  assert.equal(await outcomeOf(t, xlsx([meta(), ...FIRST], { parts: live }), '1001', OFF), 'EMPTY_CHECK_REPORT');
});

test('a padded file with the right check number is an ordinary verified file, not empty (either switch state)', async t => {
  assert.equal(await outcome(t, [meta({ number: '1001' }), ...LAYOUT]), 'verified');
  assert.equal(await outcome(t, [meta({ number: '1001' }), ...LAYOUT], '1001', OFF), 'verified');
});

// ---- Job level, both switch states: every check's download is the padded empty layout for the job's dates. ----
const jobRun = async (t, on) => {
  const f = await sharedFixture(t, { checks: ['1001', '1002'] }), req = billingFilters({ report: 'check-eft', start_date: '2026-07-01', end_date: '2026-07-07' }, '2026-10-23');
  const bytes = xlsx([meta(), ...LAYOUT]);
  await f.ctx.route('https://lasapcnx.netsmartcloud.com/download**', route => route.fulfill({ contentType: 'application/octet-stream', headers: { 'Content-Disposition': 'attachment; filename="synthetic.bin"' }, body: bytes }));
  configureCheckGroups(on ? { check_eft_accept_padded_empty: true } : {});
  let out, err;
  try { out = await exportBilling(f.r, req, `padded-${on}`); } catch (e) { err = e; } finally { configureCheckGroups({}); }
  return { f, out, err };
};

test('job, switch off: padded files are quarantined for review and the job ends REPORT_MISMATCH (a8476c1 behaviour)', async t => {
  const { f, err } = await jobRun(t, false);
  assert.equal(err?.code, 'REPORT_MISMATCH', err?.message); assert.equal(err.review_required, true);
  assert.deepEqual(err.partial.review_counts, { exported: 0, empty: 0, label_not_run: 0, file_mismatch: 2 });
  assert.deepEqual(err.partial.outcomes.map(o => [o.outcome, o.reason, o.mismatch_kind]), [['needs_review', 'report_mismatch', 'empty_file_value'], ['needs_review', 'report_mismatch', 'empty_file_value']]);
  await f.clean();
});

test('job, switch on: padded files are empty checks; the job completes with nothing archived and nothing identifying recorded', async t => {
  const { f, out, err } = await jobRun(t, true);
  assert.equal(err, undefined, err?.message);
  assert.equal(out.file_count, 0); assert.equal(out.checks.exported, 0); assert.equal(out.checks.listed, 2);
  assert.deepEqual(out.checks.empty, [{ check_ordinal: 1, label_shape: 'numeric' }, { check_ordinal: 2, label_shape: 'numeric' }]);
  assert.deepEqual(out.checks.outcomes.map(o => Object.keys(o).sort()), [['check_ordinal', 'label_shape', 'label_template', 'outcome', 'token_count'], ['check_ordinal', 'label_shape', 'label_template', 'outcome', 'token_count']]);
  assert.doesNotMatch(JSON.stringify([out.checks.outcomes, out.checks.empty, out.warnings]), /100[12]/, 'no check identifier in the outcomes');
  await f.clean();
});
