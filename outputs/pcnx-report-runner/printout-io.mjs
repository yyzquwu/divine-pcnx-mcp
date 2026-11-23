import { createHash } from 'node:crypto';
import { withBoundedFile } from './bounded-file.mjs';

export const maxPrintoutBytes = 20 * 1024 * 1024;
export const maxPrintoutMetadataBytes = 32 * 1024 * 1024;

export function fingerprintPrintout(file, errors, {validate=false}={}) {
  return withBoundedFile(file,maxPrintoutBytes,errors,async (handle,bytes)=>{
    if (validate) {
      const prefix=Buffer.alloc(5);
      if (bytes<100 || (await handle.read(prefix,0,prefix.length,0)).bytesRead!==prefix.length ||
        prefix.toString('ascii')!=='%PDF-') throw errors.changed();
    }
    const hash=createHash('sha256');
    if (bytes) {
      let read=0;
      for await (const chunk of handle.createReadStream({autoClose:false,start:0,end:bytes-1})) {
        read+=chunk.length;
        hash.update(chunk);
      }
      if (read!==bytes) throw errors.changed();
    }
    return {bytes,sha256:hash.digest('hex')};
  });
}
