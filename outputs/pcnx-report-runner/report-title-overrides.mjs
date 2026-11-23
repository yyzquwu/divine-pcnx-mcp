// Workstream J (Nov 12 2026): config.json "report_title_overrides" — the exact PCNX search title of a catalog report added in 0.18.45
// (catalog-plans-drafts.mjs newReports), so a corrected menu name can be applied without a new build. Example:
//   "report_title_overrides": { "documents-in-draft": "Documents in Draft and for Co Signature" }
// Rules: an object; keys only the newReports ids; values must pass the same character rule as title discovery (discovery.mjs
// validReportTitle, copied here because importing discovery.mjs from report.mjs is an initialization cycle; the test keeps them
// identical). Anything invalid is ignored with a logged error and the catalog title stays in use. Absent = no change.
// The override replaces only spec.form (the Home search text, the exact search row and the "<form> has completed" return dialog).
// It never touches csv_titles: the downloaded CSV must still name one of the catalogued titles of that report, so a wrong title
// that opens a different report produces "Wrong report." (INVALID_DOWNLOAD) and nothing is imported. form_id, filter labels,
// header and required columns also still have to match.
import { newReports } from './catalog-plans-drafts.mjs';

export const validReportTitle = t => typeof t === 'string' && /^[A-Za-z0-9 _\/&().+-]{3,80}$/.test(t) && t === t.trim() && !/ {2,}/.test(t) && /[A-Za-z]/.test(t);
const IDS = newReports.map(r => r.id);
let active = { titles: {}, errors: [], source: 'default' };

export function configureTitleOverrides(cfg = {}) {
  const titles = {}, errors = [];
  const v = cfg && typeof cfg === 'object' ? cfg.report_title_overrides : undefined;
  if (v !== undefined) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) errors.push('report_title_overrides must be an object of report id to exact PCNX title; catalog titles are in use.');
    else for (const [id, title] of Object.entries(v)) {
      if (!IDS.includes(id)) errors.push(`report_title_overrides: ${JSON.stringify(id.slice(0, 40))} is not an overridable report (${IDS.join(', ')}); ignored.`);
      else if (!validReportTitle(title)) errors.push(`report_title_overrides.${id} must be 3-80 characters of letters, digits, spaces and _ / & ( ) + - . only; the catalog title is in use.`);
      else if (!PINNED_REPORT_FORM.test(newReports.find(r => r.id === id)?.form_id ?? '')) errors.push(`report_title_overrides.${id} needs a pinned report Process id in the catalog (form_id); the catalog title is in use.`);
      else titles[id] = title;
    }
  }
  active = { titles, errors, source: Object.keys(titles).length ? 'config' : 'default' };
  for (const e of errors) console.error(JSON.stringify({ event: 'report_title_override_error', message: e }));
  return titleOverrides();
}
export const titleOverrides = () => ({ titles: { ...active.titles }, errors: [...active.errors], source: active.source });
// The spec with its search title replaced when configured; the same object otherwise.
// 0.18.48 (integration review): findReport opens the exact search row whatever kind of form it is, so the only thing that keeps an
// overridden title from opening a data-entry form (PCNX has similarly named Disclosure Management forms) is the pinned report Process id:
// report.mjs waits for nxSubmitButton_<form_id> before touching any control. An override is therefore applied only to an entry with a
// pinned report form id (USER_ReportN, optionally [PREFIX]); an entry without one (form_id null, pinned from whatever opens) keeps its title.
export const PINNED_REPORT_FORM = /^(?:\[[A-Za-z]+\])?USER_Report\d{1,6}$/;
export const withTitleOverride = spec => spec && Object.hasOwn(active.titles, spec.id) && typeof spec.form_id === 'string' && PINNED_REPORT_FORM.test(spec.form_id) ? { ...spec, form: active.titles[spec.id], form_override: true } : spec;
