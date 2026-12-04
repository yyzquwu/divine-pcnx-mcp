// DEFECT-DATAIN-14: what pdf_text.py --inspect reports about paint outside the plain text layer, turned into recognised
// forms per page. Pure: same facts in, same answer out; no file, clock or browser. Never throws.
// Measured on 687 real saved PDFs (24,116 pages): every page has a text layer, exactly 2 images (the larger under 5% of the
// page), vector lines and boxes, and no invisible, white or covered text. Each threshold sits well above that.
// Each form can be switched off by removing its name here.
export const PDF_PAGE_FORMS=Object.freeze([
 'large_image',    // one image covers at least LARGE_IMAGE_SHARE of the page (a scan or picture of text)
 'invisible_text', // text in render mode 3 or 7, or at zero opacity: in the text layer, not on the page
 'white_text',     // white text on no darker box and no image: in the text layer, not visible
 'covered_text',   // text with a dark, mostly opaque box painted over at least 60% of it
]);
// Known but off: more than USUAL_IMAGES images on one page (a small image of text, such as another name). Every measured
// page has exactly 2, but a third small image (a signature, a second logo) on a real page is plausible and unmeasured.
// Pass forms:[...PDF_PAGE_FORMS,...PDF_PAGE_FORMS_OFF] to count it in a replay.
export const PDF_PAGE_FORMS_OFF=Object.freeze(['extra_image']);
export const LARGE_IMAGE_SHARE=0.25,USUAL_IMAGES=2;
const FIELDS=['images','largest_image_share','invisible_spans','white_spans','covered_spans'];
const ALL=[...PDF_PAGE_FORMS,...PDF_PAGE_FORMS_OFF];

// The facts line printed by pdf_text.py --inspect, or null when absent or unreadable.
export function readPdfInspection(stdout){
 const line=typeof stdout==='string'?stdout.split('\n').find(s=>s.startsWith('PCNX_PDF_INSPECT=')):undefined;
 if(line===undefined)return null;
 try{return JSON.parse(line.slice('PCNX_PDF_INSPECT='.length));}catch{return null;}
}

// facts: the parsed line (or null); pageCount: pages in the text result. Result (counts and page numbers only):
// {inspected, reason?, pages_inspected, pages_recognised, form_counts:{form:n}, recognised_pages:[{page, forms}]}.
// Not inspected (no facts, pypdf, error, time budget, facts that do not match the text result) means today's behaviour.
export function pdfPageForms(facts,pageCount,{forms=PDF_PAGE_FORMS}={}){
 const on=new Set(forms),form_counts=Object.fromEntries(ALL.filter(x=>on.has(x)).map(x=>[x,0]));
 const none=reason=>({inspected:false,reason,pages_inspected:0,pages_recognised:0,form_counts,recognised_pages:[]});
 if(!facts||typeof facts!=='object')return none('facts_unavailable');
 if(facts.inspected!==true)return none(typeof facts.reason==='string'&&/^[a-z_]{1,40}$/.test(facts.reason)?facts.reason:'facts_unavailable');
 const pages=facts.pages;
 if(!Array.isArray(pages)||!Number.isInteger(pageCount)||pages.length!==pageCount||pages.some((p,i)=>!p||typeof p!=='object'||p.page!==i+1||FIELDS.some(k=>typeof p[k]!=='number'||!Number.isFinite(p[k])||p[k]<0)))return none('facts_invalid');
 const recognised_pages=[];
 for(const p of pages){
  const hit=[];
  for(const x of ALL){
   if(!on.has(x))continue;
   const yes=x==='large_image'?p.largest_image_share>=LARGE_IMAGE_SHARE:x==='invisible_text'?p.invisible_spans>0:x==='white_text'?p.white_spans>0:x==='covered_text'?p.covered_spans>0:x==='extra_image'?p.images>USUAL_IMAGES:false;
   if(yes){hit.push(x);form_counts[x]++;}
  }
  if(hit.length)recognised_pages.push({page:p.page,forms:hit});
 }
 return {inspected:true,pages_inspected:pages.length,pages_recognised:recognised_pages.length,form_counts,recognised_pages};
}
