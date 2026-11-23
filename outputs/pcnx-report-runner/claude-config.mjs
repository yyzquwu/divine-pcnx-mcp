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
    const doc = before === null ? {} : JSON.parse(stripBom(before.buf.toString('utf8')));
    setServer(doc, entry);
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
