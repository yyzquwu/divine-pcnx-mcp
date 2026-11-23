// 0.18.45 (workstream B): two agency-wide clinical-documentation reports that answer, in one export, questions that otherwise need
// patient-by-patient chart reads. Both use the generic catalog path (report.mjs run/validate, csv.mjs inspectCsv, store.mjs ingest).
//
// Labels marked "observed" come from the read-only discovery of Nov 11 2026 (job aaacb2e6, diagnose_labels; normalized label text
// "report type", "begin date date", "end date date", "counselor search", "provider(s)", "program(s)"); their capitalization and
// everything marked "guide" (Sage-PCNX Guide to Reports, Aug 2026) must be confirmed on the first real export. See the B report.
//
// Spec keys used only by these entries (all optional, every other report keeps its behaviour):
//   basis_label   accessible name of the date-basis dropdown (default 'Date Selector')
//   future_dates  this report is meant to run with future dates; the exact "Future date entered." prompt may be acknowledged
//                 once per requested future-dated field (report-date-confirmation.mjs)
//   end           null: the form has no end-date control; end_date is an as-of date (<= today, Pacific) that is never typed
//   form_id       null: pinned from the single Process control of the form this run opened (report.mjs pinFormId)
//   csv_titles    report titles any of which proves the CSV is this report (default: form)
//   id_column     identifier header; id_in_parens: the identifier is the trailing "(digits)" of that cell
//   heading       regex source for the viewer header element; header_parent: read the heading's parent
//   date_field    column checked by date_scope (string, or map by date_basis)
// Workstream J (Nov 12 2026, report-header.mjs / report-title-overrides.mjs):
//   header_combine   read every heading match (and parent), combine, then check (report-header.mjs); a failure records a masked
//                    structure-only report_failure.header
//   basis_header     per basis, a regex the combined header must match (the basis as the labelled value); the other basis must not
//   end_max_today    end_date may not be after today (Pacific)
//   default_controls form controls deliberately left at their PCNX default; their shown option label is recorded in result.form_defaults
//   The search title (form) of both entries can be overridden in config.json report_title_overrides; csv_titles never change.
export const newReports = [
  // Live Nov 12 (0.18.46): filters verified, the viewer opened, header check failed on .first() (100 characters, no date). The header
  // wording is still unobserved: "Report Type: <basis>" is ASSUMED (the form's dropdown label); the dates may print under Begin/End Date.
  { id: 'problem-list-reminder', title: 'Problem List Reminder', form: 'Problem List Reminder Report', form_id: 'USER_Report100', csv_titles: ['Problem List Reminder Report'],
    provider: 'Provider(s)', program: 'Program(s)', all_blank: true, patient: 'Counselor search', start: 'Begin Date date', end: 'End Date date',
    basis_label: 'Report Type', date_basis: 'Choose plan deadline basis (PCNX Report Type)', date_bases: { 'next-review': 'Review', 'next-update': 'Update' },
    date_field: { 'next-review': 'Next Review Date', 'next-update': 'Next Update Date' }, future_dates: true, max_days: 3660,
    heading: 'Date\\s*Range\\s*:|Parameters\\s+Selected\\s*:|Report\\s+Type\\s*:|Begin\\s*Date\\s*:|End\\s*Date\\s*:', header_parent: true, header_combine: true,
    basis_header: { 'next-review': 'Report\\s*Type\\s*:?\\s*Review\\b', 'next-update': 'Report\\s*Type\\s*:?\\s*Update\\b' },
    purpose: 'Finalized Problem List/Treatment Plan forms whose Next Review Date or Next Update Date (selected basis) falls in the range; meant for future dates. Excludes plans created before a later CalOMS discharge. Several plans per patient are kept; Date Created identifies the latest. A missing row is not proof a plan is current.' },
  // Live discovery Nov 12 (job 55372d5c, 0.18.46, title mode): exact search title "Documents in Draft and for Co Signature", Process
  // nxSubmitButton_USER_Report114, labels (normalized) select provider(s), select program(s), enter start date, enter end date,
  // document status. Date textbox names follow the "<label> date" pattern Problem List showed live ("Begin Date date"); their
  // capitalization is assumed. Document Status is not required and its options are unknown: it is left at its default and recorded.
  { id: 'documents-in-draft', title: 'Documents in Draft and for Co-Signature', form: 'Documents in Draft and for Co Signature', form_id: 'USER_Report114',
    csv_titles: ['Documents in Draft and for Co Signature', 'Documents in Draft and for Co-Signature', 'Documents in Draft and for Co_signature', 'Documents Requiring Co_Signature', 'Documents Requiring Co-Signature', 'Documents Requiring Co Signature'],
    provider: 'Select Provider(s)', program: 'Select Program(s)', start: 'Enter Start Date date', end: 'Enter End Date date', end_max_today: true, id_column: 'Patient Name (ID)', id_in_parens: true,
    date_basis: 'Document date range (Enter Start Date / Enter End Date); current routing state at export time', date_field: 'Note Date', max_days: 3660,
    default_controls: { document_status: 'Document Status' },
    heading: 'Start\\s*Date\\s*:|End\\s*Date\\s*:|Date\\s*Range\\s*:|Parameters\\s+Selected\\s*:', header_parent: true, header_combine: true,
    purpose: 'Progress notes, discharge/transfer, RBH discharge, drug testing and patient medication forms left in Draft, Draft Ready to Submit, Routed for Approval or Routed and Rejected. Current state at export time; the PCNX Document Status filter is left at its form default (result.form_defaults). A document absent here is not proof it is final.' }
];
// Per-row derived columns for the store's rows table (store.mjs ingest). Source column names are from the guide's documented output
// fields and are confirmed against the first real export's header (requiredColumns fails the import if one is missing).
export const rowColumns = {
  'problem-list-reminder': { status: ['Problem List Type'], loc: [], end_date: f => [f.date_basis === 'next-update' ? 'Next Update Date' : 'Next Review Date'] },
  'documents-in-draft': { status: ['Form Status'], loc: [], end_date: () => ['Note Date', 'Discharge Date'] }
};
export const requiredColumns = {
  'problem-list-reminder': ['PATID', 'Program', 'Date Created', 'Problem List Type', 'Next Review Date', 'Next Update Date'],
  'documents-in-draft': ['Patient Name (ID)', 'Form', 'Program', 'Form Status']
};
// store.query end_from/end_to (rows.end_date): plan deadline for the selected basis; document date (Note Date, else Discharge Date).
export const endDateReports = ['problem-list-reminder', 'documents-in-draft'];
export const todayPacific = (now = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
// Saved per-patient domains (source-context.mjs patientDefinitions). Field names are the guide's documented output fields; a field
// whose column is absent from a snapshot maps to null (field_map) rather than guessing another column.
export const patientDomainDefinitions = {
  'plan-reviews': { report: 'problem-list-reminder', fields: { program: 'Program', status: 'Problem List Type', created_date: 'Date Created', next_review_date: 'Next Review Date', next_update_date: 'Next Update Date', counselor: 'Primary Counselor' }, dates: ['created_date', 'next_review_date', 'next_update_date'], note: 'Finalized Problem List/Treatment Plan deadlines from the latest saved Problem List Reminder export (one Report Type basis and date range per snapshot). Several plans per patient may appear; Date Created identifies the most recent. No row is not proof a plan is current, and a date is a recorded deadline, not completed review.' },
  'draft-documents': { report: 'documents-in-draft', fields: { program: 'Program', status: 'Form Status', form: 'Form', episode: 'Episode', note_date: 'Note Date', discharge_date: 'Discharge Date', data_entry_date: 'Data Entry Date', note_type: 'Note Type', test_type: 'Test Type', reason: 'Reason', provider_name: 'Provider Name', entered_by: 'Data Entry By' }, dates: ['note_date', 'discharge_date', 'data_entry_date'], note: 'Documents that were in Draft, Draft Ready to Submit, Routed for Approval or Routed and Rejected when the saved export ran (progress notes, discharge/transfer, RBH discharge, drug testing, patient medications). Current-state source: a later finalization is not reflected until the next export, and no row is not proof every document is final.' }
};
export const patientNameFields = { 'problem-list-reminder': ['First Name', 'Last Name'], 'documents-in-draft': ['Patient Name (ID)'] };
