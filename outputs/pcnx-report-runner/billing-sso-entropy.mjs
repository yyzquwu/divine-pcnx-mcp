import {randomBytes,createHash} from 'node:crypto';

// Exact createNonce alphabet/mapping in public main4f40 at31408391. These values are
// private protocol capabilities; callers must never put them in diagnostics or receipts.
export function makeBillingPKCE(){
 const bytes=[...randomBytes(45)],alphabet='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~';
 const verifier=Buffer.from(bytes.map(n=>alphabet.charCodeAt(n%alphabet.length))).toString('base64url');
 return Object.freeze({bytes:Object.freeze(bytes),verifier,challenge:createHash('sha256').update(verifier).digest('base64url')});
}

// Serialized in the same guarded init script, before public code. No imports in this body.
// Only the vendor's one Uint8Array(45) PKCE draw is supplied by Node. Consuming it early
// can stop the attempt, but cannot choose a verifier that carries page-selected data.
export function installBillingSSOEntropy(config,control){
 'use strict';
 // IdP pages and child/popup realms own unrelated cryptographic protocols.
 // The broker independently checks the exact primary page before any wire grant.
 let eligible=false;try{eligible=globalThis===globalThis.top&&globalThis.opener===null&&globalThis.location.origin==='https://lasapcpcnx.netsmartcloud.com';}catch{}
 if(!eligible)return null;
 const {auth,attempted,stop}=control,C=globalThis.crypto,U=globalThis.Uint8Array;
 const apply=Reflect.apply,define=Object.defineProperty,descriptor=Object.getOwnPropertyDescriptor;
 const native=C?.getRandomValues,proto=Object.getPrototypeOf(U.prototype);
 const brand=descriptor(proto,Symbol.toStringTag)?.get,length=descriptor(proto,'length')?.get;
 const set=U.prototype.set,fill=U.prototype.fill,Refusal=globalThis.DOMException;
 if(typeof native!=='function'||typeof brand!=='function'||typeof length!=='function'||!Array.isArray(config?.bytes)||config.bytes.length!==45||!config.bytes.every(n=>Number.isInteger(n)&&n>=0&&n<=255)){stop();return null;}
 const seed=new U(config.bytes);let used=false,dead=false;
 const revoke=()=>{dead=true;used=true;apply(fill,seed,[0]);};
 const refuse=()=>{revoke();stop();throw new Refusal('Refused isolated sign-in entropy','SecurityError');};
 function getRandomValues(value){
  let pkce=false;try{pkce=apply(brand,value,[])==='Uint8Array'&&apply(length,value,[])===45;}catch{/* Native validation handles other input kinds. */}
  if(!pkce||this!==C)return apply(native,this,arguments);
  if(dead||attempted())return refuse();
  if(!auth())return apply(native,this,arguments);
  if(used)return refuse();
  used=true;apply(set,value,[seed]);apply(fill,seed,[0]);return value;
 }
 try{define(C,'getRandomValues',{value:getRandomValues,writable:false,configurable:false});}
 catch{revoke();stop();return null;}
 return Object.freeze({revoke});
}
