import { reportById } from '../catalog.mjs';
import { programs, provider } from '../report.mjs';
import { escapeMarkup } from './report-format.mjs';

export const reportSpecs = new Map(['census', 'authorization-status'].map(id => [id, reportById(id)]));
export const viewerOrigin = 'https://lasapcnx.netsmartcloud.com';
export const viewerPath = '/AvatarNX-ReportViewer/View.aspx';

const option = (value, text) => `<button type="button" role="option" aria-selected="false" value="${escapeMarkup(value)}">${escapeMarkup(text)}</button>`;
const control = (label, name) => `<label>${escapeMarkup(label)}<input aria-label="${escapeMarkup(label)}" name="${name}"></label>`;
const action = (label, action) => `<button type="button" aria-label="${escapeMarkup(label)} ${action}" data-action="${action}">${action}</button>`;
const dropdown = (label, name, values) => `<div class="p-dropdown" data-field="${name}">
<input role="combobox" aria-label="${label}" aria-expanded="false" readonly>
<span class="p-dropdown-label"></span>
<button type="button" aria-label="dropdown trigger">Choose ${label}</button>
<div role="listbox" hidden>${values.map(([id, text]) => option(id, text)).join('')}</div>
</div>`;

function reportForm(spec) {
  const choices = spec.choices?.map(([label, value]) => dropdown(label, 'choice', [[value, value]])) ?? [];
  if (spec.reporting_criteria) choices.push(dropdown('Report Criteria', 'criteria', [[spec.reporting_criteria, spec.reporting_criteria]]));
  if (spec.date_bases) choices.push(dropdown('Date Selector', 'basis', Object.entries(spec.date_bases)));
  return `<form>
<h1>${spec.form}</h1>
<fieldset data-field="provider"><legend>${spec.provider}</legend>${action(spec.provider, 'Clear')}
  <div role="listbox">${option(provider, provider)}</div>
</fieldset>
<fieldset data-field="programs" hidden><legend>${spec.program}</legend>${action(spec.program, 'Clear')}${action(spec.program, 'All')}
  <div role="listbox" aria-multiselectable="true">${programs.map(name => option(name, name)).join('')}</div>
</fieldset>
${control(spec.patient, 'patient')}${choices.join('')}
${control(spec.start, 'start')}${control(spec.end, 'end')}
<button type="button" data-discard>Discard</button>
<button type="submit" id="nxSubmitButton_${spec.form_id}">Process</button>
<div role="alertdialog" data-warning hidden>Future date entered.
  <button type="button" data-accept>OK</button><button type="button" data-cancel>Cancel</button>
</div>
<div role="alertdialog" data-missing hidden><h2>Processing Report</h2><p>The following fields are missing:</p>
  <p data-fields></p><button type="button" id="nx-error-dialog-ok-button">OK</button>
</div>
<div role="alertdialog" aria-label="Form Return" data-return hidden>
  <p>${spec.form} has completed. Do you wish to return to form?</p>
  <button type="button">Yes</button><button type="button">No</button>
</div>
</form>`;
}

function bindForm(form, report, viewer) {
  const field = name => form.querySelector(`[data-field="${name}"]`);
  const options = element => [...element.querySelectorAll('[role="option"]')];
  const picked = element => options(element).filter(button => button.classList.contains('ui-state-highlight')).map(button => button.value);
  const select = (button, selected) => {
    button.classList.toggle('ui-state-highlight', selected);
    button.setAttribute('aria-selected', selected);
  };
  const provider = field('provider'), programs = field('programs');
  const providerOption = options(provider)[0];
  providerOption.onclick = () => {
    select(providerOption, true);
    programs.hidden = false;
  };
  provider.querySelector('[data-action="Clear"]').onclick = () => {
    select(providerOption, false);
    programs.hidden = true;
    options(programs).forEach(button => select(button, false));
  };
  for (const button of options(programs)) button.onclick = () => select(button, !button.classList.contains('ui-state-highlight'));
  for (const button of programs.querySelectorAll('[data-action]')) {
    button.onclick = () => options(programs).forEach(item => select(item, button.dataset.action === 'All'));
  }
  for (const dropdown of form.querySelectorAll('.p-dropdown')) {
    const list = dropdown.querySelector('[role="listbox"]');
    const show = open => {
      list.hidden = !open;
      dropdown.querySelector('[role="combobox"]').setAttribute('aria-expanded', open);
    };
    dropdown.querySelector('button').onclick = () => show(list.hidden);
    for (const item of options(list)) item.onclick = () => {
      dropdown.querySelector('.p-dropdown-label').textContent = item.textContent;
      dropdown.dataset.value = item.value;
      show(false);
    };
  }
  const { start, end, patient } = form.elements;
  const iso = input => input.value.replace(/^(\d{2})\/(\d{2})\/(\d{4})$/, '$3-$1-$2');
  const warning = form.querySelector('[data-warning]');
  end.onchange = () => {
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    warning.hidden = !(field('basis')?.dataset.value === 'authorization-end' && iso(end) > today);
  };
  form.querySelector('[data-accept]').onclick = () => { warning.hidden = true; };
  form.querySelector('[data-cancel]').onclick = () => { warning.hidden = true; end.value = ''; };
  form.querySelector('[data-discard]').onclick = () => { location.hash = '/home'; };
  const returned = form.querySelector('[data-return]');
  const missing = form.querySelector('[data-missing]');
  missing.querySelector('button').onclick = () => { missing.hidden = true; };
  returned.querySelectorAll('button').forEach(button => {
    button.onclick = () => { returned.hidden = true; };
  });
  form.onsubmit = event => {
    event.preventDefault();
    if (!warning.hidden) return;
    const fields = [start, end].filter(input => !/^\d{2}\/\d{2}\/\d{4}$/.test(input.value));
    if (fields.length) {
      missing.querySelector('[data-fields]').textContent = fields.map(input => input.getAttribute('aria-label').replace(/ date$/, '')).join(' ');
      missing.hidden = false;
      return;
    }
    if (!picked(provider).length || patient.value || [...form.querySelectorAll('.p-dropdown')].some(item => !item.dataset.value)) return;
    const sites = picked(programs);
    if (!sites.length && report !== 'authorization-status') return;
    const params = new URLSearchParams({ report, start_date: iso(start), end_date: iso(end) });
    if (field('basis')) params.set('date_basis', field('basis').dataset.value);
    for (const site of sites.length ? sites : ['BLANK']) params.append('programs', site);
    window.open(viewer + '?' + params, '_blank');
    returned.hidden = false;
  };
}

function bindHome(viewer) {
  const search = document.querySelector('#homeviewSearchText');
  const results = [...document.querySelectorAll('#report-results tr')];
  const noResults = document.querySelector('#home-results');
  const update = () => {
    const query = search.value.trim().toLowerCase();
    for (const row of results) row.hidden = !query || !row.querySelector('a').textContent.toLowerCase().includes(query);
    noResults.hidden = !query || results.some(row => !row.hidden);
  };
  const surface = document.querySelector('#report-surface');
  const display = () => {
    const id = location.hash.match(/^#\/form\/([a-z-]+)$/)?.[1];
    const template = id && document.querySelector(`#form-${id}`);
    document.querySelector('#sim-home').hidden = !!template;
    surface.replaceChildren();
    if (template) {
      surface.append(template.content.cloneNode(true));
      bindForm(surface.querySelector('form'), id, viewer);
    } else {
      search.value = '';
      update();
    }
  };
  search.addEventListener('input', update);
  window.addEventListener('hashchange', display);
  display();
}

export function homeReports() {
  const specs = [...reportSpecs.values()];
  return `<section id="sim-home">
<h1>Home</h1>
<label for="homeviewSearchText">What can I help you find?</label>
<input id="homeviewSearchText" type="text" placeholder="What can I help you find?">
<p id="home-results" role="status" hidden>No matching forms in the simulator.</p>
<table id="report-results"><tbody>${specs.map(spec => `<tr hidden><td>
  <a href="#/form/${spec.id}">${spec.form}</a><button aria-label="Undock ${spec.form}">Undock</button>
</td></tr>`).join('')}</tbody></table>
</section>
<div id="report-surface"></div>
${specs.map(spec => `<template id="form-${spec.id}">${reportForm(spec)}</template>`).join('')}
<script>${bindForm}
(${bindHome})(${JSON.stringify(viewerOrigin + viewerPath)});</script>`;
}
