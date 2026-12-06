import {spawn} from 'node:child_process';

// 0.19 (DEFECT-AUTH-08): PowerShell's start-up is timed on its own, not charged to the first operation. Before the first
// operation on a new helper, one probe line is written; any protocol reply proves the helper is reading. Vault.ps1 answers
// this line with {"ok":false} (an unknown mode, refused before any file access), so the probe changes no vault data.
// Start-up has its own deadline; every operation keeps its own 15-second deadline, started when it is written, as before.
// Worst case for the first operation on a new helper: VAULT_STARTUP_TIMEOUT_MS + the operation deadline (60 s, was 15 s).
export const VAULT_STARTUP_TIMEOUT_MS=45000;
const PROBE='{"mode":"ready"}';
// One private pipe per vault directory. No credential data enters command arguments.
export class VaultWorker {
  constructor(script,dir,{launch=spawn,timeout=15000,startupTimeout=VAULT_STARTUP_TIMEOUT_MS}={}){
    this.timeout=timeout;this.startupTimeout=startupTimeout;this.ready=false;this.tail=Promise.resolve();this.output='';this.closed=false;
    this.child=launch('powershell.exe',['-NoProfile','-NonInteractive','-File',script,'-Mode','worker','-Path',dir],{windowsHide:true,stdio:['pipe','pipe','pipe']});
    this.child.on('error',()=>this.close());this.child.on('exit',()=>this.close());
    if(!this.child.stdin||!this.child.stdout||!this.child.stderr){this.close();return;}
    for(const stream of [this.child.stdin,this.child.stdout,this.child.stderr])stream.on('error',()=>this.close());
    this.child.stdout.setEncoding('utf8');this.child.stderr.resume();
    // 0.19 (DEFECT-AUTH-06): a closed helper keeps nothing that arrives later (close() already cleared the buffer, and
    // no request is pending once closed, so nothing else changes).
    this.child.stdout.on('data',chunk=>{
      if(this.closed)return;
      this.output+=chunk;
      if(this.output.length>32*1024*1024)return this.close();
      const end=this.output.indexOf('\n');if(end<0)return;
      const line=this.output.slice(0,end);this.output=this.output.slice(end+1);
      const pending=this.pending;
      if(!pending||this.output.trim())return this.close();
      this.pending=null;
      clearTimeout(pending.timer);
      // The start-up probe: a JSON object with a boolean "ok" (Vault.ps1 sends {"ok":false}) means the helper is ready.
      if(pending.startup){let reply=null;try{reply=JSON.parse(line);}catch{}if(reply&&typeof reply==='object'&&typeof reply.ok==='boolean')return pending.resolve();pending.reject(Error('Cannot access encrypted configuration under this Windows account.'));return this.close();}
      try{const result=JSON.parse(line);if(result.ok!==true)throw Error();pending.resolve(JSON.parse(result.raw));}
      catch{pending.reject(Error('Cannot access encrypted configuration under this Windows account.'));}
    });
    // Pending operations have a referenced timeout; an idle helper cannot keep Node alive.
    this.child.unref();for(const stream of [this.child.stdin,this.child.stdout,this.child.stderr])stream.unref?.();
  }
  // Runs once per helper, inside the request queue, so requests queued behind the first share one start-up. A start-up
  // that fails or runs out of time closes the helper; the requests queued behind it are then refused as after any close.
  start(){
    return new Promise((resolve,reject)=>{
      if(this.closed){reject(Error('Cannot access encrypted configuration under this Windows account.'));return;}
      const timer=setTimeout(()=>this.close('Encrypted configuration worker startup timed out.'),this.startupTimeout);
      this.pending={resolve,reject,timer,startup:true};this.child.stdin.write(PROBE+'\n');
    }).then(()=>{this.ready=true;});
  }
  request(input){
    const run=()=>new Promise((resolve,reject)=>{
      if(this.closed){reject(Error('Cannot access encrypted configuration under this Windows account.'));return;}
      const timer=setTimeout(()=>this.close('Encrypted configuration operation timed out.'),this.timeout);
      this.pending={resolve,reject,timer};this.child.stdin.write(input+'\n');
    });
    // A warm helper takes exactly the path it took before the start-up probe existed.
    const result=this.tail.then(()=>this.ready?run():this.start().then(run));this.tail=result.then(()=>{},()=>{});return result;
  }
  close(message='Cannot access encrypted configuration under this Windows account.'){
    if(this.closed)return;this.closed=true;this.output='';
    if(this.pending){clearTimeout(this.pending.timer);this.pending.reject(Error(message));this.pending=null;}
    this.child.stdin?.destroy();this.child.kill();
  }
}
