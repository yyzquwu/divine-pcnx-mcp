import assert from 'node:assert/strict';
import {arch, platform} from 'node:os';
import {performance} from 'node:perf_hooks';
import {reportById} from '../catalog.mjs';
import {decodeCsv, inspectCsv, parseCsv} from '../csv.mjs';
import {snapshotBulk} from '../snapshot-bulk.mjs';
import {compactSnapshots} from '../snapshot-compact.mjs';
import {Store} from '../store.mjs';

const warmup = 5, samples = 21;
const percentile = (sorted, p) => sorted[Math.ceil(sorted.length * p) - 1];

function measure(metric, batch, prepare, run, check) {
  const timings = [];
  for (let sample = -warmup; sample < samples; sample++) {
    const inputs = Array.from({length: batch}, prepare);
    const outputs = new Array(batch);
    const start = performance.now();
    for (let i = 0; i < batch; i++) outputs[i] = run(inputs[i]);
    const elapsed = performance.now() - start;
    check(outputs.at(-1));
    if (sample >= 0) timings.push(elapsed / batch);
  }
  timings.sort((a, b) => a - b);
  return {
    metric, batch,
    median_ms: Number(percentile(timings, 0.5).toFixed(4)),
    p10_ms: Number(percentile(timings, 0.1).toFixed(4)),
    p90_ms: Number(percentile(timings, 0.9).toFixed(4))
  };
}

const recordCount = 10_000;
const csvText = [
  'Census Report',
  'Patient ID,Patient Name,Program,Patient Status,Site Admission Date,Date of Discharge,Notes',
  ...Array.from({length: recordCount}, (_, i) => [
    i + 1, '"Example, Synthetic"', 'Test Site', 'Active', '1/1/2025', '', '"Synthetic ""note""\r\ncontinued"'
  ].join(','))
].join('\r\n');
const csvBytes = Buffer.from(csvText);
const census = reportById('census');

const patids = Array.from({length: 32}, (_, i) => String(i + 1));
const actions = ['index', 'loc', 'document', 'profile'];
const snapshotsPerAction = 3;
const coverageProfiles = ['All Episodes', 'Selected Episode'].map(scope => ({
  scope,
  longitudinal_completeness: false,
  limitations: ['Synthetic completion metadata only.']
}));
const store = new Store(':memory:');

try {
  for (const patid of patids) {
    for (const action of actions) {
      for (let i = 0; i < snapshotsPerAction; i++) {
        store.save({
          id: `${patid}-${action}-${i}`,
          state: 'complete',
          filters: {report: 'patient-documents', patid, action, programs: ['ALL']},
          result: {
            identity: {patid},
            generated_at: `2025-01-01T00:00:0${i}Z`,
            coverage: coverageProfiles[i % coverageProfiles.length],
            records: 1
          }
        });
      }
    }
  }

  const discover = () => snapshotBulk(store, {
    patids, actions, snapshots_per_action: snapshotsPerAction
  });
  const bulk = discover();
  function checkBulk(result) {
    assert.equal(result.patients.length, patids.length);
    for (const patient of result.patients) {
      for (const action of actions) assert.equal(patient.actions[action].snapshots.length, snapshotsPerAction);
    }
  }

  const primary = 'snapshot_compact';
  const metrics = [
    measure(primary, 20, () => structuredClone(bulk), compactSnapshots, result => {
      checkBulk(result);
      assert.equal(Object.keys(result.coverage_profiles).length, coverageProfiles.length);
      for (const patient of result.patients) {
        for (const action of actions) {
          const snapshots = patient.actions[action].snapshots;
          for (let i = 0; i < snapshots.length; i++) {
            assert.equal(Object.hasOwn(snapshots[i], 'coverage'), false);
            assert.deepEqual(result.coverage_profiles[snapshots[i].coverage_ref], bulk.patients[0].actions[action].snapshots[i].coverage);
          }
        }
      }
    }),
    measure('snapshot_discover', 5, () => null, discover, checkBulk),
    measure('csv_decode_parse', 5, () => csvBytes, bytes => parseCsv(decodeCsv(bytes)), rows => {
      assert.equal(rows.length, recordCount + 2);
      assert.equal(rows.at(-1).at(-1), 'Synthetic "note"\r\ncontinued');
    }),
    measure('csv_inspect', 5, () => csvBytes, bytes => inspectCsv(bytes, census), result => {
      assert.equal(result.records, recordCount);
      assert.equal(result.empty, false);
    })
  ];
  console.log(JSON.stringify({node: process.version, platform: platform(), arch: arch(), warmup, samples, primary, metrics}, null, 2));
} finally {
  store.close();
}
