import { VaultWorker } from './vault-worker.mjs';
import { readFile, access } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.dirname(fileURLToPath(import.meta.url));
const writes = new Map();
const workers = new Map();
export function closeVaultWorkers(){for(const worker of workers.values())worker.close();workers.clear();}
export async function config() { return JSON.parse(await readFile(path.join(root, 'config.json'), 'utf8')); }
export class Vault {
  constructor(dir) { this.dir = dir; }
  file(name) {
    if (!['login', 'session', 'test'].includes(name)) throw new Error('Invalid vault entry.');
    return path.join(this.dir, `${name}.dpapi`);
  }
  async exists(name) { return access(this.file(name)).then(() => true, () => false); }
  async run(mode, name, data) {
    this.file(name);
    if(!['save','load','secure'].includes(mode))throw Error('Invalid vault operation.');
    let input;try { input=JSON.stringify({mode,name,raw:data===undefined?'':JSON.stringify(data)});if(input.length>16*1024*1024)throw Error(); } catch { throw new Error('Invalid data for encrypted configuration.'); }
    const dir=path.resolve(this.dir);let worker=workers.get(dir);
    if(!worker||worker.closed){worker=new VaultWorker(path.join(root,'Vault.ps1'),dir);workers.set(dir,worker);}
    return worker.request(input);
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
