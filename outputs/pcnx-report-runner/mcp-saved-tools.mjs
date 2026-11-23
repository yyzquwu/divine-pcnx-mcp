import { z } from 'zod';
import { txt, date } from './mcp-common.mjs';

// 0.18.45 saved-data tools: agency-wide answers from saved snapshots only (no job, browser or store change).
// Registered by mcp-compact.mjs through its own `add`, so responses get the compact shape and error handling.
const page = { limit: z.number().int().min(1).max(500).default(25), offset: z.number().int().min(0).optional() };
const short = z.string().min(1).max(100);

export function registerSavedTools(add, { api }) {
  add('pcnx_changes', 'Changes since the previous capture per domain (default admissions, discharges, authorizations, services): newest saved snapshot vs newest earlier-day (or ≤since) one with the same report, sites and date basis. Windows aligned and stated. A missing row is not a discharge.', {
    domains: z.array(z.enum(['admissions', 'discharges', 'authorizations', 'services-closed', 'services-submitted', 'progress-notes', 'financial-eligibility', 'coverage'])).min(1).max(8).optional(),
    since: date.optional(),
    start_date: date.optional(),
    allow_scope_difference: z.boolean().optional(),
    pins: z.record(z.string(), z.object({ before: txt, after: txt })).optional(),
    ...page,
    compare_all_columns: z.boolean().optional(), // L: admissions skips self-changing census columns (Length of Stay, Age) unless true; column_handling names them.
  }, v => api('/api/data/changes-since', v, { timeout: 120000 }));
  add('pcnx_worklist', 'Agency-wide saved-data list: authorizations-ending (no later auth, same program or LOC), no-recent-service (active census), plans-due, drafts-aging. days: window (30/30/14/7); statuses: auth labels (default Approved). Names snapshots used. Missing is unknown; status is not a clinical decision.', {
    list: z.enum(['authorizations-ending', 'no-recent-service', 'plans-due', 'drafts-aging']),
    as_of: date,
    days: z.number().int().min(0).max(365).optional(),
    site: txt.optional(),
    statuses: z.array(txt).min(1).max(20).optional(),
    pins: z.array(txt).min(1).max(30).optional(),
    ...page,
    rules: z.boolean().optional(), // L: SAPC manual windows (auth submission by LOC, plan intervals, progress notes 3 business days); default on for drafts-aging without days.
  }, v => api('/api/data/worklist', v, { timeout: 60000 }));
  add('pcnx_match', 'Match ≤200 rows (patid, name or last/first, dob) to saved PCNX IDs: exact, leading-zero variant, unique name+DOB (census, financial eligibility), ambiguous, or not found in saved data (unknown, not absent). Never picks between candidates.', {
    rows: z.array(z.object({ ref: short.optional(), patid: z.string().regex(/^\d{1,64}$/).optional(), name: short.optional(), last_name: short.optional(), first_name: short.optional(), dob: date.optional() })).min(1).max(200),
    snapshot_ids: z.record(z.string(), txt).optional(),
  }, v => api('/api/patient/match', v, { timeout: 60000 }));
}
