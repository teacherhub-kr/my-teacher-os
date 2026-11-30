/**
 * One-shot orchestration for a trusted private host. No scheduler or network.
 * store.load(id) -> {revision,task,mode,uncertainWrite?,stoppedBeforeDispatch?}
 * store.cas(id,revision,next) -> true on atomic commit, false on conflict.
 * The real host must implement durable CAS against the single private ledger,
 * authenticate approval lookup and keep execution/verification identities independent.
 * A plain Sheets read followed by a write is NOT atomic CAS.
 */
import {advance} from "./core.mjs";
import {operationFor} from "./adapters.mjs";
const need=(ok,msg)=>{if(!ok)throw new Error(msg)};
export function createRunner({store,adapters,authority,clock}){
  need(store&&typeof store.load==="function"&&typeof store.cas==="function","atomic host store required");
  need(adapters&&typeof adapters.resolve==="function","adapter registry required");
  need(typeof clock==="function","host clock required");
  const now=()=>clock();
  async function load(id){
    const r=await store.load(id);
    need(r&&r.task?.id===id&&r.revision!==undefined,"task or revision missing");
    operationFor(r.task,r.mode);
    return r;
  }
  async function save(r,event,extra={}){
    const next={...r,...extra,task:advance(r.task,{...event,at:now()})};
    // Never repeat an external action on stale state or failed persistence.
    need(await store.cas(r.task.id,r.revision,next)===true,"state conflict; do not repeat side effect");
    return next.task;
  }
  function approvalMatches(a,r,op,change){
    return a?.authenticated===true&&a.actor==="user"&&a.revoked===false&&a.taskId===r.task.id&&
      a.approvalId===change.approvalId&&a.kind===op.kind&&a.scope===op.scope&&
      Number.isFinite(Date.parse(a.expiresAt))&&Date.parse(a.expiresAt)>Date.parse(now());
  }
  async function approval(r,op,change){
    // The host obtains this from an authenticated user approval source, not caller-supplied JSON.
    if(!authority||typeof authority.lookup!=="function")return null;
    const a=await authority.lookup(Object.freeze({taskId:r.task.id,approvalId:change.approvalId,kind:op.kind,scope:op.scope}));
    return approvalMatches(a,r,op,change)?a:null;
  }
  async function fail(r,reason){
    return r.mode==="checkpoint"
      ?save(r,{type:"BLOCK",reason},{uncertainWrite:true,stoppedBeforeDispatch:false})
      :save(r,{type:"FAIL",reason});
  }
  async function step(id){
    let r=await load(id),t=r.task,op=operationFor(t,r.mode);
    if(["completed","blocked","failed","executing"].includes(t.status))return t;
    if(t.status==="intake")return save(r,{type:"PLAN",nextAction:"Host scoped operation and independent readback"});
    if(t.status==="awaiting_approval"){
      const a=await approval(r,op,t.change);
      if(!a)return t;
      return save(r,{type:"GRANT_APPROVAL",actor:"user",approvalId:a.approvalId,scope:a.scope,expiresAt:a.expiresAt});
    }
    if(t.status==="planned"){
      if(r.mode==="checkpoint"){
        if(!t.change)return save(r,{type:"REQUEST_APPROVAL",change:{kind:op.kind,scope:op.scope,
          approvalId:"checkpoint-"+t.id,testPlan:"Verify exact private ledger row readback",rollbackPlan:"Restore previous metadata only"}});
        const a=await approval(r,op,t.change);
        if(!a||!t.approval||t.approval.expiresAt!==a.expiresAt)
          return save(r,{type:"BLOCK",reason:"Missing, revoked, changed or expired approval"},{stoppedBeforeDispatch:true});
      }
      let adapter;
      try{adapter=adapters.resolve(t,r.mode)}catch{return save(r,{type:"BLOCK",reason:"Required host adapter unavailable"},{stoppedBeforeDispatch:true})}
      // Claim execution before I/O; another worker cannot claim the same revision.
      await save(r,{type:"START",kind:op.kind,scope:op.scope,executor:adapter.executor},{stoppedBeforeDispatch:false});
      r=await load(id);
      need(r.task.status==="executing"&&r.task.execution?.executor===adapter.executor,"execution claim lost");
      // Recheck authenticated approval after claim, immediately before the only write dispatch.
      if(r.mode==="checkpoint"){
        const a=await approval(r,op,r.task.change);
        if(!a||r.task.approval?.expiresAt!==a.expiresAt)
          return save(r,{type:"BLOCK",reason:"Approval changed before dispatch"},{stoppedBeforeDispatch:true});
      }
      let receipt;
      try{
        receipt=await adapter.execute();
        need(receipt&&typeof receipt.ref==="string"&&/^https:\/\/[^\s/]+\//.test(receipt.ref)&&receipt.ref.length<=500,"invalid receipt");
      }catch{return fail(r,"Host execution failed or result uncertain")}
      // Do not catch a persistence conflict here; an external action may already have happened.
      return save(r,{type:"REPORT_RESULT",resultRef:receipt.ref});
    }
    if(t.status==="verifying"){
      let adapter,proof;
      try{
        adapter=adapters.resolve(t,r.mode);
        need(adapter.executor===t.execution.executor&&adapter.verifier!==t.execution.executor,"verification actor mismatch");
        proof=await adapter.verify(t.execution.resultRef);
        need(proof?.outcome==="pass"&&proof.sourceLevel==="L0"&&proof.origin==="external-tool"&&proof.ref===t.execution.resultRef,"independent L0 readback required");
        // Check core validation before persistence so invalid proof is a bounded failure.
        advance(t,{type:"VERIFY",at:now(),verifier:adapter.verifier,proof});
      }catch{return fail(r,"Independent verification failed or evidence invalid")}
      return save(r,{type:"VERIFY",verifier:adapter.verifier,proof});
    }
    throw new Error("unsupported task state");
  }
  async function stop(id){
    const r=await load(id);
    need(r.task.status==="planned","stop only before dispatch; active effects must be reconciled");
    return save(r,{type:"BLOCK",reason:"Explicit stop before dispatch"},{stoppedBeforeDispatch:true});
  }
  async function resume(id){
    const r=await load(id);
    need(!r.uncertainWrite,"uncertain write: reconcile externally; no replay");
    if(r.task.status==="failed"){
      need(r.mode==="read","writes never auto-retry");
      return save(r,{type:"RETRY"});
    }
    need(r.task.status==="blocked"&&r.stoppedBeforeDispatch===true&&r.task.retryCount<=2,"resume only a safe pre-dispatch stop");
    // Expired or revoked write approval will still be rejected by step().
    return save(r,{type:"UNBLOCK"},{stoppedBeforeDispatch:false});
  }
  return Object.freeze({step,stop,resume});
}
