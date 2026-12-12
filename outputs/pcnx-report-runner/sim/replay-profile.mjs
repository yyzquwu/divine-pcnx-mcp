import { setTimeout as delay } from 'node:timers/promises';
import { generateWeekdayData, weekdayDate } from './weekday-data.mjs';

export const replaySeed = 42;
export const msPerMinute = 200;
export const morning = 9 * 60;
const minute = time => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
const startOfDay = minute('06:35');
const request = (name, args = {}) => ({ name, args });
const rolling = ['progress-note-status', 'provider-services-closed', 'provider-services-submitted'];
const reports = [
  'census', 'authorization-status', ...rolling, 'discharge-reason', 'county-aid-code',
  'financial-eligibility-change', 'medication-history', 'diagnosis-history',
  'problem-list-reminder', 'documents-in-draft'
];
const basis = {
  'authorization-status': 'authorization-entry', 'diagnosis-history': 'diagnosis-entry',
  'problem-list-reminder': 'next-review'
};
const report = (id, fields = {}) => request('pcnx_report', {
  report: id, programs: ['ALL'], limit: 1, wait_ms: 0,
  start_date: id === 'census' ? '2000-01-01' : id === 'authorization-status' ? '2020-01-01' : '2026-11-12',
  end_date: weekdayDate, ...(basis[id] && { date_basis: basis[id] }), ...fields
});
const daily = reports.map(id => report(id, { max_age_minutes: 0 })).concat(rolling.map(id =>
  report(id, { start_date: '2026-10-13', end_date: '2026-11-11', max_age_minutes: 0 })));
const leadership = ['census', 'discharge-reason', ...rolling].map(id => report(id, { mode: 'live' }));
const authList = [report('authorization-status'), report('census')];
const saved = domain => request('pcnx_query', { domain, limit: 1 });
const sourceSet = request('pcnx_source_set', { requests: authList.map(({ args: { limit, wait_ms, ...filters } }) => filters) });
const status = request('pcnx_status');
const documents = client => request('pcnx_patient_chart', {
  patid: client.id, expected_name: client.name, parts: ['documents']
});
const billing = id => request('pcnx_billing_export', {
  report: id, start_date: '2026-10-20', end_date: '2026-10-27', wait_ms: 0
});
const schedule = waves => waves.map(([time, caller, requests]) => ({
  minute: minute(time), delay: (minute(time) - startOfDay) * msPerMinute,
  caller: `${caller}-${time.replace(':', '')}`, requests
}));

export function shortSchedule() {
  const [client] = generateWeekdayData(replaySeed).clients.values();
  return schedule([
    ['06:35', 'short-reports', authList],
    ['06:40', 'short-evidence', [documents(client), billing('eob-summary')]]
  ]);
}

const lookup = client => {
  const [last_name, first_name] = client.name.split(', ');
  const [month, day, year] = client.dob.split('/');
  return request('pcnx_sage_client_lookup', { last_name, first_name, dob: `${year}-${month}-${day}` });
};

export function weekdaySchedule() {
  const clients = [...generateWeekdayData(replaySeed).clients.values()];
  const [evidence] = clients;
  return schedule([
    ['06:40', 'db-build', [sourceSet]],
    ['06:45', 'daily-pulls', daily],
    ['07:00', 'readiness', [status]],
    ['07:30', 'caseload', [...reports.map(id => report(id)), ...clients.slice(0, 4).map(lookup), documents(evidence)]],
    ['08:15', 'rbh-auth-list', authList],
    ['08:25', 'dmc-auth-list', authList],
    ['09:15', 'dashboard-census', [report('census')]],
    ['09:30', 'dashboards', [saved('census'), saved('authorizations')]],
    ['10:00', 'db-capture', ['census', 'authorization-status', rolling[0]].map(id => report(id))],
    ['10:45', 'daily-pulls', daily],
    ['11:00', 'leadership', leadership],
    ['11:15', 'projection', [saved('census'), saved('authorizations')]],
    ['12:15', 'housing-roster', [report('census'), ...clients.slice(190, 194).map(lookup)]],
    ['13:00', 'billing', ['contract-performance-2023', 'eob-summary', 'check-eft'].map(billing)],
    ['16:30', 'daily-pulls', daily],
    ['17:00', 'leadership', leadership],
    ['17:50', 'preflight', [status]]
  ]);
}

// Installed daily-set windows anchored to the synthetic Friday, 2026-12-11.
export function currentSchedule() {
  const clients = [...generateWeekdayData(replaySeed).clients.values()];
  const pull = (id, start_date, end_date = weekdayDate) =>
    report(id, { start_date, end_date, max_age_minutes: 0 });
  const shared = [
    pull('census', '2000-01-01'), pull('authorization-status', '2020-01-01'),
    ...rolling.slice(1).map(id => pull(id, '2026-12-01')),
    ...rolling.flatMap(id => [
      pull(id, '2026-11-11'), pull(id, '2026-10-11', '2026-11-10'), pull(id, '2026-09-10', '2026-10-10')
    ]),
    pull('discharge-reason', '2020-01-01')
  ];
  return schedule([
    ['06:35', 'preflight', [status]],
    ['06:40', 'db-build', [sourceSet]],
    ['06:45', 'daily-pulls', [...shared, pull('county-aid-code', '2026-12-01')]],
    ['07:05', 'preflight', [status]],
    ['07:30', 'caseload', [...reports.map(id => report(id)), ...clients.slice(0, 4).map(lookup), documents(clients[0])]],
    ['08:15', 'rbh-auth-list', authList],
    ['08:25', 'dmc-auth-list', authList],
    ['09:05', 'preflight', [status]],
    ['09:15', 'dashboard-census', [report('census', { max_age_minutes: 2 })]],
    ['09:30', 'dashboards', [saved('census'), saved('authorizations')]],
    ['10:00', 'db-capture', ['census', 'authorization-status', rolling[0]].map(id => report(id))],
    ['10:35', 'preflight', [status]],
    ['10:45', 'daily-pulls', shared],
    ['11:15', 'projection', [saved('census'), saved('authorizations')]],
    ['12:15', 'roster-crosscheck', [report('census'), ...clients.slice(190, 194).map(lookup)]]
  ]);
}

export async function dispatchWeekdayWaves(groups, ready, dispatch, wait = delay) {
  if (!(await ready)) return [];
  return Promise.allSettled(groups.map(async group => {
    await wait(group.delay);
    await dispatch(group);
  }));
}
