import './test-routing-exemption.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createTestServer as createServer} from './test-vault.mjs';
import {Runner,ReportError,origin,DIALOG_SELECTOR} from './report.mjs';

// A synthetic signed-in PCNX page. With a dialog open, Logout drops out of role queries (as PCNX's modal does) while the banner
// stays in the page text. Every click and fill is recorded.
function modalPage({dialog = 'Start Date is required.', banner = true, logout = !dialog} = {}) {
  const st = {dialog, banner, logout, clicks: [], fills: [], loads: 0};
  const text = () => (st.banner ? 'AVPM | DIVI | Synthetic Provider\n' : 'Locked\n') + (st.dialog || '');
  const page = {
    on() {}, off() {}, opener: async () => null, isClosed: () => false, bringToFront: async () => {},
    url: () => origin + '/#/home',
    getByRole: (role, o = {}) => ({ isVisible: async () => (o.name === 'Logout' ? st.logout : o.name === 'Discard' ? false : true), isEnabled: async () => true, count: async () => 0, click: async () => { st.clicks.push(o.name); } }),
    getByText: () => ({ last: () => ({ isVisible: async () => false, click: async () => { st.clicks.push('text'); } }) }),
    locator: s => ({
      count: async () => (s === DIALOG_SELECTOR && st.dialog ? 1 : 0), isVisible: async () => false,
      first: () => ({ innerText: async () => st.dialog || '' }), innerText: async () => text(), fill: async v => { st.fills.push(v); }
    })
  };
  return { st, page };
}
function runnerFor(page) {
  const r = new Runner('unused');
  const st = { loads: 0 };
  Object.assign(r, { ctx: { pages: () => [page] }, page, headless: true, loadCount: st, auth: { saved: true, cfg: { headless: true, reuse_session: false }, vault: { load: async () => { st.loads++; return { username: 'synthetic.user@example.test', password: 'synthetic-password' }; } } } });
  return r;
}

test('a signed-in page behind the missing Start Date dialog is a review state, not sign-in required', async () => {
  const { st, page } = modalPage();
  const r = runnerFor(page);
  const s = await r.status();
  assert.equal(s.state, 'review_required'); assert.equal(s.review.kind, 'start_date_dialog'); assert.equal(s.review.signed_in_behind_dialog, true);
  assert.doesNotMatch(s.message, /sign in to|sign-in needed|verification/i); assert.match(s.message, /without discarding or submitting/);
  await assert.rejects(r.open({ interactive: false }), e => e instanceof ReportError && e.code === 'REPORT_DATE_REVIEW_REQUIRED' && e.status === 409);
  await assert.rejects(r.open({ interactive: true }), e => e.code === 'REPORT_DATE_REVIEW_REQUIRED');
  assert.equal(r.loadCount.loads, 0, 'the saved login was never read'); assert.deepEqual(st.fills, []); assert.deepEqual(st.clicks, []);
  assert.equal(r.passwordSubmission ?? null, null);
  await assert.rejects(r.acquireReportPage({ form: 'x', form_id: 'y' }), e => e.code === 'REPORT_DATE_REVIEW_REQUIRED');
});

test('any other dialog over the signed-in page is an open-form review state that is preserved', async () => {
  const { st, page } = modalPage({ dialog: 'Are you sure you want to leave this form?' });
  const r = runnerFor(page);
  assert.equal((await r.status()).state, 'review_required'); assert.equal((await r.status()).review.kind, 'dialog_open');
  await assert.rejects(r.open({ interactive: false }), e => e.code === 'UNEXPECTED_OPEN_FORM');
  assert.deepEqual(st.clicks, []); assert.equal(r.loadCount.loads, 0);
});

test('a truly signed-out page, a Locked page behind a dialog without the Divine banner, and a clean Home are unchanged', async () => {
  const out = modalPage({ dialog: '', banner: false, logout: false });
  assert.equal((await runnerFor(out.page).status()).state, 'sign_in_required');
  const noBanner = modalPage({ dialog: 'Session timeout', banner: false, logout: false });
  assert.equal((await runnerFor(noBanner.page).status()).state, 'sign_in_required');
  const clean = modalPage({ dialog: '', banner: true, logout: true });
  const r = runnerFor(clean.page);
  assert.equal((await r.status()).state, 'ready'); assert.equal((await r.status()).review, undefined);
});

test('an existing sign-in hold over a dialog is shown as a dialog review and automatic recovery does nothing', async () => {
  let connects = 0, modal = false;
  const runner = {
    status: async () => ({ state: modal ? 'review_required' : 'sign_in_required' }), close: async () => {}, canConnect: async () => true, canAutoSignIn: async () => true,
    modalHint: false, modalError: async () => { runner.modalHint = modal; return modal ? new ReportError('REPORT_DATE_REVIEW_REQUIRED', 'review', 409) : null; },
    connect: async () => { connects++; throw new ReportError('SIGN_IN_REQUIRED', 'locked', 409); }
  };
  const stateDir = await mkdtemp(path.join(tmpdir(), 'pcnx-modal-')), downloads = path.join(stateDir, 'downloads'); await mkdir(downloads);
  const app = await createServer({ port: 0, stateDir, downloads, runner, alertWebhook: '', autoRecoverDelays: [60, 60, 60], autoRecoverPollMs: 10 });
  try {
    const h = { 'X-PCNX-Token': app.token }, status = () => fetch(app.base + '/api/status', { headers: h }).then(x => x.json());
    const res = await fetch(app.base + '/api/session/open', { method: 'POST', headers: { ...h, 'Content-Type': 'application/json' }, body: JSON.stringify({ interactive: false }) });
    assert.equal(res.status, 409); assert.equal((await res.json()).code, 'SIGN_IN_REQUIRED'); assert.equal(connects, 1);
    modal = true; runner.modalHint = true;
    let s = await status(); const end = Date.now() + 5000;
    // 0.18.45 (H): recovery never stops; a dialog makes it wait (auto_recovery.waiting) and route nothing.
    while (Date.now() < end && s.hold?.auto_recovery?.waiting !== 'dialog_open') { await new Promise(x => setTimeout(x, 20)); s = await status(); }
    assert.equal(s.hold.auto_recovery.waiting, 'dialog_open'); assert.equal(s.hold.auto_recovery.stopped, null); assert.equal(s.hold.dialog_open, true);
    assert.match(s.hold.next_step, /Do not discard or submit anything/); assert.doesNotMatch(s.hold.next_step, /complete sign-in/i);
    await new Promise(x => setTimeout(x, 250));
    assert.equal(connects, 1, 'recovery made no further connect attempt behind the dialog');
  } finally { await app.close(); await rm(stateDir, { recursive: true, force: true }); }
});

test('Connect PCNX over the missing-date dialog starts the report review hold, never a sign-in hold', async () => {
  const runner = { status: async () => ({ state: 'review_required' }), close: async () => {}, canConnect: async () => true, connect: async () => { throw new ReportError('REPORT_DATE_REVIEW_REQUIRED', 'review', 409); } };
  const stateDir = await mkdtemp(path.join(tmpdir(), 'pcnx-modal-')), downloads = path.join(stateDir, 'downloads'); await mkdir(downloads);
  const app = await createServer({ port: 0, stateDir, downloads, runner, alertWebhook: '' });
  try {
    const h = { 'X-PCNX-Token': app.token };
    const res = await fetch(app.base + '/api/session/open', { method: 'POST', headers: { ...h, 'Content-Type': 'application/json' }, body: JSON.stringify({ interactive: false }) });
    assert.equal(res.status, 409); assert.equal((await res.json()).code, 'REPORT_DATE_REVIEW_REQUIRED');
    const s = await (await fetch(app.base + '/api/status', { headers: h })).json();
    assert.equal(s.hold.reason, 'report_review'); assert.equal(s.paused_for_report_review, true); assert.equal(s.hold.auto_recovery, undefined);
  } finally { await app.close(); await rm(stateDir, { recursive: true, force: true }); }
});
