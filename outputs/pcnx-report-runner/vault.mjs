import { spawn } from 'node:child_process';
import { readFile, access } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.dirname(fileURLToPath(import.meta.url));
const writes = new Map();
export async function config() { return JSON.parse(await readFile(path.join(root, 'config.json'), 'utf8')); }
export class Vault {
  constructor(dir) { this.dir = dir; }
  file(name) {
    if (!['login', 'session', 'test'].includes(name)) throw new Error('Invalid vault entry.');
    return path.join(this.dir, `${name}.dpapi`);
  }
  async exists(name) { return access(this.file(name)).then(() => true, () => false); }
  async run(mode, name, data) {
    let input;try { input = data === undefined ? '' : JSON.stringify(data); } catch { throw new Error('Invalid data for encrypted configuration.'); }
    return new Promise((resolve, reject) => {
      const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', path.join(root, 'Vault.ps1'), '-Mode', mode, '-Path', this.file(name)], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      let out = '';
      const timer = setTimeout(() => { p.kill(); reject(new Error('Encrypted configuration operation timed out.')); }, 15000);
      p.stdout.setEncoding('utf8'); p.stdout.on('data', c => { out += c; });
      // Never surface child stderr or command traces; they may contain sensitive input.
      p.stderr.resume();
      p.on('error', () => { clearTimeout(timer); reject(new Error('Windows credential helper could not start.')); });
      p.on('close', code => {
        clearTimeout(timer);
        if (code) { reject(new Error('Cannot access encrypted configuration under this Windows account.')); return; }
        try { resolve(JSON.parse(out)); } catch { reject(new Error('Invalid encrypted configuration.')); }
        out = '';
      });
      p.stdin.on('error', () => {});
      p.stdin.end(input);
    });
  }
  async load(name) { return await this.exists(name) ? this.run('load', name) : null; }
  async save(name, data) {
    const key=path.resolve(this.file(name)),pending=(writes.get(key)||Promise.resolve()).catch(()=>{}).then(()=>this.run('save',name,data));
    writes.set(key,pending);
    try { return await pending; } finally { if(writes.get(key)===pending)writes.delete(key); }
  }
  async secure() { return this.run('secure', 'test'); }
}
export async function localVault() {
  const cfg = await config();
  return { cfg, vault: new Vault(path.resolve(root, cfg.private_directory)) };
}
