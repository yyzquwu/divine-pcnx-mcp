import {DatabaseSync} from 'node:sqlite';

// Offline release handover must not run a Store constructor: it can migrate and recover jobs.
let db;
try {
  db=new DatabaseSync(process.argv[2],{readOnly:true});
  db.exec('BEGIN');
  const has=name=>!!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
  const holds=has('active_worker_holds');
  const migrated=has('store_migrations')&&!!db.prepare("SELECT 1 FROM store_migrations WHERE id='active-worker-holds-v1'").get();
  if(holds!==migrated)throw Error('inconsistent journal');
  if(holds&&db.prepare('SELECT id, job_id, phase FROM active_worker_holds LIMIT 1').get())process.exitCode=2;
}catch{process.exitCode=1;}finally{db?.close();}
