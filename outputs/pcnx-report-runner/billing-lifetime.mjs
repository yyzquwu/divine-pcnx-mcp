import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { BillingKernel } from './billing-kernel.mjs';
import path from 'node:path';
import { ReportError } from './report.mjs';

export const BILLING_RECOVERY = 'Billing is held. If the visible window is not open (including after a service restart), first call plain pcnx_connect with no billing_recovery argument to open it and verify termination of the exact billing Windows job. Uncertain or live foreign owners are never killed; stop and obtain administrator review if ownership remains unresolved. Never kill a guessed PID or process tree. Then review PCNX server-side state and return the visible window to authenticated clean Home. Only then call pcnx_connect with billing_recovery="catalog_only_after_review" to release catalog work with billing disabled. Plain Connect keeps billing disabled; explicit billing_recovery="enable" verifies a fresh isolated Home. No failed billing job is replayed.';
export const lifetimeError = () => Object.assign(new ReportError('BILLING_SESSION_CLOSE_FAILED', BILLING_RECOVERY, 409), { review_required: true });
export const bounded = (p, ms = 5000) => { let t; return Promise.race([p, new Promise((_, reject) => { t = setTimeout(() => reject(lifetimeError()), ms); })]).finally(() => clearTimeout(t)); };
export class BillingLifetime {
  constructor(dir, { kernel = new BillingKernel(), owner = null, valid = () => false } = {}) {
    this.kernel = kernel; this.owner = owner; this.valid = valid;
    mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, 'billing-lifetime.json');
    this.state = existsSync(this.file) ? JSON.parse(readFileSync(this.file, 'utf8')) : { version: 1, owners: [], launches: [], signins: [], events: [], disabled: false };
    if (this.state.version !== 1 || !['owners', 'launches', 'signins', 'events'].every(k => Array.isArray(this.state[k]))) throw lifetimeError();
    this.active = new Map(); this.jobs = new Map(); this.cleaned = new Set();
  }
  save() {
    const tmp=this.file+'.tmp';writeFileSync(tmp,JSON.stringify(this.state),{mode:0o600});
    // Windows readers can briefly deny replacement. Retry only the same atomic publication,
    // never delete the prior journal or repeat the quota change, browser action, or job.
    const until=performance.now()+500,pause=new Int32Array(new SharedArrayBuffer(4));
    for(let n=0;;n++)try{renameSync(tmp,this.file);return;}catch(e){
      if(process.platform!=='win32'||!['EPERM','EACCES','EBUSY'].includes(e.code)||n>=25||performance.now()>=until)throw e;
      Atomics.wait(pause,0,0,Math.min(20,Math.max(1,until-performance.now())));
    }
  }
  event(kind, row) { this.state.events.push({ at: new Date().toISOString(), kind, job: row.job, marker: row.marker, pids: row.pids }); this.state.events = this.state.events.slice(-200); }
  unresolved() { return this.state.owners.length > 0; }
  begin(job,{probe=false}={}) {
    const now = Date.now(); this.state.launches = this.state.launches.filter(t => now - t < 3600000);
    if (!this.valid() || !this.owner || this.unresolved()) throw lifetimeError();
    if ((this.state.disabled && !probe) || this.state.launches.length >= 60 || (this.jobs.get(job) || 0) >= 26) throw Object.assign(new ReportError('BILLING_BROWSER_LIMIT', 'Billing is disabled or its browser limit was reached (one concurrent, 26 per job, 60 per hour). Wait for the hourly window or use the documented reviewed catalog-only recovery.', 409), { review_required: true });
    this.jobs.set(job, (this.jobs.get(job) || 0) + 1);
    const row = { marker: randomUUID(), owner: this.owner, containment: 'windows-job-v1', job, pids: [], phase: 'launching', at: now };
    this.state.owners.push(row); this.state.launches.push(now); this.save();
    return row;
  }
  signin() {
    const now = Date.now(); this.state.signins = this.state.signins.filter(t => now - t < 3600000);
    if (!this.valid() || this.state.signinRejected || this.state.signins.length >= 60 || (this.state.signinHold || 0) >= 3) return false;
    this.state.signinHold = (this.state.signinHold || 0) + 1;
    this.state.signins.push(now); this.save(); return true;
  }
  launch(row, pw, dir, onDeny, options) { return this.kernel.launch(row, pw, dir, onDeny, options); }
  async register(row) {
    if (!this.valid() || !await this.kernel.active(row)) throw lifetimeError();
    row.phase = 'owned'; this.save();
  }
  async dead(row) { return !await this.kernel.active(row); }
  terminate(row) { return this.kernel.terminate(row); }
  async finish(row) { await this.kernel.finish(row,path.dirname(this.file)); this.cleaned.add(row.marker); this.event('terminated_verified', row); this.state.owners = this.state.owners.filter(p => p !== row); this.active.delete(row.marker); this.save(); }
  async cleanProfiles() {
    if(!this.valid())throw lifetimeError();
    for(const e of this.state.events)if(e.kind==='terminated_verified'&&!this.cleaned.has(e.marker)){
      if(this.state.owners.some(r=>r.marker===e.marker))throw lifetimeError();
      await this.kernel.finish({marker:e.marker,containment:'windows-job-v1'},path.dirname(this.file));this.cleaned.add(e.marker);
    }
  }
  async recover() {
    if (!this.valid()) throw lifetimeError();
    const interrupted = this.unresolved();
    for (const row of [...this.state.owners]) {
      const task = this.active.get(row.marker);
      if (task) { await task.release(); continue; }
      // A kernel lock plus dead service identity is authority; an empty active map is not.
      if (!await this.kernel.ownerDead(row.owner)) throw lifetimeError();
      this.event('restart_orphan_found', row); this.save();
      await this.terminate(row); await this.finish(row);
    }
    await this.cleanProfiles();return interrupted;
  }
}
export function billingLifetime(r) {
  if(r.billingLifetime&&r.billingOwnership&&r.billingLifetime.owner!==r.billingOwnership.owner){
    if(r.billingLifetime.active.size||r.billingLifetime.valid())throw lifetimeError();
    r.billingLifetime=null; // Reload the durable journal under the new lease; never discard unresolved owners.
  }
  return r.billingLifetime ??= new BillingLifetime(r.billingStateDir || path.join(r.dir, '.billing-runtime'), r.billingOwnership);
}

// Installed in every private document/frame before page code. A lease expires even if a revocation command
// is delayed. The Process closure additionally checks the same token inside its atomic submission task.
export function installBillingToken({ token, deadline }) {
  let aborted = false;
  const valid = () => !aborted && !globalThis.__pcnxBillingRevoked && Date.now() < deadline;
  Object.defineProperty(globalThis, '__pcnxBilling', { value: Object.freeze({ token, valid, abort: () => { aborted = true; } }) });
  const open=globalThis.open;
  globalThis.open=function(...args){globalThis.__pcnxBillingAuthPopup=true;return open.apply(this,args);};
  addEventListener('click',e=>{if(e.target.closest?.('a[target]:not([target="_self"])'))globalThis.__pcnxBillingAuthPopup=true;},true);
  for (const type of ['click', 'dblclick', 'pointerdown', 'pointerup', 'mousedown', 'mouseup', 'keydown', 'keyup', 'keypress', 'focus', 'blur', 'beforeinput', 'input', 'change', 'submit']) addEventListener(type, e => { if (!valid()) { e.preventDefault(); e.stopImmediatePropagation(); } }, true);
  const click = HTMLElement.prototype.click;
  HTMLElement.prototype.click = function(...a) { if (!valid()) return; return click.apply(this, a); };
  for (const [proto, key] of [[HTMLInputElement.prototype, 'value'], [HTMLInputElement.prototype, 'checked'], [HTMLTextAreaElement.prototype, 'value'], [HTMLSelectElement.prototype, 'value'], [HTMLSelectElement.prototype, 'selectedIndex'], [HTMLOptionElement.prototype, 'selected']]) {
    const d = Object.getOwnPropertyDescriptor(proto, key);
    Object.defineProperty(proto, key, { ...d, set(v) { if (valid()) d.set.call(this, v); } });
  }
}
