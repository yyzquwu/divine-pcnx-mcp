#!/usr/bin/env node
// Sets mcpServers["divine-pcnx"] in the Claude Code user config and nothing else.
// Usage: node claude-config.mjs set <claude.json> < entry.json
// The entry JSON is read from stdin. The previous file is copied to <file>.bak-<timestamp> first.
// Claude Code also rewrites this file, so the write is optimistic: the bytes are re-checked just
// before replacing and the single change is re-applied on top of any concurrent write.
import { open, rename, rm, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';

const SERVER = 'divine-pcnx';
const MAX_ATTEMPTS = 5;
const usage = 'Usage: node claude-config.mjs set <claude.json> < entry.json';
const stripBom = s => s.replace(/^﻿/, '');

export function validateEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('Entry must be a JSON object.');
  if (entry.type !== 'stdio') throw new Error('Entry type must be "stdio".');
  if (typeof entry.command !== 'string' || !entry.command) throw new Error('Entry command is required.');
  if (!Array.isArray(entry.args) || entry.args.some(a => typeof a !== 'string')) throw new Error('Entry args must be an array of strings.');
  if (entry.env !== undefined && (!entry.env || typeof entry.env !== 'object' || Array.isArray(entry.env) || Object.values(entry.env).some(v => typeof v !== 'string'))) throw new Error('Entry env must map names to strings.');
  return entry;
}

// Returns the new document. Only the SERVER key is touched; key order elsewhere is preserved.
export function setServer(doc, entry) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error('Claude config root must be an object.');
  if (doc.mcpServers === undefined) doc.mcpServers = {};
  if (!doc.mcpServers || typeof doc.mcpServers !== 'object' || Array.isArray(doc.mcpServers)) throw new Error('mcpServers must be an object.');
  doc.mcpServers[SERVER] = entry;
  return doc;
}

// DEFECT-SCRIPTS-08 / DEFECT-SURFACE-01 (Dec 3 2026). The file is rewritten as JSON.stringify(JSON.parse(text), null, 2), which
// keeps every value of ordinary JSON but not everything a hand edit can write. inexactContent(text) returns null when that
// rewrite keeps every value and key order of text (whitespace, escapes and number spelling such as 1.0 or 1E2 may change, as
// before), else the first reason it would not:
//   a number JavaScript cannot hold exactly (an integer beyond 2^53 that would change, -0, 1e400, a decimal that would round),
//   a key repeated in one object (all but the last value would be dropped),
//   integer-like keys that JavaScript would move ahead of the other keys,
//   bytes that are not valid UTF-8 (they would be replaced).
// The divine-pcnx entry inside the top-level mcpServers is replaced anyway, so its value is not checked. Pure; text is the
// file's text with any byte order mark removed, and must already be valid JSON. The caller refuses before writing anything.
const NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const decimalKey = s => { // the exact decimal value of a JSON number literal, as sign + digits + exponent
  const m = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(s), frac = m[3] ?? '';
  let digits = (m[2] + frac).replace(/^0+/, ''), exp = Number(m[4] ?? 0) - frac.length;
  if (!digits) return '0';
  const zeros = digits.length - digits.replace(/0+$/, '').length;
  digits = digits.slice(0, digits.length - zeros); exp += zeros;
  return `${m[1]}${digits}e${exp}`;
};
export function numberKept(literal) {
  const v = Number(literal);
  return Number.isFinite(v) && !Object.is(v, -0) && decimalKey(literal) === decimalKey(String(v));
}
export function inexactContent(text) {
  const stack = []; // {object, keys, seen, key, expectKey, free, servers}
  let i = 0;
  const top = () => stack[stack.length - 1];
  const freeHere = () => { const p = top(); return !!p && (p.free || (p.servers && p.key === SERVER)); };
  while (i < text.length) {
    const c = text[i];
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') { i++; continue; }
    if (c === '{' || c === '[') {
      const p = top();
      stack.push({object: c === '{', keys: [], seen: new Set(), key: null, expectKey: c === '{', free: freeHere(), servers: stack.length === 1 && p.object && p.key === 'mcpServers'});
      i++; continue;
    }
    if (c === '}' || c === ']') {
      const o = stack.pop();
      if (o.object && !o.free) {
        const probe = {};
        for (const k of o.keys) Object.defineProperty(probe, k, {value: 0, enumerable: true, configurable: true, writable: true});
        const order = Object.keys(probe);
        if (order.some((k, n) => k !== o.keys[n])) return `integer-like keys (${JSON.stringify(order.find((k, n) => k !== o.keys[n]))}) would move ahead of the other keys`;
      }
      i++; continue;
    }
    if (c === ',') { const p = top(); if (p.object) p.expectKey = true; i++; continue; }
    if (c === ':') { i++; continue; }
    if (c === '"') {
      const start = i++;
      while (text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
      i++;
      const p = top();
      if (p?.object && p.expectKey) {
        const k = JSON.parse(text.slice(start, i));
        p.key = k; p.expectKey = false;
        if (p.seen.has(k)) { if (!p.free && !(p.servers && k === SERVER)) return `the key ${JSON.stringify(k)} appears more than once in one object`; }
        else { p.seen.add(k); p.keys.push(k); }
      }
      continue;
    }
    if (c === '-' || (c >= '0' && c <= '9')) {
      NUMBER.lastIndex = i;
      const literal = NUMBER.exec(text)[0];
      i += literal.length;
      if (!freeHere() && !numberKept(literal)) return `the number ${literal} would be written as ${JSON.stringify(Number(literal))}`;
      continue;
    }
    i += c === 'n' || c === 't' ? 4 : 5; // null, true, false
  }
  return null;
}

const stamp = () => new Date().toISOString().replace(/[-:.]/g, '');

// Bytes plus the fingerprint used to detect a concurrent writer. Null when the file is absent.
async function snapshot(file) {
  const fh = await open(file, 'r').catch(e => { if (e.code === 'ENOENT') return null; throw e; });
  if (!fh) return null;
  try {
    const buf = await fh.readFile();
    const st = await fh.stat();
    return { buf, sha: createHash('sha256').update(buf).digest('hex'), size: st.size, mtimeMs: st.mtimeMs, mode: st.mode };
  } finally { await fh.close(); }
}

const sameSnapshot = (a, b) => (a === null || b === null) ? a === b : a.sha === b.sha && a.size === b.size && a.mtimeMs === b.mtimeMs;

// Sets the server entry in the file. options.beforeReplace({ file, attempt }) is a test hook that
// runs after the read and before the re-check, so a concurrent write can be simulated there.
export async function setServerFile(file, entry, { beforeReplace } = {}) {
  for (let attempt = 1; ; attempt++) {
    const before = await snapshot(file);
    const text = before === null ? null : before.buf.toString('utf8');
    const doc = text === null ? {} : JSON.parse(stripBom(text));
    setServer(doc, entry);
    if (text !== null) {
      const why = !Buffer.from(text, 'utf8').equals(before.buf) ? 'it is not valid UTF-8' : inexactContent(stripBom(text));
      if (why) throw new Error(`${file} was not changed: it cannot be rewritten without altering another entry (${why}). Correct that entry by hand, or let Claude Code rewrite the file, and retry.`);
    }
    if (beforeReplace) await beforeReplace({ file, attempt });
    const current = await snapshot(file);
    if (!sameSnapshot(before, current)) {
      if (attempt >= MAX_ATTEMPTS) throw new Error(`${file} kept changing while it was being updated (${MAX_ATTEMPTS} attempts). Nothing was written; close Claude Code and retry.`);
      await new Promise(r => setTimeout(r, 20 + Math.floor(Math.random() * 80)));
      continue;
    }
    // The backup is the exact bytes that are about to be replaced.
    let backup = null;
    if (current !== null) {
      backup = `${file}.bak-${stamp()}`;
      await writeFile(backup, current.buf, { flag: 'wx' });
    }
    const tmp = `${file}.${randomUUID()}.tmp`;
    try {
      await writeFile(tmp, JSON.stringify(doc, null, 2) + '\n', { encoding: 'utf8', mode: current?.mode });
      await rename(tmp, file);
    } catch (e) { await rm(tmp, { force: true }); throw e; }
    return { file, backup, server: SERVER };
  }
}

async function main(argv) {
  const [action, file] = argv;
  if (action !== 'set' || !file) throw new Error(usage);
  // Windows PowerShell 5.1 pipes a UTF-8 BOM into native stdin; strip it.
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  const entry = validateEntry(JSON.parse(stripBom(Buffer.concat(chunks).toString('utf8'))));
  const { backup } = await setServerFile(file, entry);
  process.stdout.write(JSON.stringify({ file, backup, server: SERVER }) + '\n');
}

if (process.argv[1] && process.argv[1].endsWith('claude-config.mjs')) {
  main(process.argv.slice(2)).catch(e => { console.error(e.message); process.exit(1); });
}
