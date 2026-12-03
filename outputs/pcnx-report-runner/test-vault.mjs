// TEST ONLY. Never import this from a product module (prop-testvault.test.mjs walks the import graph to check).
// An in-memory stand-in for vault.mjs's Vault with the same interface the product uses: file(), exists(), run(),
// load(), save(), secure(), the same entry names, the same async behaviour, the same error messages and the same
// result shapes. Nothing is encrypted and nothing is written except the vault folder itself, which secure() creates
// as the real Vault.ps1 does (without the ACL change). It starts no process. Values held here are whatever a test
// saves; tests must save invented values only.
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { createServer as createRealServer } from './server.mjs';

const ENTRIES = ['login', 'session', 'test'];
const MODES = ['save', 'load', 'secure'];
const ACCESS_ERROR = 'Cannot access encrypted configuration under this Windows account.';

export class TestVault {
  constructor(dir) { this.dir = dir; this.entries = new Map(); this.calls = []; }
  file(name) {
    if (!ENTRIES.includes(name)) throw new Error('Invalid vault entry.');
    return path.join(this.dir, `${name}.dpapi`);
  }
  async exists(name) { return this.entries.has(this.file(name)); }
  async run(mode, name, data) {
    const file = this.file(name);
    if (!MODES.includes(mode)) throw Error('Invalid vault operation.');
    let raw; try { raw = data === undefined ? '' : JSON.stringify(data); const input = JSON.stringify({ mode, name, raw }); if (input.length > 16 * 1024 * 1024) throw Error(); } catch { throw new Error('Invalid data for encrypted configuration.'); }
    this.calls.push({ mode, name });
    if (mode === 'secure') { await mkdir(path.resolve(this.dir), { recursive: true }); return { secured: true }; }
    if (mode === 'save') {
      // Vault.ps1 refuses a body that is not JSON (an undefined value saves as '' and fails there).
      if (raw === '' || raw === undefined) throw Error(ACCESS_ERROR);
      await mkdir(path.resolve(this.dir), { recursive: true });
      this.entries.set(file, raw); return { saved: true };
    }
    if (!this.entries.has(file)) throw Error(ACCESS_ERROR);
    return JSON.parse(this.entries.get(file));
  }
  async load(name) { return await this.exists(name) ? this.run('load', name) : null; }
  async save(name, data) { return this.run('save', name, data); }
  async secure() { return this.run('secure', 'test'); }
}

// createServer with an in-memory vault for its state folder. Every other option is passed through unchanged.
// A test must name its own stateDir: the default state folder is never used with a test vault.
export async function createTestServer(options = {}) {
  if (!options.stateDir) throw new Error('createTestServer needs an explicit stateDir.');
  return createRealServer({ ...options, vault: options.vault ?? new TestVault(path.join(options.stateDir, 'private')) });
}
