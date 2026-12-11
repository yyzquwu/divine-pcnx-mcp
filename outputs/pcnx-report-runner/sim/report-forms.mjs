import { reports } from '../catalog.mjs';
import { programs, provider } from '../report.mjs';
import { billingSpecs, checks } from './report-billing.mjs';
import { escapeMarkup } from './report-format.mjs';
import { admissionEndpoint, admissionForm, admissionHash, admissionSurface, bindAdmission, clientSearchRows } from './client-search.mjs';
import { bindChart, chartTemplates } from './client-chart.mjs';
import { bindChartDocuments, documentCategory } from './chart-documents.mjs';
import { bindPrintout, printoutSpecs, printoutTemplate } from './printouts.mjs';

export const reportSpecs = new Map(reports.map(spec => [spec.id, spec]));
export const viewerOrigin = 'https://lasapcnx.netsmartcloud.com';
export const viewerPath = '/AvatarNX-ReportViewer/View.aspx';

const option = (value, text, report) => `<button type="button" role="option" aria-selected="false" data-value="${escapeMarkup(value)}"${report ? ` data-report="${escapeMarkup(report)}"` : ''}>${escapeMarkup(text)}</button>`;
const control = (label, name) => `<label>${escapeMarkup(label)}<input aria-label="${escapeMarkup(label)}" name="${name}"></label>`;
const action = (label, action) => `<button type="button" aria-label="${escapeMarkup(label)} ${action}" data-action="${action}">${action}</button>`;
const dropdown = (label, name, values, initial = '') => `<div class="p-dropdown" data-field="${name}">
<input role="combobox" aria-label="${escapeMarkup(label)}" aria-expanded="false"${name === 'check' ? ' aria-controls="sim-check-list"' : ''} readonly>
<span class="p-dropdown-label">${escapeMarkup(initial)}</span>
<button type="button" aria-label="dropdown trigger">Choose ${escapeMarkup(label)}</button>
<div role="listbox"${name === 'check' ? ' id="sim-check-list"' : ''} hidden>${values.map(item => option(...item)).join('')}</div>
</div>`;

function reportForm(variants) {
  const [spec] = variants;
  const choices = spec.choices?.map(([label, value]) => {
    const values = new Map(variants.flatMap(variant => variant.choices.filter(([name]) => name === label)
      .map(([, text]) => [text, variant.id])));
    return dropdown(label, 'choice', values.size > 1 ? [...values].map(([text, id]) => [text, text, id]) : [[value, value]]);
  }) ?? [];
  if (spec.reporting_criteria) choices.push(dropdown('Report Criteria', 'criteria', [[spec.reporting_criteria, spec.reporting_criteria]]));
  if (spec.date_bases) choices.push(dropdown(spec.basis_label ?? 'Date Selector', 'basis', Object.entries(spec.date_bases)));
  if (spec.choice) choices.push(dropdown(spec.choice.group, 'choice', [['Detail', 'Detail'], ['Summary', 'Summary']]));
  if (spec.mode) choices.push(dropdown(spec.mode.group, 'mode', [['All', 'All'], ['Date Range', 'Date Range']]));
  if (spec.per_check) choices.push(dropdown(spec.checks, 'check', []));
  const isBilling = billingSpecs.has(spec.id);
  const programScope = spec.id === 'authorization-status' ? 'BLANK' : !spec.program || spec.all_blank ? 'ALL' : '';
  return `<form data-blank-scope="${programScope}"${spec.future_dates ? ' data-future-dates' : ''}${isBilling ? ' data-billing' : ''}>
<h1>${escapeMarkup(spec.form)}</h1>
${isBilling ? dropdown(spec.provider, 'provider', [[provider, provider]]) : `<fieldset data-field="provider"><legend>${escapeMarkup(spec.provider)}</legend>${action(spec.provider, 'Clear')}
  <div role="listbox">${option(provider, provider)}</div>
</fieldset>`}
${spec.program ? `<fieldset data-field="programs" hidden><legend>${escapeMarkup(spec.program)}</legend>${action(spec.program, 'Clear')}${action(spec.program, 'All')}
  <div role="listbox" aria-multiselectable="true">${programs.map(name => option(name, name)).join('')}</div>
</fieldset>` : ''}
${spec.patient ? control(spec.patient, 'patient') : ''}
${(spec.clear ?? []).map(label => action(label, 'Clear')).join('')}
${choices.join('')}
${Object.values(spec.default_controls ?? {}).map(label => dropdown(label, 'default', [], 'All')).join('')}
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
  <p>${escapeMarkup(spec.form)} has completed. Do you wish to return to form?</p>
  <button type="button">Yes</button><button type="button">No</button>
</div>
</form>`;
}

function bindForm(form, report, viewer, checks, fault) {
  const field = name => form.querySelector(`[data-field="${name}"]`);
  const options = element => [...element.querySelectorAll('[role="option"]')];
  const picked = element => options(element).filter(button => button.classList.contains('ui-state-highlight')).map(button => button.dataset.value);
  const select = (button, selected) => {
    button.classList.toggle('ui-state-highlight', selected);
    button.setAttribute('aria-selected', selected);
  };
  const provider = field('provider'), programs = field('programs');
  const isBilling = form.hasAttribute('data-billing');
  if (!isBilling) {
    const providerOption = options(provider)[0];
    providerOption.onclick = () => {
      select(providerOption, true);
      if (programs) programs.hidden = false;
    };
    provider.querySelector('[data-action="Clear"]').onclick = () => {
      select(providerOption, false);
      if (programs) {
        programs.hidden = true;
        options(programs).forEach(button => select(button, false));
      }
    };
  }
  if (programs) {
    for (const button of options(programs)) button.onclick = () => select(button, !button.classList.contains('ui-state-highlight'));
    for (const button of programs.querySelectorAll('[data-action]')) {
      button.onclick = () => options(programs).forEach(item => select(item, button.dataset.action === 'All'));
    }
  }
  const { start, end, patient } = form.elements;
  const iso = input => input.value.replace(/^(\d{2})\/(\d{2})\/(\d{4})$/, '$3-$1-$2');
  for (const dropdown of form.querySelectorAll('.p-dropdown')) {
    const list = dropdown.querySelector('[role="listbox"]');
    const combo = dropdown.querySelector('[role="combobox"]');
    const show = open => {
      list.hidden = !open;
      combo.setAttribute('aria-expanded', open);
      dropdown.classList.toggle('p-dropdown-open', open);
    };
    const choose = item => {
      dropdown.querySelector('.p-dropdown-label').textContent = item.textContent;
      dropdown.dataset.value = item.dataset.value;
      if (item.dataset.report) report = item.dataset.report;
      show(false);
    };
    dropdown.querySelector('button').onclick = () => {
      if (list.hidden && dropdown.dataset.field === 'check') {
        const records = checks.filter(row => iso(start) <= row.date && row.date <= iso(end));
        list.setAttribute('aria-setsize', records.length);
        list.replaceChildren(...records.map(({ number }) => {
          const button = document.createElement('button');
          button.type = 'button';
          button.setAttribute('role', 'option');
          button.textContent = button.dataset.value = number;
          button.onclick = () => choose(button);
          return button;
        }));
        if (!records.length) {
          const empty = document.createElement('p');
          empty.className = 'p-dropdown-empty-message';
          empty.textContent = 'No results found';
          list.append(empty);
        }
      }
      show(list.hidden);
    };
    combo.onkeydown = event => { if (event.key === 'Escape') show(false); };
    for (const item of options(list)) item.onclick = () => choose(item);
  }
  const warning = form.querySelector('[data-warning]');
  let forceWarning = !isBilling && fault === 'report-date-warning';
  end.onchange = () => {
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    const future = form.hasAttribute('data-future-dates') ? [start, end].some(input => iso(input) > today)
      : field('basis')?.dataset.value === 'authorization-end' && iso(end) > today;
    const trigger = forceWarning && /^\d{4}-\d{2}-\d{2}$/.test(iso(end));
    if (trigger) forceWarning = false;
    warning.hidden = !(future || trigger);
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
    if ((!isBilling && !picked(provider).length) || patient?.value || [...form.querySelectorAll('.p-dropdown:not([data-field="default"])')].some(item => !item.dataset.value)) return;
    const sites = programs ? picked(programs) : [];
    const blankScope = form.dataset.blankScope;
    if (!sites.length && !blankScope) return;
    const params = new URLSearchParams({ report, start_date: iso(start), end_date: iso(end) });
    if (field('basis')) params.set('date_basis', field('basis').dataset.value);
    if (field('check')) params.set('check', field('check').dataset.value);
    if (!isBilling) for (const site of sites.length ? sites : [blankScope]) params.append('programs', site);
    window.open(viewer + '?' + params, '_blank');
    returned.hidden = false;
  };
}

function bindHome(viewer, checks, admission, documentCategory, fault) {
  const search = document.querySelector('#homeviewSearchText');
  const results = [...document.querySelectorAll('#home-search-results tr')];
  const noResults = document.querySelector('#home-results');
  const unpad = value => value.replace(/^0+(?=\d)/, '');
  const update = () => {
    const query = search.value.trim().toLowerCase();
    const clientQuery = query.replace(/\s*,\s*/g, ', ');
    for (const row of results) {
      const label = row.querySelector('a').textContent.toLowerCase();
      const id = row.dataset.client;
      const name = id && label.replace(/ \(\d+\)$/, '');
      row.hidden = !query || (id && /^\d+$/.test(query)
        ? unpad(id) !== unpad(query)
        : !label.includes(id ? clientQuery : query) &&
          !(name && name.split(', ').reverse().join(' ').includes(clientQuery)));
    }
    noResults.hidden = !query || results.some(row => !row.hidden);
  };
  const surface = document.querySelector('#report-surface');
  let patient;
  const display = () => {
    const previousPatient = patient;
    patient = undefined;
    const id = location.hash.match(/^#\/form\/([a-z0-9-]+)$/)?.[1];
    const patid = location.hash.match(/^#\/clients\?patid=(\d+)$/)?.[1];
    const template = location.hash === admission.hash ? document.querySelector('#admission-client-search')
      : patid ? document.querySelector(`#client-${patid}`) : id && document.querySelector(`#form-${id}`);
    document.querySelector('#sim-home').hidden = !!template && !patid;
    search.value = '';
    update();
    surface.replaceChildren();
    if (template) {
      surface.append(template.content.cloneNode(true));
      if (location.hash === admission.hash) bindAdmission(surface, admission.endpoint, admission.pageSize);
      else if (patid) {
        patient = { id: patid, label: surface.querySelector('[aria-label="Client Name"]').textContent };
        bindChart(surface, documentCategory);
      } else if (surface.querySelector('[data-printout]')) bindPrintout(surface.querySelector('form'), id, viewer, previousPatient);
      else bindForm(surface.querySelector('form'), id, viewer, checks, fault);
    }
  };
  for (const row of results.filter(row => row.dataset.client || row.hasAttribute('data-admission'))) {
    row.querySelector('td').onclick = () => { location.hash = row.querySelector('a').hash; };
  }
  search.addEventListener('input', update);
  window.addEventListener('hashchange', display);
  if (fault === 'discard-form' && location.hash === '#/home') {
    history.replaceState(null, '', '#/form/census');
  }
  display();
}

export function homeReports(clients, fault) {
  const groups = [...Map.groupBy([...reportSpecs.values(), ...billingSpecs.values()], spec => spec.form).values()];
  const admission = { hash: admissionHash, endpoint: admissionEndpoint, pageSize: clients === undefined ? 1 : 50 };
  return `<section id="sim-home">
<h1>Home</h1>
<label for="homeviewSearchText">What can I help you find?</label>
<input id="homeviewSearchText" type="text" placeholder="What can I help you find?">
<p id="home-results" role="status" hidden>No matching forms in the simulator.</p>
<table id="home-search-results"><tbody>${[...groups.map(([spec]) => spec), ...printoutSpecs].map(spec => `<tr hidden><td>
  <a href="#/form/${spec.id}">${escapeMarkup(spec.form)}</a><button aria-label="Undock ${escapeMarkup(spec.form)}">Undock</button>
</td></tr>`).join('')}
<tr hidden data-admission><td><a href="${admissionHash}">${admissionForm}</a></td>
  <td><button aria-label="Undock ${admissionForm}">Undock</button></td></tr>
${clientSearchRows(clients)}</tbody></table>
</section>
<div id="report-surface"></div>
${groups.map(group => `<template id="form-${group[0].id}">${reportForm(group)}</template>`).join('')}
${printoutSpecs.map(printoutTemplate).join('')}
${admissionSurface()}
${chartTemplates(clients)}
<script>${bindForm}
${bindAdmission}
${bindChartDocuments}
${bindChart}
${bindPrintout}
(${bindHome})(${JSON.stringify(viewerOrigin + viewerPath)}, ${JSON.stringify(checks.map(({ number, date }) => ({ number, date })))},
  ${JSON.stringify(admission)}, ${JSON.stringify(documentCategory)}${fault ? ', ' + JSON.stringify(fault) : ''});</script>`;
}
