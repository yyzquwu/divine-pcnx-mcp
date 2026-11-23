// Workstream J (Nov 12 2026): a value-free record of the report viewer wait, for the case the PCNX reports guide (p.4) describes:
// the report window stays blank (about:blank) when too many reports run at once. Diagnosis only: no retry, no concurrency change.
// Today (unchanged): Process opens the popup (wait_report_popup, up to 180 s), then the popup must reach the viewer URL
// (wait_report_viewer, up to 180 s); a popup that stays on about:blank fails there with PCNX_TIMEOUT after ~180 s, the popup is
// closed by run()'s finally (unless a review must preserve it) and the owned form returns Home through task.release.
// Added: report_failure.viewer = { url_class, blank, wait_ms, other_report_runs } on a failure at either stage, where
// other_report_runs counts the other catalog exports (Runner.run, any worker) in this process at the moment of failure.
let running = 0;
// Marks one Runner.run in progress; the returned function ends it (idempotent).
export function runStarted() { running++; let done = false; return () => { if (!done) { done = true; running--; } }; }
export const reportRunsActive = () => running;
const VIEWER = /^https:\/\/lasapcnx\.netsmartcloud\.com\/AvatarNX-ReportViewer\/View\.aspx\?/;
export function viewerWaitState(viewer, startedAt, now = Date.now()) {
  let url_class = 'none';
  if (viewer) {
    url_class = 'unknown';
    try { const u = viewer.isClosed() ? null : viewer.url(); url_class = u === null ? 'closed' : u === '' || u === 'about:blank' ? 'blank' : VIEWER.test(u) ? 'report_viewer' : 'other'; } catch { /* unknown */ }
  }
  return { url_class, blank: url_class === 'blank', wait_ms: Number.isFinite(startedAt) ? Math.max(0, now - startedAt) : null, other_report_runs: Math.max(0, running - 1) };
}
export function viewerShape(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  const url_class = ['none', 'blank', 'report_viewer', 'other', 'closed', 'unknown'].includes(v.url_class) ? v.url_class : 'unknown';
  return { url_class, blank: url_class === 'blank', wait_ms: Number.isSafeInteger(v.wait_ms) && v.wait_ms >= 0 ? Math.min(3600000, v.wait_ms) : null, other_report_runs: Number.isSafeInteger(v.other_report_runs) && v.other_report_runs >= 0 ? Math.min(64, v.other_report_runs) : 0 };
}
