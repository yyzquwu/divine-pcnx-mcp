import { posix } from 'node:path';
import { crc32, inflateRawSync } from 'node:zlib';
import { parentPort, workerData } from 'node:worker_threads';

const MiB = 1024 * 1024;
export const maxWorkbookBytes = 100 * MiB;
const maxPartBytes = 128 * MiB, maxExpandedBytes = 256 * MiB;
const contentTypes = '[Content_Types].xml', workbook = 'xl/workbook.xml';
const packageRels = '_rels/.rels', workbookRels = 'xl/_rels/workbook.xml.rels';
const metadata = new Set([contentTypes, workbook, packageRels, workbookRels]);
const worksheetPath = /^xl\/worksheets\/[^/]+\.xml$/i;

function directory(data, strict = false) {
  if (!Buffer.isBuffer(data) || data.length < 22 || data.readUInt32LE(0) !== 0x04034b50) return;
  let end = data.length - 22;
  for (; end >= Math.max(0, data.length - 22 - 65535); end--) {
    if (data.readUInt32LE(end) === 0x06054b50 && (!strict || end + 22 + data.readUInt16LE(end + 20) === data.length)) break;
  }
  if (end < Math.max(0, data.length - 22 - 65535)) return;
  const count = data.readUInt16LE(end + 10), size = data.readUInt32LE(end + 12), start = data.readUInt32LE(end + 16);
  if (!count || count > 10000 || start + size > end) return;
  if (strict && (start + size !== end || data.readUInt32LE(end + 4) || data.readUInt16LE(end + 8) !== count)) return;
  const entries = [];
  let at = start;
  for (let k = 0; k < count; k++) {
    if (at + 46 > end || data.readUInt32LE(at) !== 0x02014b50) return;
    const n = data.readUInt16LE(at + 28), extra = data.readUInt16LE(at + 30), comment = data.readUInt16LE(at + 32);
    const local = data.readUInt32LE(at + 42), next = at + 46 + n + extra + comment;
    if (next > end || local + 30 > start || data.readUInt32LE(local) !== 0x04034b50) return;
    const nameBytes = data.subarray(at + 46, at + 46 + n);
    entries.push({ name: nameBytes.toString('utf8'), nameBytes, local, at });
    at = next;
  }
  if (!strict || at === end) return { entries, start };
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
    const { name, nameBytes, local, at } = entry, key = name.toLowerCase();
    if (local !== next || names.has(key) || /[\\\x00-\x1f\uFFFD]/.test(name) ||
        name.replace(/\/$/, '').split('/').some(segment => !segment || segment === '.' || segment === '..')) return;
    names.add(key);
    next = entries[i + 1]?.local ?? start;
    const flags = data.readUInt16LE(at + 8), method = data.readUInt16LE(at + 10);
    const crc = data.readUInt32LE(at + 16), packed = data.readUInt32LE(at + 20), size = data.readUInt32LE(at + 24);
    expanded += size;
    if (flags & ~0x080e || ![0, 8].includes(method) || method === 0 && (packed !== size || flags & 6) ||
        data.readUInt16LE(at + 34) || expanded > maxExpandedBytes || size > (metadata.has(name) ? 4 * MiB : maxPartBytes)) return;
    if (data.readUInt16LE(local + 6) !== flags || data.readUInt16LE(local + 8) !== method) return;
    const n = data.readUInt16LE(local + 26), offset = local + 30 + n + data.readUInt16LE(local + 28), end = offset + packed;
    if (end > next || n !== nameBytes.length || !data.subarray(local + 30, local + 30 + n).equals(nameBytes)) return;
    const matches = (p, optional = false) => [crc, packed, size].every((value, j) => {
      const actual = data.readUInt32LE(p + j * 4);
      return actual === value || optional && actual === 0;
    });
    if (flags & 8) {
      const length = next - end;
      if (!matches(local + 14, true) || (length !== 12 && length !== 16) ||
          length === 16 && data.readUInt32LE(end) !== 0x08074b50 || !matches(next - 12)) return;
    } else if (end !== next || !matches(local + 14)) return;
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
const relType = (type, kind) => office.some(ns => type === `${ns}/${kind}`);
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

function collect(part, root, ns, child, key) {
  const items = new Map();
  if (readPart(part, root, uri => uri === ns, (e, attrs, parents) => {
    if (parents.length !== 1 || e.uri !== ns || e.name !== child) return;
    const id = attrs.get(key);
    if (!id || items.has(id)) return false;
    items.set(id, attrs);
  })) return items;
}

function target(rel, base) {
  const uri = rel?.get('Target');
  if (!uri || /[\\:#?]/.test(uri) || uri.startsWith('//') || ![undefined, 'Internal'].includes(rel.get('TargetMode'))) return;
  const path = uri.startsWith('/') ? posix.normalize(uri).slice(1) : posix.join(base, uri);
  if (!path.startsWith('../')) return path;
}

function workbookProof(parts, worksheets) {
  const types = collect(parts.get(contentTypes), 'Types', typesNs, 'Override', 'PartName');
  const packageLinks = collect(parts.get(packageRels), 'Relationships', relsNs, 'Relationship', 'Id');
  const links = collect(parts.get(workbookRels), 'Relationships', relsNs, 'Relationship', 'Id');
  const roots = [...(packageLinks?.values() ?? [])].filter(rel => relType(rel.get('Type'), 'officeDocument'));
  if (!links || roots.length !== 1 || target(roots[0], '') !== workbook ||
      types?.get('/' + workbook)?.get('ContentType') !== `${excelType}.sheet.main+xml`) return false;
  for (const [rels, base] of [[packageLinks, ''], [links, 'xl']]) {
    for (const rel of rels.values()) {
      if (!rel.get('Type') || !rel.get('Target') || rel.get('TargetMode') !== 'External' && !parts.has(target(rel, base))) return false;
    }
  }
  const seen = new Set(), sheets = new Set(), ids = new Set(), names = new Set();
  let sheetLists = 0;
  return readPart(parts.get(workbook), 'workbook', uri => main.has(uri), (e, attrs, parents) => {
    if (parents.length === 1 && e.name === 'sheets' && e.uri === parents[0].uri) sheetLists++;
    if (parents.length !== 2 || parents[1].name !== 'sheets' || parents[1].uri !== parents[0].uri ||
        e.name !== 'sheet' || e.uri !== parents[0].uri) return;
    const id = [...attrs].find(([name]) => name.endsWith(':id') && office.includes(e.namespace(name.slice(0, -3))))?.[1];
    const rel = links.get(id), name = target(rel, 'xl'), sheetId = attrs.get('sheetId'), sheetName = attrs.get('name')?.toLowerCase();
    if (!name || seen.has(name) || !/^[1-9]\d*$/.test(sheetId ?? '') || ids.has(sheetId) || !sheetName || names.has(sheetName)) return false;
    const kind = ['worksheet', 'chartsheet', 'dialogsheet'].find(type => relType(rel.get('Type'), type));
    if (!kind || types.get('/' + name)?.get('ContentType') !== `${excelType}.${kind}+xml`) return false;
    seen.add(name); ids.add(sheetId); names.add(sheetName);
    if (kind === 'worksheet') {
      if (!worksheets.has(name)) return false;
      sheets.add(name);
    } else if (!parts.has(name)) return false;
  }) && sheetLists === 1 && sheets.size > 0;
}

export function validWorkbook(data) {
  try {
    const entries = zipParts(data);
    if (!entries) return false;
    const parts = new Map(), worksheets = new Set();
    for (const entry of entries) {
      const part = extract(data, entry);
      if (!part) return false;
      if (worksheetPath.test(entry.name)) {
        let sheetData = 0;
        if (!readPart(part, 'worksheet', uri => main.has(uri), (e, _, parents) => {
          if (parents.length === 1 && e.uri === parents[0].uri && e.name === 'sheetData') sheetData++;
        }) || sheetData !== 1) return false;
        worksheets.add(entry.name);
      }
      parts.set(entry.name, metadata.has(entry.name) ? part : null);
    }
    return worksheets.size > 0 && [...metadata].every(name => parts.has(name)) && workbookProof(parts, worksheets);
  } catch { return false; }
}

if (workerData?.catalogWorkbook && parentPort) {
  const { buffer, byteOffset, byteLength } = workerData.catalogWorkbook;
  parentPort.postMessage(validWorkbook(Buffer.from(buffer, byteOffset, byteLength)));
}
