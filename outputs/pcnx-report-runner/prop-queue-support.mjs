// Support for prop-queue*.test.mjs (bug properties of the queue area). Development-only.
// Reuses the invariant agent's helpers (proof-queue-support.mjs) and adds the fakes the bug properties need:
// a parallel-worker pool with observable slots, a hold-watch harness, and small generators.
import {randomUUID} from 'node:crypto';
import {Store} from './store.mjs';
import {Queue} from './queue.mjs';
import {ReportError} from './report.mjs';
export {settle, tick, tempDir, removeDir, censusFilters, scriptedRunner, outcomeError, Harness} from './proof-queue-support.mjs';
import {tick} from './proof-queue-support.mjs';

export const iso = ms => new Date(ms).toISOString();
export const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return {promise, resolve, reject}; };
export async function until(fn, n = 400) { for (let i = 0; i < n && !fn(); i++) await tick(); return fn(); }
export const docs = q => ({report: 'patient-documents', action: 'lookup', query: q, programs: ['ALL'], format: 'json'});
export const surfaceError = () => Object.assign(new ReportError('UNEXPECTED_OPEN_FORM', 'synthetic main-window surface', 409), {main_surface: true});
export const job = (over = {}) => ({id: randomUUID(), filters: {report: 'census', start_date: '2026-11-01', end_date: '2026-11-20', programs: ['ALL'], format: 'xlsx'}, state: 'queued', priority: 'interactive', created_at: iso(Date.now()), attempts: 0, ...over});

// A worker pool with the BrowserWorkers interface the queue uses (limit/held/acquire/release/invalidateAuth) and an
// observable slot count: a slot is held from acquire until release has fully finished (body + cleanup).
export function slotPool(limit, {cleanup = async () => {}} = {}) {
  const pool = {limit, held: new Map(), slots: 0, maxSlots: 0, acquired: [], invalid: 0,
    invalidateAuth() { pool.invalid++; },
    acquire: async id => { pool.slots++; pool.maxSlots = Math.max(pool.maxSlots, pool.slots); pool.acquired.push(id); return {id, status: async () => ({state: 'ready'})}; },
    release: async id => { try { await cleanup(id); } finally { pool.slots--; } return true; }};
  return pool;
}

// A store whose durable review-hold write can be made to fail (B-HIST-003).
export function flakyStore() {
  const s = new Store(':memory:'), real = s.queueReview.bind(s);
  s.failNextHoldWrite = false;
  s.queueReview = (value, meta) => {
    if (value === true && s.failNextHoldWrite) { s.failNextHoldWrite = false; throw new Error('synthetic durable write failure'); }
    return real(value, meta);
  };
  return s;
}
export {Store, Queue, ReportError};
