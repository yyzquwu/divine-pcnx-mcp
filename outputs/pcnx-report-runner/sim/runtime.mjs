import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, realpath, rmdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { envPath, SIMULATOR_MARKER, SIMULATOR_LOCK } from '../paths.mjs';
import { ReportError } from '../report.mjs';
import { TestKernel, TestVault } from '../test-vault.mjs';
import { config } from '../vault.mjs';
import { createSimulatorSessions, installSignInRoutes, simulatorIdentifierHash, useSimulatorSession } from './sign-in.mjs';
import { installReportRoutes } from './report-viewer.mjs';
import { installClientSearchRoutes, weekdaySearchClients } from './client-search.mjs';
import { installWebnowRoutes } from './chart-documents.mjs';
import { homeReports } from './report-forms.mjs';
import { generateWeekdayData } from './weekday-data.mjs';
import { simulatorFault } from './faults.mjs';

const invalid = message => new ReportError('INVALID_CONFIG', message);
const missing = e => e.code === 'ENOENT';

async function exists(file) {
  return lstat(file).then(() => true, e => { if (missing(e)) return false; throw e; });
}

// Resolve existing parents as well, so a new path under a junction cannot alias real state.
async function canonical(file) {
  try { return await realpath(file); }
  catch (e) {
    const parent = path.dirname(file);
    if (!missing(e) || parent === file || await exists(file)) throw e;
    return path.join(await canonical(parent), path.basename(file));
  }
}

function inside(parent, file) {
  const relative = path.relative(parent, file);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
}

class SimulatorKernel extends TestKernel {
  constructor(seed) {
    super();
    this.seed = seed === undefined ? '' : String(seed);
  }

  async lease(dir) {
    const lock = path.join(dir, SIMULATOR_LOCK);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    try { await mkdir(lock, { mode: 0o700 }); }
    catch (e) {
      if (e.code === 'EEXIST') throw invalid('The simulator state directory already has an ownership lock. Use a separate directory.');
      throw e;
    }
    try {
      // Never open an existing connector database in an unmarked private directory.
      const privateDir = path.join(dir, 'private');
      const marker = path.join(privateDir, SIMULATOR_MARKER);
      const contents = await readdir(privateDir).catch(e => { if (missing(e)) return []; throw e; });
      if (await exists(path.join(dir, 'connector-instance.lock'))
        || (contents.length && !contents.includes(SIMULATOR_MARKER))) {
        throw invalid('The simulator requires a fresh or previously initialized simulator state directory.');
      }
      if (!contents.includes(SIMULATOR_MARKER)) {
        await mkdir(privateDir, { recursive: true, mode: 0o700 });
        await writeFile(marker, this.seed, { flag: 'wx', mode: 0o600 });
      } else {
        const info = await lstat(marker);
        if (!info.isFile() || info.size !== this.seed.length || await readFile(marker, 'utf8') !== this.seed) {
          throw invalid('Use a separate simulator state directory when changing PCNX_SIM_DATA_SEED.');
        }
      }
    } catch (e) {
      await rmdir(lock);
      throw e;
    }
    const owner = { instance: randomUUID(), pid: process.pid };
    let held = true;
    return { owner, valid: () => held, release: async () => { await rmdir(lock); held = false; } };
  }
}

export async function createSimulator({ root, defaultStateDir, stateDir, downloads }) {
  const requested = envPath('PCNX_STATE_DIR');
  if (!requested) throw invalid('PCNX_SIMULATOR=1 requires an explicit PCNX_STATE_DIR.');
  const dir = await canonical(path.resolve(requested));
  if (stateDir !== undefined && path.relative(dir, await canonical(path.resolve(stateDir))) !== '') {
    throw invalid('The simulator must use the state directory from PCNX_STATE_DIR.');
  }
  const cfg = await config();
  for (const real of [defaultStateDir, path.resolve(root, cfg.private_directory)]) {
    const resolved = await canonical(real);
    if (inside(resolved, dir) || inside(dir, resolved)) throw invalid('Simulator state must be separate from the default state and the configured private directory.');
  }
  const privateDir = path.join(dir, 'private');
  if (path.relative(privateDir, await canonical(privateDir)) !== '') throw invalid('The simulator private directory must not redirect to another location.');
  for (const folder of [dir, privateDir]) {
    for (const name of ['login.dpapi', 'session.dpapi']) {
      if (await exists(path.join(folder, name))) throw invalid('Simulator state must not contain login.dpapi or session.dpapi.');
    }
  }
  const exportDir = await canonical(path.resolve(downloads ?? path.join(dir, 'downloads')));
  if (!inside(dir, exportDir) || inside(privateDir, exportDir) || path.relative(dir, exportDir) === '') {
    throw invalid('Simulator downloads must be in a separate subdirectory of PCNX_STATE_DIR.');
  }
  const sessionMode = process.env.PCNX_SIM_SESSION_MODE ?? 'absolute';
  if (!['absolute', 'idle'].includes(sessionMode)) {
    throw invalid('PCNX_SIM_SESSION_MODE must be absolute or idle.');
  }
  const idle = sessionMode === 'idle';
  const ttlSeconds = Number(process.env.PCNX_SIM_SESSION_TTL_SECONDS ?? (idle ? 2 : 12) * 60 * 60);
  // The Home page uses a browser timer whose maximum delay is a signed 32-bit integer.
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds * 1000 > 0x7fffffff) {
    throw invalid('PCNX_SIM_SESSION_TTL_SECONDS must be a positive integer within the browser timer range.');
  }
  const sessions = createSimulatorSessions(ttlSeconds, idle);
  const seed = process.env.PCNX_SIM_DATA_SEED;
  if (seed !== undefined && (!seed || /\D/.test(seed) || Number(seed) > 0xffff_ffff)) {
    throw invalid('PCNX_SIM_DATA_SEED must be an unsigned 32-bit decimal integer.');
  }
  const numericSeed = seed === undefined ? undefined : Number(seed);
  const fault = simulatorFault(process.env.PCNX_SIM_FAULT, process.env.PCNX_SIM_FAULT_DELAYS_MS);
  const weekday = numericSeed === undefined ? undefined : generateWeekdayData(numericSeed);
  const searchClients = weekday && weekdaySearchClients(weekday);
  const formFault = fault?.name === 'report-date-warning' || fault?.name === 'discard-form' ? fault.name : undefined;
  const reports = (searchClients || formFault) && homeReports(searchClients?.home, formFault);

  const vault = new TestVault(privateDir);
  const cfgForSimulator = {
    auto_sign_in: false, reuse_session: true, headless: true,
    session_identifier_sha256: simulatorIdentifierHash
  };
  const localVault = async () => ({ cfg: cfgForSimulator, vault });
  return {
    stateDir: dir, downloads: exportDir, vault, kernel: new SimulatorKernel(numericSeed),
    localVault,
    ...(idle ? { advanceTime: sessions.advanceTime } : {}),
    async prepareAuth() { return { ...await localVault(), saved: false, session: await vault.load('session') }; },
    launchBrowser(pw, options) {
      // Browser-level backstop for traffic that does not use Playwright's context router.
      return pw.chromium.launch({
        ...options, headless: true,
        proxy: { server: 'http://127.0.0.1:9', bypass: '<-loopback>' },
        args: ['--host-resolver-rules=MAP * ~NOTFOUND', '--disable-quic', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp']
      });
    },
    async newContext(browser, options) {
      const context = await browser.newContext({ ...options, offline: true, serviceWorkers: 'block' });
      try {
        // Register synthetic routes after the abort so Playwright evaluates them first.
        await context.route('**/*', route => route.abort('blockedbyclient'));
        await context.routeWebSocket('**/*', socket => socket.close());
        await installSignInRoutes(context, sessions, reports, fault);
        const authenticated = () => useSimulatorSession(context, sessions);
        await installReportRoutes(context, authenticated, weekday, searchClients?.home, fault);
        await installClientSearchRoutes(context, authenticated, searchClients?.admission);
        await installWebnowRoutes(context, authenticated, fault);
        return context;
      } catch (e) {
        await context.close().catch(() => {});
        throw e;
      }
    }
  };
}
