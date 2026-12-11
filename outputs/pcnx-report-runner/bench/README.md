# Offline workflow benchmark

From `outputs/pcnx-report-runner/` with Node 24:

```sh
npm ci
node bench/workflow.mjs > run.log
npm test
```

The benchmark only uses deterministic synthetic fixtures and an in-memory
SQLite database. It does not start PCNX, launch a browser, read saved reports,
or make network requests. It is development-only; the release builder does
not ship this directory.

- **Primary — `snapshot_compact`:** Compact coverage metadata in a saved
  snapshot discovery response (32 charts × 4 actions × 3 snapshots).
- **`snapshot_discover`:** Query and assemble that bulk response from SQLite
  before coverage compaction.
- **`csv_decode_parse`:** Decode and parse a 10,000-record Crystal-style CSV
  with quoted, escaped and multiline cells.
- **`csv_inspect`:** Decode, parse and validate the same CSV as a census export.

The JSON output reports median batch time per operation in milliseconds
(lower is better), with p10/p90 as a spread indicator. Each metric runs five
warm-up batches and 21 measured batches. Input construction, database seeding,
cloning of inputs that compaction mutates, and output checks are outside the
timed section. The CSV metrics are diagnostic stages, not additive.

Compare the same fixtures, Node version and machine, without running the test
suite or other heavy processes during measurement. Repeat baseline and
candidate runs in fresh processes; keep a change only if the primary gain
exceeds run-to-run noise, secondary metrics have no meaningful regressions,
and the unchanged `npm test` guardrail passes. Log each comparison locally in
untracked `results.tsv` (commit, primary ms/op, guardrail, decision, description).
