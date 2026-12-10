import { createHash } from 'node:crypto';
import { ENTERPRISE } from '../billing-auth.mjs';
import { origin, provider } from '../report.mjs';

const identifier = 'operator.simulator@example.test';
export const simulatorIdentifierHash = createHash('sha256').update(identifier).digest('hex');

const identifierURL = 'https://auth.netsmartcloud.com/sim/identifier';
const ssoURL = 'https://login.microsoftonline.com/sim/sso';
const callbackURL = origin + '/sim/callback';
const selectSystem = '/sim/select-system';
const signOut = '/sim/sign-out';
const sessionCookie = 'pcnx_sim_session';
const cookie = (value, age) =>
  `${sessionCookie}=${value}; Path=/; Max-Age=${age}; Secure; HttpOnly; SameSite=Lax`;
const openHome = "<script>location.replace('/#/home');</script>";

const locked = `
<h1 id="locked">Locked</h1>
<button id="app-login-niam-unlock-button">${ENTERPRISE}</button>
<section hidden id="systems">
  <h2 id="niam-system-code-header">Select a synthetic system</h2>
  <button id="synthetic-system">${provider} (DIVI): Simulator</button>
</section>
<script>
  const unlock = document.querySelector('#app-login-niam-unlock-button');
  let popup;
  unlock.onclick = () => { popup = window.open('${identifierURL}', '_blank'); };
  addEventListener('message', event => {
    if (!popup || event.source !== popup || event.origin !== location.origin ||
        event.data !== 'pcnx-simulator-sso-complete') return;
    document.querySelector('#locked').hidden = true;
    unlock.hidden = true;
    document.querySelector('#systems').hidden = false;
  });
  document.querySelector('#synthetic-system').onclick = () => location.assign('${selectSystem}');
</script>`;

const identify = `
<label for="idp-discovery-username">Netsmart ID</label>
<input id="idp-discovery-username" type="text" value="${identifier}" readonly>
<button id="idp-discovery-submit" onclick="location.assign('${ssoURL}')">Next</button>`;

const sso = `
<h1>Synthetic single sign-on</h1>
<script>location.replace('${callbackURL}');</script>`;

const complete = `
<script>
  window.opener?.postMessage('pcnx-simulator-sso-complete', '${origin}');
  window.close();
</script>`;

function home(expires) {
  return `
<p>AVPM | DIVI | Synthetic provider</p>
<button onclick="location.assign('${signOut}')">Logout</button>
<h1>Home</h1>
<label for="homeviewSearchText">What can I help you find?</label>
<input id="homeviewSearchText" type="text" aria-label="What can I help you find?" placeholder="What can I help you find?">
<p id="home-results" role="status" hidden>No matching forms in the simulator.</p>
<script>
  const search = document.querySelector('#homeviewSearchText');
  search.addEventListener('input', () => {
    document.querySelector('#home-results').hidden = !search.value.trim();
  });
  setTimeout(() => location.reload(), Math.max(0, ${expires} - Date.now()));
</script>`;
}

async function sessionValue(request) {
  const header = await request.headerValue('cookie') ?? '';
  const prefix = sessionCookie + '=';
  return header.split(';').map(part => part.trim()).find(part => part.startsWith(prefix))?.slice(prefix.length);
}

export async function installSignInRoutes(context, ttlSeconds) {
  const pages = new Map([
    [origin + '/', async request => {
      const expires = Number(await sessionValue(request));
      const remaining = expires - Date.now();
      return { body: Number.isSafeInteger(expires) && remaining > 0 && remaining <= ttlSeconds * 1000 ? home(expires) : locked };
    }],
    [identifierURL, () => ({ body: identify })],
    [ssoURL, () => ({ body: sso })],
    [callbackURL, () => ({ body: complete, setCookie: cookie('pending', 120) })],
    [origin + selectSystem, async request => {
      if (await sessionValue(request) !== 'pending') return { body: openHome };
      const expires = Date.now() + ttlSeconds * 1000;
      return { body: openHome, setCookie: cookie(expires, ttlSeconds) };
    }],
    [origin + signOut, () => ({ body: openHome, setCookie: cookie('', 0) })]
  ]);
  await context.route(url => pages.has(url.origin + url.pathname) && !url.search, async route => {
    const request = route.request();
    if (request.method() !== 'GET' || !request.isNavigationRequest()) return route.fallback();
    const url = new URL(request.url());
    const { body, setCookie } = await pages.get(url.origin + url.pathname)(request);
    await route.fulfill({
      contentType: 'text/html; charset=utf-8',
      headers: { 'cache-control': 'no-store', ...(setCookie ? { 'set-cookie': setCookie } : {}) },
      body: `<!doctype html><html lang="en"><meta charset="utf-8"><title>PCNX simulator</title><body><main>
<p>PCNX simulator · synthetic data only</p>${body}</main></body></html>`
    });
  });
}
