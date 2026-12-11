import assert from 'node:assert/strict';
import test from 'node:test';
import { shortSchedule, weekdaySchedule } from './sim/replay-profile.mjs';

test('short replay selects distinct weekday jobs without waiting for the full schedule', () => {
  const short = shortSchedule();
  const groups = weekdaySchedule();
  const evidence = groups.find(group => group.caller === 'caseload-0730').requests.at(-1);
  const billing = groups.find(group => group.caller === 'billing-1300').requests[1];
  assert.deepEqual(short, shortSchedule());
  assert.deepEqual(short.map(group => group.requests), [
    groups.find(group => group.caller === 'rbh-auth-list-0815').requests,
    [evidence, billing]
  ]);
  assert.deepEqual(short.map(group => group.delay), [0, 1000]);
});
