import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { inspectCatalogResult, inspectExport, inspectExportAsync, readExport } from './report.mjs';
import { workbookFormulaValue } from './ooxml.mjs';
import { brokenStylesParts, catalogFormulaWorkbook, emptyFillParts, invalidFillParts, missingCellStyleParts, misspelledFillAttributeParts, referencedStyleParts, sheetPath, solidFillParts, styledWorkbookParts, stylesPath, workbookParts, zipWorkbook } from './workbook-fixture.mjs';

const invalid = { code: 'INVALID_DOWNLOAD', status: 502 };
const eocd = bytes => bytes.length - 22;
const central = bytes => bytes.readUInt32LE(eocd(bytes) + 16);
const payload = (bytes, name = sheetPath) => bytes.indexOf(Buffer.from(name)) + Buffer.byteLength(name);
const change = (bytes, edit) => {
  const copy = Buffer.from(bytes);
  edit(copy);
  return copy;
};
const workerRows = (bytes, markers = true) => new Promise((resolve, reject) => {
  const worker = new Worker(new URL('./ooxml.mjs', import.meta.url), { workerData: { catalogWorkbook: bytes, catalogWorkbookRows: markers } });
  worker.once('message', resolve);
  worker.once('error', reject);
  worker.once('exit', code => reject(new Error(`Workbook worker exited without a result (${code})`)));
});

test('a validation deadline stops the worker without marking a readable workbook corrupt', async t => {
  const bytes = zipWorkbook();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const check = inspectExportAsync(bytes);
  t.mock.timers.tick(120000);
  await assert.rejects(check, { code: 'WORKBOOK_VALIDATION_UNAVAILABLE', status: 503 });
  assert.equal(inspectExport(bytes).bytes, bytes.length);
});

test('catalog accepts stored, deflated and streamed workbooks, including an empty worksheet', async () => {
  const blank = { ...workbookParts, [sheetPath]: workbookParts[sheetPath].replace(/<sheetData>.*<\/sheetData>/, '<sheetData/>') };
  for (const data of [zipWorkbook(), zipWorkbook(workbookParts, { compressed: true }),
    zipWorkbook(blank, { compressed: true, descriptor: true, comment: 'Synthetic ZIP comment' }),
    zipWorkbook(workbookParts, { compressed: true, zip64: true }),
    zipWorkbook(workbookParts, { compressed: true, zip64: true, descriptor: true }),
    zipWorkbook(workbookParts, { compressed: true, zip64: 'archive', descriptor: true })]) {
    const result = { bytes: data.length, csv: null };
    assert.deepEqual(inspectExport(data), result);
    assert.deepEqual(await inspectExportAsync(data), result);
  }
});

test('catalog refuses missing or inconsistent ZIP records and corrupted parts', async () => {
  const stored = zipWorkbook(), compressed = zipWorkbook(workbookParts, { compressed: true });
  const streamed = zipWorkbook(workbookParts, { compressed: true, descriptor: true });
  const wideZip = zipWorkbook(workbookParts, { compressed: true, zip64: true });
  const wideArchive = zipWorkbook(workbookParts, { compressed: true, zip64: 'archive' });
  const descriptor = bytes => {
    const local = bytes.indexOf(Buffer.from([0x50, 0x4b, 0x07, 0x08]));
    assert.ok(local > 0, 'fixture contains a data descriptor');
    return local;
  };
  const cases = {
    'filename strings only': Buffer.from('PK\x03\x04 [Content_Types].xml xl/workbook.xml'.padEnd(120)),
    'missing EOCD': stored.subarray(0, -22),
    'truncated EOCD': stored.subarray(0, -1),
    'trailing bytes': Buffer.concat([stored, Buffer.from('trailer')]),
    'directory size disagreement': change(stored, b => b.writeUInt32LE(1, eocd(b) + 12)),
    'directory count disagreement': change(stored, b => b.writeUInt16LE(1, eocd(b) + 8)),
    'wrong local offset': change(stored, b => b.writeUInt32LE(1, central(b) + 42)),
    'local name disagreement': change(stored, b => { b[30] ^= 1; }),
    'local length disagreement': change(stored, b => b.writeUInt32LE(1, 18)),
    'descriptor CRC disagreement': change(streamed, b => { b[descriptor(b) + 4] ^= 1; }),
    'CRC failure in stored content': change(stored, b => { b[payload(b) + 1] ^= 1; }),
    'invalid deflate stream': change(compressed, b => { b[payload(b)] = 0xff; }),
    'ZIP64 local size over bound': change(wideZip, b => b.writeBigUInt64LE(2n ** 60n, 30 + b.readUInt16LE(26) + 4)),
    'truncated ZIP64 local field': change(wideZip, b => b.writeUInt16LE(8, 30 + b.readUInt16LE(26) + 2)),
    'ZIP64 central offset over bound': change(wideArchive, b => b.writeBigUInt64LE(2n ** 60n, eocd(b) - 12)),
    'ZIP64 unsupported multi-disk archive': change(wideArchive, b => b.writeUInt32LE(2, eocd(b) - 4)),
    'corruption in optional part': change(zipWorkbook({ ...workbookParts, 'xl/optional.bin': 'Synthetic bytes' }),
      b => { b[payload(b, 'xl/optional.bin')] ^= 1; }),
    'duplicate case-insensitive part': zipWorkbook({ ...workbookParts, [sheetPath.toUpperCase()]: workbookParts[sheetPath] }),
  };
  for (const [reason, data] of Object.entries(cases)) {
    assert.throws(() => inspectExport(data), invalid, reason);
    await assert.rejects(inspectExportAsync(data), invalid, reason);
  }
});

test('catalog resolves case-insensitive content-type defaults and part overrides', async () => {
  const types = '[Content_Types].xml';
  const byDefault = { ...workbookParts, [types]: workbookParts[types]
    .replace(/<Default Extension="xml"[^>]*\/>/, '')
    .replace(`<Override PartName="/${sheetPath}"`, '<Default Extension="XML"')
    .replace('/xl/workbook.xml', '/XL/WORKBOOK.XML') };
  const parts = { ...byDefault, '_rels/.rels': byDefault['_rels/.rels'].replace('xl/workbook.xml', '/XL/Workbook.XML') };
  const good = zipWorkbook(parts, { compressed: true });
  assert.deepEqual(await inspectExportAsync(good), { bytes: good.length, csv: null });
  for (const xml of [parts[types].replace('.worksheet+xml', '.chartsheet+xml'),
    parts[types].replace('</Types>', `<Override PartName="/${sheetPath}" ContentType="application/xml"/></Types>`),
    parts[types].replace('</Types>', '<Default Extension="xml" ContentType="application/xml"/></Types>'),
    parts[types].replace('</Types>', '<Override PartName="/xl/workbook.xml" ContentType="application/xml"/></Types>')]) {
    await assert.rejects(inspectExportAsync(zipWorkbook({ ...parts, [types]: xml })), invalid);
  }
});

test('catalog inspects linked styles, shared strings and transitive XML or binary relationships', async () => {
  const types = '[Content_Types].xml', wbRels = 'xl/_rels/workbook.xml.rels', sheetRels = 'xl/worksheets/_rels/sheet1.xml.rels';
  const shared = 'xl/sharedStrings.xml', leaf = 'xl/extras/detail.data', pkg = 'http://schemas.openxmlformats.org/package/2006';
  const office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const good = {
    ...styledWorkbookParts,
    [types]: styledWorkbookParts[types].replace('</Types>',
      `<Default Extension="data" ContentType="application/xml"/><Default Extension="bin" ContentType="application/octet-stream"/><Override PartName="/${shared}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/></Types>`),
    [wbRels]: styledWorkbookParts[wbRels].replace('</Relationships>',
      `<Relationship Id="rId3" Type="${office}/sharedStrings" Target="sharedStrings.xml"/></Relationships>`),
    [shared]: `<sst xmlns="${main}" count="1" uniqueCount="1"><si><t>Synthetic shared</t></si></sst>`,
    [sheetRels]: `<Relationships xmlns="${pkg}/relationships"><Relationship Id="rId1" Type="urn:synthetic:child" Target="../extras/detail.data"/><Relationship Id="rId2" Type="${office}/hyperlink" Target="https://example.invalid/path" TargetMode="External"/></Relationships>`,
    [leaf]: '<detail/>',
    'xl/extras/_rels/detail.data.rels': `<Relationships xmlns="${pkg}/relationships"><Relationship Id="rId1" Type="urn:synthetic:blob" Target="image.bin"/><Relationship Id="rId2" Type="urn:synthetic:cycle" Target="../worksheets/sheet1.xml"/></Relationships>`,
    'xl/extras/image.bin': Buffer.from([0, 0xff, 0xfe, 0x3c]),
  };
  const intact = zipWorkbook(good, { compressed: true });
  assert.deepEqual(await inspectExportAsync(intact), { bytes: intact.length, csv: null });
  const cases = {
    'truncated style part with intact ZIP and CRC': { [stylesPath]: brokenStylesParts[stylesPath] },
    'well-formed part with wrong styles root': { [stylesPath]: `<notStyles xmlns="${main}"/>` },
    'styles declared with generic XML content type': { [types]: good[types].replace(/application\/[^" ]+\.styles\+xml/, 'application/xml') },
    'missing shared strings target': { [wbRels]: good[wbRels].replace('Target="sharedStrings.xml"', 'Target="other.xml"') },
    'truncated shared strings': { [shared]: good[shared].replace('</sst>', '') },
    'malformed nested relationships': { [sheetRels]: good[sheetRels].replace('</Relationships>', '') },
    'missing nested target': { [sheetRels]: good[sheetRels].replace('detail.data', 'missing.data') },
    'malformed nested XML declared by media type': { [leaf]: '<detail>' },
  };
  for (const [reason, parts] of Object.entries(cases)) {
    const bad = zipWorkbook({ ...good, ...parts }, { compressed: true });
    assert.throws(() => inspectExport(bad), invalid, reason);
    await assert.rejects(inspectExportAsync(bad), invalid, reason);
  }
});

test('catalog checks actual worksheet and stylesheet references against the workbook-linked index tables', async () => {
  const sheet = referencedStyleParts[sheetPath], styles = referencedStyleParts[stylesPath];
  const legacy = { ...workbookParts, [sheetPath]: sheet.replace('s="1"', 's="0"') };
  const legacyStyles = { ...referencedStyleParts, [stylesPath]: styles.replace(/ count="\d+"/g, '') };
  for (const parts of [referencedStyleParts, legacy, legacyStyles]) {
    const bytes = zipWorkbook(parts, { compressed: true, zip64: true });
    assert.deepEqual(await inspectExportAsync(bytes), { bytes: bytes.length, csv: null });
  }
  const cases = {
    'missing cell style': missingCellStyleParts,
    'missing cell style at a late row': { ...missingCellStyleParts,
      [sheetPath]: sheet.replace('<row r="1"', '<row r="41"').replace('r="A1"', 'r="A41"') },
    'metadata count cannot synthesize a style': { ...missingCellStyleParts, [stylesPath]: missingCellStyleParts[stylesPath].replace('<cellXfs count="1">', '<cellXfs count="2">') },
    'missing linked styles despite an unlinked part': { ...workbookParts, [sheetPath]: sheet, [stylesPath]: styles },
    'missing row style': { ...referencedStyleParts, [sheetPath]: sheet.replace('<row r="1"', '<row r="1" s="2" customFormat="1"') },
    'missing column style': { ...referencedStyleParts, [sheetPath]: sheet.replace('<sheetData>', '<cols><col min="1" max="1" style="2"/></cols><sheetData>') },
    'missing font from cell style': { ...referencedStyleParts, [stylesPath]: styles.replace('numFmtId="2" fontId="0"', 'numFmtId="2" fontId="1"') },
    'unregistered custom number format': { ...referencedStyleParts, [stylesPath]: styles.replace('numFmtId="2"', 'numFmtId="164"') },
    'missing linked shared string table': { ...workbookParts, [sheetPath]: sheet.replace(/<c .*<\/c>/, '<c r="A1" t="s"><v>0</v></c>') },
  };
  for (const [reason, parts] of Object.entries(cases)) {
    const bytes = zipWorkbook(parts, { compressed: true });
    assert.throws(() => inspectExport(bytes), invalid, reason);
    await assert.rejects(inspectExportAsync(bytes), invalid, reason);
  }
});

test('catalog rejects an invalid referenced fill while accepting solid, default, and gradient fills', async () => {
  const solid = solidFillParts[stylesPath];
  const gradient = solid.replace(/<patternFill patternType="solid">.*?<\/patternFill>/,
    '<gradientFill type="path"><stop position="0"><color theme="1"/></stop><stop position="1"><color rgb="0000FF00"/></stop></gradientFill>');
  for (const parts of [solidFillParts, { ...solidFillParts, [stylesPath]: gradient },
    { ...solidFillParts, [stylesPath]: solid.replace(' patternType="solid"', '') },
    { ...solidFillParts, [stylesPath]: solid.replace(/<patternFill patternType="solid">.*?<\/patternFill>/, '<patternFill/>') },
    { ...solidFillParts, [stylesPath]: solid.replace('<fgColor rgb="00FFC000"/>', '<fgColor rgb="00FFC000"/><bgColor indexed="64"/>') }]) {
    const bytes = zipWorkbook(parts, { compressed: true });
    assert.equal((await inspectExportAsync(bytes)).bytes, bytes.length);
  }
  for (const parts of [invalidFillParts, emptyFillParts, misspelledFillAttributeParts,
    { ...solidFillParts, [stylesPath]: solid.replace('<fgColor rgb="00FFC000"/>', '<bgColor indexed="64"/><fgColor rgb="00FFC000"/>') },
    { ...solidFillParts, [stylesPath]: solid.replace('<fgColor rgb="00FFC000"/>', '<fgColor rgb="00FFC000"><patternFill/></fgColor>') },
    { ...solidFillParts, [stylesPath]: solid.replace('<fgColor rgb="00FFC000"/>', '<fgColor rbg="00FFC000"/>') },
    { ...solidFillParts, [stylesPath]: solid.replace('patternType="solid"', 'xmlns:m="urn:example" m:patternType="solid"') },
    { ...solidFillParts, [stylesPath]: solid.replace('<fgColor rgb="00FFC000"/>', 'prefix text<fgColor rgb="00FFC000"/>') },
    { ...solidFillParts, [stylesPath]: gradient.replace('type="path"', 'type="paths"') },
    { ...solidFillParts, [stylesPath]: gradient.replace('type="path"', 'type="path" degrees="90"') },
    { ...solidFillParts, [stylesPath]: gradient.replace('position="1"', 'position="2"') },
    { ...solidFillParts, [stylesPath]: gradient.replace('position="1"', 'position="0.0"') },
    { ...solidFillParts, [stylesPath]: gradient.replace('<color theme="1"/>', '') },
    { ...solidFillParts, [stylesPath]: gradient.replace('</styleSheet>', '<dxfs><dxf><fill><patternFill patternType="solix"/></fill></dxf></dxfs></styleSheet>') }]) {
    const bytes = zipWorkbook(parts, { compressed: true });
    assert.throws(() => inspectExport(bytes), invalid);
    await assert.rejects(inspectExportAsync(bytes), invalid);
  }
});

test('the worker extracts bounded literal worksheet cells across writers and ignores formula caches and phonetic text', async () => {
  const types = '[Content_Types].xml', rels = 'xl/_rels/workbook.xml.rels', sst = 'xl/strings.xml';
  const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const otherSheet = 'xl/worksheets/sheet2.xml';
  const base = {
    ...styledWorkbookParts,
    [types]: styledWorkbookParts[types].replace('</Types>', `<Override PartName="/${sst}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/><Override PartName="/${otherSheet}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`),
    [rels]: styledWorkbookParts[rels].replace('</Relationships>', '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="strings.xml"/><Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/></Relationships>'),
    'xl/workbook.xml': workbookParts['xl/workbook.xml'].replace('<sheets>', '<sheets><sheet name="First sheet" sheetId="2" r:id="rId4"/>'),
    [sst]: `<sst xmlns="${main}" uniqueCount="5"><si><r><t>Pro</t></r><rPh sb="0" eb="1"><t>Phonetic</t></rPh><r><t>vider &amp; Site</t></r></si></sst>`,
    [sheetPath]: `<worksheet xmlns="${main}"><sheetData>
      <row r="1"><c r="B1" t="inlineStr"><is><r><t><![CDATA[A< B]]></t></r><r><t>_x0020_Other</t></r></is></c><c r="A1" t="s"><v>0</v></c></row>
      <row r="2"><c r="A2" t="str"><v>Start Date &#58; 1/1/2026</v></c><c><v>120</v></c><c r="C2"><f>1+2</f><v>3</v></c><c r="AH2"><v>99</v></c></row>
      <row r="40"><c r="AF40" t="inlineStr"><is><r><t>_x004</t></r><r><t>1_</t></r></is></c></row>
      <row r="41"><c r="A41" t="inlineStr"><is><t>Later Header</t></is></c></row>
      </sheetData><extLst><ext uri="synthetic"><c r="A1" t="s"><v>99</v></c></ext></extLst></worksheet>`,
    [otherSheet]: `<worksheet xmlns="${main}"><sheetData><row><c t="inlineStr"><is><t>First</t></is></c></row></sheetData></worksheet>`,
  };
  assert.deepEqual(await workerRows(zipWorkbook(base, { compressed: true, descriptor: true, zip64: 'archive' })), {
    valid: true, rows: [[['First']], [['Provider & Site', 'A< B Other'],
      ['Start Date : 1/1/2026', '120', ...Array(31).fill(''), '99'], [...Array(31).fill(''), '_x0041_'], ['Later Header']]],
  });
  for (const replacement of ['1', '-1', '1.5']) {
    const bytes = zipWorkbook({ ...base, [sheetPath]: base[sheetPath].replace('<v>0</v>', `<v>${replacement}</v>`) });
    assert.deepEqual(await workerRows(bytes), { valid: false });
    await assert.rejects(inspectExportAsync(bytes), invalid);
  }
  const amplified = { ...base,
    [sst]: `<sst xmlns="${main}"><si><t>${'x'.repeat(32767)}</t></si></sst>`,
    [sheetPath]: `<worksheet xmlns="${main}"><sheetData>${Array.from({ length: 33 }, (_, i) =>
      `<row r="${i + 1}"><c t="s"><v>0</v></c></row>`).join('')}</sheetData></worksheet>`,
  };
  const crowded = { ...base, [sheetPath]: `<worksheet xmlns="${main}"><sheetData><row>${'<c><v>1</v></c>'.repeat(8193)}</row></sheetData></worksheet>` };
  for (const parts of [amplified, crowded, { ...base, [sst]: base[sst].replace('vider &amp; Site', 'x'.repeat(32768)) }]) {
    const bytes = zipWorkbook(parts, { compressed: true });
    assert.deepEqual(await workerRows(bytes), { valid: false, resourceLimited: true });
    assert.equal((await inspectExportAsync(bytes)).bytes, bytes.length);
    await assert.rejects(inspectExportAsync(bytes, 'xlsx', undefined, true), { code: 'WORKBOOK_VALIDATION_UNAVAILABLE', status: 503 });
  }
});

test('scope markers retain sparse cells and native dates across sheets and beyond a large detail grid', async () => {
  const types = '[Content_Types].xml', rels = 'xl/_rels/workbook.xml.rels', shared = 'xl/sharedStrings.xml';
  const otherSheet = 'xl/worksheets/sheet2.xml', book = 'xl/workbook.xml';
  const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const excel = 'application/vnd.openxmlformats-officedocument.spreadsheetml';
  const office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const date = new Date('2025-01-01T00:00Z'), day = 86400000;
  const detail = '<row><c t="s"><v>1</v></c><c><v>17</v></c></row>'.repeat(20000);
  const late = (serial, style) => `<row r="20041"><c r="B20041" t="s"><v>0</v></c><c r="D20041" s="${style}"><v>${serial}</v></c><c r="F20041" t="d"><v>2026-11-10T00:00:00</v></c></row>`;
  const base = {
    ...referencedStyleParts,
    [types]: referencedStyleParts[types].replace('</Types>', `<Override PartName="/${shared}" ContentType="${excel}.sharedStrings+xml"/><Override PartName="/${otherSheet}" ContentType="${excel}.worksheet+xml"/></Types>`),
    [rels]: referencedStyleParts[rels].replace('</Relationships>', `<Relationship Id="rId3" Type="${office}/sharedStrings" Target="sharedStrings.xml"/><Relationship Id="rId4" Type="${office}/worksheet" Target="worksheets/sheet2.xml"/></Relationships>`),
    [book]: workbookParts[book].replace('<sheets>', '<sheets><sheet name="Other" sheetId="2" r:id="rId4"/>'),
    [stylesPath]: referencedStyleParts[stylesPath].replace('numFmtId="2"', 'numFmtId="164"')
      .replace('<fonts', '<numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy-mm-dd hh:mm"/></numFmts><fonts'),
    [shared]: `<sst xmlns="${main}"><si><r><t>Start</t></r><r><t> Date:</t></r></si><si><t>Synthetic detail value</t></si></sst>`,
    [otherSheet]: `<worksheet xmlns="${main}"><sheetData><row r="41"><c r="A41" t="str"><v>Start Date:</v></c></row></sheetData></worksheet>`,
  };
  const markers = /^Start Date:/gi;
  for (const date1904 of [false, true]) {
    const serial = (date - (date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30))) / day;
    const parts = { ...base,
      [book]: base[book].replace('<sheets>', `<workbookPr date1904="${+date1904}"/><sheets>`),
      [sheetPath]: `<worksheet xmlns="${main}"><sheetData>${detail}${late(serial, 1)}</sheetData></worksheet>`,
    };
    assert.deepEqual(await workerRows(zipWorkbook(parts, { compressed: true }), markers), {
      valid: true, rows: [[['Start Date:']], [['', 'Start Date:', '', '1/1/2025', '', '11/10/2026']]],
    });
  }
  for (const format of ['dd yyyy h:mm', '[&gt;100000]yyyy-mm-dd;0']) {
    const parts = { ...base,
      [stylesPath]: base[stylesPath].replace('yyyy-mm-dd hh:mm', format),
      [sheetPath]: `<worksheet xmlns="${main}"><sheetData>${late(45658, 1)}</sheetData></worksheet>`,
    };
    assert.equal((await workerRows(zipWorkbook(parts), markers)).rows[1][0][3], '45658');
  }
  const wideRow = { ...base, [sheetPath]: `<worksheet xmlns="${main}"><sheetData><row r="41"><c r="A41" t="s"><v>0</v></c><c r="XFD41"><v>17</v></c></row></sheetData></worksheet>` };
  assert.deepEqual(await workerRows(zipWorkbook(wideRow), markers), { valid: false, resourceLimited: true });

  const scan = { marker: markers, continuation: /^Start Date:\s*$/i };
  const label = '<c t="s"><v>0</v></c>';
  const beside = '<c r="C20043" s="1"><v>45658</v></c>';
  const contextual = { ...base, [sheetPath]: `<worksheet xmlns="${main}"><sheetData>${detail}
    <row r="20040">${label}</row>
    <row r="20042">${label}</row><row>${beside}</row>
    <row>${label}</row><row><c><f>DATE(2026,1,1)</f><v>46023</v></c></row>
    <row>${label}</row><row/><row>${label}</row><row><c t="d"><v>2026-11-10</v></c></row>
    <row><c t="d"><v>2025-01-01</v></c></row>
    </sheetData></worksheet>` };
  assert.deepEqual(await workerRows(zipWorkbook(contextual, { compressed: true }), scan), {
    valid: true, rows: [[['Start Date:']], [['Start Date:'], [], ['Start Date:'], ['', '', '1/1/2025'],
      ['Start Date:'], [workbookFormulaValue], ['Start Date:'], [], ['Start Date:'], ['11/10/2026']]],
  });
  const wideContext = { ...contextual, [sheetPath]: contextual[sheetPath].replace(beside, '<c r="XFD20043"><v>17</v></c>') };
  assert.deepEqual(await workerRows(zipWorkbook(wideContext, { compressed: true }), scan), { valid: false, resourceLimited: true });
});

test('readable workbook package exceeding the independent metadata bound yields 503', async () => {
  const bytes = zipWorkbook({ ...workbookParts, 'xl/workbook.xml': workbookParts['xl/workbook.xml'] + ' '.repeat(4 * 1024 ** 2) }, { compressed: true });
  const unavailable = { code: 'WORKBOOK_VALIDATION_UNAVAILABLE', status: 503 };
  assert.deepEqual(await workerRows(bytes), { valid: false, resourceLimited: true });
  assert.throws(() => inspectExport(bytes), unavailable);
  await assert.rejects(inspectExportAsync(bytes), unavailable);
});

test('catalog scope checks vertical native dates and report titles and refuses formula values regardless of cache', async () => {
  const filters = { report: 'documents-in-draft', start_date: '2026-01-01', end_date: '2026-11-10', programs: ['ALL'], format: 'xlsx' };
  await inspectCatalogResult(catalogFormulaWorkbook(), filters);
  await inspectCatalogResult(catalogFormulaWorkbook('matchingDateBelow'), filters);
  for (const mode of ['cached', 'matching', 'expression', 'adjacent', 'formulaBelow', 'dateBelow', 'foreignTitle']) {
    await assert.rejects(inspectCatalogResult(catalogFormulaWorkbook(mode), filters), { code: 'REPORT_MISMATCH' }, mode);
  }
});

test('catalog workbook validates each table and every contiguous part of a date field', async () => {
  const filters = { report: 'documents-in-draft', start_date: '2026-01-01', end_date: '2026-11-10', programs: ['ALL'], format: 'xlsx' };
  for (const mode of ['serialMidnight', 'splitRange', 'serialEndOfDay', 'serialEndOfDayExcelPrecision',
    'serialEndOfDayExcelExponent', 'printedEndOfDay']) {
    await inspectCatalogResult(catalogFormulaWorkbook(mode), filters);
  }
  for (const mode of ['serialNoon', 'isoNoon', 'printedNoon', 'serialSubsecond',
    'serialEndBeforeClose', 'serialEndOfDayNearbyDecimal', 'extendedRange', 'inlineExtendedRange',
    'combinedExtendedRange', 'formulaExtendedRange', 'foreignTable']) {
    await assert.rejects(inspectCatalogResult(catalogFormulaWorkbook(mode), filters), { code: 'REPORT_MISMATCH' }, mode);
  }
});

const csvRows = rows => Buffer.from(rows.map(row => row?.map(value => `"${value}"`).join(',') ?? '').join('\r\n'));
const workbookRows = (rows, merges=[]) => {
  const rowXml = rows.map((row, index) => {
    const n = index + 1;
    const cells = row?.map((value, col) => {
      const ref = String.fromCharCode(65 + col) + n;
      if (value instanceof Date) return `<c r="${ref}" t="d"><v>${value.toISOString().slice(0,19)}</v></c>`;
      return value && `<c r="${ref}" t="inlineStr"><is><t>${value.replaceAll('&','&amp;').replaceAll('<','&lt;')}</t></is></c>`;
    }).join('');
    return cells ? `<row r="${n}">${cells}</row>` : '';
  }).join('');
  const mergeXml = merges.length ? `<mergeCells>${merges.map(ref => `<mergeCell ref="${ref}"/>`).join('')}</mergeCells>` : '';
  return zipWorkbook({ ...workbookParts,
    [sheetPath]: workbookParts[sheetPath].replace(/<sheetData>.*<\/sheetData>/s, `<sheetData>${rowXml}</sheetData>${mergeXml}`) });
};

test('County and Aid Code binds the returned patient selector independently of its detail IDs', async () => {
  const report='county-aid-code', start_date='2026-01-01', end_date='2026-07-31';
  const provider='Provider: DIVINE HEALTHCARE SERVICES, INC.', range='From: 1/1/2026 to 7/31/2026';
  const envelope='Parameters Selected: ', columns=['Patid-Ep','271 Posted Date','Eligibility Period','Eligibilty Info',
    'Patient ID','Patient Name','MRN'];
  const details=[['00123-1','1/2/2026','01/01/2026 - 01/31/2026','Active Coverage','00123','Fictional Person','123'],
    ['00123-2','1/3/2026','01/01/2026 - 01/31/2026','PATID: 00123','00123','Fictional Person','123']];
  for (const [format, encode] of [['csv',csvRows],['xlsx',workbookRows]]) {
    const verify=(...metadata)=>inspectCatalogResult(encode([...metadata,columns,...details]),
      {report,start_date,end_date,programs:['ALL'],format});
    const line=value=>[envelope+`PATID: ${value}, ${provider}, ${range}`];
    for (const value of ['N/A','all','(All)','<All>','All Patients','All Clients','Blank','(blank)','Not Selected','']) {
      const result=await verify(line(value));
      assert.equal(result.patientSelector,'all',format);
      if(result.csv) assert.equal(result.csv.records,2,format);
    }
    assert.equal((await verify([envelope+provider+', '+range])).patientSelector,'omitted',format);
    await verify([envelope+`PATID , ${provider}, ${range}`]);
    await verify([envelope,provider,range],['Client ID:','','All Clients']);
    assert.equal((await verify([envelope+provider+', '+range],['PATID # = (All)'])).patientSelector,'all',format);
    assert.equal((await verify([envelope+provider+', '+range],['PATID','N/A'])).patientSelector,'all',format);
    await verify(line('N/A'),['Printed by: Synthetic Operator']);
    for (const value of ['00123','Synthetic Name','0','N/A; 00123','All Patients (00123)','None','*']) {
      await assert.rejects(verify(line(value)),{code:'REPORT_MISMATCH'},format);
    }
    await assert.rejects(verify([envelope+`PATID: N/A, Patient ID: 00123, ${provider}, ${range}`]),{code:'REPORT_MISMATCH'},format);
    await assert.rejects(verify([envelope+`PATID 00123, ${provider}, ${range}`]),{code:'REPORT_MISMATCH'},format);
    await assert.rejects(verify([envelope,provider,range],['Client ID:','','00123']),{code:'REPORT_MISMATCH'},format);
    await assert.rejects(verify([envelope,provider,range],['Client ID:'],['00123']),{code:'REPORT_MISMATCH'},format);
    await assert.rejects(verify([envelope,provider,range],['PATID: N/A','00123']),{code:'REPORT_MISMATCH'},format);
    for(const field of ['PATID(s): 00123','Patient ID(s): 00123','Select PATID: 00123','Patient: Fictional Person',
      'MRN: 00123','Client Number: 00123','Lookup Token: Fictional Person','Unverified Selector: All']) {
      await assert.rejects(verify([envelope+field+', '+provider+', '+range]),{code:'REPORT_MISMATCH'},format);
      await assert.rejects(verify(line('N/A'),[field]),{code:'REPORT_MISMATCH'},format);
    }
    await assert.rejects(verify(line('N/A'),['Client Number:','00123']),{code:'REPORT_MISMATCH'},format);
    await assert.rejects(verify([envelope,provider,range],['Lookup Token: 00123']),{code:'REPORT_MISMATCH'},format);
  }
});

test('County and Progress Note Status reject inconsistent individual report dates outside the detail grid', async () => {
  const windows=[
    ['county-aid-code','County and Aid Code Report','Parameters Selected: PATID: All, Provider: DIVINE HEALTHCARE SERVICES, INC., From: 1/1/2026 to 7/31/2026',
      ['Patid-Ep','271 Posted Date','Eligibility Period','Eligibilty Info'],
      ['00123-1','12/31/2025','12/01/2025 - 12/31/2025','Active Coverage']],
    ['progress-note-status','Progress Note Status Report','Date Range: 1/1/2026 to 7/31/2026',
      ['Patient ID','Patient Name','Date of Service','Status'],['00123','Synthetic Person','1/2/2026','Final']]
  ];
  for (const [report,title,heading,columns,detail] of windows) for (const [format,encode] of [['csv',csvRows],['xlsx',workbookRows]]) {
    const filters={report,start_date:'2026-01-01',end_date:'2026-07-31',programs:['ALL'],format};
    const verify=(metadata=[],footer=[])=>inspectCatalogResult(encode([[title],[heading],...metadata,columns,detail,...footer]),filters);
    await verify([['Starts:','1/1/2026'],['ending 7/31/2026'],['Printed: 11/23/2026']]);
    for (const text of ['ending 12/31/2026','since 1/1/2025','effective 1/1/2025','Starts: 1/1/2025',
      'Start: 1/1/2025','started 1/1/2025','commencing 1/1/2025','Starting Date: 1/1/2025']) {
      await assert.rejects(verify([[text]]),{code:'REPORT_MISMATCH'},`${report} ${format} ${text}`);
    }
    await assert.rejects(verify([['Starts:'],[],['1/1/2025']]),{code:'REPORT_MISMATCH'},`${report} ${format}`);
    await assert.rejects(verify([], [['Ending:','12/31/2026']]),{code:'REPORT_MISMATCH'},`${report} ${format} footer`);
    if(format==='xlsx'){
      await verify([['Starts:'],[new Date('2026-01-01T00:00:00Z')]]);
      for (const date of ['2025-01-01T00:00:00Z','2026-01-01T12:00:00Z'])
        await assert.rejects(verify([['Starts:'],[new Date(date)]]),{code:'REPORT_MISMATCH'},`${report} native ${date}`);
    }
    if(report==='county-aid-code')assert.equal((await verify()).patientSelector,'all');
  }
});

test('Discharge Reason separates the blank patient parameter and the printed interval from the detail table', async () => {
  const filters={report:'discharge-reason',start_date:'2026-09-01',end_date:'2026-09-21',programs:['ALL']};
  const date='9/1/2026 to 9/21/2026';
  const columns=['PATID','Patient Name','Program','Date of Discharge','Discharge Reason'];
  const detail=['00123','Fictional Person','Synthetic Site','9/5/2026','Completed'];
  for(const [format,encode] of [['csv',csvRows],['xlsx',workbookRows]]) {
    const inspect=(fields,rows=[detail])=>inspectCatalogResult(encode([
      ['Discharge Reason Report'], ...fields, columns, ...rows
    ]),{...filters,format});
    const header=patient=>[[`Parameters Selected: ${patient}, ${date}`]];
    for(const value of ['PATID ','PATID: ','PATID = (All)','PATID: N/A']) {
      const result=await inspect(header(value));
      assert.equal(result.patientSelector,'all',`${format} ${value}`);
      if(result.csv) assert.equal(result.csv.records,1);
    }
    assert.equal((await inspect([[`Parameters Selected: ${date}`]])).patientSelector,'omitted',format);
    assert.equal((await inspect([['Parameters Selected:',`PATID , ${date}`]])).patientSelector,'all',format);
    assert.equal((await inspect([['Parameters Selected:'],['PATID','(All)'],['Date Range: '+date]])).patientSelector,'all',format);
    for(const value of ['PATID 00123','PATID: 00123','PATID EXAMPLE, ALPHA (00123)','Lookup Token: 00123','PATID: None'])
      await assert.rejects(inspect(header(value)),{code:'REPORT_MISMATCH'},`${format} ${value}`);
    await assert.rejects(inspect([[`Parameters Selected: PATID , 9/1/2025 to 9/21/2025`]]),{code:'REPORT_MISMATCH'},format);
    await assert.rejects(inspect([...header('PATID '),['MRN: 00123']]),{code:'REPORT_MISMATCH'},format);
    await assert.rejects(inspect([['Parameters Selected:',`PATID 00123, ${date}`]]),{code:'REPORT_MISMATCH'},format);
    await assert.rejects(inspect([['Parameters Selected:'],['PATID','00123'],['Date Range: '+date]]),{code:'REPORT_MISMATCH'},format);
  }
});

test('Scoped catalog files distinguish administrative fields and the optional Discharge Reason selector', async () => {
  const discharge = { report:'discharge-reason', start_date:'2026-09-01', end_date:'2026-09-21', programs:['ALL'] };
  const date = '9/1/2026 to 9/21/2026';
  const columns = ['PATID','Patient Name','Program','Date of Discharge','Discharge Reason'];
  const detail = ['00123','Synthetic Person','Synthetic Site','9/3/2026','Voluntary'];
  const county = { report:'county-aid-code', start_date:'2026-09-01', end_date:'2026-09-21', programs:['ALL'] };
  const aidColumn = ['Patid-Ep','271 Posted Date','Eligibility Period','Eligibilty Info'];
  const aidDetail = ['00123-1','9/3/2026','09/01/2026 - 09/30/2026','Active Coverage'];
  for (const [format, encode] of [['csv',csvRows],['xlsx',workbookRows]]) {
    const verify = (...headers) => inspectCatalogResult(encode([['Discharge Reason Report'], ...headers, columns, detail]), {...discharge,format});
    const parameters = (...fields) => ['Parameters Selected: '+[...fields,date].join(', ')];
    for (const fields of [
      [parameters('PATID ','Discharge Reason: All','Sort By: Patient Name'),['User:','Synthetic Operator'],['Prepared By: Synthetic Operator']],
      [parameters('PATID: All','Select Discharge Reason:','User=Synthetic Operator')],
      [parameters('PATID: N/A'),['Discharge Reason','All'],['Sort By','Patient Name']],
      [parameters(),['Select Discharge Reason:'],['PATID','All']]
    ]) {
      const result = await verify(...fields);
      assert.equal(result.patientSelector,'all',format);
      if (result.csv) assert.equal(result.csv.records,1);
    }
    assert.equal((await verify(parameters('Discharge Reason: All','Sort By: PATID'),['User: Synthetic Operator'])).patientSelector,'omitted',format);
    for (const headers of [
      [parameters('PATID ','Discharge Reason: Voluntary')],
      [parameters('PATID ','Select Discharge Reason = Voluntary','Sort By: Name')],
      [parameters('PATID ','Discharge Reason: None')],
      [parameters('PATID ','Discharge Reason: All','Discharge Reason: Voluntary')],
      [parameters('PATID '),['Select Discharge Reason:'],['Voluntary']],
      [parameters('PATID '),['Discharge Reason','Voluntary']],
      [parameters('PATID: 00123','User: Synthetic Operator','Discharge Reason: All')],
      [parameters('PATID: All','User: Synthetic Operator','Unverified Selector: All')],
      [parameters('PATID: All','Sort By: Name','Report Type: Summary')],
      [parameters('Sort By: Name, PATID')],
      [parameters('PATID '),['Discharge Reason:','Discharge Reason']],
    ]) await assert.rejects(verify(...headers),{code:'REPORT_MISMATCH'},`${format} ${headers}`);

    const eligibility = extra => inspectCatalogResult(encode([
      ['Parameters Selected: PATID: All, Provider: DIVINE HEALTHCARE SERVICES, INC., From: '+date],
      ['Sort By','Name'],['User: Synthetic Operator'], ...extra, aidColumn, aidDetail
    ]), {...county,format});
    assert.equal((await eligibility([])).patientSelector,'all',format);
    for (const field of ['Discharge Reason: All','Program: All','MRN: 00123'])
      await assert.rejects(eligibility([[field]]),{code:'REPORT_MISMATCH'},`${format} ${field}`);
  }
});

test('catalog title and date annotations preserve only explicit boundaries', async () => {
  for (const [format, encode] of [['csv',csvRows],['xlsx',workbookRows]]) {
    const report='progress-note-status', title='Progress Note Status Report';
    const range='10/01/2026 - 10/02/2026', wider='and 10/05/2026 - 10/08/2026';
    const filters={report,start_date:'2026-10-01',end_date:'2026-10-02',programs:['ALL'],format};
    const columns=['Patient ID','Patient Name','Date of Service','Status'];
    const record=['123','Fictional Person','10/1/2026','Final'];
    const verify=(...heading)=>inspectCatalogResult(encode([...heading,columns,record]),filters);
    const stamped='Printed: 11/23/2026 9:15 AM';
    for(const suffix of [stamped,'Print Date: 11/23/2026','(Date of Service)','Page 1 of 3','inclusive']){
      await verify([title],['Date Range: '+range+' '+suffix]);
      await assert.rejects(verify([title],['Date Range: '+range+' '+wider+' '+suffix]),{code:'REPORT_MISMATCH'});
    }
    await verify([title+' by Program'],['Date Range: '+range]);
    await verify([title],['Date Range: '+range],['Reporting period: '+range],['starting 10/01/2026']);
    await verify([title+' for '+range]);
    await assert.rejects(verify([title+' for '+range],[wider]),{code:'REPORT_MISMATCH'});
    await assert.rejects(verify([title],['Date Range: '+range,stamped,wider]),{code:'REPORT_MISMATCH'});
    await assert.rejects(verify([title],['Date Range: '+range,stamped],[wider]),{code:'REPORT_MISMATCH'});
    await verify([title],['Date Range'],[range],[''],[stamped]);
    await verify([title],['Date Range: '+range],['Report Date: 11/23/2026']);
    for (const additional of [
      [[''],[wider]],
      [['Prior period 10/05/2026 - 10/08/2026']],
      [['starting 01/01/2025']],
      [['Prior period','10/05/2026','through','10/08/2026']],
      [['Prior period'],[''],['10/05/2026'],['through 10/08/2026']],
      [['Print Date: 11/23/2026'],['Comparison period: 10/05/2026 until 10/08/2026']],
      [['Print Date: 11/23/2026'],['Comparison period: '+range+' or 10/08/2026']],
      [['Print Date: 11/23/2026'],['Fallback 10/05/2026','through 10/08/2026']],
      [['Print Date: 11/23/2026'],['10/05/2026'],['through'],['10/08/2026']],
    ]) {
      await assert.rejects(verify([title],['Date Range'],[range],...additional),{code:'REPORT_MISMATCH'},format);
    }
    await assert.rejects(verify([title],['Discharge Reason Report - Another Agency'],['Date Range: '+range]),{code:'REPORT_MISMATCH'});
    await assert.rejects(verify([title],['Date Range: '+range+' Printed: 2/31/2026']),{code:'REPORT_MISMATCH'});
    const census={...filters,report:'census'};
    const site=['Patient ID','Program','Patient Status','Site Admission Date','Date of Discharge'];
    const person=['123','Synthetic Site A','Active','10/1/2026',''];
    const verifyCensus=heading=>inspectCatalogResult(encode([[heading],['Date Range: '+range],site,person]),census);
    await verifyCensus('Census Report - DIVINE HEALTHCARE SERVICES, INC.');
    await verifyCensus('Census Bed Management Report');
    await verifyCensus('Census Report (All Active Clients During Selected Date Range)');
    await assert.rejects(verifyCensus('Census Report - Fictional Other Agency'),{code:'REPORT_MISMATCH'});
    await assert.rejects(verifyCensus('Census Report 11/23/2026'),{code:'REPORT_MISMATCH'});
  }
});

test('catalog retains record-like rows and refuses unknown wrapped table captions', async () => {
  for (const [format, encode] of [['csv',csvRows],['xlsx',workbookRows]]) {
    const filters={report:'progress-note-status',start_date:'2026-10-01',end_date:'2026-10-02',programs:['ALL'],format};
    const columns=['Patient\nID','Patient Name','Date of Service','Status'];
    const person=['123','Fictional Person','10/1/2026','Final'];
    const heading=['Progress Note Status Report'], range='10/01/2026 - 10/02/2026';
    const current = (...body) => inspectCatalogResult(encode([heading,...body]),filters);
    const valid=await current(['Date Range: '+range],columns,person,['Printed','','11/23/2026 9:15 AM']);
    if (valid.csv) assert.equal(valid.csv.records,1);
    for (const extra of [
      [['Referral\nNumber','Referral Reason','Disposition','Closed On'],['456','Transportation','Declined','10/8/2026']],
      [['','Fictional Other','10/2/2026','Final']]
    ]) await assert.rejects(current(columns,person,...extra),{code:'REPORT_MISMATCH'},format);
    for (const extension of [['or 10/05/2026 - 10/08/2026'],['or','10/05/2026 - 10/08/2026'],
      ['alternatively: 10/05/2026 - 10/08/2026'],['10/05/2026 - 10/08/2026']]) {
      await assert.rejects(current(['Date Range'],[range],...extension.map(text=>[text]),columns,person),{code:'REPORT_MISMATCH'},format);
    }
  }
});

test('Census accepts only a proved worksheet merge for record-like rows without an ID', async () => {
  const site='Synthetic Site A', other='Synthetic Site B';
  const csvFilters={report:'census',start_date:'2026-10-01',end_date:'2026-10-31',programs:[site],format:'csv'};
  const header=['Patient ID','Program','Patient Status','Site Admission Date','Date of Discharge'];
  const meta=[['Census Report'],['Program(s): '+site]];
  const first=['99000001',site,'Active','10/01/2026',''];
  const later=(id, program=site)=>[id,program,'Discharged','10/03/2026','10/04/2026'];
  for (const order of [[0,1,2,3,4],[1,4,0,3,2]]) {
    const reorder=row=>order.map(i=>row[i]);
    const records=row=>[...meta,reorder(header),reorder(first),reorder(row)];
    const csv=rows=>inspectCatalogResult(csvRows(rows),csvFilters);
    assert.equal((await csv(records(later(first[0])))).csv.records,2);
    for(const program of [site,other]) await assert.rejects(csv(records(later('',program))),{code:'REPORT_MISMATCH'});
    const verify=(rows, merges)=>inspectCatalogResult(workbookRows(rows,merges),{...csvFilters,format:'xlsx'});
    const col=String.fromCharCode(65+order.indexOf(0)), merge=`${col}4:${col}5`;
    await verify(records(later(first[0])));
    await verify(records(later('')),[merge]);
    await assert.rejects(verify(records(later(''))),{code:'REPORT_MISMATCH'});
    await assert.rejects(verify(records(later('',other)),[merge]),{code:'REPORT_MISMATCH'});
    await assert.rejects(verify(records(['',other,'','','']),[merge]),{code:'REPORT_MISMATCH'});
    await assert.rejects(verify(records(later('')),[merge,merge]),{code:'REPORT_MISMATCH'});
    await assert.rejects(verify(records(later('')),[`${col}4:${col}6`]),{code:'REPORT_MISMATCH'});
  }
});

test('Census proofs bind exact program labels, unique prefix omissions and worksheet Program merges', async () => {
  const site='DIVI Synthetic Site A', other='DIVI Synthetic Site B', prefixless='Synthetic Site A';
  const filters={report:'census',start_date:'2026-10-01',end_date:'2026-10-31',programs:[site]};
  const heading=['Census Report'], columns=['Patient ID','Program','Patient Status','Site Admission Date','Date of Discharge'];
  const first=['123',site,'Active','10/2/2026',''];
  const second=label=>['456',label,'Discharged','10/3/2026','10/4/2026'];
  for (const [format, encode] of [['csv',csvRows],['xlsx',workbookRows]]) {
    const verify = (rows, programs=[site,other], merges) =>
      inspectCatalogResult(encode([heading,columns,...rows],merges),{...filters,format},undefined,{programs});
    const good=await verify([['  program:  ',site],first,second(prefixless)]);
    if (good.csv) assert.equal(good.csv.records,2);
    await verify([['Program: '+site],second(prefixless)]);
    const metadata = value => inspectCatalogResult(encode([heading,['Program(s): '+value],columns,first]),
      {...filters,format},undefined,{programs:[site,other]});
    await metadata(prefixless);
    await assert.rejects(metadata(prefixless+' (1234)'),{code:'REPORT_MISMATCH'},format);
    await assert.rejects(metadata(other),{code:'REPORT_MISMATCH'},format);
    for (const value of ['',other,site+' (1234)','Synthetic Site',prefixless+'.']) {
      await assert.rejects(verify([first,second(value)]),{code:'REPORT_MISMATCH'},format);
    }
    await assert.rejects(verify([first,second(prefixless)],[site,other,prefixless]),{code:'REPORT_MISMATCH'},format);
    await assert.rejects(verify([['Program: '+site],second(prefixless)],[site,other,prefixless]),{code:'REPORT_MISMATCH'},format);
    if (format === 'xlsx') {
      await verify([first,second('')],undefined,['B3:B4']);
      await assert.rejects(verify([first,second(''),['789',other,'Active','10/10/2026','']],undefined,['B3:B4']),{code:'REPORT_MISMATCH'});
      await assert.rejects(verify([first,undefined,second('')],undefined,['B3:B5']),{code:'REPORT_MISMATCH'});
      await assert.rejects(verify([first,second('')],undefined,['B3:C4']),{code:'REPORT_MISMATCH'});
    }
  }
});

test('explicit staff and page labels preserve the bound progress-note detail table', async () => {
  const heading=['Progress Note Status Report'], columns=['Patient ID','Patient Name','Date of Service','Status'];
  const first=['123','Fictional First','10/1/2026','Final'], second=['456','Fictional Second','10/2/2026','Draft'];
  for (const [format, encode] of [['csv',csvRows],['xlsx',workbookRows]]) {
    const filters={report:'progress-note-status',start_date:'2026-10-01',end_date:'2026-10-02',programs:['ALL'],format};
    const validate=body=>inspectCatalogResult(encode([heading,columns,first,...body,second]),filters);
    for (const body of [
      [['Counselor','Jane Example']],
      [['Divine Healthcare Services','Page 1 of 2']],
      [['DIVINE HEALTHCARE SERVICES, INC.','Page 1 of 2']],
      [['Confidential','Page 1 of 2'],columns]
    ]) {
      const result=await validate(body);
      if (result.csv) assert.equal(result.csv.records,2);
    }
    for (const body of [
      [['Counselor','Confidential Patient Report']],
      [['Fictional Site','Outpatient']],
      [['Confidential Patient Report']],
      [['Fictional Other Agency','Page 1 of 2']],
      [['Confidential','Page 3 of 2']],
      [['Confidential','Page 1 of 2'],['Referral\nNumber','Referral Reason','Disposition','Closed On']]
    ]) await assert.rejects(validate(body),{code:'REPORT_MISMATCH'},format);
  }
});

test('Census layout needs a bound table and physical neighbors before body labels can be treated as detail', async () => {
  const filters = {report:'census',start_date:'2026-10-01',end_date:'2026-10-31',programs:['ALL']};
  const provider = 'DIVINE HEALTHCARE SERVICES, INC.';
  const metadata = [
    ['Census Report'], ['Start Date:', '', '10/1/2026'], ['End Date:', '', '10/31/2026'],
    ['Provider:', '', provider], ['Program(s):', '', 'All'], ['Report Output', 'Census Report'],
    ['Report Criteria', 'All Active Clients During Selected Date Range']
  ];
  const columns = ['Patient ID','Program','Patient Status','Site Admission Date','Date of Discharge'];
  const a = ['123','Synthetic Site A','Active','10/2/2026',''], b = ['456','Synthetic Site B','Active','10/3/2026',''];
  const group = ['Program: Synthetic Site A'], continuation = ['',group[0],'','',''];
  const summary = [['Program','Clients'], ['Synthetic Site A','1']];
  for (const [format, encode] of [['csv',csvRows],['xlsx',workbookRows]]) {
    const verify = (rows, requested=filters.programs, scopeRequired=true) => inspectCatalogResult(encode(rows),{...filters,format,programs:requested},undefined,{
      programs:['Synthetic Site A','Synthetic Site B'],scopeRequired
    });
    const positive = await verify([...metadata,columns,group,a,continuation,b,...summary]);
    assert.equal(positive.scopeVerified,true,format);
    if (positive.csv) assert.equal(positive.csv.records,2);
    for (const rows of [
      [...metadata,columns,group,undefined,a,b],
      [...metadata,columns,a,undefined,continuation,b],
      [...metadata,columns,a,b,group],
      [...metadata,columns,['Program(s): Synthetic Site A'],a,b],
      [...metadata,columns,['Program: Fictional Other Site'],[a[0],'Fictional Other Site',...a.slice(2)],b],
      [...metadata,columns,a,b,summary[0],['Synthetic Site A','unverified']],
      [...metadata,columns,a,b,...summary,['Provider: Fictional Other Provider']]
    ]) await assert.rejects(verify(rows),{code:'REPORT_MISMATCH'},format);
    const named = metadata.map(row => row[0]==='Program(s):' ? ['Program(s): Synthetic Site A'] : row);
    const reordered = ['Program','Date of Discharge','Patient ID','Site Admission Date','Patient Status'];
    const other = ['Synthetic Site B','','789','10/4/2026','Active'];
    const paddedGroups = [['  program:  synthetic site a  ','','','',''],['  program:  ','Synthetic Site A']];
    for (const heading of paddedGroups) {
      await verify([...metadata,columns,heading,a,['Program: Synthetic Site B'],b],['ALL'],false);
      await assert.rejects(verify([...metadata,columns,heading,a,b],['ALL'],false),{code:'REPORT_MISMATCH'},format);
    }
    await verify([...named,columns,group,['Level of Care: ASAM 1.0'],a], [a[1]], false);
    await verify([...metadata.slice(0,3),...summary,columns,group,a,['Program: Synthetic Site B'],b], ['ALL'], false);
    await verify([...metadata,columns,[a[1]],a,[b[1]],b]);
    for(const [reason,rows] of [
      ['grouped rows',[...named,columns,group,a,b]],
      ['ungrouped rows',[...named,columns,a,b]],
      ['following a continuation',[...named,columns,group,a,continuation,b]],
      ['reordered columns',[...named,columns,a,reordered,[a[1],'','124','10/3/2026','Active'],other]],
      ['blank Program',[...named,columns,a,[b[0],'',...b.slice(2)]]],
      ['after a page footer',[...named,columns,a,['Confidential','Page 1 of 2'],['789',...a.slice(1)],b]],
      ['second summary row',[...named,columns,a,['Program','Clients'],[a[1],'1'],[b[1],'1']]]
    ]) await assert.rejects(verify(rows,[a[1]],false),{code:'REPORT_MISMATCH'},format+' '+reason);
    await assert.rejects(verify([...metadata,columns,group,a,b],['ALL'],false),{code:'REPORT_MISMATCH'},format);
    if (format==='xlsx') {
      const run=Array.from({length:2100},(_,i)=>[String(i+1000),...a.slice(1)]);
      await verify([...named,columns,...run],[a[1]],false);
      await assert.rejects(verify([...named,columns,...run,b],[a[1]],false),{code:'REPORT_MISMATCH'});
    }
  }
});

test('catalog requires a readable workbook linked to a declared, well-formed worksheet', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'catalog-xlsx-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'synthetic.xlsx'), workbookName = 'xl/workbook.xml', rels = 'xl/_rels/workbook.xml.rels';
  const cases = {
    'missing worksheet': Object.fromEntries(Object.entries(workbookParts).filter(([name]) => name !== sheetPath)),
    'missing workbook relationships': Object.fromEntries(Object.entries(workbookParts).filter(([name]) => name !== rels)),
    'empty workbook': { ...workbookParts, [workbookName]: '<workbook/>' },
    'unbound worksheet': { ...workbookParts, [rels]: workbookParts[rels].replace('Target="/xl/', 'Target="/missing/') },
    'unregistered worksheet': { ...workbookParts, '[Content_Types].xml': workbookParts['[Content_Types].xml'].replace(/<Override[^>]+sheet1\.xml[^>]+>/, '') },
    'malformed worksheet XML with intact ZIP and CRC': { ...workbookParts, [sheetPath]: workbookParts[sheetPath].replace('</row>', '</bad>') },
    'missing sheet data': { ...workbookParts, [sheetPath]: workbookParts[sheetPath].replace(/<sheetData>.*<\/sheetData>/, '<!-- <sheetData/> -->') },
    'wrong worksheet namespace': { ...workbookParts, [sheetPath]: workbookParts[sheetPath].replace('spreadsheetml/2006/main', 'wrong') },
    'external entities': { ...workbookParts, [sheetPath]: '<!DOCTYPE worksheet [<!ENTITY external SYSTEM "file:///synthetic">]>' + workbookParts[sheetPath] },
  };
  const good = zipWorkbook();
  await writeFile(file, good);
  assert.deepEqual(await readExport(file), { bytes: good.length, csv: null });
  for (const [reason, parts] of Object.entries(cases)) {
    await writeFile(file, zipWorkbook(parts, { compressed: true }));
    await assert.rejects(readExport(file), invalid, reason);
  }
});

test('supplemental attachment date bounds apply outside the record table across reports', async () => {
  const program='DIVI 1200 Walnut Ave', provider='Provider: DIVINE HEALTHCARE SERVICES, INC.';
  const samples=[
    ['county-aid-code',['Parameters Selected: PATID: All, '+provider+', From: 10/1/2026 to 10/2/2026'],
      ['Patid-Ep','271 Posted Date','Eligibility Period','Eligibilty Info'],['00123-1','10/1/2026','9/1/2026 - 9/30/2026','Ending 12/31/2026']],
    ['progress-note-status',['Progress Note Status Report'],['Patient ID','Patient Name','Date of Service','Status'],
      ['00123','Fictional Person','10/01/2026','Ending 12/31/2026']],
    ['discharge-reason',['Discharge Reason Report'],['PATID','Patient Name','Program','Date of Discharge','Discharge Reason'],
      ['00123','Fictional Person',program,'10/01/2026','Ending 12/31/2026']],
    ['census',['Census Report'],['Patient ID','Program','Patient Status','Site Admission Date','Date of Discharge'],
      ['00123',program,'Active','10/01/2026','']]
  ];
  for(const [format,encode] of [['csv',csvRows],['xlsx',workbookRows]]){
    for(const [report,title,columns,detail] of samples){
      const filters={report,start_date:'2026-10-01',end_date:'2026-10-02',programs:['ALL'],format};
      const primary=report==='county-aid-code'?[]:[['Date Range: 10/01/2026 - 10/02/2026']];
      const validateRows=(fields,tail=[])=>inspectCatalogResult(encode([title,...primary,...fields,columns,detail,...tail]),filters);
      await validateRows([['Starting 10/01/2026 Ending 10/02/2026'],['Printed 11/23/2026 9:15 AM']]);
      for(const field of [[['Until 10/03/2026']],[['Not Before','09/30/2026']],[['Last Date'],['10/03/2026']]]){
        await assert.rejects(validateRows(field),{code:'REPORT_MISMATCH'});
      }
      await assert.rejects(validateRows([],[['Cutoff: 10/03/2026']]),{code:'REPORT_MISMATCH'});
    }
  }
});

test('qualified attachment endpoints bind in CSV and native Excel metadata outside detail rows', async () => {
  const provider='Provider: DIVINE HEALTHCARE SERVICES, INC.';
  const site='DIVI 1200 Walnut Ave';
  const samples=[
    ['progress-note-status',['Progress Note Status Report'],
      ['Patient ID','Patient Name','Date of Service','Status'],['00123','Fictional Person','10/01/2026','End Date (inclusive): 09/01/2026']],
    ['county-aid-code',['Parameters Selected: PATID: All, '+provider+', From: 10/1/2026 to 10/2/2026'],
      ['Patid-Ep','271 Posted Date','Eligibility Period','Eligibilty Info'],['00123-1','10/1/2026','9/1/2026 - 9/30/2026','Start Date (inclusive): 09/01/2026']],
    ['discharge-reason',['Discharge Reason Report'],
      ['PATID','Patient Name','Program','Date of Discharge','Discharge Reason'],['00123','Fictional Person',site,'10/01/2026','Completed']],
    ['census',['Census Report'],
      ['Patient ID','Program','Patient Status','Site Admission Date','Date of Discharge'],['00123',site,'Active','10/01/2026','']]
  ];
  for(const [format,encode] of [['csv',csvRows],['xlsx',workbookRows]]){
    const endpoint=day=>format==='xlsx'?new Date('2026-10-0'+day+'T00:00:00Z'):'10/0'+day+'/2026';
    const start=['Start Date (inclusive):',endpoint(1)], ending=['End Date (inclusive):',endpoint(2)];
    for(const [report,title,columns,detail] of samples){
      const filters={report,start_date:'2026-10-01',end_date:'2026-10-02',programs:['ALL'],format};
      const inspect=(first,last)=>inspectCatalogResult(encode([title,first,last,columns,detail]),filters);
      const matched=await inspect(start,ending);
      assert.equal(matched.scopeVerified,true,report+' '+format);
      if(report==='county-aid-code')assert.equal(matched.patientSelector,'all');
      else if(report!=='discharge-reason')assert.equal(matched.attachmentDatesComplete,true,report+' '+format);
      await assert.rejects(inspect(start,['End Date (inclusive):',endpoint(1)]),{code:'REPORT_MISMATCH'});
      await assert.rejects(inspect(['Start Date (incl.):',endpoint(2)],ending),{code:'REPORT_MISMATCH'});
      await assert.rejects(inspect(start,['End Date (exclusive):',endpoint(2)]),{code:'REPORT_MISMATCH'});
    }
  }
});
