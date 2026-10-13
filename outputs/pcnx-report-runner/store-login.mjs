import { localVault } from './vault.mjs';
let input = '';
for await (const chunk of process.stdin) input += chunk;
try {
  const value = JSON.parse(input);
  if (typeof value.username !== 'string' || !/^[^\s@]+@ph\.lacounty\.gov$/i.test(value.username) || typeof value.password !== 'string' || !value.password)
    throw new Error('Invalid login.');
  const { vault } = await localVault();
  await vault.save('login', value);
  const reread = await vault.load('login');
  if (reread.username !== value.username || reread.password !== value.password) throw new Error('Verification failed.');
  console.log('Encrypted login saved and readback verified.');
} catch {
  console.error('Could not save and verify the encrypted login.'); process.exitCode = 1;
} finally { input = ''; }
