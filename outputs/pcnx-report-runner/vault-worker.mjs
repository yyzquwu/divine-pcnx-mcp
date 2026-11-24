import {spawn} from 'node:child_process';

// One private pipe per vault directory. No credential data enters command arguments.
export class VaultWorker {
  constructor(script,dir,{launch=spawn,timeout=15000,startupTimeout=90000}={}){
    this.ready=false;this.startupTimeout=startupTimeout;
    this.timeout=timeout;this.tail=Promise.resolve();this.output='';this.closed=false;
    this.child=launch('powershell.exe',['-NoProfile','-NonInteractive','-File',script,'-Mode','worker','-Path',dir],{windowsHide:true,stdio:['pipe','pipe','pipe']});
    this.child.on('error',()=>this.close());this.child.on('exit',()=>this.close());
    if(!this.child.stdin||!this.child.stdout||!this.child.stderr){this.close();return;}
    for(const stream of [this.child.stdin,this.child.stdout,this.child.stderr])stream.on('error',()=>this.close());
    this.child.stdout.setEncoding('utf8');this.child.stderr.resume();
    this.child.stdout.on('data',chunk=>{
      this.output+=chunk;
      if(this.output.length>32*1024*1024)return this.close();
      const end=this.output.indexOf('\n');if(end<0)return;
      const line=this.output.slice(0,end);this.output=this.output.slice(end+1);
      const pending=this.pending;
      if(!pending||this.output.trim())return this.close();
      this.pending=null;
      clearTimeout(pending.timer);
      try{const result=JSON.parse(line);if(result.ok!==true)throw Error();pending.resolve(JSON.parse(result.raw));}
      catch{pending.reject(Error('Cannot access encrypted configuration under this Windows account.'));}
    });
    // Pending operations have a referenced timeout; an idle helper cannot keep Node alive.
    this.child.unref();for(const stream of [this.child.stdin,this.child.stdout,this.child.stderr])stream.unref?.();
  }
  exchange(input,timeout,message){
    return new Promise((resolve,reject)=>{
      if(this.closed){reject(Error('Cannot access encrypted configuration under this Windows account.'));return;}
      const timer=setTimeout(()=>this.close(message),timeout);
      this.pending={resolve,reject,timer};this.child.stdin.write(input+'\n');
    });
  }
  request(input){
    const run=async()=>{
      if(!this.ready){
        try{
          const ready=await this.exchange('{"mode":"ready"}',this.startupTimeout,'Encrypted configuration worker startup timed out.');
          if(ready!==true)throw Error('Invalid encrypted configuration worker handshake.');
          this.ready=true;
        }catch(e){this.close();throw e;}
      }
      return this.exchange(input,this.timeout,'Encrypted configuration operation timed out.');
    };
    const result=this.tail.then(run);this.tail=result.then(()=>{},()=>{});return result;
  }
  close(message='Cannot access encrypted configuration under this Windows account.'){
    if(this.closed)return;this.closed=true;this.output='';
    if(this.pending){clearTimeout(this.pending.timer);this.pending.reject(Error(message));this.pending=null;}
    this.child.stdin?.destroy();this.child.kill();
  }
}
