// Test support only. One Chrome per test file (per distinct set of launch options), a fresh browser context per test.
// Launching Chrome costs 0.3 to 1.2 s and, on a loaded machine, browser.close() often waits out Playwright's 30 s
// timer before force-killing Chrome; closing a context does not. Cookies, storage, routes, permissions and downloads
// belong to the context, so they stay isolated per test. The browser is closed once, when the file's tests are done.
import {after} from 'node:test';
import {chromium} from 'playwright';

const launched = new Map();

// The shared Browser for these exact launch options. A browser that was disconnected (closed or crashed) is replaced.
export async function sharedBrowser(options = {}) {
  const key = JSON.stringify(options);
  const pending = launched.get(key);
  if (pending) {
    try { const browser = await pending; if (browser.isConnected()) return browser; } catch { /* launch failed: try again */ }
  }
  const next = chromium.launch(options);  launched.set(key, next);
  return next;
}

// A fresh context on the shared browser. The test closes it at its end (finally or t.after), so the next test again
// starts with no open context. Contexts are never closed here: a test may hold several of its own at once.
export async function freshContext(launchOptions = {}, contextOptions = {}) {
  return (await sharedBrowser(launchOptions)).newContext(contextOptions);
}

// For test code (never product code) that only opens pages and contexts on a browser it launched: the same calls on
// the shared browser, and close() closes just the contexts opened through this lease instead of all of Chrome.
// browser.newPage() pages keep their own context, as before, so page.close() still closes that context.
export async function browserLease(launchOptions = {}) {
  const browser = await sharedBrowser(launchOptions), opened = new Set();
  const track = ctx => { opened.add(ctx); ctx.once('close', () => opened.delete(ctx)); return ctx; };
  return {
    browser,
    newContext: async options => track(await browser.newContext(options)),
    newPage: async options => { const page = await browser.newPage(options); track(page.context()); return page; },
    // What this test's own browser would have held: only the contexts opened through the lease and still open.
    contexts: () => browser.contexts().filter(ctx => opened.has(ctx)),
    close: async () => { for (const ctx of [...opened]) await ctx.close(); },
  };
}

// End of a top-level test that handed the shared Browser itself to the code under test (which may open contexts on
// it, or have its methods patched by the test): undo the test's own-property patches and close every context, so the
// next test again finds a browser with no context open. Never call this from a subtest.
export async function releaseBrowser(browser) {
  for (const key of ['newContext', 'newPage']) if (Object.hasOwn(browser, key)) delete browser[key];
  // The prototype's close: a test may have replaced a context's own close() (for example with one that throws).
  if (browser.isConnected()) for (const ctx of browser.contexts()) await Object.getPrototypeOf(ctx).close.call(ctx);
}

after(async () => {
  const all = [...launched.values()];
  launched.clear();
  for (const pending of all) {
    const browser = await pending.catch(() => null);
    if (browser?.isConnected()) await browser.close();
  }
});
