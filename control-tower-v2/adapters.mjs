/**
 * Host-injected adapter boundary. No credentials, external SDKs, URLs, or raw records.
 * A trusted private host must implement each port, enforce its real identity/account,
 * redact outputs and obtain evidence independently. This is not a live connector.
 */
import {DOMAINS} from "./core.mjs";
export const DOMAIN_SOURCES=Object.freeze({
  school:"school-account official work metadata",
  investment:"market metadata; actual account requires independently authorized source",
  personal:"personal-account official work metadata",
  edujob:"official collection / production / publication evidence",
  teacher_os:"teacher-only verification; public repository is not private webapp proof"
});
const need=(ok,msg)=>{if(!ok)throw new Error(msg)};
const actor=x=>typeof x==="string"&&/^[a-zA-Z0-9:_-]{3,90}$/.test(x);
export function operationFor(task,mode){
  need(DOMAINS.includes(task.domain),"unknown domain");
  need(["read","checkpoint"].includes(mode),"operation not allowed");
  return Object.freeze({mode,kind:mode==="read"?"read":"file_write",
    scope:mode==="read"?task.domain+":metadata:"+task.id:"ledger:checkpoint:"+task.domain+":"+task.id});
}
export function createAdapters(ports){
  need(ports&&typeof ports==="object","private host ports required");
  return Object.freeze({
    resolve(task,mode){
      const operation=operationFor(task,mode);
      const p=mode==="checkpoint"?ports.ledger:ports[task.domain];
      need(p&&typeof p.execute==="function"&&typeof p.verify==="function","host adapter unavailable");
      need(actor(p.executor)&&actor(p.verifier)&&p.executor!==p.verifier,"distinct trusted actors required");
      // Only fixed operation metadata reaches the port; no arbitrary URL/query/tool arguments.
      const request=Object.freeze({id:task.id,domain:task.domain,...operation});
      return Object.freeze({operation,executor:p.executor,verifier:p.verifier,
        execute:()=>p.execute(request),
        verify:resultRef=>p.verify(Object.freeze({...request,resultRef}))});
    }
  });
}
