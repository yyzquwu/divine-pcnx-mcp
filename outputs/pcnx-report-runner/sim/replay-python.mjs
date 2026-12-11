import { execFileSync } from 'node:child_process';
import path from 'node:path';

export function replayPython(override = process.env.PCNX_PYTHON, execute = execFileSync) {
  const python = override || execute(process.platform === 'win32' ? 'python.exe' : 'python3',
    ['-I', '-B', '-c', 'import sys; sys.stdout.buffer.write(sys.executable.encode("utf-8"))'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000, windowsHide: true }).trim();
  if (!path.isAbsolute(python)) throw new Error('Replay requires an absolute Python executable path.');
  return python;
}
