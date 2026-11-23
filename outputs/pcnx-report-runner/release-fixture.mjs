import {writeFile,readFile,mkdir} from 'node:fs/promises';
import path from 'node:path';
const apps=new Set();
export async function releaseService(app) {
  apps.add(app);
  await writeFile(path.join(app,'server.mjs'),`import http from 'node:http';import fs from 'node:fs';import path from 'node:path';
const version=JSON.parse(fs.readFileSync(new URL('./package.json',import.meta.url))).version,dir=path.join(process.env.PCNX_STATE_DIR,'private');fs.mkdirSync(dir,{recursive:true});
const s=http.createServer((q,r)=>{r.setHeader('Content-Type','application/json');if(q.url==='/api/health')r.end(JSON.stringify({version}));else if(q.url==='/admin/shutdown'){r.end('{"stopping":true}');s.close(()=>process.exit(0));s.closeIdleConnections();}else{r.writeHead(404);r.end('{}');}});
s.listen(0,'127.0.0.1',()=>{const c=JSON.stringify({pid:process.pid,base:'http://127.0.0.1:'+s.address().port,token:'synthetic'});fs.writeFileSync(path.join(dir,'connection.json'),c);fs.writeFileSync(new URL('./synthetic-connection.json',import.meta.url),c);});`);
  await writeFile(path.join(app,'Start.ps1'),`param([switch]$NoOpen)\nStart-Process -FilePath $env:PCNX_NODE -ArgumentList ('"'+(Join-Path $PSScriptRoot 'server.mjs')+'"') -WindowStyle Hidden\n`);
}
export async function closeReleaseServices(dir) {
  for(const app of [...apps])if(app.startsWith(dir+path.sep)){
    const c=await readFile(path.join(app,'synthetic-connection.json'),'utf8').then(JSON.parse).catch(()=>null);
    if(c)await Promise.resolve().then(()=>fetch(c.base+'/admin/shutdown',{method:'POST'})).catch(()=>{});
    apps.delete(app);
  }
}
