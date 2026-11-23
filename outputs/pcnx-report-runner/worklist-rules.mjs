// Workstream L (Nov 12 2026): SAPC rule windows for pcnx_worklist. Source: SUD Treatment Services Provider Manual,
// Version 11.0, Last Update June 2026 (page numbers are the manual's own). Rule text is quoted; anything the text does not
// say unambiguously is left to a person (see the L report) and is not encoded here.
//
// Business days: Monday-Friday. The code base has no holiday list, so County/State holidays count as business days; a note
// around a holiday can therefore be listed one business day early (over-listing, never hiding).
export const manual='SAPC SUD Treatment Services Provider Manual v11.0 (June 2026)';
export const rules={
  'sapc-progress-note-3-business-days':{text:'"Provider staff need to complete Progress Notes within three (3) business days of providing a service ... The day the service is provided counts as day zero (0)."',source:`${manual}, Progress Notes, p.205`},
  'sapc-crisis-note-1-calendar-day':{text:'"... except for crisis services, which need to be completed within one (1) calendar day. The day the service is provided counts as day zero (0)."',source:`${manual}, Progress Notes, p.205`},
  'sapc-nonresidential-reverification-window':{text:'Reverification for Non-Residential Services (ASAM 0.5, 1.0, 2.1, 2.5, OTP, and the Recovery Incentive Program): "Need to submit ongoing verification requests at least 21 calendar days but no earlier than 30 days in advance of the end date of current authorization or verification."',source:`${manual}, Table 15: Utilization Management Notification Timeframes, p.176`},
  'sapc-residential-rbh-reauthorization-window':{text:'"Need to submit residential and RBH reauthorization requests no earlier than seven (7) calendar days in advance of the end date of current authorization."',source:`${manual}, Table 15: Utilization Management Notification Timeframes, p.176`},
  'sapc-problem-list-review-interval':{text:'Problem List Review: "Residential: Every 15 calendar days, at minimum. OP, IOP, RS: Every 30 calendar days, at minimum." A Progress Note with the Problem List-Treatment Plan Development Review service type records a review that needed no changes.',source:`${manual}, Table 18: Problem List Minimum Requirements for non-OTP Settings, p.202`},
  'sapc-problem-list-update-interval':{text:'Problem List Update: Residential "No later than 30 calendar days after the signing of the initial care plan, and no later than 30 calendar days for each problem list thereafter, or when there is a significant event, whichever occurs first"; OP, IOP, RS the same with 90 calendar days.',source:`${manual}, Table 18: Problem List Minimum Requirements for non-OTP Settings, p.202`}
};
export const rule=(id,extra={})=>({rule:id,...rules[id],...extra});
export const daysRule=(text,extra={})=>({rule:'days',text,source:'pcnx_worklist days parameter',...extra});

const t=d=>Date.parse(d+'T00:00:00Z');
export const addDays=(d,n)=>new Date(t(d)+n*864e5).toISOString().slice(0,10);
// The n-th business day after d (d itself is day 0, whatever weekday it is).
export function addBusinessDays(d,n){let x=d,k=0;while(k<n){x=addDays(x,1);const w=new Date(t(x)).getUTCDay();if(w!==0&&w!==6)k++;}return x;}
// Business days strictly after a and on or before b (0 when b<=a).
export function businessDaysBetween(a,b){let n=0,x=a;while(x<b){x=addDays(x,1);const w=new Date(t(x)).getUTCDay();if(w!==0&&w!==6)n++;}return n;}

// Level-of-care groups named in Table 15 (authorizations). Labels are matched as recorded text; anything else is unclassified
// (Recovery Support Services, withdrawal management and unknown labels are not named in the Table 15 rows used here).
export function authorizationGroup(loc,program) {
  const s=String(loc??'').trim();
  if(/\bWM\b|withdrawal/i.test(s))return null;
  if(/^RBH\b|recovery bridge housing/i.test(s))return 'rbh';
  if(/\bASAM\s*3\.[135]\b/i.test(s))return 'residential';
  if(/^ASAM\s*(0?\.5|1\.0|2\.1|2\.5)\b/i.test(s)||/\bOTP\b|opioid treatment program/i.test(s)||/^RI Program\b|recovery incentive/i.test(s))return 'non_residential';
  return null;
}
// Submission window for one authorization end date, or null when the level of care is not classified.
export function submissionWindow(group,end,asOf) {
  if(!group)return null;
  if(group==='non_residential'){const opens=addDays(end,-30),latest=addDays(end,-21);return rule('sapc-nonresidential-reverification-window',{level_of_care_group:group,window_opens:opens,latest_on_time:latest,window_status:asOf<opens?'not_yet_open':asOf<=latest?'open':'past_latest_on_time_date'});}
  const opens=addDays(end,-7);return rule('sapc-residential-rbh-reauthorization-window',{level_of_care_group:group,window_opens:opens,latest_on_time:null,window_status:asOf<opens?'not_yet_open':'open'});
}

// Problem List groups named in Table 18 (non-OTP). Census "Level of Care Admitted" labels as recorded.
export function problemListGroup(loc) {
  const s=String(loc??'').trim();
  if(/\bWM\b|withdrawal/i.test(s))return null;
  if(/\bASAM\s*3\.[135]\b/i.test(s)||/^residential\b/i.test(s))return 'residential';
  if(/^ASAM\s*(1\.0|2\.1)\b/i.test(s)||/^recovery services\b|^RSS?\b/i.test(s))return 'op_iop_rs';
  return null;
}
export const planIntervals={residential:{review:15,update:30},op_iop_rs:{review:30,update:90}};
// Draft document classification for the progress-note rules; form and note type labels are matched as recorded text.
export const isProgressNote=form=>/progress\s*note/i.test(String(form??''));
export const isCrisis=noteType=>/^crisis\b/i.test(String(noteType??'').trim());
export const isReviewService=serviceType=>/problem\s*list.*(review|development)/i.test(String(serviceType??''));
