import { dateText, programs } from '../report.mjs';

export const weekdayDate = '2026-12-11';
export const outpatientSite = 'DIVI 405 West Manchester Blvd, Ste A+4';
const censusChange = '2026-10-23';
const emptyHousingSite = 'DIVI 842 E. Silva St';
const housingSites = programs.filter(site => site !== outpatientSite && site !== emptyHousingSite);
const surnames = 'Amber Birch Cobalt Dew Elm Flint Glade Harbor Ink Jade Kite Lichen Moss Nova Oak Pumice Quartz Reed Salt Tide Umber Vale Willow Zinc Brook Cove'.split(' ');
const forenames = 'Aster Beacon Citrine Dune Ember Fern Garnet Heron Iris Juniper Kestrel Lotus Mica Nectar Orbit Petal Quill Ripple Sedge Thistle Ursa Violet Wren Xenon Yarrow Zephyr'.split(' ');
const shift = (day, offset) => new Date(Date.parse(day) + offset * 86_400_000).toISOString().slice(0, 10);
const month = (year, number) => `${year}-${String(number).padStart(2, '0')}`;
const weekdayOffset = days => shift(weekdayDate, -days);

export function generateWeekdayData(seed) {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffff_ffff) throw new RangeError('Expected an unsigned 32-bit seed.');
  let state = seed;
  const pick = size => {
    // Mulberry32: every draw uses only 32-bit integer arithmetic.
    state = (state + 0x6d2b79f5) >>> 0;
    let n = Math.imul(state ^ (state >>> 15), state | 1);
    n ^= n + Math.imul(n ^ (n >>> 7), n | 61);
    return Math.floor(((n ^ (n >>> 14)) >>> 0) / 0x1_0000_0000 * size);
  };
  const clients = new Map(), episodeCounts = new Map();
  const admissions = [], authorizations = [], notes = [], discharges = [], eligibility = [], diagnoses = [], medications = [], plans = [], drafts = [];
  const services = [], eligibilityChanges = [];
  const client = () => {
    const index = clients.size;
    const id = String(70_001 + index).padStart(6, '0');
    const name = `Fixture ${surnames[Math.floor(index / forenames.length)]}, ${forenames[index % forenames.length]}`;
    const dob = dateText(shift('1955-01-01', pick(19_000)));
    clients.set(id, { id, name, dob });
    return id;
  };
  const admit = (id, site, admission, discharge = '') => {
    const count = (episodeCounts.get(id) ?? 0) + 1;
    episodeCounts.set(id, count);
    const episode = String(count).padStart(2, '0');
    const row = { id, site, episode, admission, discharge, billed: shift(admission, 1) };
    admissions.push(row);
    return row;
  };
  const diagnoseAndTreat = (scope, admission, index) => {
    const day = weekdayOffset(2 + pick(9));
    const alternate = shift(day, 1 + pick(2));
    diagnoses.push({ ...scope, day, alternate, description: `Synthetic diagnosis ${1 + pick(6)}` });
    medications.push({ ...scope, day, medication: `Synthetic medication ${1 + pick(8)}` });
    const signed = [weekdayOffset(21 + pick(35)), admission].sort().at(-1);
    const outpatient = scope.site === outpatientSite;
    plans.push({ ...scope, signed, day: shift(signed, outpatient ? 30 : 15),
      alternate: shift(signed, outpatient ? 90 : 30) });
    if (index % 5 !== 1) {
      const period = month(2026, index % 4 === 0 ? 11 : 12);
      eligibility.push({ ...scope, day: weekdayOffset(pick(7)), periodStart: period + '-01',
        periodEnd: period.endsWith('11') ? period + '-30' : period + '-31',
        status: index % 7 === 0 ? 'Inactive' : 'Active Coverage' });
    }
    if (index % 2 === 0) {
      eligibilityChanges.push({ ...scope, day: weekdayOffset(10 + index % 7), action: index % 4 === 0 ? 'Review' : 'Edit',
        periodStart: '2026-11-01', periodEnd: index % 4 === 0 ? '' : '2026-12-31' });
    }
  };
  const auth = (scope, loc, entry, start, end, status = 'Approved') => {
    authorizations.push({ ...scope, number: `SIM-AUTH-${authorizations.length + 1}`, loc, entry, start, end, status });
  };
  const recordActivity = (row, index, loc) => {
    const { id, site, episode, admission } = row;
    const scope = { id, site, episode };
    const day = weekdayOffset(3 + pick(5));
    const status = index % 4 === 0 ? 'Draft' : 'Final';
    notes.push({ ...scope, day, status });
    if (status === 'Draft') drafts.push({ ...scope, day, form: 'Progress Note' });
    else {
      services.push({ ...scope, day, billedOn: shift(day, 1), status: index % 2 === 0 ? 'Closed' : 'Submitted' });
      row.billed = day;
    }
    if (index % 3 === 0) diagnoseAndTreat(scope, admission, index);
    auth(scope, loc, weekdayOffset(27 + pick(15)), weekdayOffset(25), shift(weekdayDate, 40 + pick(35)));
    if (index % 11 === 0) {
      auth(scope, loc, weekdayOffset(5), weekdayOffset(1), shift(weekdayDate, 90));
      auth(scope, loc, weekdayDate, shift(weekdayDate, 35), shift(weekdayDate, 120), 'Requested');
    }
  };
  const endOutpatient = (id, when) => {
    const { episode } = admit(id, outpatientSite, weekdayOffset(220 + pick(500)), when);
    discharges.push({ id, site: outpatientSite, episode, day: when, status: 'Final', reason: 'Synthetic completion' });
  };

  const outpatient = Array.from({ length: 190 }, client);
  const activeOutpatient = new Map();
  for (const [i, id] of outpatient.entries()) {
    if (i === 2) endOutpatient(id, '2026-10-10');
    const admission = i === 2 ? '2026-10-19' : weekdayOffset(25 + pick(710));
    const row = admit(id, outpatientSite, admission);
    activeOutpatient.set(id, row);
    recordActivity(row, i, i % 3 === 0 ? 'RSS' : 'ASAM 1.0');
    if (i % 13 === 0) discharges.push({ id, site: outpatientSite, episode: row.episode, day: weekdayOffset(6),
      status: 'Final', reason: 'Higher Level of Care Referral' });
  }
  for (let i = 0; i < 480; i++) {
    const id = i >= 8 && i < 56 ? outpatient[i - 8] : client();
    if (i < 8) endOutpatient(id, '2026-10-17');
    const site = housingSites[i % housingSites.length];
    const prior = activeOutpatient.get(id);
    const when = weekdayOffset(25 + pick(430));
    const row = admit(id, site,
      i < 8 ? '2026-10-22' : prior && when <= prior.admission ? shift(prior.admission, 1) : when);
    recordActivity(row, i, 'RBH Residential');
  }
  for (let i = 0; i < 4; i++) endOutpatient(client(), weekdayOffset(14 + pick(12)));

  const primary = clients.get(outpatient[0]);
  const duplicate = { ...primary, id: String(Number(primary.id)) };
  const near = { ...primary, id: '079901', name: primary.name + ' Q' };
  const differentDob = { ...primary, id: '079902', dob: '01/01/1950' };
  return { clients, admissionOnly: [duplicate, near, differentDob], admissions, authorizations,
    notes, services, discharges, eligibility, eligibilityChanges, diagnoses, medications, plans, drafts };
}

export function weekdayCensus(admissions, start, end) {
  const started = admissions.filter(row => row.admission <= end);
  const latest = new Map(), finalDates = new Map();
  if (end >= censusChange) for (const row of started) {
    const prior = latest.get(row.id);
    if (!prior || row.admission > prior.admission) latest.set(row.id, row);
    if (row.discharge && row.discharge <= end && row.discharge > (finalDates.get(row.id) ?? '')) finalDates.set(row.id, row.discharge);
  }
  return started.filter(row => !row.discharge || row.discharge >= start).map(row => ({
    ...row,
    discharge: end < censusChange ? (row.discharge <= end ? row.discharge : '')
      : latest.get(row.id) === row && row.site === outpatientSite ? finalDates.get(row.id) ?? '' : ''
  }));
}
