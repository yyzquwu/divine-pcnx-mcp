import http from 'node:http';
import net from 'node:net';
import {randomUUID} from 'node:crypto';

export const EGRESS_HOSTS = Object.freeze({
  EXPORT: Object.freeze(['lasapcpcnx.netsmartcloud.com','lasapcnx.netsmartcloud.com']),
  SIGN_IN: Object.freeze(['lasapcpcnx.netsmartcloud.com','lasapcnx.netsmartcloud.com','auth.netsmartcloud.com','login.microsoftonline.com','lasapcwebnow.netsmartcloud.com'])
});
export const egressError = (kind='policy_unverified') => Object.assign(new Error(kind==='destination_refused'?'A browser connection was refused by the billing destination allowlist. Billing is held for review; inspect the fixed egress denial classes.':kind==='proxy_error'?'The billing network proxy failed. Billing is held for review.':'Browser network policy could not be verified. Billing is held for review.'), {code:'EGRESS_DENIED',authReason:'egress_denied',egressFailure:kind,review_required:true});
export const egressHost = s => typeof s==='string' && s.length<=253 && /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(s);
// A deliberately narrow diagnostic exception, never a destination permission. No decoding/normalization.
export const deniedNetsmartHost = s => typeof s==='string' && s.length<=81 && s===s.trim() && /^[a-z0-9-]+\.netsmartcloud\.com$/.test(s) && egressHost(s) && !s.startsWith('xn--') ? s : undefined;
export const EGRESS_CATEGORIES = Object.freeze(['non_allowlisted','sign_in_host_in_export','ip_literal','invalid_authority','policy_host_refused','proxy_error']);
export const egressCounts = v => Object.fromEntries(EGRESS_CATEGORIES.filter(k=>Number.isSafeInteger(v?.[k])&&v[k]>0).map(k=>[k,Math.min(v[k],255)]));
const phases=['startup','sign_in','export'], sources=['browser_startup','page_correlated','unattributed'];
const destinations=['google_service','microsoft_static_cdn','microsoft_other','netsmart_other_subdomain','application_host','ip_literal','invalid_authority','other'];
const detailKeys=phases.flatMap(p=>sources.flatMap(s=>destinations.map(d=>`${p}.${s}.${d}`)));
export const egressDetails = v => Object.fromEntries(detailKeys.filter(k=>Number.isSafeInteger(v?.[k])&&v[k]>0).map(k=>[k,Math.min(v[k],255)]));
export const egressDetailKey = v => phases.includes(v?.phase)&&sources.includes(v?.source)&&destinations.includes(v?.destination)?`${v.phase}.${v.source}.${v.destination}`:null;
// Classification is diagnostic only: suffixes here NEVER authorize a connection.
export function egressDestination(host) {
  if(net.isIP(host.replace(/^\[|\]$/g,''))||/^\d+$/.test(host))return 'ip_literal';
  if(!egressHost(host))return 'invalid_authority';
  if(EGRESS_HOSTS.EXPORT.includes(host))return 'application_host';
  if(['aadcdn.msauth.net','aadcdn.msftauth.net','logincdn.msauth.net','logincdn.msftauth.net'].includes(host))return 'microsoft_static_cdn';
  const under=d=>host===d||host.endsWith('.'+d);
  if(['google.com','googleapis.com','gstatic.com','googleusercontent.com','gvt1.com','gvt2.com'].some(under))return 'google_service';
  if(['microsoft.com','microsoftonline.com','msauth.net','msftauth.net','live.com'].some(under))return 'microsoft_other';
  if(host.endsWith('.netsmartcloud.com'))return 'netsmart_other_subdomain';
  return 'other';
}
const category = (host,phase) => net.isIP(host.replace(/^\[|\]$/g,''))||/^\d+$/.test(host)?'ip_literal':!egressHost(host)?'invalid_authority':!EGRESS_HOSTS.SIGN_IN.includes(host)?'non_allowlisted':phase==='EXPORT'&&!EGRESS_HOSTS.EXPORT.includes(host)?'sign_in_host_in_export':'policy_host_refused';

// Resolver injection is constructor-only for offline tests; no environment/config-file bypass.
export async function startEgress({onDeny=()=>{},resolve=host=>({host,port:443}),diagnoseNetsmartHost=false}={}) {
  let phase='SIGN_IN', stage='startup', failed=false, closed=false, checked=false, requested=false;
  const sockets=new Set(), tunnels=new Map(), requests=new Map(), token=randomUUID();
  const detail=host=>({phase:stage,source:stage==='startup'?'browser_startup':Date.now()-(requests.get(host)??-Infinity)<5000?'page_correlated':'unattributed',destination:egressDestination(host)});
  const own=s=>{sockets.add(s);s.on('error',()=>s.destroy());s.once('close',()=>{sockets.delete(s);tunnels.delete(s);});return s;};
  const deny=(raw,s,connectHost)=>{
    const host=String(raw||'').toLowerCase();
    const diagnostic=!failed&&!closed&&diagnoseNetsmartHost===true&&stage==='sign_in'&&!EGRESS_HOSTS.SIGN_IN.includes(host)?deniedNetsmartHost(connectHost):undefined;
    failed=true;
    // Only the opted-in first sign-in CONNECT denial may disclose one bounded Netsmart hostname.
    onDeny(category(host,phase),{...detail(host),...(diagnostic?{denied_netsmart_host:diagnostic}:{})});
    s.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    for(const other of sockets)if(other!==s)other.destroy();
  };
  const server=http.createServer((req,res)=>{
    // This exact owned check is local for the proxy's lifetime: Chromium may repeat it.
    // Never resolve/forward it, and never let a repeat clear a prior real denial.
    if(!failed&&!closed&&req.method==='GET'&&req.url===checkUrl){checked=true;res.setHeader('Content-Type','text/html');res.setHeader('Cache-Control','no-store');res.end('<link rel=icon href=data:,><body>'+token+'</body>');return;}
    let host='invalid-host';try{host=new URL(req.url).hostname;}catch{}
    deny(host,req.socket);
  });
  server.on('connection',own);
  server.on('upgrade',(req,s)=>{let host='invalid-host';try{host=new URL(req.url).hostname;}catch{}deny(host,s);});
  server.on('connect',(req,client,head)=>{
    requested=true;
    const m=/^(\[[^\]]+\]|[^:]+):([0-9]+)$/.exec(req.url||''), host=m?.[1]?.toLowerCase()||'';
    if(failed||closed||!m||m[2]!=='443'||!egressHost(host)||net.isIP(host)||!EGRESS_HOSTS[phase].includes(host)){deny(host,client,m?.[2]==='443'?m[1]:undefined);return;}
    tunnels.set(client,host);
    Promise.resolve().then(()=>resolve(host)).then(target=>{
      if(client.destroyed||closed||failed||!EGRESS_HOSTS[phase].includes(host)){client.destroy();return;}
      const upstream=own(net.connect(target));tunnels.set(upstream,host);
      client.once('close',()=>upstream.destroy());upstream.once('close',()=>client.destroy());
      upstream.setTimeout(30000,()=>upstream.destroy());
      upstream.once('connect',()=>{
        if(closed||failed||!EGRESS_HOSTS[phase].includes(host)){client.destroy();upstream.destroy();return;}
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if(head.length)upstream.write(head);client.pipe(upstream);upstream.pipe(client);
      });
    }).catch(()=>client.destroy());
  });
  server.on('clientError',(_,s)=>deny('',s));
  server.on('error',()=>{if(!closed){failed=true;onDeny('proxy_error',{phase:stage,source:'unattributed',destination:'other'});for(const s of sockets)s.destroy();}});
  await new Promise((r,j)=>{server.once('error',j);server.listen(0,'127.0.0.1',()=>{server.removeListener('error',j);r();});});
  const url='http://127.0.0.1:'+server.address().port, checkUrl='http://pcnx-egress-check.invalid/'+token;
  return {url,checkUrl,token,checked:()=>checked&&!failed,
    retryableStartup:()=>stage==='startup'&&!failed&&!closed&&!requested,
    // Monotonic observation retained through proxy close/draining; never grants retry.
    startupUncontested:()=>stage==='startup'&&!failed&&!requested,
    sessionPhase(){if(stage==='startup')stage='sign_in';},
    // Host-only, volatile and bounded correlation; no URL, request text or initiator is retained.
    // CONNECT is shared across requests, so absence of a match does NOT prove browser-internal traffic.
    notePageRequest(url){try{const host=new URL(url).hostname.toLowerCase();if(host.length>253)return;requests.delete(host);if(requests.size>=128)requests.delete(requests.keys().next().value);requests.set(host,Date.now());}catch{}},
    exportPhase(){if(failed||closed)throw egressError();phase='EXPORT';stage='export';requests.clear();for(const [s,h]of tunnels)if(!EGRESS_HOSTS.EXPORT.includes(h))s.destroy();},
    async close(){if(closed)return;closed=true;requests.clear();for(const s of sockets)s.destroy();await new Promise(r=>server.close(r));}
  };
}
