import timers from 'node:timers/promises';
import { ReportError } from '../report.mjs';

const signinMarkers = new Map([
  ['mfa-push', '<p role="alert">Okta Verify — Approve sign-in request.</p>'],
  ['mfa-code', '<p role="alert">Verify your identity — Enter the code.</p>'],
  ['login-expired', '<section role="alertdialog" aria-label="Enterprise Login Error"><h2>Enterprise Login Error</h2><p>Login session has expired.</p></section>'],
  ['enterprise-overlay', '<p role="dialog">Enterprise authentication in progress...</p>'],
  ['login-stall', '<p role="dialog">Logging you in...</p>'],
  ['signin-unstyled', '<h1>Locked</h1><button id="app-login-niam-unlock-button" disabled>Login with Enterprise Credentials</button>'],
  ['popup-left-open', '<h1>Locked</h1><button id="app-login-niam-unlock-button" onclick="window.open(\'/sim/interrupted-popup\', \'_blank\')">Login with Enterprise Credentials</button>']
]);
const delays = new Map([['slow-report', '250,500,1000'], ['webnow-delay', '250']]);
const names = new Set([...signinMarkers.keys(), ...delays.keys(),
  'report-date-warning', 'stuck-processing', 'interrupted-download', 'corrupt-download',
  'discard-form', 'browser-disconnect']);
const invalid = message => new ReportError('INVALID_CONFIG', message);

export function simulatorFault(name, schedule) {
  if (name === undefined && schedule === undefined) return undefined;
  if (!names.has(name)) throw invalid('PCNX_SIM_FAULT must name a supported simulator scenario.');
  if (schedule !== undefined && !delays.has(name)) {
    throw invalid('PCNX_SIM_FAULT_DELAYS_MS is only valid for slow-report or webnow-delay.');
  }
  const delaySpec = schedule ?? delays.get(name);
  const steps = delaySpec?.split(',');
  if (steps && (steps.length > 16 || steps.some(s => !s || /\D/.test(s) || s.length > 5 || Number(s) > 10_000))) {
    throw invalid('PCNX_SIM_FAULT_DELAYS_MS must list 1 to 16 delays of 0 to 10000 milliseconds.');
  }
  let index = 0;
  return {
    name,
    signinMarker: signinMarkers.get(name),
    wait: steps && (async () => {
      const ms = Number(steps[index]);
      index = (index + 1) % steps.length;
      if (ms > 0) await timers.setTimeout(ms);
    })
  };
}
