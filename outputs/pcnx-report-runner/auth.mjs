import { localVault } from './vault.mjs';
import {sessionState,sessionOrigin} from './session.mjs';

export const credentialOrigin = url => {
  try { return new URL(url).origin === 'https://login.microsoftonline.com'; } catch { return false; }
};
const visible = loc => loc.isVisible().catch(() => false);
const pause = () => new Promise(r => setTimeout(r, 100));

export async function prepareAuth() {
  const { cfg, vault } = await localVault();
  const saved = cfg.auto_sign_in && await vault.exists('login');
  let session=null,session_error=false;
  try {if(cfg.reuse_session){const raw=await vault.load('session');session=sessionState(raw);session_error=!!raw&&!session;}} catch {session_error=true;}
  return { cfg, vault, saved, session,session_error };
}

// A new tab may need PCNX's Enterprise/DIVI routing even when its context's
// session is valid. This deliberately has no vault or credential interface.
export async function bootstrapTaskSession(page,ready,{timeout=45000}={}) {
  const owned=new Set([page]),listeners=new Map(),clicked=new Set(),chosen=new Set(),expanded=new Set();
  const track=p=>{if(owned.has(p)&&listeners.has(p))return;owned.add(p);const listener=q=>track(q);listeners.set(p,listener);p.on('popup',listener);};
  track(page);
  const result={ready:false,reason:'timeout',popups:[],diagnostics:{origin:'unknown',enterprise_visible:false,system_chooser_visible:false,logout_visible:false,owned_popups:0,enterprise_actions:0,provider_actions:0}};
  const until=Date.now()+timeout;
  try{
    // Includes an owned popup opened during the initial Home navigation, but
    // never uses another context tab as authentication evidence.
    for(let depth=0;depth<8;depth++){
      let added=false;for(const p of page.context().pages())if(!owned.has(p)&&owned.has(await p.opener().catch(()=>null))){track(p);added=true;}
      if(!added)break;
    }
    do{
      if(page.isClosed()){result.reason='task_closed';break;}
      if(owned.size>10){result.reason='popup_limit';break;}
      const pages=[...owned].filter(p=>!p.isClosed());let challenge=null;
      for(const p of pages){
        try{
        const source=sessionOrigin(p.url());
        if(source==='https://auth.netsmartcloud.com'&&await visible(p.getByRole('textbox',{name:'Netsmart ID',exact:false})))challenge='identifier_required';
        if(source==='https://login.microsoftonline.com'){
          const body=await p.locator('body').innerText({timeout:1000});
          if(/Approve sign.in request|Verify your identity|Enter (the )?code|Check your.*app|Open your Authenticator/i.test(body))challenge='mfa_required';
          else if(await p.locator('input[type="email"]:visible,input[type="password"]:visible').count())challenge='credentials_required';
          else if(/Pick an account|Choose an account|Stay signed in\?/i.test(body))challenge='account_prompt';
        }
        }catch(e){if(p!==page&&p.isClosed())continue;throw e;}
      }
      if(challenge){result.reason=challenge;break;}
      if(await ready()){result.ready=true;result.reason='authenticated';break;}
      const external=pages.some(p=>!p.isClosed()&&['https://auth.netsmartcloud.com','https://login.microsoftonline.com'].includes(sessionOrigin(p.url())));
      for(const p of pages){
        try{
        if(p.isClosed())continue;
        if(sessionOrigin(p.url())!=='https://lasapcpcnx.netsmartcloud.com')continue;
        const enterprise=p.getByRole('button',{name:'Login with Enterprise Credentials',exact:true});
        if(!external&&!clicked.has(p)&&await visible(enterprise)&&await enterprise.isEnabled()){
          clicked.add(p);result.diagnostics.enterprise_actions++;await enterprise.click({timeout:2000});
        }
        }catch(e){if(p!==page&&p.isClosed())continue;throw e;}
        if(!chosen.has(p)&&await visible(p.locator('#niam-system-code-header'))){
          const choice=p.getByText(/^DIVINE HEALTHCARE SERVICES, INC\. \(DIVI\)\s*:/).last();
          if(!expanded.has(p)&&!await visible(choice)){
            const dropdown=p.getByRole('button',{name:'dropdown trigger',exact:true});
            if(await visible(dropdown)&&await dropdown.isEnabled()){expanded.add(p);await dropdown.click({timeout:2000});}
          }
          if(await visible(choice)){chosen.add(p);result.diagnostics.provider_actions++;await choice.click({timeout:2000});}
        }
      }
      if(Date.now()<until)await new Promise(r=>setTimeout(r,100));
    }while(Date.now()<until);
  }catch{result.reason='bootstrap_unavailable';}
  finally{
    for(const [p,listener] of listeners)p.off('popup',listener);
    result.popups=[...owned].filter(p=>p!==page);
    const source=page.isClosed()?null:sessionOrigin(page.url());
    Object.assign(result.diagnostics,{reason:result.reason,origin:page.isClosed()?'closed':source==='https://lasapcpcnx.netsmartcloud.com'?'pcnx':source==='https://auth.netsmartcloud.com'?'netsmart':source==='https://login.microsoftonline.com'?'microsoft':'other',owned_popups:result.popups.length,
      enterprise_visible:!page.isClosed()&&await visible(page.getByRole('button',{name:'Login with Enterprise Credentials',exact:true})),system_chooser_visible:!page.isClosed()&&await visible(page.locator('#niam-system-code-header')),logout_visible:!page.isClosed()&&await visible(page.getByRole('button',{name:'Logout',exact:true}))});
  }
  return result;
}

export async function autoSignIn(runner,{timeout=45000}={}) {
  const auth = runner.auth;
  const ready=async()=>runner.isAuthenticated?runner.isAuthenticated():((await runner.status()).state==='ready');
  if(await ready()){runner.authPending=false;runner.authMessage='';return;}
  let creds;
  const credential=async()=>{
    if(!auth.saved)return null;
    if(!creds){creds=await auth.vault.load('login');if(!creds||typeof creds.username!=='string'||typeof creds.password!=='string')throw new Error('Invalid saved login.');runner.noteAuth?.('credential_fallback');}
    return creds;
  };
  let netsmartSent = false, emailSent = false, passwordSent = false, systemChosen = false;
  const owned=new Set([runner.page]),listeners=new Map(),enterprise=new Map();
  const track=p=>{if(listeners.has(p))return;owned.add(p);const listener=q=>track(q);listeners.set(p,listener);p.on('popup',listener);};
  track(runner.page);
  const bump=key=>{if(runner.authStats)runner.authStats[key]=(runner.authStats[key]||0)+1;};
  const needLogin=()=>{runner.authMessage='Saved credentials are unavailable. Complete normal verification in the PCNX sign-in window.';};
  runner.authMessage = 'Signing in with the encrypted local configuration…';
  try {
    const until = Date.now() + timeout;
    while (Date.now() < until && runner.ctx && !runner.page.isClosed()) {
      if (await ready()) { runner.authPending=false;runner.authMessage = ''; return; }
      for(let depth=0;depth<8;depth++){
        let added=false;for(const p of runner.ctx.pages())if(!owned.has(p)&&owned.has(await p.opener().catch(()=>null))){track(p);added=true;}if(!added)break;
      }
      if(owned.size>10){runner.authMessage='Sign-in opened too many pages. Review the dedicated PCNX session.';return;}
      const pages=[...owned].filter(p=>!p.isClosed()),external=pages.filter(p=>['https://auth.netsmartcloud.com','https://login.microsoftonline.com'].includes(sessionOrigin(p.url())));
      for (const p of [...external,...pages.filter(p=>!external.includes(p))]) {
        try {
        const url = p.url();
        const source=sessionOrigin(url);
        if (source==='https://lasapcpcnx.netsmartcloud.com'||source==='https://auth.netsmartcloud.com') {
          if (!systemChosen && await visible(p.locator('#niam-system-code-header'))) {
            const choice = p.getByText(/^DIVINE HEALTHCARE SERVICES, INC\. \(DIVI\)\s*:/).last();
            if (!(await visible(choice))) await p.getByRole('button', { name: 'dropdown trigger', exact: true }).click();
            await choice.waitFor({ state: 'visible', timeout: 10000 });
            systemChosen = true;bump('provider_actions');await choice.click();
          }
        }
        if (source==='https://lasapcpcnx.netsmartcloud.com') {
          const button = p.getByRole('button', { name: 'Login with Enterprise Credentials', exact: true }),prior=enterprise.get(p)||{count:0,at:0};
          if (!external.length&&!(p===runner.page&&pages.some(q=>q!==p))&&prior.count<2&&Date.now()-prior.at>=1500&&await visible(button)&&await button.isEnabled()) {
            enterprise.set(p,{count:prior.count+1,at:Date.now()});await button.click({timeout:5000});bump('enterprise_actions');
          }
          continue;
        }
        // Netsmart's account-discovery step receives only the identifier, never the password.
        if (sessionOrigin(url) === 'https://auth.netsmartcloud.com') {
          const id = p.getByRole('textbox', { name: 'Netsmart ID', exact: false });
          if (!netsmartSent && await visible(id)) {
            if(!await credential()){needLogin();return;}
            await id.fill(creds.username); netsmartSent = true;
            await p.getByRole('button', { name: 'Next', exact: true }).click();
          }
          continue;
        }
        // Only Microsoft's exact HTTPS sign-in origin can receive the saved credential.
        if (!credentialOrigin(url)) continue;
        const body = await p.locator('body').innerText();
        if (/password is incorrect|incorrect password|account.*locked|too many.*attempts/i.test(body)) {
          runner.authMessage = 'Microsoft rejected the saved login. Update it using Configure-Login.ps1; no automatic retry was made.'; return;
        }
        if (/Approve sign.in request|Verify your identity|Enter (the )?code|Check your.*app|Open your Authenticator/i.test(body)) {
          if(!runner.authPending)runner.noteAuth?.('mfa_required');runner.authPending=true;
          runner.authMessage = 'Microsoft verification is required. Use Connect PCNX to show the verification window; completion resumes work automatically.'; return;
        }
        const email = p.locator('input[type="email"]:visible');
        const password = p.locator('input[type="password"]:visible');
        if (!emailSent && await email.count() === 1) {
          if(!await credential()){needLogin();return;}
          await email.fill(creds.username);
          emailSent = true;
          await p.getByRole('button', { name: 'Next', exact: true }).click();
          continue;
        }
        if (!passwordSent && await password.count() === 1) {
          if(!await credential()){needLogin();return;}
          await password.fill(creds.password);
          passwordSent = true;
          await p.getByRole('button', { name: 'Sign in', exact: true }).click();
          continue;
        }
        if (/Stay signed in\?/i.test(body)) {
          const yes = p.getByRole('button', { name: 'Yes', exact: true });
          if (await visible(yes)) { await yes.click(); continue; }
        }
        if (!creds&&auth.saved&&await p.getByRole('button').count()&&/Pick an account|Choose an account/i.test(body))await credential();
        if (creds&&await visible(p.getByRole('button', { name: creds.username, exact: true }))) {
          await p.getByRole('button', { name: creds.username, exact: true }).click(); continue;
        }
        }catch(e){if(p!==runner.page&&p.isClosed())continue;throw e;}
      }
      await pause();
    }
    runner.authMessage = 'Automatic sign-in needs verification. Use Connect PCNX to show the sign-in window; completion resumes queued work automatically.';
  } finally { creds = null;for(const [p,listener]of listeners)p.off('popup',listener); }
}
