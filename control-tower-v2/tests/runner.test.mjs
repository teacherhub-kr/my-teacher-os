import test from "node:test";
import assert from "node:assert/strict";
import {createTask,DOMAINS} from "../core.mjs";
import {createAdapters} from "../adapters.mjs";
import {createRunner} from "../runner.mjs";
const time="2026-11-30T01:00:00Z",future="2026-11-30T02:00:00Z",ref="https://example.org/synthetic-proof";
function fixture(domain="school",mode="read",opts={}){
  let tick=time,calls=0,checks=0,approved=false,revoked=false;
  let row={revision:0,mode,task:createTask({id:"ct-fixture-01",domain,summary:"Synthetic metadata"},time)};
  const store={
    load:async()=>structuredClone(row),
    cas:async(id,revision,next)=>{
      if(row.revision!==revision)return false;
      row={...structuredClone(next),revision:revision+1};return true;
    }
  };
  const port={executor:"test-executor",verifier:"test-verifier",
    execute:async input=>{calls++;assert.equal(input.domain,domain);if(opts.failExecute)throw Error("fixture failure");return {ref}},
    verify:async input=>{checks++;assert.equal(input.resultRef,ref);return {ref:opts.wrongRef?"https://example.org/other":ref,outcome:opts.failVerify?"fail":"pass",sourceLevel:opts.stale?"L2":"L0",origin:"external-tool",checkedAt:tick}}
  };
  const ports=Object.fromEntries([...DOMAINS,"ledger"].map(d=>[d,port]));
  if(opts.missing)delete ports[domain];
  if(opts.sameActor)port.verifier=port.executor;
  const authority={lookup:async request=>approved?{...request,actor:"user",authenticated:true,revoked,expiresAt:future}:null};
  const runner=createRunner({store,adapters:createAdapters(ports),authority,clock:()=>tick});
  const step=()=>runner.step(row.task.id);
  return {runner,step,store,get state(){return row.task},get calls(){return calls},get checks(){return checks},approve:()=>{approved=true},revoke:()=>{revoked=true},expire:()=>{tick=future},resume:()=>runner.resume(row.task.id),stop:()=>runner.stop(row.task.id)};
}
test("five domain adapters execute then verify independently",async()=>{
  for(const d of DOMAINS){
    const f=fixture(d);assert.equal((await f.step()).status,"planned");
    assert.equal((await f.step()).status,"verifying");assert.equal(f.calls,1);
    assert.equal((await f.step()).status,"completed");assert.equal(f.checks,1);
    await f.step();assert.equal(f.calls,1);
  }
});
test("missing adapter blocks without I/O",async()=>{
  const f=fixture("investment","read",{missing:true});await f.step();
  assert.equal((await f.step()).status,"blocked");assert.equal(f.calls,0);
});
test("same actor is rejected before dispatch",async()=>{
  const f=fixture("edujob","read",{sameActor:true});await f.step();
  assert.equal((await f.step()).status,"blocked");assert.equal(f.calls,0);
});
test("checkpoint requires exact host approval and independent readback",async()=>{
  const f=fixture("personal","checkpoint");await f.step();
  assert.equal((await f.step()).status,"awaiting_approval");
  assert.equal((await f.step()).status,"awaiting_approval");assert.equal(f.calls,0);
  f.approve();assert.equal((await f.step()).status,"planned");
  assert.equal((await f.step()).status,"verifying");assert.equal(f.calls,1);
  assert.equal((await f.step()).status,"completed");assert.equal(f.checks,1);
});
for(const mode of ["expiry","revoked"]){
  test("checkpoint rejects "+mode+" before dispatch",async()=>{
    const f=fixture("school","checkpoint");await f.step();await f.step();f.approve();await f.step();
    if(mode==="expiry")f.expire();else f.revoke();
    assert.equal((await f.step()).status,"blocked");assert.equal(f.calls,0);
  });
}
test("read failure permits at most two explicit retries",async()=>{
  const f=fixture("edujob","read",{failExecute:true});await f.step();
  for(let i=0;i<3;i++){assert.equal((await f.step()).status,"failed");if(i<2)await f.resume()}
  await assert.rejects(f.resume(),/retry bound/);assert.equal(f.calls,3);
});
for(const opts of [{failVerify:true},{stale:true},{wrongRef:true}]){
  test("bad read proof cannot complete: "+Object.keys(opts)[0],async()=>{
    const f=fixture("teacher_os","read",opts);await f.step();await f.step();
    assert.equal((await f.step()).status,"failed");assert.equal(f.checks,1);
  });
}
test("uncertain write must not replay",async()=>{
  const f=fixture("personal","checkpoint",{failExecute:true});await f.step();await f.step();f.approve();await f.step();
  assert.equal((await f.step()).status,"blocked");await assert.rejects(f.resume(),/uncertain write/);
  await f.step();assert.equal(f.calls,1);
});
test("failed write verification must not replay",async()=>{
  const f=fixture("personal","checkpoint",{failVerify:true});await f.step();await f.step();f.approve();await f.step();await f.step();
  assert.equal((await f.step()).status,"blocked");await assert.rejects(f.resume(),/uncertain write/);assert.equal(f.calls,1);
});
test("stop and safe resume before dispatch",async()=>{
  const f=fixture();await f.step();assert.equal((await f.stop()).status,"blocked");
  await f.step();assert.equal(f.calls,0);assert.equal((await f.resume()).status,"planned");
  await f.step();await assert.rejects(f.stop(),/before dispatch/);assert.equal((await f.step()).status,"completed");
});
test("competing dispatches claim at most once",async()=>{
  const f=fixture();await f.step();const results=await Promise.allSettled([f.step(),f.step()]);
  assert.equal(f.calls,1);assert.ok(results.some(r=>r.status==="fulfilled"));
});
test("persisted executing task does not dispatch again",async()=>{
  const f=fixture();await f.step();const r=await f.store.load("ct-fixture-01");
  await f.store.cas(r.task.id,r.revision,{...r,task:{...r.task,status:"executing"}});
  assert.equal((await f.step()).status,"executing");assert.equal(f.calls,0);
});
