const assert=require("node:assert/strict");
const {availability}=require("../src/research_ledger/static/gap-controls.js");
const run={status:"waiting_selection",model_calls:5,max_calls:16,accounted_usd:.025,request:{max_usd:.2,max_rounds:2},data:{rounds_used:1}};
const clue={status:"material_missing"};
const get=(status,options={})=>availability({...run,status},clue,options);
assert.equal(get("waiting_selection").refine,true);
assert.equal(get("waiting_selection").generate,false);
assert.equal(get("waiting_selection").supplement,true);
// The reported case: a cancelled run with one unused tool round must not suggest refine.
const stopped=get("cancelled");
assert.equal(stopped.refine,false);assert.equal(stopped.generate,false);
assert.equal(stopped.supplement,false);assert.equal(stopped.restart,true);
assert.ok(stopped.hint.includes("已停止"));assert.ok(!stopped.hint.includes("点击"));
for(const status of ["interrupted","failed","unknown"])assert.equal(get(status).restart,true);
for(const status of ["queued","running","waiting_check"]){assert.equal(get(status).restart,false);assert.equal(get(status).refine,false);}
const limit=availability({...run,data:{rounds_used:2}},clue);
assert.equal(limit.refine,false);assert.equal(limit.supplement,true);assert.equal(limit.restart,true);
const budget=availability({...run,accounted_usd:.2},clue);
assert.equal(budget.refine,false);assert.equal(budget.supplement,false);assert.equal(budget.restart,true);
assert.equal(get("cancelled",{readOnly:true}).restart,false);
assert.equal(get("waiting_selection",{sending:true}).refine,false);
assert.equal(availability(run,{status:"ready"}).generate,true);
console.log("Cancelled-run recovery, active-run guards, tool and cost limits passed.");
