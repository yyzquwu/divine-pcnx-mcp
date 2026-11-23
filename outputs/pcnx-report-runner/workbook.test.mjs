import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { inspectExport, inspectExportAsync, readExport } from './report.mjs';
import { sheetPath, workbookParts, zipWorkbook } from './workbook-fixture.mjs';

const invalid = { code: 'INVALID_DOWNLOAD', status: 502 };
const eocd = bytes => bytes.length - 22;
const central = bytes => bytes.readUInt32LE(eocd(bytes) + 16);
const payload = (bytes, name = sheetPath) => bytes.indexOf(Buffer.from(name)) + Buffer.byteLength(name);
const change = (bytes, edit) => {
  const copy = Buffer.from(bytes);
  edit(copy);
  return copy;
};

test('catalog accepts stored, deflated and streamed workbooks, including an empty worksheet', async () => {
  const blank = { ...workbookParts, [sheetPath]: workbookParts[sheetPath].replace(/<sheetData>.*<\/sheetData>/, '<sheetData/>') };
  for (const data of [zipWorkbook(), zipWorkbook(workbookParts, { compressed: true }),
    zipWorkbook(blank, { compressed: true, descriptor: true, comment: 'Synthetic ZIP comment' })]) {
    const result = { bytes: data.length, csv: null };
    assert.deepEqual(inspectExport(data), result);
    assert.deepEqual(await inspectExportAsync(data), result);
  }
});

test('catalog refuses missing or inconsistent ZIP records and corrupted parts', async () => {
  const stored = zipWorkbook(), compressed = zipWorkbook(workbookParts, { compressed: true });
  const streamed = zipWorkbook(workbookParts, { compressed: true, descriptor: true });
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
    'corruption in optional part': change(zipWorkbook({ ...workbookParts, 'xl/optional.bin': 'Synthetic bytes' }),
      b => { b[payload(b, 'xl/optional.bin')] ^= 1; }),
    'duplicate case-insensitive part': zipWorkbook({ ...workbookParts, [sheetPath.toUpperCase()]: workbookParts[sheetPath] }),
  };
  for (const [reason, data] of Object.entries(cases)) {
    assert.throws(() => inspectExport(data), invalid, reason);
    await assert.rejects(inspectExportAsync(data), invalid, reason);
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
