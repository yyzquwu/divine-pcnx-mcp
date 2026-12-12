import { createHash, randomUUID } from 'node:crypto';
import { ENTERPRISE } from '../billing-auth.mjs';
import { origin, provider } from '../report.mjs';
import { homeReports } from './report-forms.mjs';

const identifier = 'operator.simulator@example.test';
export const simulatorIdentifierHash = createHash('sha256').update(identifier).digest('hex');

const identifierURL = 'https://auth.netsmartcloud.com/sim/identifier';
const ssoURL = 'https://login.microsoftonline.com/sim/sso';
const callbackURL = origin + '/sim/callback';
const mfaURLs = new Map([
  ['mfa-push', new URL('/sim/mfa-interruption', identifierURL).href],
  ['mfa-code', new URL('/sim/mfa-interruption', ssoURL).href]
]);
const selectSystem = '/sim/select-system';
const signOut = '/sim/sign-out';
const sessionCookie = 'pcnx_sim_session';
const cookie = (value, age) =>
  `${sessionCookie}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax${age === undefined ? '' : `; Max-Age=${age}`}`;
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

function home(expires, reports = homeReports()) {
  return `
<p>AVPM | DIVI | Synthetic provider</p>
<button onclick="location.assign('${signOut}')">Logout</button>
${reports}
${expires === undefined ? '' : `<script>setTimeout(() => location.reload(), Math.max(0, ${expires} - Date.now()));</script>`}`;
}

function expiredHome(reports) {
  return `<div inert aria-hidden="true">${home(undefined, reports)}</div>
<dialog aria-labelledby="expiry-title" aria-describedby="expiry-message">
  <h2 id="expiry-title">Enterprise Login Error</h2>
  <p id="expiry-message">Login session has expired.</p>
  <button onclick="location.reload()">OK</button>
</dialog>
<script>
  document.querySelector('dialog').showModal();
  window.open(${JSON.stringify(identifierURL)}, '_blank');
</script>`;
}

export function createSimulatorSessions(ttlSeconds, idle) {
  const ttl = ttlSeconds * 1000;
  if (!idle) return {
    start: () => cookie(Date.now() + ttl, ttlSeconds),
    use(value) {
      const expires = Number(value), remaining = expires - Date.now();
      return Number.isSafeInteger(expires) && remaining > 0 && remaining <= ttl ? 'active' : 'locked';
    },
    revoke() {}
  };

  const active = new Map();
  let now = 0;
  const expired = last => now - last >= ttl;
  return {
    advanceTime(ms) {
      if (!Number.isSafeInteger(ms) || ms < 0 || !Number.isSafeInteger(now + ms)) {
        throw new RangeError('Simulator time must advance by nonnegative whole milliseconds.');
      }
      now += ms;
    },
    start() {
      for (const [id, last] of active) if (expired(last)) active.delete(id);
      const id = 'idle-' + randomUUID();
      active.set(id, now);
      return cookie(id);
    },
    use(id) {
      if (!/^idle-[0-9a-f-]{36}$/.test(id)) return 'locked';
      const last = active.get(id);
      if (last === undefined || expired(last)) {
        active.delete(id);
        return 'expired';
      }
      active.set(id, now);
      return 'active';
    },
    revoke(id) { active.delete(id); }
  };
}

export async function useSimulatorSession(context, sessions) {
  const session = (await context.cookies(origin)).find(({ name }) => name === sessionCookie);
  return sessions.use(session?.value) === 'active';
}

async function sessionValue(request) {
  const header = await request.headerValue('cookie') ?? '';
  const prefix = sessionCookie + '=';
  return header.split(';').map(part => part.trim()).find(part => part.startsWith(prefix))?.slice(prefix.length);
}

export async function installSignInRoutes(context, sessions, reports, fault) {
  const pages = new Map([
    [origin + '/', async request => {
      const value = await sessionValue(request);
      const status = sessions.use(value);
      if (status === 'active') return { body: home(sessions.advanceTime ? undefined : Number(value), reports) };
      if (fault?.signinMarker) return { body: fault.signinMarker };
      if (status === 'expired') return { body: expiredHome(reports), setCookie: cookie('', 0) };
      return { body: locked };
    }],
    [identifierURL, () => ({ body: identify })],
    [ssoURL, () => ({ body: sso })],
    [callbackURL, () => ({ body: complete, setCookie: cookie('pending', 120) })],
    [origin + selectSystem, async request => {
      if (await sessionValue(request) !== 'pending') return { body: openHome };
      return { body: openHome, setCookie: sessions.start() };
    }],
    [origin + signOut, async request => {
      sessions.revoke(await sessionValue(request));
      return { body: openHome, setCookie: cookie('', 0) };
    }]
  ]);
  if (fault?.signinMarker) {
    for (const url of [identifierURL, ssoURL, callbackURL, origin + selectSystem]) pages.delete(url);
    const mfaURL = mfaURLs.get(fault.name);
    if (mfaURL) pages.set(mfaURL, () => ({ body: fault.signinMarker }));
    if (fault.name === 'popup-left-open') {
      pages.set(origin + '/sim/interrupted-popup', () => ({ body: '<p role="status">Synthetic sign-in popup left open.</p>' }));
    }
  }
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
