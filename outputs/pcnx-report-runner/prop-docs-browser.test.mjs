// Property tests for past bugs of the docs area, part 5 (browser fixture): the preview text reader readPreview
// (document-detail.mjs:92) runs inside the page, so it is tested in one headless Chrome for the whole file with a
// small number of generated pages. Every page is set with setContent; nothing is fetched. Invented text only.
import test from 'node:test';
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {fc} from './prop.mjs';
import {readPreview} from './document-detail.mjs';

// Each block holds one unique token. VIS tokens are rendered narrative and must be read; HID tokens are hidden,
// non-content or duplicated-by-markup and must never be read.
const BLOCKS={
  plain:t=>({html:`<p>Narrative ${t} line.</p>`,visible:true}),
  span:t=>({html:`<div><span>Inline</span> <b>${t}</b></div>`,visible:true}),
  overrideVisible:t=>({html:`<div style="visibility:hidden"><span style="visibility:visible">${t}</span></div>`,visible:true}),
  shadowVisible:t=>({html:`<div data-shadow="${t}"></div>`,visible:true,shadow:true}),
  slotted:t=>({html:`<div data-slot-host><span>${t}</span></div>`,visible:true,slot:true}),
  displayNone:t=>({html:`<p style="display:none">${t}</p>`,visible:false}),
  hiddenAttr:t=>({html:`<p hidden>${t}</p>`,visible:false}),
  ariaHidden:t=>({html:`<p aria-hidden="true">${t}</p>`,visible:false}),
  visibilityHidden:t=>({html:`<p style="visibility:hidden">${t}</p>`,visible:false}),
  contentVisibility:t=>({html:`<div style="content-visibility:hidden">${t}</div>`,visible:false}),
  script:t=>({html:`<script>/* ${t} */</script>`,visible:false}),
  style:t=>({html:`<style>/* ${t} */</style>`,visible:false}),
  template:t=>({html:`<template><p>${t}</p></template>`,visible:false}),
  noscript:t=>({html:`<noscript>${t}</noscript>`,visible:false}),
  shadowHidden:t=>({html:`<div data-shadow-hidden="${t}"></div>`,visible:false,shadow:true}),
  zeroSize:t=>({html:`<div style="display:contents"><p style="width:0;height:0;overflow:hidden;position:absolute">${t}</p></div>`,visible:null})
};
const blocksArb=fc.array(fc.constantFrom(...Object.keys(BLOCKS)),{minLength:1,maxLength:10});

let browser;
test.before(async()=>{browser=await chromium.launch({channel:'chrome',headless:true,chromiumSandbox:true});});
test.after(async()=>{await browser?.close();});

test('B-DOC-113 | for every generated preview (narrative mixed with display:none, hidden, aria-hidden, visibility:hidden, content-visibility:hidden, script, style, template and noscript content, open shadow roots and slots, a visible child inside a visibility:hidden parent), readPreview returns every rendered narrative token and no hidden or non-content token',async()=>{
  const page=await browser.newPage();
  try{
    await fc.assert(fc.asyncProperty(blocksArb,async kinds=>{
      const blocks=kinds.map((k,i)=>({kind:k,token:`${k.toUpperCase()}TOKEN${i}`,...BLOCKS[k](`${k.toUpperCase()}TOKEN${i}`)}));
      await page.setContent(`<!doctype html><main><div id="root" role="tabpanel" aria-label="Fictional Note">${blocks.map(b=>b.html).join('')}</div></main>`);
      await page.evaluate(()=>{
        for(const h of document.querySelectorAll('[data-shadow]')){const r=h.attachShadow({mode:'open'});r.innerHTML=`<p>${h.dataset.shadow}</p>`;}
        for(const h of document.querySelectorAll('[data-shadow-hidden]')){const r=h.attachShadow({mode:'open'});r.innerHTML=`<p style="display:none">${h.dataset.shadowHidden}</p>`;}
        for(const h of document.querySelectorAll('[data-slot-host]')){const r=h.attachShadow({mode:'open'});r.innerHTML='<section><slot></slot></section>';}
      });
      const d=await page.locator('#root').evaluate(readPreview);
      for(const b of blocks){
        if(b.visible===true)assert.ok(d.body_text.includes(b.token)&&d.text.includes(b.token),`${b.kind} missing: ${d.text}`);
        if(b.visible===false)assert.ok(!d.body_text.includes(b.token)&&!d.text.includes(b.token),`${b.kind} leaked: ${d.text}`);
      }
      // Each rendered token appears once (shadow roots and slots are not read twice).
      for(const b of blocks.filter(b=>b.visible===true))assert.equal(d.body_text.split(b.token).length-1,1,b.kind);
    }),{numRuns:12,examples:[[Object.keys(BLOCKS)]]});
  }finally{await page.close();}
});
