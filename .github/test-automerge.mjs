// Exercise the proposed script only against simulated checks, jobs and repositories.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const file = new URL('./workflows/automerge.yml', import.meta.url);
const src = readFileSync(file, 'utf8').replaceAll('\r\n', '\n').split('script: |\n')[1];
assert(src.trimEnd().split('\n').every(l=>!l||l.startsWith(' '.repeat(12))));
const script=new (async()=>{}).constructor('github','context','core',src);
const names=['Short simulator (ubuntu-latest)','Short simulator (windows-latest)','Test suite (ubuntu-latest)','Test suite (windows-latest)','Windows package build and clean install','Other'];
const base='devin/integration',hold={name:'no-automerge'};
let count=0;
async function test(edit,expected=false){
  const pr={number:59,head:{sha:'H',repo:{full_name:'o/r'},ref:'feat'},base:{ref:base},state:'open',labels:[]};
  const checks=names.map((name,i)=>({name,head_sha:'H',status:'completed',conclusion:'success',app:{slug:'github-actions'},check_suite:{id:1},url:'check/'+i,started_at:'2026-12-11T00:00:00Z'}));
  const runs=[{id:10,path:'.github/workflows/tests.yml',head_branch:'feat',head_sha:'H',status:'completed',conclusion:'success',run_attempt:2,pull_requests:[{number:59,base:{ref:base},head:{sha:'H'}}],check_suite_id:1}];
  const jobs=checks.slice(0,5).map(c=>({...c,check_run_url:c.url}));
  const graph={baseRefName:base,headRefOid:'H',mergeable:'MERGEABLE',reviewThreads:{nodes:[],pageInfo:{}}};
  const now=structuredClone(pr);
  edit({checks,runs,jobs,pr,graph,now});
  let merged=false;
  const pulls={list:'pr',get:async()=>({data:now}),merge:async p=>{merged=p.sha==='H'&&p.pull_number===59&&p.merge_method==='merge'}};
  const github={rest:{pulls,checks:{listForRef:'checks'},actions:{listWorkflowRunsForRepo:'runs',listJobsForWorkflowRunAttempt:'jobs'}},
    graphql:async()=>({repository:{pullRequest:graph}}),
    paginate:async(k,p)=>{
      if(k==='checks') assert.equal(p.ref,'H');
      if(k==='runs') assert.deepEqual([p.head_sha,p.event],['H','pull_request']);
      if(k==='jobs') assert.deepEqual([p.run_id,p.attempt_number],[10,2]);
      return {pr:[pr],checks,runs,jobs}[k];
    }};
  await script(github,{repo:{owner:'o',repo:'r'}},{info(){},notice(){}});
  assert.equal(merged,expected,String(edit));count++;
}
const states=['success','missing','neutral','skipped','stale','pending','failure','cancelled','timed_out','action_required','startup_failure','stale-head','queued'];
await test(({runs})=>runs[0].path += '@refs/pull/59/merge',true);
await test(({runs})=>runs[0].path += '@refs/heads/feature/one',true);
await test(({runs})=>runs[0].path += '@');
await test(({runs})=>runs[0].path += '.old@refs/heads/main');
await test(({runs})=>runs.push({...runs[0],id:11,path:runs[0].path+'@refs/pull/59/merge',status:'queued'}));
for(const a of states) for(const b of states) await test(({checks})=>{
  for(const i of [1,0]){
    const s=[a,b][i],c=checks[i];
    if(s==='missing') checks.splice(i,1);
    else if(s==='stale-head') c.head_sha='old';
    else if(s==='pending'||s==='queued') c.status=s;
    else c.conclusion=s;
  }
},a==='success'&&b==='success');
for(const i of [0,1,2,3,4]){
  await test(({jobs})=>jobs.splice(i,1));
  await test(({jobs})=>jobs[i].check_run_url='old');
  await test(({jobs})=>jobs[i].conclusion='neutral');
  await test(({checks})=>checks[i].app.slug='other');
  await test(({checks})=>checks[i].check_suite={id:9});
  await test(({checks})=>checks.push({...checks[i],started_at:null,status:'queued'}));
}
for(const i of [2,3,4]) await test(({checks})=>checks.splice(i,1));
for(const s of ['neutral','skipped','failure']) await test(({checks})=>checks[5].conclusion=s,s!=='failure');
for(const edit of [
 ({jobs})=>jobs.splice(2,3),({jobs})=>jobs[4].conclusion='skipped',
 ({checks,runs})=>{delete runs[0].check_suite_id;checks.forEach(c=>delete c.check_suite)},
 ({checks})=>checks.push({...checks[5],status:'queued',started_at:null,conclusion:null}),
 ({checks})=>checks.push({...checks[5],app:{slug:'other'},conclusion:'failure',started_at:null}),
 ({checks})=>checks.push({...checks[2],conclusion:'failure'}),
 ({runs})=>runs[0].pull_requests[0].base={ref:'main'},({runs})=>runs[0].pull_requests[0].head.sha='old',
 ({now})=>now.labels.push({name:'No-Automerge'}),
 ({runs})=>runs.length=0,({runs})=>runs[0].head_sha='old',({runs})=>runs[0].pull_requests=[],
 ({runs})=>runs.push({...runs[0],id:11,status:'queued'}),
 ({pr})=>pr.draft=true,({pr})=>pr.head.repo=null,({pr})=>pr.labels.push(hold),
 ({graph})=>graph.reviewThreads.nodes.push({isResolved:false}),({graph})=>graph.reviewDecision='CHANGES_REQUESTED',
 ({graph})=>graph.mergeable='UNKNOWN',({graph})=>graph.baseRefName='main',({graph})=>graph.headRefOid='moved',
 ({now})=>now.base.ref='main',({now})=>now.head.sha='moved',({now})=>now.labels.push(hold),({now})=>now.draft=true
]) await test(edit);
console.log(count+' synthetic workflow cases passed');
