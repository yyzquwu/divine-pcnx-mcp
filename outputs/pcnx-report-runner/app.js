const $ = id => document.getElementById(id);
const key = new URLSearchParams(location.hash.slice(1)).get('token');
if (key) { sessionStorage.setItem('pcnx-token', key); history.replaceState(null, '', '/'); }
const token = sessionStorage.getItem('pcnx-token') || '';
let active = false, latest, catalog = [];
let saved, workerReviewGeneration, statusRequest = 0;
async function savedStatus() {
  try {
    const {snapshots} = await (await api('/api/data/snapshots')).json();
    saved = snapshots.find(b => b.report === 'census' && b.filters.programs.length === 1 && b.filters.programs[0] === 'ALL');
    $('saved-state').textContent = !saved ? 'No saved data' : saved.stale ? 'Needs refresh' : 'Validated';
    $('saved-summary').textContent = saved ? `${saved.records.toLocaleString()} admission record${saved.records === 1 ? '' : 's'} · ${saved.unique_clients.toLocaleString()} unique client${saved.unique_clients === 1 ? '' : 's'}` : 'Refresh the census to save a validated copy for quick queries and downloads.';
    $('saved-source').textContent = saved ? `Downloaded ${new Date(saved.generated_at).toLocaleString()}. Admission-date request: ${saved.coverage_start} to ${saved.coverage_end}. ${saved.warnings.join(' ')}${saved.stale ? ' Previous data is retained; check the latest refresh before using it.' : ''}` : '';
    $('saved-download').hidden = !saved;
  } catch(e) { $('saved-state').textContent = 'Unavailable'; $('saved-summary').textContent = e.message; }
}
function reportChanged() {
  const r = catalog.find(r => r.id === $('report').value);
  if (!r) return;
  $('report-purpose').textContent = r.purpose;
  $('scope').disabled = !!r.agency_wide;
  if (r.agency_wide) { $('scope').value = 'all'; $('program-list').hidden = true; }
  $('date-hint').textContent = `Dates filter: ${r.date_basis}.`;
  $('basis-wrap').hidden = !r.date_bases;
  $('date-basis').replaceChildren();
  for (const [value, label] of Object.entries(r.date_bases || {})) $('date-basis').add(new Option(label, value));
}
$('report').onchange = reportChanged;
async function api(url, body) {
  const r = await fetch(url, { method: body ? 'POST' : 'GET', headers: { 'X-PCNX-Token': token, ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  if (!r.ok) throw new Error((await r.json()).message);
  return r;
}
async function status() {
  const request = ++statusRequest;
  try {
    const s = await (await api('/api/status')).json();
    if (request !== statusRequest) return;
    $('status').textContent = ({ ready: 'Ready to export', closed: s.auto_sign_in ? 'Automatic sign-in configured' : 'Not connected', sign_in_required: 'Sign-in needed', wrong_provider: 'Select Divine Healthcare', review_required: 'PCNX dialog open: review', report_review_required: 'PCNX review required', running: 'Export in progress' })[s.state];
    if (s.hold?.reason === 'sign_in') $('status').textContent = 'Waiting for PCNX Home';
    workerReviewGeneration = s.worker_review?.generation;
    $('worker-review-ack').hidden = !workerReviewGeneration;
    $('open').textContent = workerReviewGeneration ? 'Open PCNX for review' : 'Connect PCNX';
    const reports=[...new Set(s.worker_review?.jobs?.map(j=>catalog.find(r=>r.id===j.report)?.title??j.report).filter(Boolean))];
    const guidance=s.worker_review?.message ?? (s.hold?.reason === 'sign_in' ? s.hold.next_step : s.message);
    $('session-message').textContent = reports.length ? `${guidance} Affected reports include ${reports.join(', ')}.` : guidance;
    $('run').disabled = active;
  } catch (e) { if (request !== statusRequest) return; $('status').textContent = 'Connection unavailable'; $('session-message').textContent = e.message; $('run').disabled = true; }
  await savedStatus();
}
function message(text, error = false) { $('job').textContent = text; $('job').classList.toggle('error', error); }
async function download() {
  try {
    const r = await api(latest.download_url);
    const url = URL.createObjectURL(await r.blob());
    const a = document.createElement('a'); a.href = url; a.download = latest.result.name; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  } catch (e) { message(e.message, true); }
}
$('download').onclick = download;
$('saved-download').onclick = async () => { if(saved){latest=await (await api(`/api/jobs/${saved.id}`)).json(); await download();} };
$('census-refresh').onclick = async () => {
  $('census-refresh').disabled = true;
  try {
    latest = await (await api('/api/data/refresh',{ report:'census',start_date:'2000-01-01',end_date:localDate(new Date()),programs:['ALL'],max_age_minutes:0 })).json();
    while(['queued','running'].includes(latest.state)) {
      message(latest.message); await new Promise(r=>setTimeout(r,2000));
      latest=await (await api(`/api/jobs/${latest.id}`)).json();
    }
    message(latest.message,latest.state !== 'complete'); await status();
  } catch(e) { message(e.message,true); }
  finally { $('census-refresh').disabled=false; }
};
$('refresh').onclick = status;
$('open').onclick = async () => {
  $('open').disabled = true;
  // 0.18.43: a person's click. The browser adds same-origin Origin and Sec-Fetch-Site headers, which the server requires
  // together with attended:true before it bypasses the automatic sign-in latch and budget.
  try {
    if(workerReviewGeneration)await api('/api/session/worker-review',{action:'open',generation:workerReviewGeneration});
    else await api('/api/session/open',{attended:true});
    await status();
  }
  catch (e) { message(e.message, true); }
  finally { $('open').disabled = false; }
};
$('worker-review-ack').onclick = async () => {
  const generation=workerReviewGeneration;
  if(!generation||!window.confirm('Have you reviewed the affected work in PCNX and returned the dedicated window to authenticated Home?'))return;
  $('worker-review-ack').disabled=true;
  try{
    await api('/api/session/worker-review',{action:'acknowledge',generation});
    message('Lost worker review acknowledged.');
  }catch(e){message(e.message,true);}
  finally{await status();$('worker-review-ack').disabled=false;}
};
$('scope').onchange = () => { $('program-list').hidden = $('scope').value === 'all'; };
$('form').onsubmit = async e => {
  e.preventDefault();
  const selected = $('scope').value === 'all' ? ['ALL'] : [...document.querySelectorAll('#programs input:checked')].map(i => i.value);
  if (!selected.length) { message('Select at least one program.', true); return; }
  active = true; $('run').disabled = true; $('download').hidden = true;
  try {
    latest = await (await api('/api/reports/export', { report: $('report').value, start_date: $('start').value, end_date: $('end').value, programs: selected, format: $('format').value, ...(!$('basis-wrap').hidden ? { date_basis: $('date-basis').value } : {}) })).json();
    while (['queued','running'].includes(latest.state)) {
      message(latest.message);
      await new Promise(r => setTimeout(r, 2000));
      latest = await (await api(`/api/jobs/${latest.id}`)).json();
    }
    message(latest.message, latest.state === 'failed');
    if (latest.state === 'complete') { $('download').hidden = false; await download(); }
  } catch (e) { message(e.message, true); }
  finally { active = false; await status(); }
};
const today = new Date();
const localDate = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
$('end').value = localDate(today);
$('start').value = `${localDate(today).slice(0, 7)}-01`;
try {
  const cfg = await (await api('/api/reports')).json();
  catalog = cfg.reports;
  for (const r of catalog) $('report').add(new Option(r.title, r.id));
  reportChanged();
  for (const name of cfg.programs) {
    const label = document.createElement('label'), input = document.createElement('input');
    input.type = 'checkbox'; input.value = name; label.append(input, document.createTextNode(name)); $('programs').append(label);
  }
} catch (e) { message(e.message, true); }
await status();
setInterval(status, 10000);
