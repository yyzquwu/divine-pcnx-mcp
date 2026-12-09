// Workstream L (Nov 12 2026): derived rows.status / rows.site for reports whose source column is not one of the generic
// names store.ingest knows ('Patient Status', 'Request Status', 'Eligibilty Info', 'Eligibility Info', 'Audit Value' for
// status; 'Program' for site). Before this, the derived column was stored empty for these reports, so store.query
// (pcnx_query / POST /api/data/query) status and site filters matched nothing and its groups showed one blank group.
// Column names are the saved headers observed in the live store on Nov 12 2026 (column names only).
//   progress-note-status          status <- 'Form Status'                 (3,894 of 3,894 rows had status '' )
//   discharge-reason              status <- 'Form Status'                 (1,323 of 1,323)
//   provider-services-closed      status <- 'Status', site <- 'Contracting Provider Program'  (5,943 of 5,943 both)
//   provider-services-submitted   same as closed (same form, other batch status)
// Existing rows are not rewritten: store.query falls back to the row JSON when the stored column is empty (fallbackSql).
// History reports (medication-history, diagnosis-history) use history_entries and are not affected.
const norm = s => {
  const value = String(s ?? '');
  return /\s/.test(value) ? value.replace(/\s+/g, ' ').trim() : value;
};
const services = { status: ['Status'], site: ['Contracting Provider Program'] };
export const derivedSources = {
  'progress-note-status': { status: ['Form Status'] },
  'discharge-reason': { status: ['Form Status'] },
  'provider-services-closed': services,
  'provider-services-submitted': services
};
// Ingest: value already derived by the generic rule, else the first populated listed source column.
export const derivedValue = (report, field, row, current) => {
  if (current) return current;
  for (const c of derivedSources[report]?.[field] ?? []) { const v = norm(row[c]); if (v) return v; }
  return current;
};
const lit = c => `'$.${JSON.stringify(c).replace(/'/g, "''")}'`;
// DEFECT-DATAIN-08 (fixed Dec 3 2026): the fallback used SQLite TRIM, which removes only spaces at the ends, so a legacy value
// with a tab, a line break or a run of spaces read differently from what ingest derives. It now calls the very same norm()
// through a deterministic connection function. Every connection that runs fallbackSql must call registerReadFunctions(db)
// first (Store.query does); it adds no table, rewrites no row and works on a read-only connection.
export const NORM_SQL_FUNCTION = 'pcnx_norm';
const registered = new WeakSet();
export const registerReadFunctions = db => {
  if (!registered.has(db)) { db.function(NORM_SQL_FUNCTION, {deterministic: true, directOnly: true}, v => norm(v)); registered.add(db); }
  return db;
};
// Query: SQL expression for the stored column with a read-time fallback to the row JSON (constant column names only).
export const fallbackSql = (report, field) => {
  const cols = derivedSources[report]?.[field];
  return cols?.length ? `COALESCE(NULLIF(${field},''),${cols.map(c => `NULLIF(${NORM_SQL_FUNCTION}(json_extract(d,${lit(c)})),'')`).join(',')},'')` : field;
};
// Replay: the value fallbackSql(report, field) yields for one saved row. row = the parsed rows.d JSON object, stored = the
// stored rows.status / rows.site value (string, '' or null). Equal to derivedValue(report, field, row, stored) ?? '' for a
// report and field with listed columns, and the stored value as is otherwise. Exact for string, number, null and missing
// cell values (saved CSV rows hold strings only).
export const fallbackValue = (report, field, row, stored) => {
  const cols = derivedSources[report]?.[field];
  if (!cols?.length) return stored;
  if (stored !== null && stored !== undefined && stored !== '') return stored;
  for (const c of cols) { const v = norm(row?.[c]); if (v) return v; }
  return '';
};
