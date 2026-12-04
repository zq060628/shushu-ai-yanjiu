const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
// Exercise the actual navigation handlers without a browser or model calls.
const source=fs.readFileSync(require('node:path').join(__dirname,'../src/research_ledger/static/gap-exploration.js'),'utf8');
const context={GapFlow:require('../src/research_ledger/static/gap-flow.js'),document:{querySelector:()=>({})},state:{view:'exploration-clues'},changes:[]};
context.changeView=view=>{context.changes.push(view);context.state.view=view;};
vm.createContext(context);
vm.runInContext(source.replace('return {onView,open};',`return {
  followGeneration,advanceGeneration,viewDirections,
  setup(r,clue='C1'){runs=[r];runId=r.request_id;clueKey=clue;branchId=null;page='exploration-clues';generationTarget=null;},
  selection(){return {clueKey,branchId};}
};`)+ '\nglobalThis.test=Exploration;',context);
const api=context.test;
const request={kind:'action',runId:'run',payload:{action:'generate',clue_key:'C1'}};
function setup(status='queued',branches=[]){
  context.state.view='exploration-clues';context.changes.length=0;
  const run={request_id:'run',status,data:{phase:'generate',focus_clue:'C1',branches}};
  api.setup(run);api.followGeneration(request,run);return run;
}
const run=setup();api.advanceGeneration();assert.equal(context.changes.length,0,'queued stays on clue');
run.status='running';api.advanceGeneration();assert.equal(context.changes.length,0,'running stays on clue');
run.status='waiting_selection';run.data.branches=[{id:'other',clue_key:'C2'},{id:'new',clue_key:'C1'}];
api.advanceGeneration();assert.equal(context.changes[0],'exploration');assert.equal(api.selection().branchId,'new');
api.advanceGeneration();assert.equal(context.changes.length,1,'only advances once');
for(const status of ['invalid','failed','cancelled','waiting_selection']){
  setup(status);api.advanceGeneration();assert.equal(context.changes.length,0,'no empty-result navigation: '+status);
}
setup('waiting_selection',[{id:'other',clue_key:'C2'}]);api.advanceGeneration();assert.equal(context.changes.length,0,'unrelated branches do not count as success');
setup('waiting_selection',[{id:'new',clue_key:'C1'}]);context.state.view='literature';api.advanceGeneration();assert.equal(context.changes.length,0,'does not interrupt navigation elsewhere');
const retry=setup('invalid');api.followGeneration({kind:'action',runId:'run',payload:{action:'retry'}},retry);
retry.status='waiting_selection';retry.data.branches=[{id:'retry-result',clue_key:'C1'}];api.advanceGeneration();assert.equal(api.selection().branchId,'retry-result');
setup('waiting_selection',[{id:'a',clue_key:'C1'},{id:'b',clue_key:'C2'}]);api.viewDirections({key:'C2'});assert.equal(api.selection().branchId,'b','view opens the chosen clue, not the previous branch');
console.log('Navigation passed: wait, matching result, failure, retry, away, and selected clue. No model calls.');
