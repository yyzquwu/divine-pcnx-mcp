import { posix } from 'node:path';
import { crc32, inflateRawSync } from 'node:zlib';
import { parentPort, workerData } from 'node:worker_threads';

const MiB = 1024 * 1024;
export const maxWorkbookBytes = 100 * MiB;
const maxPartBytes = 128 * MiB, maxExpandedBytes = 256 * MiB;
const contentTypes = '[Content_Types].xml', workbook = 'xl/workbook.xml';
const packageRels = '_rels/.rels', workbookRels = 'xl/_rels/workbook.xml.rels';
const partKey = name => name.toLowerCase();
const metadata = new Set([partKey(contentTypes), workbook, packageRels, workbookRels]);
const worksheetPath = /^xl\/worksheets\/[^/]+\.xml$/i;
const u32Max = 0xffffffff, u16Max = 0xffff;
class WorkbookLimit extends Error {}
function bounded64(data, at) {
  const value = Number(data.readBigUInt64LE(at));
  if (!Number.isSafeInteger(value)) throw new Error('ZIP64 value exceeds the package bounds');
  return value;
}

function zip64End(data, end, fields) {
  if (fields[1] + fields[2] === end) return { at: end, fields };
  const locator = end - 20;
  if (locator < 0 || data.readUInt32LE(locator) !== 0x07064b50) return;
  const at = bounded64(data, locator + 8);
  if (at + 56 > locator || data.readUInt32LE(at) !== 0x06064b50 || bounded64(data, at + 4) !== locator - at - 12 ||
      data.readUInt32LE(locator + 4) || data.readUInt32LE(locator + 16) !== 1 || data.readBigUInt64LE(at + 16) ||
      bounded64(data, at + 24) !== bounded64(data, at + 32)) return;
  const values = [32, 40, 48].map(offset => bounded64(data, at + offset));
  if (fields.every((field, i) => field === values[i] || field === (i ? u32Max : u16Max))) return { at, fields: values };
}

function directory(data, strict = false) {
  if (!Buffer.isBuffer(data) || data.length < 22 || data.readUInt32LE(0) !== 0x04034b50) return;
  let end = data.length - 22;
  for (; end >= Math.max(0, data.length - 22 - 65535); end--) {
    if (data.readUInt32LE(end) === 0x06054b50 && (!strict || end + 22 + data.readUInt16LE(end + 20) === data.length)) break;
  }
  if (end < Math.max(0, data.length - 22 - 65535)) return;
  const fields = [data.readUInt16LE(end + 10), data.readUInt32LE(end + 12), data.readUInt32LE(end + 16)];
  const record = strict ? zip64End(data, end, fields) : { at: end, fields };
  if (!record) return;
  const { at: limit, fields: [count, size, start] } = record;
  if (!count || start + size > limit || strict && count > size / 46) return;
  if (strict && (start + size !== limit || data.readUInt32LE(end + 4) || data.readUInt16LE(end + 8) !== fields[0])) return;
  if (count > 10000) {
    if (strict) throw new WorkbookLimit();
    return;
  }
  const entries = [];
  let at = start;
  for (let k = 0; k < count; k++) {
    if (at + 46 > limit || data.readUInt32LE(at) !== 0x02014b50) return;
    const n = data.readUInt16LE(at + 28), extra = data.readUInt16LE(at + 30), comment = data.readUInt16LE(at + 32);
    const next = at + 46 + n + extra + comment;
    if (next > limit) return;
    const sizes = [24, 20, 42].map(offset => data.readUInt32LE(at + offset));
    const resolved = strict ? zip64Fields(data, sizes, at + 46 + n, extra) : sizes;
    if (!resolved) return;
    const [size, packed, local] = resolved;
    if (local + 30 > start || data.readUInt32LE(local) !== 0x04034b50) return;
    const nameBytes = data.subarray(at + 46, at + 46 + n);
    entries.push({ name: nameBytes.toString('utf8'), nameBytes, local, at, size, packed, zip64Sizes: sizes[0] === u32Max || sizes[1] === u32Max });
    at = next;
  }
  if (!strict || at === limit) return { entries, start };
}

// ZIP64 placeholders are resolved in field order, subject to the ordinary package size bounds.
function zip64Fields(data, fields, at, length) {
  if (!fields.includes(u32Max)) return fields;
  const end = at + length;
  while (at + 4 <= end) {
    const tag = data.readUInt16LE(at), size = data.readUInt16LE(at + 2);
    at += 4;
    if (at + size > end) return;
    if (tag === 1) {
      if (fields.filter(value => value === u32Max).length * 8 !== size) return;
      return fields.map(value => {
        if (value !== u32Max) return value;
        const resolved = bounded64(data, at);
        at += 8;
        return resolved;
      });
    }
    at += size;
  }
}

// Billing backfill separately parses the report and verifies the bound identity.
export function ooxmlContainer(data) {
  const entries = directory(data)?.entries;
  if (!entries) return false;
  const names = new Set(entries.map(entry => entry.name));
  return names.has(contentTypes) && names.has(workbook) && [...names].some(name => worksheetPath.test(name));
}

function zipParts(data) {
  if (data.length > maxWorkbookBytes) throw new WorkbookLimit();
  const zip = directory(data, true);
  if (!zip) return;
  const { entries, start } = zip;
  entries.sort((a, b) => a.local - b.local);
  const names = new Set();
  let expanded = 0, next = 0, oversized = false;
  for (const [i, entry] of entries.entries()) {
    const { name, nameBytes, local, at, packed, size } = entry, key = partKey(name);
    if (local !== next || names.has(key) || /[\\\x00-\x1f\uFFFD]/.test(name) ||
        name.replace(/\/$/, '').split('/').some(segment => !segment || segment === '.' || segment === '..')) return;
    names.add(key);
    next = entries[i + 1]?.local ?? start;
    const flags = data.readUInt16LE(at + 8), method = data.readUInt16LE(at + 10);
    const crc = data.readUInt32LE(at + 16);
    expanded += size;
    if (flags & ~0x080e || ![0, 8].includes(method) || method === 0 && (packed !== size || flags & 6) ||
        data.readUInt16LE(at + 34)) return;
    oversized ||= expanded > maxExpandedBytes || size > (metadata.has(key) ? 4 * MiB : maxPartBytes);
    if (data.readUInt16LE(local + 6) !== flags || data.readUInt16LE(local + 8) !== method) return;
    const n = data.readUInt16LE(local + 26), extra = data.readUInt16LE(local + 28), offset = local + 30 + n + extra, end = offset + packed;
    if (end > next || n !== nameBytes.length || !data.subarray(local + 30, local + 30 + n).equals(nameBytes)) return;
    const localFields = [data.readUInt32LE(local + 22), data.readUInt32LE(local + 18)];
    const resolved = zip64Fields(data, localFields, local + 30 + n, extra);
    const expected = [size, packed, crc];
    const matches = (values, optional) => values.every((value, i) => value === expected[i] || optional && value === 0);
    if (!resolved || !matches([...resolved, data.readUInt32LE(local + 14)], flags & 8)) return;
    if (flags & 8) {
      const wide = entry.zip64Sizes || localFields.includes(u32Max), width = wide ? 8 : 4, length = 4 + width * 2;
      const at = next - length, read = offset => wide ? bounded64(data, offset) : data.readUInt32LE(offset);
      if (at !== end && (at !== end + 4 || data.readUInt32LE(end) !== 0x08074b50) ||
          !matches([read(at + 4 + width), read(at + 4), data.readUInt32LE(at)])) return;
    } else if (end !== next) return;
    Object.assign(entry, { offset, end, method, size, crc });
  }
  if (oversized) throw new WorkbookLimit();
  return entries;
}

function extract(data, { offset, end, method, size, crc }) {
  let part = data.subarray(offset, end);
  if (method === 8) {
    const { buffer, engine } = inflateRawSync(part, { maxOutputLength: Math.max(size, 1), info: true });
    if (engine.bytesWritten !== part.length) return;
    part = buffer;
  }
  if (part.length === size && crc32(part) === crc) return part;
}

const main = new Set(['http://schemas.openxmlformats.org/spreadsheetml/2006/main', 'http://purl.oclc.org/ooxml/spreadsheetml/main']);
const office = ['http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'http://purl.oclc.org/ooxml/officeDocument/relationships'];
const typesNs = 'http://schemas.openxmlformats.org/package/2006/content-types';
const relsNs = 'http://schemas.openxmlformats.org/package/2006/relationships';
const excelType = 'application/vnd.openxmlformats-officedocument.spreadsheetml';
const relsType = 'application/vnd.openxmlformats-package.relationships+xml';
const themeType = 'application/vnd.openxmlformats-officedocument.theme+xml';
const drawingNs = kind => new Set([`http://schemas.openxmlformats.org/drawingml/2006/${kind}`, `http://purl.oclc.org/ooxml/drawingml/${kind}`]);
const partTypes = new Map([
  ['officeDocument', [`${excelType}.sheet.main+xml`, 'workbook', main]],
  ...Object.entries({ worksheet: 'worksheet', chartsheet: 'chartsheet', dialogsheet: 'dialogsheet', styles: 'styleSheet',
    sharedStrings: 'sst', table: 'table', comments: 'comments', calcChain: 'calcChain', externalLink: 'externalLink',
    pivotTable: 'pivotTableDefinition', pivotCacheDefinition: 'pivotCacheDefinition', pivotCacheRecords: 'pivotCacheRecords',
    connections: 'connections' }).map(([kind, root]) => [kind, [`${excelType}.${kind.toLowerCase()}+xml`, root, main]]),
  ['theme', [themeType, 'theme', drawingNs('main')]],
  ['chart', ['application/vnd.openxmlformats-officedocument.drawingml.chart+xml', 'chartSpace', drawingNs('chart')]],
  ['drawing', ['application/vnd.openxmlformats-officedocument.drawing+xml', 'wsDr', drawingNs('spreadsheetDrawing')]],
]);
const typedParts = new Map([...partTypes.values()].map(rule => [rule[0], rule]));
const relType = (type, kind) => office.some(ns => type === `${ns}/${kind}`);
const relationshipRule = type => {
  const slash = type.lastIndexOf('/'), kind = type.slice(slash + 1);
  if (office.includes(type.slice(0, slash))) return partTypes.get(kind);
};
const esc = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const xmlChar = n => n === 9 || n === 10 || n === 13 || n >= 32 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) && n !== 0xfffe && n !== 0xffff;
const entity = /&(#x[\da-fA-F]+|#\d+|amp|lt|gt|quot|apos);|&/g;
function decodeEntities(value) {
  return value.replace(entity, (_, key) => {
    if (Object.hasOwn(esc, key)) return esc[key];
    const n = key?.startsWith('#x') ? Number.parseInt(key.slice(2), 16) : Number(key?.slice(1));
    if (!xmlChar(n)) throw new Error('Malformed XML entity');
    return String.fromCodePoint(n);
  });
}

// Walk the required XML parts without building a cell tree or resolving external entities.
function visitXml(part, visit) {
  const encoding = part[0] === 0xff && part[1] === 0xfe ? 'utf-16le'
    : part[0] === 0xfe && part[1] === 0xff ? 'utf-16be' : 'utf-8';
  const xml = new TextDecoder(encoding, { fatal: true }).decode(part);
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/.test(xml)) return false;
  const tag = /<(\/?)([\p{L}_][\p{L}\p{N}\p{M}_.:-]*)/uy;
  const attr = /[ \t\r\n]+([\p{L}_][\p{L}\p{N}\p{M}_.:-]*)[ \t\r\n]*=[ \t\r\n]*(?:"([^"<]*)"|'([^'<]*)')/uy;
  const close = /[ \t\r\n]*(\/?)>/y;
  const declaration = /^xml\s+version\s*=\s*(["'])1\.0\1(?:\s+encoding\s*=\s*(["'])([A-Za-z][\w.-]*)\2)?(?:\s+standalone\s*=\s*(["'])(?:yes|no)\4)?\s*$/;
  const stack = [];
  let at = 0, root = false;
  while (at < xml.length) {
    if (xml[at] !== '<') {
      const next = xml.indexOf('<', at), text = xml.slice(at, next < 0 ? xml.length : next);
      if (!stack.length && /[^ \t\r\n]/.test(text) || text.includes(']]>')) return false;
      const value = text.includes('&') ? decodeEntities(text) : text;
      if (stack.at(-1)?.text?.(value) === false) return false;
      at += text.length;
      continue;
    }
    const comment = xml.startsWith('<!--', at), pi = xml.startsWith('<?', at), cdata = xml.startsWith('<![CDATA[', at);
    if (comment || pi || cdata) {
      const from = at + (comment ? 4 : pi ? 2 : 9), end = xml.indexOf(comment ? '--' : pi ? '?>' : ']]>', from);
      if (end < 0 || comment && xml[end + 2] !== '>' || cdata && !stack.length) return false;
      if (pi) {
        const instruction = xml.slice(from, end);
        if (!/^[\p{L}_][\p{L}\p{N}\p{M}_.:-]*(?:[ \t\r\n]|$)/u.test(instruction)) return false;
        if (/^xml(?:[ \t\r\n]|$)/i.test(instruction)) {
          const decl = declaration.exec(instruction), declared = decl?.[3]?.toLowerCase();
          if (at !== 0 || !decl || declared && declared !== encoding && !(declared === 'utf-16' && encoding.startsWith('utf-16'))) return false;
        }
      }
      if (cdata && stack.at(-1).text?.(xml.slice(from, end)) === false) return false;
      at = end + (pi ? 2 : 3);
      continue;
    }
    tag.lastIndex = at;
    const token = tag.exec(xml);
    if (!token) return false;
    const [, ending, qname] = token;
    close.lastIndex = tag.lastIndex;
    if (ending) {
      const suffix = close.exec(xml);
      const element = stack.pop();
      if (!suffix || suffix[1] || element?.qname !== qname || element.end?.() === false) return false;
    } else {
      if (!stack.length && root) return false;
      if (stack.length >= 256) throw new WorkbookLimit();
      const attrs = new Map(), ns = new Map(), parent = stack.at(-1);
      attr.lastIndex = tag.lastIndex;
      for (let field; (field = attr.exec(xml)); ) {
        const [, name, double, single] = field;
        if (attrs.has(name)) return false;
        const value = decodeEntities(double ?? single);
        attrs.set(name, value);
        if (name === 'xmlns' || name.startsWith('xmlns:')) ns.set(name.slice(6), value);
        close.lastIndex = attr.lastIndex;
      }
      const suffix = close.exec(xml);
      if (!suffix) return false;
      const namespace = prefix => ns.get(prefix) ?? parent?.namespace(prefix) ?? (prefix === 'xml' ? 'http://www.w3.org/XML/1998/namespace' : undefined);
      const expandedNames = new Set();
      for (const name of [qname, ...attrs.keys()]) {
        const pieces = name.split(':'), prefix = pieces.length === 2 ? pieces[0] : '';
        if (pieces.length > 2 || !pieces.at(-1) || name === qname && prefix === 'xmlns' ||
            prefix && prefix !== 'xmlns' && !namespace(prefix)) return false;
        if (name !== qname && prefix && prefix !== 'xmlns') {
          const expanded = `${namespace(prefix)} ${pieces[1]}`;
          if (expandedNames.has(expanded)) return false;
          expandedNames.add(expanded);
        }
      }
      const split = qname.indexOf(':');
      const element = { qname, name: qname.slice(split + 1), uri: namespace(split < 0 ? '' : qname.slice(0, split)), namespace };
      root = true;
      if (visit(element, attrs, stack) === false) return false;
      if (!suffix[1]) stack.push(element);
      else if (element.end?.() === false) return false;
    }
    at = close.lastIndex;
  }
  return root && !stack.length;
}

function readPart(part, root, validNamespace, visit) {
  return visitXml(part, (element, attrs, parents) => parents.length
    ? visit(element, attrs, parents)
    : element.name === root && validNamespace(element.uri));
}

function declarations(part) {
  const defaults = new Map(), overrides = new Map();
  if (part && readPart(part, 'Types', uri => uri === typesNs, (e, attrs, parents) => {
    if (parents.length !== 1 || e.uri !== typesNs) return;
    const isDefault = e.name === 'Default';
    if (!isDefault && e.name !== 'Override') return;
    const name = attrs.get(isDefault ? 'Extension' : 'PartName');
    const type = attrs.get('ContentType')?.toLowerCase(), map = isDefault ? defaults : overrides;
    if (!name || !(isDefault ? /^[^./\\\s]+$/.test(name) : name.startsWith('/') && !name.startsWith('//')) ||
        !type || map.has(partKey(name))) return false;
    map.set(partKey(name), type);
  })) return name => overrides.get('/' + name) ?? defaults.get(posix.extname(name).slice(1) || (name.endsWith('/.rels') ? 'rels' : ''));
}

function relationships(part, source, visit) {
  const ids = new Set();
  return part && readPart(part, 'Relationships', uri => uri === relsNs, (e, attrs, parents) => {
    if (parents.length !== 1 || e.uri !== relsNs || e.name !== 'Relationship') return;
    const id = attrs.get('Id'), type = attrs.get('Type'), uri = attrs.get('Target'), mode = attrs.get('TargetMode');
    if (!id || ids.has(id) || !type || !uri || ![undefined, 'Internal', 'External'].includes(mode)) return false;
    ids.add(id);
    if (mode === 'External') return visit(id, type, null);
    const path = uri.split('#', 1)[0];
    if (/[\\:\x00-\x20?]/.test(path) || path.startsWith('//')) return false;
    const name = path.startsWith('/') ? posix.normalize(path).slice(1) : path ? posix.join(posix.dirname(source), path) : source;
    if (!name || name === '.' || name === '..' || name.startsWith('../') || name.endsWith('/')) return false;
    return visit(id, type, partKey(name));
  });
}

const relsPath = name => posix.join(posix.dirname(name), '_rels', posix.basename(name) + '.rels');
const sheetKinds = ['worksheet', 'chartsheet', 'dialogsheet'];

function workbookProof(part, links, worksheets, evidence) {
  const seen = new Set(), ids = new Set(), names = new Set();
  let sheetLists = 0, bookProperties = 0;
  return readPart(part, 'workbook', uri => main.has(uri), (e, attrs, parents) => {
    if (parents.length === 1 && e.uri === parents[0].uri) {
      if (e.name === 'sheets') sheetLists++;
      if (e.name === 'workbookPr') {
        const epoch = attrs.get('date1904')?.trim();
        if (++bookProperties > 1 || !xmlBoolean(epoch)) return false;
        if (evidence) evidence.date1904 = epoch === '1' || epoch === 'true';
      }
    }
    if (parents.length !== 2 || parents[1].name !== 'sheets' || parents[1].uri !== parents[0].uri ||
        e.name !== 'sheet' || e.uri !== parents[0].uri) return;
    const id = [...attrs].find(([name]) => name.endsWith(':id') && office.includes(e.namespace(name.slice(0, -3))))?.[1];
    const { type, name } = links.get(id) ?? {}, sheetId = attrs.get('sheetId'), sheetName = attrs.get('name')?.toLowerCase();
    if (!name || seen.has(name) || !/^[1-9]\d*$/.test(sheetId ?? '') || ids.has(sheetId) || !sheetName || names.has(sheetName)) return false;
    if (!sheetKinds.some(kind => relType(type, kind))) return false;
    seen.add(name); ids.add(sheetId); names.add(sheetName);
    if (relType(type, 'worksheet')) worksheets.set(name, []);
  }) && sheetLists === 1 && worksheets.size > 0;
}

const sheetType = uri => main.has(uri);
const unsigned = text => {
  const value = text.trim();
  return /^\+?\d+$/.test(value) && Number(value) <= u32Max ? Number(value) : -1;
};
function indexRef(refs, key, text) {
  if (text === undefined) return true;
  const i = unsigned(text);
  if (i < 0) return false;
  refs[key] = Math.max(refs[key] ?? -1, i);
  return true;
}

const styleItems = new Map(Object.entries({ fonts: 'font', fills: 'fill', borders: 'border', cellStyleXfs: 'xf',
  cellXfs: 'xf', cellStyles: 'cellStyle', dxfs: 'dxf', numFmts: 'numFmt' }));
const words = list => new Set(list.split(' '));
const styleEnums = {
  patternFill: ['patternType', words('none solid mediumGray darkGray lightGray darkHorizontal darkVertical darkDown darkUp darkGrid darkTrellis lightHorizontal lightVertical lightDown lightUp lightGrid lightTrellis gray125 gray0625')],
  gradientFill: ['type', words('linear path')],
  borderSide: ['style', words('none thin medium dashed dotted thick double hair mediumDashed dashDot mediumDashDot dashDotDot mediumDashDotDot slantDashDot')],
  scheme: ['val', words('none major minor')],
  vertAlign: ['val', words('baseline superscript subscript')],
  u: ['val', words('none single double singleAccounting doubleAccounting')],
};
const borderSides = words('left right start end top bottom diagonal vertical horizontal');
const horizontalAlignments = words('general left center right fill justify centerContinuous distributed');
const verticalAlignments = words('top center bottom justify distributed');
const styleColors = words('color fgColor bgColor');
const validEnum = (set, value) => value === undefined || set.has(value);
const booleans = words('0 1 true false');
const xmlBoolean = value => validEnum(booleans, value?.trim());
const decimal = value => /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value?.trim() ?? '') && Number.isFinite(Number(value));
const fraction = value => decimal(value) && Number(value) >= 0 && Number(value) <= 1;

function colorAttributes(attrs) {
  const rgb = attrs.get('rgb'), indexed = attrs.get('indexed'), theme = attrs.get('theme'), tint = attrs.get('tint');
  return (rgb === undefined || /^[\da-f]{8}$/i.test(rgb)) && (indexed === undefined || unsigned(indexed) >= 0) &&
    (theme === undefined || unsigned(theme) >= 0) && (tint === undefined || decimal(tint) && Math.abs(Number(tint)) <= 1) &&
    xmlBoolean(attrs.get('auto'));
}

const gradientGeometry = ['degree', 'left', 'right', 'top', 'bottom'];
const fillAttributes = { fill: new Set(), patternFill: words('patternType'), gradientFill: new Set(['type', ...gradientGeometry]),
  stop: words('position'), color: words('auto indexed rgb theme tint') };
const whitespaceOnly = value => !/[^ \t\r\n]/.test(value);

// Spreadsheet readers need a concrete pattern or gradient. Pattern attributes and colors are optional.
function fillVocabulary(e, attrs, parent) {
  if (e.uri !== parent.uri) return false;
  let allowed = fillAttributes[e.name];
  if (e.name === 'fill' && !parent.fillNode) {
    e.end = () => e.hasFill === true;
  } else if (parent.name === 'fill') {
    if (parent.hasFill || !['patternFill', 'gradientFill'].includes(e.name)) return false;
    parent.hasFill = true;
    const [attribute, choices] = styleEnums[e.name];
    if (!validEnum(choices, attrs.get(attribute)) || e.name === 'gradientFill' &&
        gradientGeometry.some(name => attrs.has(name) && !decimal(attrs.get(name)))) return false;
  } else if (parent.name === 'patternFill') {
    if (e.name !== 'fgColor' && e.name !== 'bgColor' || parent.lastColor === 'bgColor' || parent.lastColor === e.name) return false;
    parent.lastColor = e.name;
    allowed = fillAttributes.color;
  } else if (parent.name === 'gradientFill') {
    const position = attrs.get('position'), stops = parent.stops ??= new Set();
    if (e.name !== 'stop' || !fraction(position) || stops.has(Number(position))) return false;
    stops.add(Number(position));
    e.end = () => e.hasColor === true;
  } else if (parent.name === 'stop') {
    if (e.name !== 'color' || parent.hasColor) return false;
    parent.hasColor = true;
  } else return false;
  for (const name of attrs.keys()) {
    if (!allowed.has(name) && name !== 'xmlns' && !name.startsWith('xmlns:')) return false;
  }
  e.fillNode = true;
  e.text = whitespaceOnly;
  return allowed !== fillAttributes.color || colorAttributes(attrs);
}

function styleVocabulary(e, attrs, parents) {
  const parent = parents.at(-1), grandparent = parents.at(-2);
  let rule;
  if (parent.name === 'border' && borderSides.has(e.name)) {
    rule = styleEnums.borderSide;
  } else if (parent.name === 'font' && ['fonts', 'dxf'].includes(grandparent?.name)) {
    if (['scheme', 'vertAlign', 'u'].includes(e.name)) rule = styleEnums[e.name];
  } else if (e.name === 'alignment' && ['xf', 'dxf'].includes(parent.name)) {
    return validEnum(horizontalAlignments, attrs.get('horizontal')) && validEnum(verticalAlignments, attrs.get('vertical'));
  }
  if (styleColors.has(e.name) && (parent.name === 'font' || borderSides.has(parent.name)) && !colorAttributes(attrs)) return false;
  return !rule || validEnum(rule[1], attrs.get(rule[0]));
}

// The full day must be represented by the format. A time, duration, or partial date is insufficient.
function calendarFormat(code) {
  const first = code.replace(/"[^"]*"|[\\_*]./g, '').split(';', 1)[0];
  if (/\[\s*[<>=]/.test(first)) return false;
  const fields = first.toLowerCase().replace(/\[[^\]]*\]|am\/pm|a\/p/g, '').match(/([ymdhs])\1*/g) ?? [];
  return fields.some(field => field === 'yy' || field === 'yyyy') && fields.some(field => field === 'd' || field === 'dd') &&
    fields.some((field, index) => field.startsWith('m') && !fields[index - 1]?.startsWith('h') && !fields[index + 1]?.startsWith('s'));
}
const builtInCalendarFormats = new Set([14, 15, 22]);
function stylesProof(part, counts, refs, evidence) {
  const formats = new Set(), custom = new Set();
  return readPart(part, 'styleSheet', sheetType, (e, attrs, parents) => {
    const parent = parents.at(-1);
    if (parent.fillNode && !fillVocabulary(e, attrs, parent)) return false;
    if (e.uri !== parents[0].uri) return;
    if (parents.length === 1 && styleItems.has(e.name)) {
      if (Object.hasOwn(counts, e.name)) return false;
      counts[e.name] = 0;
    }
    const table = parents[1]?.name;
    if (e.name === 'fill' && parent.uri === e.uri && (parents.length === 2 && table === 'fills' ||
        parents.length === 3 && table === 'dxfs' && parents[1].uri === e.uri && parent.name === 'dxf') &&
        !fillVocabulary(e, attrs, parent)) return false;
    if (styleItems.has(table) && parents.every(p => p.uri === e.uri && p.name !== 'extLst') &&
        styleVocabulary(e, attrs, parents) === false) return false;
    if (parents.length !== 2 || parents[1].uri !== e.uri || styleItems.get(table) !== e.name) return;
    counts[table]++;
    if (table === 'cellStyles') return indexRef(refs, 'cellStyleXfs', attrs.get('xfId'));
    if (table === 'numFmts') {
      const id = unsigned(attrs.get('numFmtId') ?? '');
      const code = attrs.get('formatCode');
      if (id < 0 || formats.has(id) || code === undefined) return false;
      formats.add(id);
      if (evidence && calendarFormat(code)) evidence.calendarFormats.add(id);
      if (formats.size > 100000) throw new WorkbookLimit();
      return;
    }
    if (e.name !== 'xf') return;
    const format = attrs.get('numFmtId'), id = unsigned(format ?? '0'), apply = attrs.get('applyNumberFormat')?.trim();
    if (id < 0 || !xmlBoolean(apply)) return false;
    if (evidence) {
      const direct = evidence.calendarFormats.has(id) || !formats.has(id) && builtInCalendarFormats.has(id);
      if (table === 'cellStyleXfs' && direct) evidence.baseCalendarStyles.add(counts.cellStyleXfs - 1);
      if (table === 'cellXfs') {
        const base = evidence.baseCalendarStyles.has(unsigned(attrs.get('xfId') ?? '0'));
        if (format === undefined || apply === '0' || apply === 'false' ? base : direct) evidence.calendarStyles.add(counts.cellXfs - 1);
      }
    }
    if (id >= 164) custom.add(id);
    if (formats.size + custom.size > 100000) throw new WorkbookLimit();
    return indexRef(refs, 'fonts', attrs.get('fontId')) && indexRef(refs, 'fills', attrs.get('fillId')) &&
      indexRef(refs, 'borders', attrs.get('borderId')) && indexRef(refs, 'cellStyleXfs', attrs.get('xfId'));
  }) && [...custom].every(id => formats.has(id));
}

const maxEvidenceCells = 8192, maxCellChars = 32767;
const maxSheetColumn = 16384, maxSheetRow = 1048576;
export const workbookFormulaValue = '\0formula', workbookFormulaScope = '\0formula-scope';
const literalText = value => value.replace(/\r\n?/g, '\n').replace(/_x([\da-f]{4})_/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
function cellText(target, value) {
  if (target.text.length + value.length > maxCellChars) throw new WorkbookLimit();
  target.text += value;
}

function richRun(e, target) {
  const run = { text: '' };
  e.text = value => cellText(run, value);
  e.end = () => cellText(target, literalText(run.text));
}

function richText(e, parents, depth, container) {
  if (e.name !== 't' || parents[depth]?.name !== container || parents[depth].uri !== e.uri) return false;
  return parents.length === depth + 1 || parents.length === depth + 2 && parents[depth + 1].name === 'r' && parents[depth + 1].uri === e.uri;
}

const cellCoordinate = /^([a-z]{1,3})(\d{1,7})$/i;
function columnNumber(letters) {
  let column = 0;
  for (const char of letters.toUpperCase()) column = column * 26 + char.charCodeAt(0) - 64;
  return column;
}

function mergeRectangle(ref) {
  const [first, last, extra] = (ref ?? '').split(':');
  const start = cellCoordinate.exec(first), end = cellCoordinate.exec(last ?? '');
  if (!start || !end || extra !== undefined) return;
  const left = columnNumber(start[1]), right = columnNumber(end[1]), top = Number(start[2]), bottom = Number(end[2]);
  if (left > right || right > maxSheetColumn || top < 1 || top > bottom || bottom > maxSheetRow) return;
  return { left, right, top, bottom };
}

function applyCensusMerges(merges, runs, evidence) {
  for (const { column, first, last, value, targets } of runs) {
    const covering = merges.filter(box => box.left <= column && column <= box.right && box.top <= last && first <= box.bottom);
    const [merge] = covering;
    if (covering.length !== 1 || merge.left !== column || merge.right !== column || merge.top !== first || merge.bottom !== last) continue;
    for (const target of targets) {
      target[column - 1] = value;
      if (typeof value === 'number') evidence.needed.add(value);
      else evidence.addChars(value.length);
    }
  }
}

const isoDateCell = /^(\d{4}-\d{2}-\d{2})(?:T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:0\d|1[0-4]):[0-5]\d)?)?$/;
const dayMs = 86400000;
function formatCalendarDate(date) {
  const year = date.getUTCFullYear();
  return year >= 1 && year <= 9999
    ? `${date.getUTCMonth() + 1}/${date.getUTCDate()}/${String(year).padStart(4, '0')}` : undefined;
}

function serialDecimal(value) {
  const [mantissa, exponent = '0'] = value.trim().replace(/^[+-]/, '').toLowerCase().split('e');
  const [integer, fraction = ''] = mantissa.split('.');
  const digits = (integer + fraction).replace(/^0+/, '');
  const significant = digits.replace(/0+$/, '');
  return { significant, scale: Number(exponent) - fraction.length + digits.length - significant.length };
}

function wholeSerial(value) {
  if (/^[+-]?\d+$/.test(value)) return true;
  const { significant, scale } = serialDecimal(value);
  return !significant || scale >= 0;
}

function excelRoundedEnd(value, serial, wholeSecond) {
  const rounded = wholeSecond.toPrecision(15);
  if (serial !== Number(rounded)) return false;
  const observed = serialDecimal(value), expected = serialDecimal(rounded);
  return observed.significant === expected.significant && observed.scale === expected.scale;
}

function dateCell(value, type, style, evidence) {
  if (type === 'd') {
    const iso = isoDateCell.exec(value)?.[1];
    const date = new Date(iso + 'T00:00:00Z');
    if (iso && Number.isFinite(+date) && date.toISOString().startsWith(iso)) {
      const day = formatCalendarDate(date), time = value.slice(iso.length);
      return day && day + (/^T00:00:00(?:\.0+)?$/.test(time) ? '' : time);
    }
    return;
  } else if ((type === undefined || type === 'n') && evidence.calendarStyles.has(style) && decimal(value)) {
    const serial = Number(value), day = Math.floor(serial), daySeconds = dayMs / 1000;
    if (day >= (evidence.date1904 ? 0 : 1) && day <= 2958465 && (evidence.date1904 || day !== 60)) {
      const epoch = evidence.date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, day < 60 ? 31 : 30);
      const date = formatCalendarDate(new Date(epoch + day * dayMs));
      if (!date) return value;
      if (serial === day) return wholeSerial(value) ? date : date + 'T?';
      const seconds = Math.round((serial - day) * daySeconds);
      // Excel may serialize day-end at 15 significant digits. Match that exact
      // decimal encoding or the normal binary serial for the whole second.
      const wholeSecond = day + seconds / daySeconds;
      if (seconds < 1 || seconds >= daySeconds || serial !== wholeSecond &&
        !(seconds === daySeconds - 1 && excelRoundedEnd(value, serial, wholeSecond))) return date + 'T?';
      return date + ' ' + new Date(seconds * 1000).toISOString().slice(11, 19);
    }
  }
  return value;
}

function retainRow(row, rows, evidence) {
  if (row.chars > MiB || (evidence.cells += row.width) > maxEvidenceCells) throw new WorkbookLimit();
  const values = Array(row.width).fill('');
  for (const [column, value] of row.cells) {
    if (values[column - 1] !== '') return false;
    values[column - 1] = value;
    if (typeof value === 'number') evidence.needed.add(value);
    else evidence.addChars(value.length);
  }
  rows.push(values);
}

function sheetProof(part, refs, rows, evidence) {
  let sheetData = 0, rowNumber = 0, nextContextRow = 0, dateContext = 0, previousRow, lastRetained = 0;
  let censusKeyColumn, censusIdColumn, censusProgramColumn, lastProgram, identity, programRun, boundIdColumn, unbound;
  let sawCensusMerges = false;
  const merges = [], mergedRuns = [];
  const keep = (row, number) => {
    if ((evidence.neighbors || evidence.dateFields) && lastRetained && number > lastRetained + 1) rows.push([]);
    lastRetained = number;
    return retainRow(row, rows, evidence);
  };
  const valid = readPart(part, 'worksheet', sheetType, (e, attrs, parents) => {
    if (e.uri !== parents[0].uri) return;
    if (parents.length === 1 && e.name === 'sheetData') sheetData++;
    if (parents.length === 1 && e.name === 'mergeCells' && evidence?.census) {
      if (sawCensusMerges || sheetData !== 1) return false;
      sawCensusMerges = true;
    }
    if (!refs || parents[1]?.uri !== e.uri) return;
    const section = parents[1].name;
    if (parents.length === 2 && section === 'cols' && e.name === 'col') return indexRef(refs, 'cellXfs', attrs.get('style'));
    if (parents.length === 2 && section === 'conditionalFormatting' && e.name === 'cfRule') return indexRef(refs, 'dxfs', attrs.get('dxfId'));
    if (parents.length === 2 && section === 'mergeCells' && e.name === 'mergeCell' && mergedRuns.length) {
      if (merges.length >= maxEvidenceCells) throw new WorkbookLimit();
      const box = mergeRectangle(attrs.get('ref'));
      if (!box) return false;
      merges.push(box);
    }
    if (section !== 'sheetData') return;
    if (parents.length === 2 && e.name === 'row') {
      if (!indexRef(refs, 'cellXfs', attrs.get('s'))) return false;
      if (!evidence) return;
      const explicit = attrs.get('r');
      const previous = rowNumber;
      rowNumber = explicit === undefined ? rowNumber + 1 : unsigned(explicit);
      if (rowNumber <= previous || rowNumber > maxSheetRow) return false;
      e.row = { column: 0, width: 0, chars: 0, inferRow: explicit === undefined, cells: [], match: !evidence.marker };
      e.end = () => {
        const row = e.row, context = nextContextRow === rowNumber;
        const followsDate = dateContext > 0 && (dateContext === rowNumber || evidence.metadataDate && dateContext < rowNumber) &&
          (row.dateFollow || row.formula);
        const tableBoundary = evidence.columnCaption && row.fields === row.captions && (row.fields > 1 || row.title);
        const firstRecord = row.identifier && !previousRow?.row.identifier;
        const summary = evidence.census && row.fields === 2 && row.censusProgramColumn && row.censusCountColumn;
        if (tableBoundary) {
          unbound = !row.headerIdColumn;
          identity = undefined;
          programRun = undefined;
          // Keep projecting under the last known columns until a real header.
          // The catalog scanner decides whether each intervening row ends it.
          if (row.headerIdColumn || summary) boundIdColumn = row.headerIdColumn;
        }
        if (tableBoundary && evidence.census && (row.headerIdColumn || summary)) {
          censusIdColumn = boundIdColumn;
          censusKeyColumn = censusIdColumn ?? (row.fields === 2 && row.censusProgramColumn ? row.censusCountColumn : undefined);
          censusProgramColumn = row.censusProgramColumn;
          lastProgram = undefined;
        }
        // Missing IDs must be visible to the catalog scanner. Only a vertical
        // merge spanning this contiguous run in the same bound column may
        // supply the numeric ID from the run's first physical row.
        const id = censusIdColumn && row.cells.find(([column]) => column === censusIdColumn)?.[1];
        const programCell = censusProgramColumn && row.cells.find(([column]) => column === censusProgramColumn)?.[1];
        const adjacent = identity?.last === rowNumber - 1;
        const missingIdentity = censusIdColumn && !row.censusRecord && !tableBoundary &&
          (row.fields >= 2 || programCell !== undefined && (adjacent || censusProgramColumn > 1));
        const detailEvidence = (unbound || boundIdColumn && !row.boundRecord) && row.fields >= 2 && row.dateFollow;
        const mergeTarget = missingIdentity && id === undefined && programCell !== undefined && adjacent;
        if (mergeTarget) {
          if (!identity.targets.length) mergedRuns.push(identity);
          identity.last = rowNumber;
          row.width = Math.max(row.width, censusIdColumn);
        } else {
          identity = censusIdColumn && row.censusRecord && id !== undefined && programCell !== undefined
            ? { column: censusIdColumn, first: rowNumber, last: rowNumber, value: id, targets: [] } : undefined;
        }
        // A blank Program is provable only with an exact vertical merge
        // anchored in this schema and independently identified detail rows.
        const programTarget = row.censusRecord && id !== undefined && programCell === undefined &&
          programRun?.last === rowNumber - 1;
        if (programTarget) {
          if (!programRun.targets.length) mergedRuns.push(programRun);
          programRun.last = rowNumber;
          row.width = Math.max(row.width, censusProgramColumn);
        } else {
          programRun = row.censusRecord && id !== undefined && programCell !== undefined
            ? { column: censusProgramColumn, first: rowNumber, last: rowNumber, value: programCell, targets: [] } : undefined;
        }
        // Preserve each change in the bound Program column without retaining
        // the full detail grid. A missing or formula value also changes scope.
        const program = row.censusRecord ? programCell ?? '' : undefined;
        const changedProgram = row.censusRecord && program !== lastProgram;
        if (row.censusRecord) lastProgram = program;
        const bareGroup = changedProgram && previousRow?.row.fields === 1 && !previousRow.row.identifier &&
          previousRow.row.cells[0]?.[0] === 1;
        // An empty boundary keeps a later retained row from becoming an unrelated label's value.
        if (!evidence.neighbors && !evidence.dateFields && nextContextRow && rowNumber > nextContextRow) rows.push([]);
        const layoutNeighbor = row.fields === 2 && (tableBoundary || row.match) && previousRow?.row.boundRecord;
        if ((row.neighbors || bareGroup || layoutNeighbor) && previousRow?.number === rowNumber - 1 && previousRow.number > lastRetained &&
          keep(previousRow.row, previousRow.number) === false) return false;
        nextContextRow = row.continuation ? rowNumber + 1 : 0;
        if (row.fields || row.formula || !evidence.metadataDate)
          dateContext = row.dateField || followsDate ? rowNumber + 1 : 0;
        if (evidence.neighbors || evidence.recordId) previousRow = { row, number: rowNumber };
        if (context || followsDate || tableBoundary || firstRecord || changedProgram || missingIdentity ||
          programTarget || detailEvidence || !row.boundRecord && (row.metadataDate || row.dateField ||
            evidence.metadataDate && row.dateFollow) || row.match && row.width) {
          if (keep(row, rowNumber) === false) return false;
          if (mergeTarget) identity.targets.push(rows.at(-1));
          if (programTarget) programRun.targets.push(rows.at(-1));
        }
      };
      return;
    }
    const row = parents[2];
    if (row?.name !== 'row' || row.uri !== e.uri) return;
    if (parents.length === 3 && e.name === 'c') {
      const style = attrs.get('s');
      if (!indexRef(refs, 'cellXfs', style)) return false;
      const type = attrs.get('t'), shared = type === 's';
      let column;
      if (evidence) {
        const coordinate = attrs.get('r'), ref = cellCoordinate.exec(coordinate ?? '');
        if (coordinate !== undefined && !ref) return false;
        if (ref) {
          const referencedRow = Number(ref[2]);
          if (row.row.inferRow && !row.row.column && referencedRow >= rowNumber && referencedRow <= maxSheetRow) rowNumber = referencedRow;
          if (referencedRow !== rowNumber) return false;
          column = columnNumber(ref[1]);
        } else column = row.row.column + 1;
        if (column > maxSheetColumn) return false;
        row.row.column = column;
      }
      if (!shared && !evidence) return;
      const cell = e.cell = { type, text: '' };
      e.end = () => {
        let value = cell.text;
        if (shared && cell.hasValue) {
          if (!indexRef(refs, 'sharedStrings', value)) return false;
          value = unsigned(value);
        } else if (!shared && type !== 'inlineStr') value = literalText(value);
        if (evidence?.marker && cell.formula) {
          // A cached value or literal in the expression locates a potential scope field.
          // Keep a marker in its column without using the formula or its cache as evidence.
          const cachedScope = value !== '' && (shared ? evidence.sharedFlags(value) & 1 : evidence.marker.test(value));
          const literalScope = [...cell.formula.text.matchAll(/"((?:[^"]|"")*)"/g)]
            .some(([, text]) => evidence.marker.test(text.replaceAll('""', '"')));
          value = cachedScope || literalScope ? workbookFormulaScope : workbookFormulaValue;
          if (cachedScope || literalScope) row.row.match = true;
          row.row.formula = true;
        }
        if (evidence && (!cell.formula || evidence.marker) && value !== '') {
          const r = row.row;
          if (cell.formula) r.chars += value.length;
          else if (!shared) {
            value = dateCell(value, type, style === undefined ? 0 : unsigned(style), evidence);
            if (value === undefined) return false;
            r.chars += value.length;
          }
          r.fields = (r.fields ?? 0) + 1;
          if (!cell.formula && evidence.marker && (evidence.columnCaption || !r.match || evidence.continuation && !r.continuation ||
            evidence.neighbors && !r.neighbors || evidence.dateFields && (!r.dateField || !r.dateFollow))) {
            const flags = shared ? evidence.sharedFlags(value) : evidence.textFlags(value);
            r.match ||= !!(flags & 1);
            r.continuation ||= !!(flags & 2);
            r.neighbors ||= !!(flags & 4);
            r.dateField ||= !!(flags & 8);
            r.dateFollow ||= !!(flags & 16);
            r.identifier ||= !!(flags & 32);
            if (flags & 64) r.captions = (r.captions ?? 0) + 1;
            r.title ||= !!(flags & 128);
            if (flags & 256) r.headerIdColumn = column;
            if (flags & 512) r.censusProgramColumn = column;
            if (flags & 1024) r.censusCountColumn = column;
            r.metadataDate ||= !!(flags & 2048);
            r.censusRecord ||= column === censusKeyColumn && !!(flags & 32);
            r.boundRecord ||= column === boundIdColumn && !!(flags & 32);
          }
          r.width = Math.max(r.width, column);
          // A wide detail row may be scanned without being retained. A matching row must fit the evidence bounds.
          if (r.width > maxEvidenceCells || r.chars > MiB || r.cells.length >= maxEvidenceCells) {
            if (r.match) throw new WorkbookLimit();
          } else r.cells.push([column, value]);
        }
      };
      return;
    }
    const cell = parents[3]?.cell;
    if (!cell) return;
    if (parents.length === 4 && e.name === 'f') {
      if (cell.formula) return false;
      cell.formula = { text: '' };
      if (evidence?.marker) e.text = value => cellText(cell.formula, value);
    }
    if (parents.length === 4 && e.name === 'v' && cell.type !== 'inlineStr') {
      if (cell.hasValue) return false;
      cell.hasValue = true;
      e.text = value => cellText(cell, value);
    } else if (cell.type === 'inlineStr' && richText(e, parents, 4, 'is')) richRun(e, cell);
  });
  if (valid && sheetData === 1) {
    applyCensusMerges(merges, mergedRuns, evidence);
    return true;
  }
  return false;
}

function sharedStringsProof(part, counts, select, onString) {
  counts.sharedStrings = 0;
  return readPart(part, 'sst', sheetType, (e, _, parents) => {
    if (e.uri !== parents[0].uri) return;
    if (parents.length === 1 && e.name === 'si') {
      const index = counts.sharedStrings++;
      if (select?.(index)) {
        const string = e.string = { text: '' };
        e.end = () => onString(index, string.text);
      }
    } else if (parents[1]?.string && richText(e, parents, 1, 'si')) {
      richRun(e, parents[1].string);
    }
  });
}

function linkedPartProof(part, name, type) {
  const rule = typedParts.get(type);
  if (rule?.[1] === 'worksheet') return sheetProof(part);
  if (rule) return readPart(part, rule[1], uri => rule[2].has(uri), () => {});
  if (/(?:[+/]xml)(?:$|;)/.test(type) || /\.(?:xml|vml)$/.test(name)) return visitXml(part, () => {});
  return true;
}

function makeEvidence(collectRows) {
  if (!collectRows) return;
  const stateless = pattern => pattern && new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ''));
  const marker = stateless(collectRows instanceof RegExp ? collectRows : collectRows.marker);
  const continuation = stateless(collectRows.continuation);
  const neighbors = stateless(collectRows.neighbors);
  const dateFields = stateless(collectRows.dateFields), dateFollow = stateless(collectRows.dateFollow);
  const metadataDate = stateless(collectRows.metadataDate);
  const recordId = stateless(collectRows.recordId), columnCaption = stateless(collectRows.columnCaption);
  const headerId = stateless(collectRows.headerId), census = collectRows.census === true;
  const textFlags = value => (neighbors?.test(value) ? 7 : continuation?.test(value) ? 3 : +marker.test(value)) |
    (dateFields?.test(value) ? 8 : 0) | (dateFollow?.test(value) ? 16 : 0) | (recordId?.test(value.trim()) ? 32 : 0) |
    (columnCaption?.test(value) ? /\b(?:report|table)\s*$/i.test(value) ? 192 : 64 : 0) |
    (headerId?.test(value) ? 256 : 0) | (census && /^\s*program\s*$/i.test(value) ? 512 : 0) |
    (census && /^\s*clients\s*$/i.test(value) ? 1024 : 0) | (metadataDate?.test(value) ? 2048 : 0);
  return { marker, continuation, neighbors, dateFields, metadataDate, recordId, columnCaption, headerId, census, textFlags, needed: new Set(), strings: new Map(), calendarFormats: new Set(),
    baseCalendarStyles: new Set(), calendarStyles: new Set(), cells: 0, chars: 0, sharedFlags: () => 0,
    addChars(n) { if ((this.chars += n) > MiB) throw new WorkbookLimit(); } };
}

function packageProof(data, entries, collectRows) {
  const parts = new Map(entries.map(entry => [partKey(entry.name), entry])), checked = new Set();
  const read = (name, limit = maxPartBytes) => {
    const entry = parts.get(name);
    if (!entry) return;
    if (entry.size > limit) throw new WorkbookLimit();
    checked.add(name);
    return extract(data, entry);
  };
  const typeOf = declarations(read(partKey(contentTypes)));
  if (!typeOf) return false;
  const reachable = new Set();
  const schedule = (type, name) => {
    const known = relationshipRule(type);
    if (!name) return !known;
    const contentType = typeOf(name);
    if (!parts.has(name) || !contentType || contentType === relsType || known && known[0] !== contentType) return false;
    reachable.add(name);
  };
  const readLinks = (name, source, visit, limit) => typeOf(name) === relsType && relationships(read(name, limit), source, visit);
  let book;
  if (!readLinks(packageRels, '', (_, type, name) => {
    if (relType(type, 'officeDocument')) {
      if (book || !name) return false;
      book = name;
    }
    return schedule(type, name);
  }) || !book) return false;

  const worksheets = new Map(), links = new Map(), counts = {}, refs = {};
  let styles, sharedStrings;
  if (!readLinks(relsPath(book), book, (id, type, name) => {
    if (relType(type, 'styles')) {
      if (styles) return false;
      styles = name;
    }
    if (relType(type, 'sharedStrings')) {
      if (sharedStrings) return false;
      sharedStrings = name;
    }
    links.set(id, { type, name });
    return schedule(type, name);
  }, 4 * MiB)) return false;
  const evidence = makeEvidence(collectRows), bookPart = read(book, 4 * MiB);
  if (!bookPart || !workbookProof(bookPart, links, worksheets, evidence)) return false;

  if (styles) {
    const part = read(styles);
    if (!part || !stylesProof(part, counts, refs, evidence)) return false;
  }
  if (sharedStrings) {
    const part = read(sharedStrings);
    if (!part) return false;
    if (evidence?.marker) {
      // Use a bounded bitset for marker kinds. Keep string text only for cells in retained rows.
      const bits = evidence.dateFields ? 8 : evidence.neighbors ? 4 : evidence.continuation ? 2 : 1, perByte = 8 / bits, mask = (1 << bits) - 1;
      const markers = Buffer.alloc(Math.ceil(part.length / (5 * perByte)));
      const columnMarkers = (evidence.headerId || evidence.metadataDate) && Buffer.alloc(Math.ceil(part.length / 10));
      evidence.sharedFlags = index => (markers[Math.floor(index / perByte)] >> (index % perByte * bits) & mask) |
        ((columnMarkers?.[Math.floor(index / 2)] >> (index % 2 * 4) & 15) << 8);
      if (!sharedStringsProof(part, counts, () => true, (index, value) => {
        const flags = evidence.textFlags(value);
        if (flags) markers[Math.floor(index / perByte)] |= (flags & mask) << (index % perByte * bits);
        if (flags >> 8) columnMarkers[Math.floor(index / 2)] |= (flags >> 8) << (index % 2 * 4);
      })) return false;
    } else if (!sharedStringsProof(part, counts)) return false;
  }

  // Set iteration visits newly linked parts once, including links from charts and drawings.
  for (const name of reachable) {
    if (name === book) continue;
    const rels = relsPath(name);
    if (parts.has(rels) && !readLinks(rels, name, (_, type, target) => schedule(type, target))) return false;
    if (name === sharedStrings || name === styles) continue;
    const part = read(name), rows = worksheets.get(name);
    if (!part || !(rows ? sheetProof(part, refs, rows, evidence) : linkedPartProof(part, name, typeOf(name)))) return false;
  }
  if (sharedStrings && evidence?.needed.size) {
    const part = read(sharedStrings);
    if (!part || !sharedStringsProof(part, counts, index => evidence.needed.has(index), (index, value) => {
      evidence.addChars(value.length);
      evidence.strings.set(index, value);
    })) return false;
  }
  for (const [kind, index] of Object.entries(refs)) {
    const implicit = kind === 'sharedStrings' || kind === 'dxfs' ? 0 : 1;
    if (index >= (counts[kind] ?? implicit)) return false;
  }

  for (const [name] of parts) {
    if (checked.has(name)) continue;
    const part = read(name);
    if (!part || worksheetPath.test(name) && !sheetProof(part)) return false;
  }
  if (!evidence) return { valid: true };
  let chars = 0;
  const rows = [...worksheets.values()].map(sheet => sheet.map(row => row.map(cell => {
    const value = typeof cell === 'number' ? evidence.strings.get(cell) : cell;
    if ((chars += value.length) > MiB) throw new WorkbookLimit();
    return value;
  })).filter(row => evidence.continuation || row.some(value => value !== '')));
  return { valid: true, rows };
}

export function inspectWorkbook(data, collectRows = false) {
  try {
    const entries = zipParts(data);
    return entries && packageProof(data, entries, collectRows) || { valid: false };
  } catch (error) {
    return error instanceof WorkbookLimit ? { valid: false, resourceLimited: true } : { valid: false };
  }
}

export function validWorkbook(data) {
  return inspectWorkbook(data).valid;
}

if (workerData?.catalogWorkbook && parentPort) {
  const { buffer, byteOffset, byteLength } = workerData.catalogWorkbook;
  parentPort.postMessage(inspectWorkbook(Buffer.from(buffer, byteOffset, byteLength), workerData.catalogWorkbookRows));
}
