// Auth area, part 5: the real Vault.ps1 helper (Windows DPAPI, CurrentUser scope) through the real Vault class, in a
// fresh temp directory with the synthetic entry name "test". Starts PowerShell: run it through the limiter
// (tools\slot.mjs). Windows only; skipped elsewhere.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Vault, closeVaultWorkers } from './vault.mjs';

const SECRET = 'S3CR3T-000999';
const CANNOT = 'Cannot access encrypted configuration under this Windows account.';
const skip = process.platform !== 'win32' && 'Windows DPAPI only';
let dir;
test.before(async () => { dir = await mkdtemp(path.join(tmpdir(), 'pcnx-proof-auth-vault-')); });
test.after(async () => { closeVaultWorkers(); if (dir) await rm(dir, { recursive: true, force: true }); });

test('INV-AUTH-51 | TESTED | a saved entry reads back exactly, the file on disk never contains the plaintext (UTF-8 or UTF-16), and concurrent saves of one entry apply in call order (last call wins)', { skip }, async () => {
  const v = new Vault(dir);
  const value = { username: 'user000999@example.test', password: SECRET, note: 'ünïcødé ✓' };
  await v.save('test', value);
  assert.deepEqual(await v.load('test'), value);
  const bytes = await readFile(path.join(dir, 'test.dpapi'));
  assert.ok(!bytes.includes(Buffer.from(SECRET, 'utf8')) && !bytes.includes(Buffer.from(SECRET, 'utf16le')));
  const values = Array.from({ length: 5 }, (_, i) => ({ password: `${SECRET}-${i}` }));
  await Promise.all(values.map(x => v.save('test', x)));
  assert.deepEqual(await v.load('test'), values.at(-1));
  assert.equal(await v.load('session'), null, 'a missing entry loads as null without starting a decrypt');
});
test('INV-AUTH-52 | TESTED | a corrupted or foreign entry fails with the one fixed message, never with file contents or a stack', { skip }, async () => {
  const v = new Vault(dir);
  await writeFile(path.join(dir, 'login.dpapi'), Buffer.from('not a DPAPI blob ' + SECRET));
  await assert.rejects(v.load('login'), e => e.message === CANNOT);
});
