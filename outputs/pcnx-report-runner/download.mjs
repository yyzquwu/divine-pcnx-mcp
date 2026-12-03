// Crystal may initiate a download from the viewer or from a new export page.
// Dec 3 2026 (DEFECT-REPORT-10/-11): report.mjs Runner.run binds the viewer to its own Process click and the download to its own OK
// click. Each binding has one switch here (default on); setting one to false restores the earlier first-event behaviour for it alone.
export const REPORT_VIEWER_BINDING = true;   // the viewer popup must fire after this job's Process click was dispatched
export const REPORT_DOWNLOAD_BINDING = true; // the download must fire after this job's OK click was dispatched
// bound: a download event before arm() is ignored (the wait continues; nothing is done to that download); arm() is called just
// before the click that should produce the download. Unbound (the default for every other caller), arm() does nothing.
export function watchDownload(ctx, timeout = 120000, source, { bound = false } = {}) {
  const pages = new Set(), network = [];
  let resolve, reject, timer, armed = !bound;
  const promise = new Promise((yes,no) => { resolve=yes; reject=no; });
  promise.catch(() => {});
  const done = dl => { if(!armed)return; dispose(); resolve(dl); };
  const add = p => { if(pages.has(p))return;pages.add(p);p.on('download',done);if(source)p.on('popup',add); };
  const response = r => {
    const h=r.headers();
    if (network.length < 20) network.push({ status:r.status(), mime:h['content-type']?.split(';')[0], attachment:/attachment/i.test(h['content-disposition'] || '') });
  };
  const failed = r => { if(network.length < 20)network.push({failure:r.failure()?.errorText?.match(/net::[A-Z_]+/)?.[0] || 'request_failed'}); };
  function dispose() {clearTimeout(timer);ctx.off('page',add);ctx.off('response',response);ctx.off('requestfailed',failed);for(const p of pages){p.off('download',done);if(source)p.off('popup',add);}}
  if(source)add(source);else{ctx.on('page',add);ctx.pages().forEach(add);}ctx.on('response',response);ctx.on('requestfailed',failed);
  timer=setTimeout(()=>{dispose();const e=new Error('The report did not produce a browser download.');e.name='TimeoutError';e.download_diagnostics=network;reject(e);},timeout);
  return {promise,dispose,arm:()=>{armed=true;}};
}
