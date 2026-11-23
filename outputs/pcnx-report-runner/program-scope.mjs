// Workstream L (Nov 12 2026): an explicit "Program control left blank" export scope.
//
// The Sage-PCNX Guide to Reports (Aug 2026, p.111) says of Authorization Request Status: "If only the Select Provider is
// selected, then PAuths will also be pulled", and adjudicated rows may show a blank Program. The connector's ALL request
// clicks every program, so provider authorizations may be missing from every ALL capture with no error.
//
// programs: ['BLANK'] asks for the form's own "leave blank for all": the provider is selected and the Program control is
// left empty. It is a distinct request scope, never an alias of ALL:
//   - it is part of the job/snapshot identity (store.key(filters)), so an ALL capture is never reused for it or vice versa;
//   - every saved-data default that looks for programs ['ALL'] (store.latest, worklists, changes, freshness, identity
//     match) ignores it, so consumers keep reading the ALL capture until the owner decides otherwise;
//   - only the reports listed here accept it; every other report rejects it as an unknown program name.
// Inside report.mjs the run is performed exactly like an all_blank report (medication-history, problem-list-reminder).
export const BLANK_PROGRAMS = 'BLANK';
export const blankProgramReports = ['authorization-status'];
export const isBlankProgramRequest = (report, programs) => blankProgramReports.includes(report) && Array.isArray(programs) && programs.length === 1 && programs[0] === BLANK_PROGRAMS;
export const isBlankProgramBatch = b => isBlankProgramRequest(b?.report, b?.filters?.programs);
export const blankProgramSelection = 'Program control left blank (form text: "leave blank for all"); the guide (p.111) says provider authorizations (PAuths) are included only when no program is selected.';
