// 0.18.45 (workstream B): run-time helpers for catalog reports whose PCNX form id or date-scope column is spec-driven.
import { ReportError } from './report.mjs';
// Same grammar as discovery.mjs SUBMIT_ID (kept local: importing discovery.mjs from report.mjs would be an initialization cycle).
// report-discovery-plans.test.mjs asserts the two stay identical.
export const SUBMIT_ID = /^nxSubmitButton_(?:\[[A-Za-z]+\])?(?:[A-Za-z]+_)?[A-Za-z]+\d{1,6}$/;

// A catalog report with form_id null (its id was not observable before release) is pinned the way title discovery pins an unknown
// form: the form this run just opened from the exact search row must show exactly one Process control whose id has the PCNX
// submit-id shape. Anything else leaves the page as it is (no Discard) and fails; the owned-form rules then apply unchanged.
export async function pinFormId(p, { timeout = 15000 } = {}) {
  const any = p.locator('[id^="nxSubmitButton_"]:visible');
  await any.first().waitFor({ state: 'visible', timeout }).catch(() => { throw new ReportError('UNEXPECTED_OPEN_FORM', 'The report form did not open as a recognizable report form. Nothing was discarded.', 409); });
  if (await any.count() !== 1) throw new ReportError('UNEXPECTED_OPEN_FORM', 'The opened report form could not be verified. Nothing was discarded.', 409);
  const id = await any.first().getAttribute('id');
  if (typeof id !== 'string' || !SUBMIT_ID.test(id)) throw new ReportError('UNEXPECTED_OPEN_FORM', 'The opened report form id could not be verified. Nothing was discarded.', 409);
  return id.slice('nxSubmitButton_'.length);
}
// The column whose dates date_scope compares with the request range.
export const scopeField = (spec, v) => typeof spec.date_field === 'string' ? spec.date_field : spec.date_field?.[v.date_basis] ?? null;
