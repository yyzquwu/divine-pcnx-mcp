import { origin } from '../report.mjs';
import { clients } from './report-data.mjs';
import { escapeMarkup } from './report-format.mjs';

const searchPath = '/sim/client-search';
export const admissionForm = 'Admission (Outpatient)';
export const admissionHash = '#/form/admission-client-search';
const birthdays = { '000901': '01/02/1990', '000902': '02/03/1991' };
export const homeClients = clients.filter(({ id }) => Object.hasOwn(birthdays, id))
  .map(client => ({ ...client, dob: birthdays[client.id] }));
const [alpha] = homeClients;
const admissionClients = [
  ...homeClients,
  { id: '901', name: alpha.name, dob: alpha.dob },
  { id: '000903', name: 'Synthetic, Gamma Q', dob: '03/04/1992' },
  { id: '000904', name: alpha.name, dob: '04/05/1993' }
];

export function weekdaySearchClients({ clients, admissionOnly, admissions, notes }) {
  const episodes = Map.groupBy(admissions, row => row.id);
  const activity = Map.groupBy(notes, row => row.id);
  const home = [...clients.values()].map(client => ({
    ...client,
    episodes: episodes.get(client.id).map(({ episode, admission, discharge }) => ({ id: episode, admit: admission, discharge })),
    day: activity.get(client.id)?.map(row => row.day).sort().at(-1) ?? episodes.get(client.id).at(-1).billed
  }));
  return { home, admission: [...home, ...admissionOnly] };
}

export function clientSearchRows(rows = homeClients) {
  return rows.map(({ id, name }) => `<tr hidden data-client="${id}">
<td><a href="#/clients?patid=${id}">${escapeMarkup(name)} (${id})</a></td></tr>`).join('');
}

export function admissionSurface() {
  return `<template id="admission-client-search">
<h4>Opening: ${admissionForm} [Read-only]</h4>
<h4>Client Search</h4>
<form>
  <label>Last Name <input id="last" required></label>
  <label>First Name <input id="first"></label>
  <label>Date of Birth <input id="dob"></label>
  <button id="nx-admission-search-search" type="submit">Search</button>
  <button id="nx-admission-search-cancel" type="button">Cancel</button>
</form>
<table>
  <thead><tr><th>Name</th><th>ID</th><th>Date Of Birth</th></tr></thead>
  <tbody></tbody>
</table>
<div class="p-paginator" hidden><button class="p-paginator-next" type="button">Next Page</button></div>
</template>`;
}

export function bindAdmission(surface, endpoint, pageSize) {
  const form = surface.querySelector('form');
  const table = surface.querySelector('table');
  const body = table.tBodies[0];
  const pager = surface.querySelector('.p-paginator');
  const next = pager.querySelector('button');
  let rows = [], index = 0;
  const render = () => {
    body.replaceChildren();
    for (const row of rows.slice(index, index + pageSize)) {
      const tr = body.insertRow();
      for (const value of [row.name, row.id, row.dob]) tr.insertCell().textContent = value;
    }
    if (!rows.length) {
      const cell = body.insertRow().insertCell();
      cell.colSpan = 3;
      cell.textContent = 'No records found';
    }
    pager.hidden = rows.length <= pageSize;
    next.disabled = index + pageSize >= rows.length;
  };
  next.onclick = () => { index += pageSize; render(); };
  form.querySelector('#nx-admission-search-cancel').onclick = () => { location.hash = '#/home'; };
  form.onsubmit = async event => {
    event.preventDefault();
    const query = new URLSearchParams(['last', 'first', 'dob'].map(id => [id, form.querySelector('#' + id).value]));
    table.setAttribute('aria-busy', 'true');
    try {
      const response = await fetch(endpoint + '?' + query);
      if (!response.ok) return;
      rows = await response.json();
      index = 0;
      render();
    } finally {
      table.removeAttribute('aria-busy');
    }
  };
}

export const admissionEndpoint = origin + searchPath;

export async function installClientSearchRoutes(context, authenticated, searchClients = admissionClients) {
  await context.route(url => url.origin === origin && url.pathname === searchPath, async route => {
    const request = route.request();
    if (request.method() !== 'GET' || !['fetch', 'xhr'].includes(request.resourceType()) ||
        !await authenticated()) return route.fallback();
    const query = new URL(request.url()).searchParams;
    const last = (query.get('last') ?? '').trim().toLowerCase();
    const first = (query.get('first') ?? '').trim().toLowerCase();
    const dob = (query.get('dob') ?? '').trim();
    const rows = searchClients.filter(client => {
      const [surname, given] = client.name.toLowerCase().split(', ');
      return last && surname.startsWith(last) && given.startsWith(first) && (!dob || client.dob === dob);
    }).map(({ name, id, dob }) => ({ name, id, dob }));
    await route.fulfill({ json: rows, headers: { 'cache-control': 'no-store' } });
  });
}
