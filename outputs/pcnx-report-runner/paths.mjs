import path from 'node:path';

export const SIMULATOR_MARKER = '.simulator';
export const SIMULATOR_LOCK = '.simulator-lock';

// Windows forms that name their location without the current drive or directory: X:\ or X:/ (drive-absolute),
// \\server\share (UNC) and \\?\ (device). Same rule as Test-PCNXFullyQualifiedPath in PCNX-Common.ps1.
// path.win32.isAbsolute is not enough: it also accepts \foo and /foo, which resolve against the current drive.
// Dec 3 2026 (DEFECT-STORE-04 = DEFECT-SURFACE-02): a device path must name something after the prefix. The bare prefix \\?\,
// or the prefix followed only by \ and /, resolves against the current drive (C:\? on C:, D:\? on D:), so it is refused.
const DRIVE = /^[A-Za-z]:[\\/]/, UNC = /^\\\\[^\\/]+[\\/]+[^\\/]+/, DEVICE = /^\\\\\?\\(?![\\/]*$)/;

export function isFullyQualifiedWindows(p) {
  return typeof p === 'string' && (DRIVE.test(p) || UNC.test(p) || DEVICE.test(p));
}

// For config, env and CLI paths that must never resolve against the process cwd.
export function isFullyQualified(p) {
  if (typeof p !== 'string') return false;
  return process.platform === 'win32' ? isFullyQualifiedWindows(p) : path.isAbsolute(p);
}

// Env-provided path: unset or empty gives undefined (keep the default). Set but not fully qualified throws,
// so the caller fails closed instead of resolving the value against the process cwd.
export function envPath(name, env = process.env) {
  const value = env[name];
  if (value === undefined || value === '') return undefined;
  if (!isFullyQualified(value)) {
    throw Object.assign(new Error(`${name} must be a fully qualified path (drive letter, UNC or device path); a relative or root-relative value is refused.`), { code: 'INVALID_CONFIG' });
  }
  return value;
}
