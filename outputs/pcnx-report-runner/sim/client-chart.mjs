import { dateText } from '../report.mjs';
import { homeClients } from './client-search.mjs';
import { documentFixtures } from './chart-documents.mjs';
import { escapeMarkup } from './report-format.mjs';

const categories = ['Patient Information', 'Admission/Intake', 'CalOMS', 'Financial Eligibility',
  'Clinical Documentation', 'Discharge', 'ROI', 'Historical Forms'];
const assessmentColumns = ['PATID', 'Assessment', 'Provider', 'Created on', 'Date Finalized',
  'Finalized By', 'Status', 'Actual Level of Care'];
const provider = 'SYNTHETIC PROVIDER';

function episodes(client) {
  const current = { id: '01', admit: client.admission, discharge: client.discharge };
  return client.id === '000901'
    ? [{ id: '01', admit: '2025-01-06', discharge: '2025-02-12' }, { ...current, id: '02' }]
    : [current];
}

function episodeOptions(client) {
  return (client.episodes ?? episodes(client)).map(({ id, admit, discharge }) =>
    `<option value="episode-${id}">Episode # ${id} Admit : ${dateText(admit)} Discharge : ${discharge ? dateText(discharge) : 'None'} Program : ${provider}</option>`
  ).join('') + '<option value="all">All Episodes</option>';
}

export function chartTemplates(clients = homeClients) {
  return clients.map(client => {
    const { id, name, dob, day } = client;
    const options = episodeOptions(client);
    const documents = documentFixtures(client);
    const assessments = id === '000901' ? [
      { episode: 'episode-01', cells: [id, 'Synthetic ASAM', provider, '01/06/2025', '01/06/2025', 'Synthetic Reviewer', 'Final', '1.0'] },
      { episode: 'episode-02', cells: [id, 'Synthetic ASAM', provider, dateText(day), dateText(day), 'Synthetic Reviewer', 'Final', '2.1'] }
    ] : [];
    return `<template id="client-${id}">
<header role="banner">
  <table><tbody>
    <tr><td><a aria-label="Client Name" href="#/clients?patid=${id}">${escapeMarkup(name)} (${id})</a></td></tr>
    <tr><td title="Date of Birth">${dob}</td></tr>
  </tbody></table>
  <select aria-label="Header Episode">${options}</select>
  <button role="tab" data-open-chart>All Doc/Chart</button>
</header>
<ul aria-label="Selected Client">
  <li>${escapeMarkup(name)} ID#: ${id} <button aria-label="Launch Chart Button" hidden>Launch</button></li>
</ul>
<section data-chart hidden>
  <div role="tablist">${categories.map((category, index) =>
    `<button role="tab" aria-selected="${index === 0}">${category}</button>`).join('')}</div>
  <section role="tabpanel" aria-label="${categories[0]}">${documents.grid}</section>
  ${documents.viewer}
</section>
<section data-assessments hidden>
  <label>Chart View Episode <select aria-label="Chart View Episode">${options}</select></label>
  <h2>Patient ASAM Finalization</h2>
  <button aria-label="Patient ASAM Finalization Refresh Widget">Refresh</button>
  <table>
    <thead><tr>${assessmentColumns.map(column => `<th>${column}</th>`).join('')}</tr></thead>
    <tbody>
      ${assessments.map(({ episode, cells }) => `<tr hidden data-episode="${episode}">${cells.map(cell => `<td>${escapeMarkup(cell)}</td>`).join('')}</tr>`).join('')}
      <tr data-empty><td colspan="${assessmentColumns.length}">No records found</td></tr>
    </tbody>
  </table>
</section>
</template>`;
  }).join('');
}

export function bindChart(surface, category) {
  const chart = surface.querySelector('[data-chart]');
  const panel = chart.querySelector('[role="tabpanel"]');
  const tabs = [...chart.querySelectorAll('[role="tab"]')];
  const resetDocuments = bindChartDocuments(chart, category);
  const assessments = surface.querySelector('[data-assessments]');
  const launch = surface.querySelector('[aria-label="Launch Chart Button"]');
  const headerEpisode = surface.querySelector('[aria-label="Header Episode"]');
  const chartEpisode = assessments.querySelector('select');
  const rows = [...assessments.querySelectorAll('[data-episode]')];
  const refresh = () => {
    for (const row of rows) row.hidden = chartEpisode.value !== 'all' && row.dataset.episode !== chartEpisode.value;
    assessments.querySelector('[data-empty]').hidden = rows.some(row => !row.hidden);
  };
  surface.querySelector('[data-open-chart]').onclick = () => {
    chart.hidden = false;
    assessments.hidden = true;
    launch.hidden = false;
  };
  for (const tab of tabs) tab.onclick = () => {
    for (const other of tabs) other.setAttribute('aria-selected', String(tab === other));
    panel.setAttribute('aria-label', tab.textContent);
    resetDocuments();
  };
  launch.onclick = () => {
    chartEpisode.value = headerEpisode.value;
    refresh();
    chart.hidden = true;
    assessments.hidden = false;
  };
  chartEpisode.onchange = refresh;
  assessments.querySelector('button').onclick = refresh;
}
