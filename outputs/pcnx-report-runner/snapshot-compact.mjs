import {ReportError} from './report.mjs';
export function checkSnapshotCompact(v){if(v!==undefined&&typeof v!=='boolean')throw new ReportError('INVALID_QUERY','compact must be a boolean.');}
export function compactSnapshots(q){
 const profiles={},keys=new Map(),snapshots=q.patients?q.patients.flatMap(p=>Object.values(p.actions).flatMap(a=>a.snapshots)):q.snapshots;
 for(const s of snapshots)if(s.coverage!==undefined){
  const key=JSON.stringify(s.coverage);if(!keys.has(key)){const ref='c'+(keys.size+1);keys.set(key,ref);profiles[ref]=s.coverage;}
  s.coverage_ref=keys.get(key);delete s.coverage;
 }
 return {...q,coverage_encoding:'shared_by_coverage_ref',coverage_profiles:profiles,coverage_reference_note:'Each coverage_ref resolves to the exact original completion-metadata coverage value in coverage_profiles. References are local to this response, not persistent source identifiers. No coverage, hash or clinical completeness was newly verified.'};
}
