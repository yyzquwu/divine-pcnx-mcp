// Synthetic test evidence only. Never imported by the connector runtime.
import {readdir,readFile} from 'node:fs/promises';
import path from 'node:path';
import dgram from 'node:dgram';
import {Store} from './store.mjs';
import {EGRESS_HOSTS} from './billing-egress.mjs';

export function trackBilling(t,kernel,{unprotected=false}={}) {
  const launch=kernel.launch.bind(kernel),resolve=kernel.egress.resolve,create=dgram.createSocket;
  const rows=[];let launches=0,restored=0,udp=0,denied=0;
  kernel.egress.resolve=(host,...args)=>{if(!EGRESS_HOSTS.SIGN_IN.includes(host))denied++;return resolve(host,...args);};
  dgram.createSocket=(...args)=>{const s=create(...args);s.on('message',b=>udp+=b.length);return s;};
  kernel.launch=async(row,pw,...args)=>{
    launches++;rows.push(row);
    return launch(row,{...pw,chromium:{...pw.chromium,connectOverCDP:async(...args)=>{
      const b=await pw.chromium.connectOverCDP(...args),nc=b.newContext.bind(b);
      b.newContext=opts=>{if(opts?.storageState)restored++;return nc(opts);};return b;
    }}},...args);
  };
  t.after(()=>{dgram.createSocket=create;});
  return async({job,q,dir,priv,raw=0,delivery=0,extraUdp=0,expectedFailure=false,teardown})=>{
    const reopened=new Store(path.join(dir,'jobs.sqlite'));
    let held;try{held=reopened.queueReview();}finally{reopened.close();}
    const active=await Promise.all(rows.map(row=>kernel.active(row)));
    const journal=await readFile(path.join(priv,'billing-lifetime.json'),'utf8').then(JSON.parse,e=>{
      if(e.code==='ENOENT'&&t.name.startsWith('r15 native startup '))return {owners:[]};throw e;
    });
    const auth=job.performance?.auth??{},startupFailure=job.state==='failed'&&!auth.events?.some(e=>e.code==='state_restored');
    const evidence={case:t.name,state:job.state,code:job.code??null,egress_failure:auth.egress_failure??null,reason:auth.reason??null,
      expected_failure:expectedFailure,protected_udp:!unprotected,udp_bytes:udp+extraUdp,raw_bytes:raw,denied_resolution:denied,denied_delivery:delivery,
      held:q.paused,durable_hold:held===true,teardown_verified:teardown??auth.events?.some(e=>e.code==='teardown_verified')===true,
      owners:journal.owners.length,active_processes:active.reduce((n,v)=>n+v,0),proxies:kernel.proxies.size,transports:kernel.transports.size,profiles:await readdir(path.join(priv,'billing-profiles')),
      launches,restored,startup_failure:startupFailure,attempts:job.attempts,process_started:job.process_started===true,process_outcome_unknown:job.process_outcome_unknown===true};
    t.diagnostic('PCNX_NATIVE_PROOF '+JSON.stringify(evidence));return evidence;
  };
}
