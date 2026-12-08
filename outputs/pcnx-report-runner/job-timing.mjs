import {authTelemetry} from './billing-auth.mjs';
// Bounded operational metrics only: never retain arbitrary diagnostics or source text.
export function jobTiming(v){
 if(!v||typeof v!=='object'||Array.isArray(v))return {};
 const r=Object.fromEntries(['attempt','preflight_ms','task_page_ms','patient_search_ms','chart_selection_ms','chart_navigation_ms','chart_readiness_polls','report_connect_ms','report_filters_ms','report_search_ms','report_form_ms','report_entry_ms','report_render_ms','report_export_options_ms','report_download_ms','report_validate_ms','report_cleanup_ms','local_ingest_ms','waiting_ms','worker_acquire_ms','worker_release_ms'].filter(k=>Number.isSafeInteger(v[k])&&v[k]>=0).map(k=>[k,v[k]]));
 for(const k of ['chart_network_idle','chart_ready','chart_busy_observed','waiting_seen','worker_reused','task_own_page'])if(typeof v[k]==='boolean')r[k]=v[k];
 if(v.auth&&typeof v.auth==='object')r.auth=authTelemetry(v.auth);
 return r;
}
