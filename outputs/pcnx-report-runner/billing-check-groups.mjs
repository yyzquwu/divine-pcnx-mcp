// Check/EFT check groups (workstream I, Nov 12 2026). Until now one Check/EFT job refused any date range listing more than
// MAX_CHECKS (25) real checks (CHECK_LIST_TOO_LARGE), and the caller split the range; a single day above 25 could never complete.
// A job now exports up to max_checks checks in consecutive groups of group_size (25 by default, the size every earlier release ran):
// the same listing pass, then the same one-pass-per-check export, verification and capture as before. What changes per group:
//   - each group after the first gets a fresh time budget (JOB_BUDGET_MS, 20 min) from its first check, capped at ONE absolute job
//     deadline: started + ceil(max_checks / 25) x JOB_BUDGET_MS (jobDeadline). The group size never changes that bound, so the worst
//     case is 80 min at the default max_checks 100 and 120 min at the ceiling 150, whatever check_eft_group_size is. The first group
//     keeps the job's original deadline (listing included), exactly as before;
//   - progress names the group ("Exporting check 27 of 60 (group 2 of 3)"), and a stop names the group and its check range.
// A list of group_size checks or fewer is one group, and the job behaves (messages, partial, budget) exactly as before.
// config.json keys (optional; absent or invalid = the default, and the error is listed by checkGroupConfig().errors):
//   check_eft_max_checks           integer 1..MAX_CHECKS_CEILING, default DEFAULT_MAX_CHECKS: the most real checks one job exports; a
//                                  longer list is still CHECK_LIST_TOO_LARGE before anything is processed (the caller splits as before);
//   check_eft_group_size           integer 1..MAX_CHECKS, default MAX_CHECKS (25);
//   check_eft_accept_padded_empty  true or false, default false: accept PCNX's second (blank-padded) empty Check/EFT layout
//                                  (billing_file.py EMPTY_LAYOUT_PADDED) as an empty report for that check. Off: such a file is
//                                  REPORT_MISMATCH, quarantined, needs review, exactly as in a8476c1. Turn on only after a person has
//                                  confirmed a sample against an independent source.
// Time: measured ~22-26 s per check (Nov 2026: 25 checks in 9.4-9.9 min), so 100 checks is ~40 min. The absolute deadline (80 min at
// the default) stays inside the RBH billing refresh's 90-minute job wait (internal-db billing_refresh.py JOB_TIMEOUT); a configured
// max_checks above 100 allows up to 120 min (150 checks) and needs that wait raised.
import { MAX_CHECKS } from './billing-expected.mjs';

export const DEFAULT_MAX_CHECKS = 100;
export const MAX_CHECKS_CEILING = 150;
const DEFAULT = { max_checks: DEFAULT_MAX_CHECKS, group_size: MAX_CHECKS };
let active = { ...DEFAULT, accept_padded_empty: false, source: 'default', errors: [] };

const int = (v, lo, hi) => Number.isSafeInteger(v) && v >= lo && v <= hi;
// Validates {max_checks, group_size} (either may be absent); returns the effective limits and the errors.
export function checkLimits(v = {}, errors = []) {
  const out = { ...DEFAULT };
  if (v === null || typeof v !== 'object' || Array.isArray(v)) { errors.push('check group limits must be an object; defaults are in use.'); return out; }
  if (v.max_checks !== undefined) { if (int(v.max_checks, 1, MAX_CHECKS_CEILING)) out.max_checks = v.max_checks; else errors.push(`check_eft_max_checks must be an integer 1-${MAX_CHECKS_CEILING}; ${DEFAULT.max_checks} was kept.`); }
  if (v.group_size !== undefined) { if (int(v.group_size, 1, MAX_CHECKS)) out.group_size = v.group_size; else errors.push(`check_eft_group_size must be an integer 1-${MAX_CHECKS}; ${DEFAULT.group_size} was kept.`); }
  return out;
}
// Called once at service start with config.json (server.mjs), like configureFreshness.
export function configureCheckGroups(cfg = {}) {
  const errors = [], v = {};
  let padded = false;
  if (cfg && typeof cfg === 'object') {
    if ('check_eft_max_checks' in cfg) v.max_checks = cfg.check_eft_max_checks; if ('check_eft_group_size' in cfg) v.group_size = cfg.check_eft_group_size;
    if ('check_eft_accept_padded_empty' in cfg) { if (typeof cfg.check_eft_accept_padded_empty === 'boolean') padded = cfg.check_eft_accept_padded_empty; else errors.push('check_eft_accept_padded_empty must be true or false; false was kept.'); }
  }
  const limits = checkLimits(v, errors);
  active = { ...limits, accept_padded_empty: padded, source: Object.keys(v).length || (cfg && typeof cfg === 'object' && 'check_eft_accept_padded_empty' in cfg) ? 'config' : 'default', errors };
  for (const e of errors) console.error(JSON.stringify({ event: 'check_group_config_error', message: e }));
  return checkGroupConfig();
}
export const checkGroupConfig = () => ({ max_checks: active.max_checks, group_size: active.group_size, accept_padded_empty: active.accept_padded_empty, source: active.source, errors: [...active.errors] });
// The limits one job uses: deps.checkGroups (tests) validated the same way, else the configured ones.
export const jobCheckLimits = over => over === undefined ? { max_checks: active.max_checks, group_size: active.group_size } : checkLimits(over);
// Whether the padded empty layout is accepted (verifyFile passes it to billing_file.py explicitly; the parser's default is off).
export const acceptPaddedEmpty = () => active.accept_padded_empty === true;
// The absolute job deadline (review item 1): started + ceil(max_checks / MAX_CHECKS) x budget. Independent of the group size.
export const jobDeadline = (started, maxChecks, budget) => started + Math.max(1, Math.ceil(maxChecks / MAX_CHECKS)) * budget;
// The deadline a group after the first gets: a fresh budget from now, never past the job deadline.
export const groupDeadline = (now, budget, jobEnd) => Math.min(now + budget, jobEnd);

// Consecutive groups of size over ordinals 1..n: [{ group, of, from, to }]. n <= size is one group.
export function checkGroups(n, size) {
  if (!Number.isSafeInteger(n) || n < 0 || !Number.isSafeInteger(size) || size < 1) throw new TypeError('checkGroups(n, size): integers, n >= 0, size >= 1');
  const of = Math.max(1, Math.ceil(n / size)), out = [];
  for (let g = 1; g <= of; g++) out.push({ group: g, of, from: (g - 1) * size + 1, to: Math.min(n, g * size) });
  return out;
}
export const groupOf = (ordinal, size) => Math.ceil(ordinal / size);
// partial.groups for a multi-group job (absent for a single group, so <= group_size jobs keep their exact pre-change shape).
// completed: groups whose every check reached a final outcome; failed_group: the group that stopped the job, or null.
export const groupsPartial = (n, size, failedOrdinal = 0, completedGroups = null) => {
  const of = Math.max(1, Math.ceil(n / size));
  if (of < 2) return null;
  const failed = failedOrdinal ? groupOf(failedOrdinal, size) : null;
  return { size, count: of, completed: completedGroups ?? (failed ? failed - 1 : of), failed_group: failed, ...(failed ? { failed_range: { from: (failed - 1) * size + 1, to: Math.min(n, failed * size) } } : {}) };
};
// The sentence a multi-group stop adds to its message (counts and ordinals only).
export const groupStopNote = g => g?.failed_group ? ` Stopped in check group ${g.failed_group} of ${g.count} (checks ${g.failed_range.from}-${g.failed_range.to}); ${g.completed ? `group${g.completed === 1 ? '' : 's'} 1${g.completed > 1 ? `-${g.completed}` : ''} finished` : 'no earlier group finished'}.` : '';
