// TEST ONLY. Never import this from a product module (prop-testvault.test.mjs walks the import graph to check).
// An in-memory stand-in for vault.mjs's Vault with the same interface the product uses: file(), exists(), run(),
// load(), save(), secure(), the same entry names, the same async behaviour, the same error messages and the same
// result shapes. Nothing is encrypted and nothing is written except the vault folder itself, which secure() creates
// as the real Vault.ps1 does (without the ACL change). It starts no process. Values held here are whatever a test
// saves; tests must save invented values only.
import { mkdir, realpath, readFile, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { BillingKernel } from './billing-kernel.mjs';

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

// The kernel's own refusal (billing-kernel.mjs does not export its error factory). BillingKernel.active() throws it
// before any helper call for a row that is not 'windows-job-v1', so this takes it from the real code without starting
// a process: code BILLING_SESSION_CLOSE_FAILED, review_required true, the same message.
const KERNEL_ERROR = await new BillingKernel(() => { throw new Error('unreachable: no helper call'); }).active({}).then(() => { throw new Error('BillingKernel.active accepted a row without containment.'); }, e => e);
export const kernelError = () => Object.assign(new Error(KERNEL_ERROR.message), { code: KERNEL_ERROR.code, review_required: KERNEL_ERROR.review_required });

// This process's identity in the format billing-kernel.ps1 -Mode identity gives it: the pid as a number, and the start
// time as .NET DateTime.ToUniversalTime().ToString('o'), which always has seven fractional digits and a Z
// (2026-12-03T16:49:20.1234567Z). The value is node's time origin, not the Windows process start time; it is fixed for
// the life of the process, which is all the lease compares inside one process.
const BORN = (() => { const t = performance.timeOrigin, ms = Math.floor(t); return new Date(ms).toISOString().slice(0, -1) + String(Math.floor((t - ms) * 10000)).padStart(4, '0') + 'Z'; })();
// Leases held in this process, by real lock-file path (case-folded, as Windows paths are). Shared by every TestKernel,
// as the lock file is shared by every service on the machine.
const held = new Map();

// TEST ONLY. A stand-in for billing-kernel.mjs's BillingKernel for servers that run no billing job. It starts no process.
// - identity(process.pid) gives {pid, born} like the helper; any other pid is refused (that needs the real helper).
// - lease(dir) creates dir, resolves its real path, writes the owner record {instance, pid, born} to
//   <dir>\connector-instance.lock as the helper does (compact JSON, UTF-8, no BOM) and returns {owner, release, valid}.
//   A second lease on the same folder while one is held in this process fails with the kernel's own error; release()
//   empties the lock file (as the helper does on a graceful release), frees the folder and turns valid() false.
//   A non-empty lock file left by something else is checked as billing-kernel.ps1 checks it: an unreadable or malformed
//   record is refused, this process's own live record is refused, and a record of another process is refused too,
//   because only the real helper can tell whether that process is still alive.
// - It cannot hold Windows jobs: launch, active, terminate, finish, ownerDead, verifyStartup and the egress phase calls
//   throw the kernel's own error. Tests about billing jobs, billing recovery or the lease across processes must pass
//   ownershipKernel: new BillingKernel().
// What it does not do: hold the file open against other processes (node opens files shared), so it does not protect a
// state folder from a second process. That is the real kernel's job.
export class TestKernel {
  constructor() { this.guardian = null; this.dir = undefined; this.calls = []; }
  async identity(pid) {
    this.calls.push('identity');
    if (pid !== process.pid) throw kernelError();
    return { born: BORN, pid: process.pid }; // key order as billing-kernel.ps1's hashtable serialises it (checked against the real helper)
  }
  async lease(dir) {
    await mkdir(dir, { recursive: true }); dir = await realpath(dir); this.dir = dir;
    const owner = { instance: randomUUID(), ...await this.identity(process.pid) };
    if (!owner.pid || !owner.born) throw kernelError();
    this.calls.push('lease');
    const file = path.join(dir, 'connector-instance.lock'), key = process.platform === 'win32' ? file.toLowerCase() : file;
    if (held.has(key)) throw kernelError();
    const old = await readFile(file).catch(e => { if (e.code === 'ENOENT') return Buffer.alloc(0); throw kernelError(); });
    if (old.length) {
      if (old.length > 4096) throw kernelError();
      let o; try { o = JSON.parse(old.toString('utf8')); } catch { throw kernelError(); }
      // billing-kernel.ps1 uses -notmatch / -match, which ignore case.
      if (!/^[a-f0-9-]{36}$/i.test(String(o?.instance ?? '')) || !o.pid || !(Number(o.pid) > 0) || Number(o.pid) > 2147483647 || !/^\d{4}-\d\d-\d\dT[\d:.]+Z$/i.test(String(o.born ?? ''))) throw kernelError();
      if (Number(o.pid) !== process.pid || o.born === BORN) throw kernelError();
    }
    const token = {};
    held.set(key, token);
    try { await writeFile(file, JSON.stringify(owner)); } catch { held.delete(key); throw kernelError(); }
    this.guardian = { locked: true };
    const release = async () => {
      if (held.get(key) !== token) return;
      await writeFile(file, '').catch(e => { if (e.code !== 'ENOENT') throw e; });
      held.delete(key);
    };
    return { owner, release, valid: () => held.get(key) === token };
  }
  async ownerDead() { throw kernelError(); }
  async active() { throw kernelError(); }
  async terminate() { throw kernelError(); }
  async launch() { throw kernelError(); }
  async verifyStartup() { throw kernelError(); }
  async finish() { throw kernelError(); }
  sessionPhase() { throw kernelError(); }
  notePageRequest() { throw kernelError(); }
  exportPhase() { throw kernelError(); }
}

// createServer with an in-memory vault for its state folder and, unless the caller passes its own ownershipKernel, the
// in-process TestKernel lease. Every other option is passed through unchanged.
// A test must name its own stateDir: the default state folder is never used with a test vault.
export async function createTestServer(options = {}) {
  if (!options.stateDir) throw new Error('createTestServer needs an explicit stateDir.');
  const { createServer: createRealServer } = await import('./server.mjs');
  return createRealServer({ ...options, ownershipKernel: options.ownershipKernel ?? new TestKernel(), vault: options.vault ?? new TestVault(path.join(options.stateDir, 'private')) });
}
