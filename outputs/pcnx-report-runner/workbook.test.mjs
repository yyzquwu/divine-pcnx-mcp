import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { inspectExport, inspectExportAsync, readExport } from './report.mjs';
import { brokenStylesParts, sheetPath, styledWorkbookParts, stylesPath, workbookParts, zipWorkbook } from './workbook-fixture.mjs';

const invalid = { code: 'INVALID_DOWNLOAD', status: 502 };
const eocd = bytes => bytes.length - 22;
const central = bytes => bytes.readUInt32LE(eocd(bytes) + 16);
const payload = (bytes, name = sheetPath) => bytes.indexOf(Buffer.from(name)) + Buffer.byteLength(name);
const change = (bytes, edit) => {
  const copy = Buffer.from(bytes);
  edit(copy);
  return copy;
};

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
