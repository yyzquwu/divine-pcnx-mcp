// Runs in one DOM task. A locked PCNX Home is an authentication surface, not
// permission to dismiss forms, dialogs, credentials, or verification prompts.
export function lockedHome({reload=false,idleLogin=false,allowLogin=idleLogin}={}) {
  const visible=e=>!!e&&!!e.getClientRects().length&&getComputedStyle(e).visibility!=='hidden';
  if(location.href!=='https://lasapcpcnx.netsmartcloud.com/#/home')return false;
  const unlock=document.querySelector('#app-login-niam-unlock-button'),login=document.querySelector('#app-login-niam-login-button');
  const locked=visible(unlock)&&(unlock.textContent||'').trim()==='Login with Enterprise Credentials';
  if(!locked&&(!allowLogin||reload||!visible(login)||(login.textContent||'').trim()!=='Login with Enterprise Credentials'))return false;
  const body=document.body.innerText;
  if(locked&&!/^Locked$/m.test(body)||/Approve sign.in request|Verify your identity|Enter (the )?code|Check your.*app|Open your Authenticator|incorrect password|account.*locked|too many.*attempts/i.test(body))return false;
  // PCNX leaves these two ordinary Home controls visible under its lock screen.
  const homeControl=e=>e.tagName==='INPUT'&&(e.id==='homeviewSearchText'&&e.type==='text'&&e.getAttribute('aria-label')==='What can I help you find?'&&e.placeholder==='What can I help you find?'&&!e.value||e.id==='customizeToggle'&&e.type==='checkbox'&&e.parentElement?.id==='customizeToggleSwitch'&&!e.checked);
  if(!locked&&idleLogin){
    // A first idle repair needs an unambiguous, enabled login control and no other visible workflow.
    // Only inspect open shadow roots after a candidate is present; normal Home ticks stay cheap.
    if(!login.matches('button,[role="button"]')||login.matches(':disabled')||login.closest('[inert],[aria-disabled="true"]')||
      login.hasAttribute('aria-labelledby')||login.hasAttribute('aria-label')&&login.getAttribute('aria-label')!==login.textContent.trim())return false;
    const roots=[document];
    const controls='button,[role="button"],form,input,select,textarea,iframe,object,embed,[contenteditable]:not([contenteditable="false"]),[role="dialog"],[role="alertdialog"],dialog[open],.p-dialog,.p-dialog-mask,.p-confirm-dialog,.modal.show,[id^="nxSubmitButton_"]';
    for(const root of roots){
      if([...root.querySelectorAll(controls)].some(e=>e!==login&&visible(e)&&!homeControl(e)))return false;
      for(const el of root.querySelectorAll('*'))if(el.shadowRoot)roots.push(el.shadowRoot);
    }
  }
  if([...document.querySelectorAll('[role="dialog"],[role="alertdialog"],dialog[open],.p-dialog,.p-dialog-mask,.p-confirm-dialog,.modal.show,[id^="nxSubmitButton_"],input,textarea,iframe,[contenteditable="true"]')].some(e=>visible(e)&&!homeControl(e)))return false;
  if([...document.querySelectorAll('button,[role="button"]')].some(e=>visible(e)&&/^(Discard|Logout|Submit|Save)$/i.test(e.textContent.trim())))return false;
  if(reload)location.reload();
  return true;
}

export async function reloadLockedHome(r,canContinue=()=>true) {
  const page=r.page,ctx=r.ctx;
  const owned=()=>canContinue()&&!r.busy&&!r.authPending&&!r.passwordSubmission&&!r.taskAuthInvalid&&r.page===page&&r.ctx===ctx&&page&&!page.isClosed()&&ctx?.pages().every(p=>p===page||p.isClosed());
  if(!owned()||r.idleReloadPage===page||!await page.evaluate(lockedHome).catch(()=>false)||!owned())return false;
  r.idleReloadPage=page; // Claim before navigation; an uncertain response never repeats the reload.
  let dialog=false;
  const onDialog=()=>{dialog=true;};page.on('dialog',onDialog);
  try{
    if(!owned())return false;
    const loaded=page.waitForNavigation({waitUntil:'domcontentloaded',timeout:15000}).then(()=>true,()=>false);
    const sent=await page.evaluate(lockedHome,{reload:true}).catch(()=>false);
    if(!sent||!await loaded||dialog||!owned())return false;
    r.authStats.idle_home_reloads=(r.authStats.idle_home_reloads||0)+1;
    return true;
  }finally{page.off('dialog',onDialog);}
}
