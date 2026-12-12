import { dateText } from '../report.mjs';
import { escapeMarkup } from './report-format.mjs';

export const documentCategory = 'Clinical Documentation';
export const webnowOrigin = 'https://lasapcwebnow.netsmartcloud.com';
export const webnowPath = '/ContentAppsNX/';
const scan = 'synthetic-plan';

export function documentFixtures(client) {
  const documents = client.id === '000901' ? [
    { title: 'Synthetic Progress Note', day: client.day, content: '<ul><li>Program: Synthetic Program</li><li>Note: Synthetic read-only preview</li></ul>' },
    { title: 'Problem List/Treatment Plan', day: client.alternate,
      content: `<iframe title="WebNow" width="360" height="320" src="${webnowOrigin}${webnowPath}?document=${scan}"></iframe>` }
  ] : [];
  const grid = `<table aria-label="Documents"><tbody>
  ${documents.map(({ title, day }, index) => `<tr hidden data-document="${index}" aria-selected="false">
    ${[title, '02', dateText(day), '10:00 AM', 'Synthetic Author', 'Final'].map(cell => `<td>${escapeMarkup(cell)}</td>`).join('')}
  </tr>`).join('')}
</tbody></table>
<p data-document-count>0 of 0 rows</p>
<button aria-label="Go to first page" disabled>First</button>
<button aria-label="Go to next page" disabled>Next</button>`;
  const viewer = `<section>
  <button aria-label="Console Widget Viewer Undock Widget">Undock</button>
  <div data-document-preview></div>
  <button disabled>Open Record</button>
  <button data-close-preview disabled>Close All</button>
  <button data-print-preview disabled>Print</button>
</section>
${documents.map(({ title, content }, index) =>
    `<template data-preview="${index}"><section role="tabpanel" aria-label="${escapeMarkup(title)}">${content}</section></template>`).join('')}`;
  return { grid, viewer };
}

export function bindChartDocuments(chart, category) {
  const panel = chart.querySelector('[role="tabpanel"]');
  const rows = [...panel.querySelectorAll('[data-document]')];
  const count = panel.querySelector('[data-document-count]');
  const first = panel.querySelector('[aria-label="Go to first page"]');
  const next = panel.querySelector('[aria-label="Go to next page"]');
  const preview = chart.querySelector('[data-document-preview]');
  const close = chart.querySelector('[data-close-preview]');
  const print = chart.querySelector('[data-print-preview]');
  let page = 0;
  const showPage = () => {
    const total = panel.getAttribute('aria-label') === category ? rows.length : 0;
    rows.forEach((row, index) => { row.hidden = index !== page || !total; });
    count.textContent = `${total ? page + 1 : 0} of ${total} rows`;
    first.disabled = !total || page === 0;
    next.disabled = page + 1 >= total;
  };
  first.onclick = () => { page = 0; showPage(); };
  next.onclick = () => { page++; showPage(); };
  close.onclick = () => {
    preview.replaceChildren();
    close.disabled = print.disabled = true;
    rows.forEach(row => row.setAttribute('aria-selected', 'false'));
  };
  for (const row of rows) row.onclick = () => {
    if (!close.disabled || row.hidden) return;
    row.setAttribute('aria-selected', 'true');
    const template = chart.querySelector(`[data-preview="${row.dataset.document}"]`);
    preview.replaceChildren(template.content.cloneNode(true));
    close.disabled = print.disabled = false;
  };
  return () => { page = 0; showPage(); };
}

const svg = (page, color) => `data:image/svg+xml;base64,${Buffer.from(
  `<svg xmlns="http://www.w3.org/2000/svg" width="140" height="110"><rect width="140" height="110" fill="${color}"/><text x="8" y="24">Synthetic page ${page}</text></svg>`
).toString('base64')}`;

export async function installWebnowRoutes(context, authenticated, fault) {
  await context.route(url => url.origin === webnowOrigin && url.pathname === webnowPath, async route => {
    const request = route.request();
    const params = [...new URL(request.url()).searchParams];
    if (request.method() !== 'GET' || !request.isNavigationRequest()
      || params.length !== 1 || params[0][0] !== 'document' || params[0][1] !== scan
      || !await authenticated()) return route.fallback();
    if (fault?.name === 'webnow-delay') await fault.wait();
    const pages = ['lightblue', 'lightgreen'].map((color, i) => `<li><img src="${svg(i + 1, color)}"></li>`).join('');
    return route.fulfill({ contentType: 'text/html; charset=utf-8', headers: { 'cache-control': 'no-store' },
      body: `<!doctype html><html lang="en"><main><ul>${pages}</ul><input id="current-page-display" title="Current Page" value="1" readonly></main></html>` });
  });
}
