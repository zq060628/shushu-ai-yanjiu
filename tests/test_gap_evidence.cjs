const assert=require("node:assert/strict");
const {matrix,report}=require("../src/research_ledger/static/gap-evidence.js");
const source={id:"a",title:"真实材料快照",text_hash:"hash",text_kind:"abstract"};
const observation={source_id:"a",quote:"Exact source passage.",observation:"已保存的观察"};
const clue={source_ids:["a"],title:"线索",known:"已知",unknown:"未知",value:"价值",reasoning:"依据",basis:"bounded_inference",conditions:[]};
const run={request_id:"run",created_at:"date",request:{question:"问题",constraints:"条件"},data:{clues:[clue],diagnoses:[{number:1,at:"time",sources:[source],result:{observations:[observation]}}]}};
assert.equal(matrix(run,clue).structured,false);
assert.equal(matrix(run,clue).columns[0].cells.finding.length,0);
assert.equal(matrix(run,clue).columns[0].observations[0].quote,observation.quote);
run.data.diagnoses[0].result.paper_facts=[
  {source_id:"a",dimension:"finding",statement:"有证据结论",observation_indexes:[0]},
  {source_id:"a",dimension:"method",statement:"错误归属",observation_indexes:[1]}
];
assert.equal(matrix(run,clue).columns[0].cells.finding.length,1);
assert.equal(matrix(run,clue).columns[0].cells.method.length,0);
const node={question:"旧版问题",population:"对象",setting:"条件",assumption:"前提",hypotheses:[],experiment:{},unknowns:[]};
const old={request_id:"old",result:{nodes:[node],observations:[observation],summary:"旧版依据"},sources:[source]};
const branch={clue_snapshot:clue,version_ids:["old","new"],versions:[old],idea:{new_knowledge:"新版知识不能混入旧版"},reviews:[{version_id:"new",reason:"新版核查不能混入旧版"}]};
const text=report(run,branch,old);
assert.ok(text.includes("旧版问题"));assert.ok(text.includes("本版本尚无有效校核结论"));
assert.ok(!text.includes("新版知识不能混入旧版"));assert.ok(!text.includes("新版核查不能混入旧版"));
assert.ok(text.includes(observation.quote));assert.ok(text.includes("hash"));
run.request.question="<img src=x>";
assert.ok(!report(run).includes("<img"));assert.ok(report(run).includes("尚未选择研究方向"));
run.data.clues.push({...clue,title:"第二条线索也应导出"});
assert.ok(report(run).includes("第二条线索也应导出"));
assert.ok(!report(run,branch,old).includes("第二条线索也应导出"));
console.log("Evidence projection, legacy compatibility, report provenance and version isolation passed.");
