import { lstat, open } from 'node:fs/promises';

export async function withBoundedFile(file, maxBytes, {limited, changed}, consume) {
  const entry = await lstat(file);
  if (!entry.isFile()) throw changed();
  const handle = await open(file, 'r');
  try {
    const info = await handle.stat(), {size} = info;
    if (!Number.isSafeInteger(size) || size > maxBytes) throw limited();
    if (!info.isFile() || info.dev !== entry.dev || info.ino !== entry.ino) throw changed();
    const result = await consume(handle, size);
    const after = await handle.stat();
    if (after.size > maxBytes) throw limited();
    if (after.size !== size || after.mtimeMs !== info.mtimeMs) throw changed();
    return result;
  } finally {
    await handle.close();
  }
}

export async function readBoundedFile(file, maxBytes, errors) {
  return withBoundedFile(file, maxBytes, errors, async (handle, size) => {
    // Give the worker ownership of exactly these bytes without cloning an allocator slab.
    const data = Buffer.allocUnsafeSlow(size);
    for (let offset = 0; offset < size;) {
      const {bytesRead} = await handle.read(data, offset, size - offset, offset);
      if (!bytesRead) throw errors.changed();
      offset += bytesRead;
    }
    return data;
  });
}
