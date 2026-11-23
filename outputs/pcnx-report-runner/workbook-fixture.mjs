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

export function zipWorkbook(parts = workbookParts, { compressed = false, descriptor = false, comment = '' } = {}) {
  const locals = [], central = [];
  let offset = 0;
  for (const [name, value] of Object.entries(parts)) {
    const n = Buffer.from(name), data = Buffer.from(value), packed = compressed ? deflateRawSync(data) : data;
    const h = Buffer.alloc(30), c = Buffer.alloc(46), d = Buffer.alloc(descriptor ? 16 : 0);
    const fields = [crc32(data), packed.length, data.length];
    h.writeUInt32LE(0x04034b50);
    h.writeUInt16LE(20, 4);
    h.writeUInt16LE(descriptor ? 8 : 0, 6);
    h.writeUInt16LE(compressed ? 8 : 0, 8);
    h.writeUInt16LE(n.length, 26);
    c.writeUInt32LE(0x02014b50);
    h.copy(c, 6, 4, 26);
    c.writeUInt16LE(n.length, 28);
    c.writeUInt32LE(offset, 42);
    if (descriptor) d.writeUInt32LE(0x08074b50);
    fields.forEach((field, i) => {
      c.writeUInt32LE(field, 16 + 4 * i);
      if (descriptor) d.writeUInt32LE(field, 4 + 4 * i);
      else h.writeUInt32LE(field, 14 + 4 * i);
    });
    locals.push(h, n, packed, d);
    central.push(c, n);
    offset += h.length + n.length + packed.length + d.length;
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22), trailer = Buffer.from(comment);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(central.length / 2, 8);
  end.writeUInt16LE(central.length / 2, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(trailer.length, 20);
  return Buffer.concat([...locals, directory, end, trailer]);
}
