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
  if (!count || count > 10000 || start + size > limit) return;
  if (strict && (start + size !== limit || data.readUInt32LE(end + 4) || data.readUInt16LE(end + 8) !== fields[0])) return;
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
  if (data.length > maxWorkbookBytes) return;
  const zip = directory(data, true);
  if (!zip) return;
  const { entries, start } = zip;
  entries.sort((a, b) => a.local - b.local);
  const names = new Set();
  let expanded = 0, next = 0;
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
        data.readUInt16LE(at + 34) || expanded > maxExpandedBytes || size > (metadata.has(key) ? 4 * MiB : maxPartBytes)) return;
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
      if (text.includes('&')) decodeEntities(text);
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
      if (!suffix || suffix[1] || stack.pop()?.qname !== qname) return false;
    } else {
      if (!stack.length && root || stack.length >= 256) return false;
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

function workbookProof(part, links) {
  const seen = new Set(), ids = new Set(), names = new Set();
  let sheetLists = 0, worksheets = 0;
  return readPart(part, 'workbook', uri => main.has(uri), (e, attrs, parents) => {
    if (parents.length === 1 && e.name === 'sheets' && e.uri === parents[0].uri) sheetLists++;
    if (parents.length !== 2 || parents[1].name !== 'sheets' || parents[1].uri !== parents[0].uri ||
        e.name !== 'sheet' || e.uri !== parents[0].uri) return;
    const id = [...attrs].find(([name]) => name.endsWith(':id') && office.includes(e.namespace(name.slice(0, -3))))?.[1];
    const { type, name } = links.get(id) ?? {}, sheetId = attrs.get('sheetId'), sheetName = attrs.get('name')?.toLowerCase();
    if (!name || seen.has(name) || !/^[1-9]\d*$/.test(sheetId ?? '') || ids.has(sheetId) || !sheetName || names.has(sheetName)) return false;
    if (!sheetKinds.some(kind => relType(type, kind))) return false;
    seen.add(name); ids.add(sheetId); names.add(sheetName);
    if (relType(type, 'worksheet')) worksheets++;
  }) && sheetLists === 1 && worksheets > 0;
}

function sheetProof(part) {
  let sheetData = 0;
  return readPart(part, 'worksheet', uri => main.has(uri), (e, _, parents) => {
    if (parents.length === 1 && e.uri === parents[0].uri && e.name === 'sheetData') sheetData++;
  }) && sheetData === 1;
}

function linkedPartProof(part, name, type) {
  const rule = typedParts.get(type);
  if (rule?.[1] === 'worksheet') return sheetProof(part);
  if (rule) return readPart(part, rule[1], uri => rule[2].has(uri), () => {});
  if (/(?:[+/]xml)(?:$|;)/.test(type) || /\.(?:xml|vml)$/.test(name)) return visitXml(part, () => {});
  return true;
}

function packageProof(data, entries) {
  const parts = new Map(entries.map(entry => [partKey(entry.name), entry])), checked = new Set();
  const read = (name, limit = maxPartBytes) => {
    const entry = parts.get(name);
    if (!entry || entry.size > limit) return;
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

  // Set iteration visits newly linked parts once, including links from charts and drawings.
  for (const name of reachable) {
    const isBook = name === book, part = read(name, isBook ? 4 * MiB : undefined);
    if (!part) return false;
    const rels = relsPath(name), links = isBook ? new Map() : null;
    if ((isBook || parts.has(rels)) && !readLinks(rels, name, (id, type, target) => {
      links?.set(id, { type, name: target });
      return schedule(type, target);
    }, isBook ? 4 * MiB : undefined)) return false;
    if (!(isBook ? workbookProof(part, links) : linkedPartProof(part, name, typeOf(name)))) return false;
  }

  for (const [name] of parts) {
    if (checked.has(name)) continue;
    const part = read(name);
    if (!part || worksheetPath.test(name) && !sheetProof(part)) return false;
  }
  return true;
}

export function validWorkbook(data) {
  try {
    const entries = zipParts(data);
    return !!entries && packageProof(data, entries);
  } catch { return false; }
}

if (workerData?.catalogWorkbook && parentPort) {
  const { buffer, byteOffset, byteLength } = workerData.catalogWorkbook;
  parentPort.postMessage(validWorkbook(Buffer.from(buffer, byteOffset, byteLength)));
}
