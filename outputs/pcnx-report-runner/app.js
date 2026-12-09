const $ = id => document.getElementById(id);
const key = new URLSearchParams(location.hash.slice(1)).get('token');
if (key) { sessionStorage.setItem('pcnx-token', key); history.replaceState(null, '', '/'); }
const token = sessionStorage.getItem('pcnx-token') || '';
let active = false, heldReportId, latestReport, catalog = [];
let saved;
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
  let s;
  try {
    s = await (await api('/api/status')).json();
    $('status').textContent = ({ ready: 'Ready to export', closed: s.auto_sign_in ? 'Automatic sign-in configured' : 'Not connected', sign_in_required: 'Sign-in needed', wrong_provider: 'Select Divine Healthcare', review_required: 'PCNX dialog open: review', running: 'Export in progress' })[s.state];
    if (s.hold?.reason === 'sign_in') $('status').textContent = 'Waiting for PCNX Home';
    $('session-message').textContent = s.hold?.reason === 'sign_in' ? s.hold.next_step : s.message;
    $('run').disabled = active || !!heldReportId;
  } catch (e) { $('status').textContent = 'Connection unavailable'; $('session-message').textContent = e.message; $('run').disabled = true; }
  await savedStatus();
  return s;
}
function message(text, error = false) { $('job').textContent = text; $('job').classList.toggle('error', error); }
async function download(job) {
  try {
    const r = await api(job.download_url);
    const url = URL.createObjectURL(await r.blob());
    const a = document.createElement('a'); a.href = url; a.download = job.result.name; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  } catch (e) { message(e.message, true); }
}
$('download').onclick = () => download(latestReport);
$('saved-download').onclick = async () => { if(saved) await download(await (await api(`/api/jobs/${saved.id}`)).json()); };
$('census-refresh').onclick = async () => {
  $('census-refresh').disabled = true;
  try {
    let job = await (await api('/api/data/refresh',{ report:'census',start_date:'2000-01-01',end_date:localDate(new Date()),programs:['ALL'],max_age_minutes:0 })).json();
    while(['queued','running'].includes(job.state)) {
      message(job.message); await new Promise(r=>setTimeout(r,2000));
      job=await (await api(`/api/jobs/${job.id}`)).json();
    }
    message(job.message,job.state !== 'complete'); await status();
  } catch(e) { message(e.message,true); }
  finally { $('census-refresh').disabled=false; }
};
async function trackReport(request) {
  active = true; $('run').disabled = true; $('open').disabled = true;
  try {
    let job = await (await request()).json();
    while (['queued','running'].includes(job.state)) {
      message(job.message);
      await new Promise(r => setTimeout(r, 2000));
      job = await (await api(`/api/jobs/${job.id}`)).json();
    }
    heldReportId = job.state === 'waiting_sign_in' ? job.id : undefined;
    message(job.message, job.state === 'failed');
    if (job.state === 'complete') { latestReport = job; $('download').hidden = false; await download(job); }
  } catch (e) { message(e.message, true); }
  finally { active = false; $('open').disabled = false; await status(); }
}
async function checkConnection() {
  if (heldReportId && !active) await trackReport(() => api(`/api/jobs/${heldReportId}`));
  else await status();
}
$('refresh').onclick = checkConnection;
$('open').onclick = async () => {
  $('open').disabled = true; $('refresh').disabled = true;
  // 0.18.43: a person's click. The browser adds same-origin Origin and Sec-Fetch-Site headers, which the server requires
  // together with attended:true before it bypasses the automatic sign-in latch and budget.
  try { await api('/api/session/open', { attended: true }); await checkConnection(); }
  catch (e) { message(e.message, true); }
  finally { $('open').disabled = false; $('refresh').disabled = false; }
};
$('scope').onchange = () => { $('program-list').hidden = $('scope').value === 'all'; };
$('form').onsubmit = async e => {
  e.preventDefault();
  if (active || heldReportId) return;
  const selected = $('scope').value === 'all' ? ['ALL'] : [...document.querySelectorAll('#programs input:checked')].map(i => i.value);
  if (!selected.length) { message('Select at least one program.', true); return; }
  $('download').hidden = true;
  await trackReport(() => api('/api/reports/export', { report: $('report').value, start_date: $('start').value, end_date: $('end').value, programs: selected, format: $('format').value, ...(!$('basis-wrap').hidden ? { date_basis: $('date-basis').value } : {}) }));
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
setInterval(async () => {
  if (active) return;
  const id = heldReportId;
  const connection = await status();
  if (id && id === heldReportId && !active && !connection?.hold && ['ready','running'].includes(connection?.state)) {
    await trackReport(() => api(`/api/jobs/${id}`));
  }
}, 10000);
