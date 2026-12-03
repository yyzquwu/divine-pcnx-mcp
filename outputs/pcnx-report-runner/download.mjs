// Crystal may initiate a download from the viewer or from a new export page.
// Dec 3 2026 (DEFECT-REPORT-10): report.mjs Runner.run binds the viewer to its own Process click. The switch is here (default on);
// setting it to false restores the earlier first-popup behaviour.
export const REPORT_VIEWER_BINDING = true;   // the viewer popup must fire after this job's Process click was dispatched
export function watchDownload(ctx, timeout = 120000, source) {
  const pages = new Set(), network = [];
  let resolve, reject, timer;
  const promise = new Promise((yes,no) => { resolve=yes; reject=no; });
  promise.catch(() => {});
  const done = dl => { dispose(); resolve(dl); };
  const add = p => { if(pages.has(p))return;pages.add(p);p.on('download',done);if(source)p.on('popup',add); };
  const response = r => {
    const h=r.headers();
    if (network.length < 20) network.push({ status:r.status(), mime:h['content-type']?.split(';')[0], attachment:/attachment/i.test(h['content-disposition'] || '') });
  };
  const failed = r => { if(network.length < 20)network.push({failure:r.failure()?.errorText?.match(/net::[A-Z_]+/)?.[0] || 'request_failed'}); };
  function dispose() {clearTimeout(timer);ctx.off('page',add);ctx.off('response',response);ctx.off('requestfailed',failed);for(const p of pages){p.off('download',done);if(source)p.off('popup',add);}}
  if(source)add(source);else{ctx.on('page',add);ctx.pages().forEach(add);}ctx.on('response',response);ctx.on('requestfailed',failed);
  timer=setTimeout(()=>{dispose();const e=new Error('The report did not produce a browser download.');e.name='TimeoutError';e.download_diagnostics=network;reject(e);},timeout);
  return {promise,dispose};
}
