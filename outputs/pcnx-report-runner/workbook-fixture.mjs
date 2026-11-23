import { crc32, deflateRawSync } from 'node:zlib';

const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const pkg = 'http://schemas.openxmlformats.org/package/2006';
const excel = 'application/vnd.openxmlformats-officedocument.spreadsheetml';
export const sheetPath = 'xl/worksheets/sheet1.xml';
export const workbookParts = {
  '[Content_Types].xml': `<Types xmlns="${pkg}/content-types">
    <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
    <Default Extension="xml" ContentType="application/xml"/>
    <Override PartName="/xl/workbook.xml" ContentType="${excel}.sheet.main+xml"/>
    <Override PartName="/${sheetPath}" ContentType="${excel}.worksheet+xml"/>
  </Types>`,
  '_rels/.rels': `<Relationships xmlns="${pkg}/relationships"><Relationship Id="rId1" Type="${office}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
  'xl/workbook.xml': `<?xml version="1.0" encoding="utf-8" standalone="yes"?>
    <workbook xmlns="${main}" xmlns:r="${office}"><sheets><sheet name="Synthetic &amp; Small" sheetId="1" r:id="rId1"/></sheets></workbook>`,
  'xl/_rels/workbook.xml.rels': `<Relationships xmlns="${pkg}/relationships"><Relationship Id="rId1" Type="${office}/worksheet" Target="/${sheetPath}"/></Relationships>`,
  [sheetPath]: `<worksheet xmlns="${main}"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Synthetic &amp; small</t></is></c></row></sheetData></worksheet>`
};

export const stylesPath = 'xl/styles.xml';
export const styledWorkbookParts = {
  ...workbookParts,
  '[Content_Types].xml': workbookParts['[Content_Types].xml'].replace('</Types>',
    `<Override PartName="/${stylesPath}" ContentType="${excel}.styles+xml"/></Types>`),
  'xl/_rels/workbook.xml.rels': workbookParts['xl/_rels/workbook.xml.rels'].replace('</Relationships>',
    `<Relationship Id="rId2" Type="${office}/styles" Target="styles.xml"/></Relationships>`),
  [stylesPath]: `<styleSheet xmlns="${main}"><fonts count="1"><font/></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`,
};
export const brokenStylesParts = { ...styledWorkbookParts, [stylesPath]: styledWorkbookParts[stylesPath].replace('</styleSheet>', '') };
export const referencedStyleParts = {
  ...styledWorkbookParts,
  [sheetPath]: styledWorkbookParts[sheetPath].replace('<c r="A1"', '<c r="A1" s="1"'),
  [stylesPath]: styledWorkbookParts[stylesPath].replace('<cellXfs count="1">', '<cellXfs count="2">')
    .replace('</cellXfs>', '<xf numFmtId="2" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs>'),
};
export const missingCellStyleParts = { ...referencedStyleParts, [stylesPath]: styledWorkbookParts[stylesPath] };
export const solidFillParts = {
  ...referencedStyleParts,
  [stylesPath]: referencedStyleParts[stylesPath].replace('<fills count="2">', '<fills count="3">')
    .replace('</fills>', '<fill><patternFill patternType="solid"><fgColor rgb="00FFC000"/></patternFill></fill></fills>')
    .replace('numFmtId="2" fontId="0" fillId="0"', 'numFmtId="2" fontId="0" fillId="2"'),
};
export const invalidFillParts = { ...solidFillParts, [stylesPath]: solidFillParts[stylesPath].replace('patternType="solid"', 'patternType="solix"') };
export const emptyFillParts = { ...solidFillParts, [stylesPath]: solidFillParts[stylesPath]
  .replace(/<fill><patternFill patternType="solid">.*?<\/patternFill><\/fill>/, '<fill/>') };
export const misspelledFillAttributeParts = { ...solidFillParts, [stylesPath]: solidFillParts[stylesPath]
  .replace('patternType="solid"', 'patternTyp="solid"') };

export function catalogFormulaWorkbook(mode = 'detail') {
  const str = (cell, text) => `<c r="${cell}" t="inlineStr"><is><t>${text}</t></is></c>`;
  const formula = (cell, expression, cached, type) => `<c r="${cell}"${type ? ' t="str"' : ''}><f>${expression}</f>${cached ? `<v>${cached}</v>` : ''}</c>`;
  const row = (number, ...cells) => `<row r="${number}">${cells.join('')}</row>`;
  const heading = row(1, str('A1', 'Documents in Draft and for Co Signature')) +
    row(2, str('A2', 'Enter Start Date: 01/01/2026'), str('B2', 'Enter End Date: 11/10/2026')) +
    row(3, str('A3', 'Patient Name (ID)'), str('B3', 'Episode'), str('C3', 'Form'), str('D3', 'Program'), str('E3', 'Form Status'));
  const detail = row(4, str('A4', 'Fictional Example (99000001)'), formula('B4', '1+1', '2'),
    formula('C4', '"Provider: Fictional Other Provider"', 'Provider: Fictional Other Provider', true));
  const dateBelow = value => row(41, str('A41', 'Enter Start Date')) + row(42, value);
  const parameters = {
    cached: row(41, formula('A41', '"x"', 'Enter Start Date: 01/01/2025', true)),
    matching: row(41, formula('A41', '"x"', 'Enter Start Date: 01/01/2026', true)),
    expression: row(41, formula('A41', '"Provider: "&amp;A4', '', true)),
    adjacent: row(41, str('A41', 'Enter Start Date:'), formula('B41', 'DATE(2026,1,1)', '46023')),
    formulaBelow: dateBelow(formula('A42', 'DATE(2026,1,1)', '46023')),
    dateBelow: dateBelow('<c r="A42" t="d"><v>2025-01-01</v></c>'),
    matchingDateBelow: dateBelow('<c r="A42" t="d"><v>2026-01-01</v></c>'),
    serialMidnight: dateBelow('<c r="A42" s="1"><v>46023</v></c>'),
    serialNoon: dateBelow('<c r="A42" s="1"><v>46023.5</v></c>'),
    serialSubsecond: dateBelow('<c r="A42" s="1"><v>46023.00000001</v></c>'),
    isoNoon: dateBelow('<c r="A42" t="d"><v>2026-01-01T12:00:00</v></c>'),
    printedNoon: dateBelow(str('A42', '1/1/2026 12:00 PM')),
    serialEndOfDay: row(41, str('A41', 'Enter End Date')) +
      row(42, '<c r="A42" s="1"><v>46336.99998842592</v></c>'),
    serialEndOfDayExcelPrecision: row(41, str('A41', 'Enter End Date')) +
      row(42, '<c r="A42" s="1"><v>46336.9999884259</v></c>'),
    serialEndOfDayExcelExponent: row(41, str('A41', 'Enter End Date')) +
      row(42, '<c r="A42" s="1"><v>4.63369999884259E4</v></c>'),
    serialEndOfDayNearbyDecimal: row(41, str('A41', 'Enter End Date')) +
      row(42, '<c r="A42" s="1"><v>46336.99998842590001</v></c>'),
    serialEndBeforeClose: row(41, str('A41', 'Enter End Date')) +
      row(42, '<c r="A42" s="1"><v>46336.99998</v></c>'),
    printedEndOfDay: row(41, str('A41', 'Enter End Date: 11/10/2026 11:59:59 PM')),
    splitRange: row(41, str('A41', 'Date Range')) + row(42, str('A42', '1/1/2026')) + row(43, str('A43', 'To: 11/10/2026')),
    extendedRange: row(41, str('A41', 'Date Range')) + row(42, str('A42', '1/1/2026 - 11/10/2026')) +
      row(43, str('A43', 'and 12/1/2026 - 12/7/2026')),
    inlineExtendedRange: row(41, str('A41', 'Date Range: 1/1/2026 - 11/10/2026')) +
      row(42, str('B42', 'Additional Range: 12/1/2026 - 12/7/2026')),
    combinedExtendedRange: row(41, str('A41', 'Date Range: 1/1/2026 - 11/10/2026, Program(s): All')) +
      row(42, str('A42', 'and 12/1/2026 - 12/7/2026')),
    formulaExtendedRange: row(41, str('A41', 'Date Range')) + row(42, str('A42', '1/1/2026 - 11/10/2026')) +
      row(43, formula('A43', '"and 12/1/2026 - 12/7/2026"', 'and 12/1/2026 - 12/7/2026', true)),
    foreignTable: row(41, str('A41', 'Referral Number'), str('B41', 'Referral Reason'), str('C41', 'Disposition')) +
      row(42, str('A42', '00456'), str('B42', 'Transportation'), str('C42', 'Declined')),
    foreignTitle: row(41, str('A41', 'Discharge Reason Report')),
  };
  const late = parameters[mode] ?? row(41, formula('A41', '1+1', '2'));
  return zipWorkbook({ ...referencedStyleParts,
    [stylesPath]: referencedStyleParts[stylesPath].replace('numFmtId="2"', 'numFmtId="22"'),
    [sheetPath]: `<worksheet xmlns="${main}"><sheetData>${heading}${detail}${late}</sheetData></worksheet>` }, { compressed: true });
}

export function zipWorkbook(parts = workbookParts, { compressed = false, descriptor = false, comment = '', zip64 = false } = {}) {
  const locals = [], central = [];
  const wideDirectory = zip64 === 'archive';
  let offset = 0;
  for (const [name, value] of Object.entries(parts)) {
    const n = Buffer.from(name), data = Buffer.from(value), packed = compressed ? deflateRawSync(data) : data;
    const h = Buffer.alloc(30), c = Buffer.alloc(46), d = Buffer.alloc(descriptor ? zip64 ? 24 : 16 : 0);
    const localExtra = Buffer.alloc(zip64 ? 20 : 0);
    const centralExtra = Buffer.alloc(wideDirectory ? 28 : 0);
    const fields = [crc32(data), packed.length, data.length];
    h.writeUInt32LE(0x04034b50);
    h.writeUInt16LE(zip64 ? 45 : 20, 4);
    h.writeUInt16LE(descriptor ? 8 : 0, 6);
    h.writeUInt16LE(compressed ? 8 : 0, 8);
    h.writeUInt16LE(n.length, 26);
    h.writeUInt16LE(localExtra.length, 28);
    c.writeUInt32LE(0x02014b50);
    h.copy(c, 6, 4, 26);
    c.writeUInt16LE(n.length, 28);
    c.writeUInt16LE(centralExtra.length, 30);
    c.writeUInt32LE(wideDirectory ? 0xffffffff : offset, 42);
    if (zip64) {
      localExtra.writeUInt16LE(1);
      localExtra.writeUInt16LE(16, 2);
      if (!descriptor) {
        localExtra.writeBigUInt64LE(BigInt(data.length), 4);
        localExtra.writeBigUInt64LE(BigInt(packed.length), 12);
      }
    }
    if (wideDirectory) {
      centralExtra.writeUInt16LE(1);
      centralExtra.writeUInt16LE(24, 2);
      [data.length, packed.length, offset].forEach((value, i) => centralExtra.writeBigUInt64LE(BigInt(value), 4 + 8 * i));
    }
    if (descriptor) d.writeUInt32LE(0x08074b50);
    fields.forEach((field, i) => {
      c.writeUInt32LE(wideDirectory && i ? 0xffffffff : field, 16 + 4 * i);
      if (descriptor && zip64 && i) d.writeBigUInt64LE(BigInt(field), 8 * i);
      else if (descriptor) d.writeUInt32LE(field, 4 + 4 * i);
      if (zip64 && i) h.writeUInt32LE(0xffffffff, 14 + 4 * i);
      else if (!descriptor) h.writeUInt32LE(field, 14 + 4 * i);
    });
    locals.push(h, n, localExtra, packed, d);
    central.push(c, n, centralExtra);
    offset += h.length + n.length + localExtra.length + packed.length + d.length;
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22), trailer = Buffer.from(comment);
  const count = central.length / 3, wideEnd = Buffer.alloc(wideDirectory ? 76 : 0);
  if (wideDirectory) {
    wideEnd.writeUInt32LE(0x06064b50);
    wideEnd.writeBigUInt64LE(44n, 4);
    wideEnd.writeUInt16LE(45, 12);
    wideEnd.writeUInt16LE(45, 14);
    [count, count, directory.length, offset].forEach((value, i) => wideEnd.writeBigUInt64LE(BigInt(value), 24 + 8 * i));
    wideEnd.writeUInt32LE(0x07064b50, 56);
    wideEnd.writeBigUInt64LE(BigInt(offset + directory.length), 64);
    wideEnd.writeUInt32LE(1, 72);
  }
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(wideDirectory ? 0xffff : count, 8);
  end.writeUInt16LE(wideDirectory ? 0xffff : count, 10);
  end.writeUInt32LE(wideDirectory ? 0xffffffff : directory.length, 12);
  end.writeUInt32LE(wideDirectory ? 0xffffffff : offset, 16);
  end.writeUInt16LE(trailer.length, 20);
  return Buffer.concat([...locals, directory, wideEnd, end, trailer]);
}
