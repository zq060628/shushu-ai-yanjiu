// DOM contract test of the real page controller; all HTTP and model IO is fake.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const dir=path.join(__dirname,'../src/research_ledger/static');
class Element {
  constructor(tag,text=''){this.tag=tag;this.textContent=text||'';this.children=[];this.dataset={};this.attrs={};this.value='';this.events={};this.classList={add(){},remove(){},toggle(){}};}
  append(...items){for(const item of items){this.children.push(item);if(item&&typeof item==='object')item.parent=this;}}
  insertBefore(item,before){const index=this.children.indexOf(before);if(index<0)this.append(item);else{this.children.splice(index,0,item);item.parent=this;}}
  prepend(...items){this.children.unshift(...items);}
  replaceChildren(...items){this.children=[];this.append(...items);}
  get lastChild(){return this.children.at(-1);}
  get firstChild(){return this.children[0];}
  remove(){this.parent.children=this.parent.children.filter(x=>x!==this);}
  setAttribute(k,v){this.attrs[k]=v;}
  addEventListener(k,fn){this.events[k]=fn;}
  querySelectorAll(selector){return walk(this).filter(n=>n.tag==='input'&&(!selector.includes(':checked')||n.checked));}
  focus(){} scrollIntoView(){} close(){}
}
function walk(node){return [node,...node.children.filter(x=>x instanceof Element).flatMap(walk)];}
function storage(){const map=new Map();return {getItem:k=>map.get(k)||null,setItem:(k,v)=>map.set(k,v),removeItem:k=>map.delete(k)};}
const saved=storage(),pending=storage();
saved.setItem('shushu-gap-selection:actor:project','run');
const sample=JSON.parse(fs.readFileSync(path.join(dir,'exploration-example.json'),'utf8'));
const clue={key:'C1',status:'ready',title:'可继续研究的机制问题',basis:'bounded_inference',known:'已有结论',unknown:'尚待回答',reasoning:'条件推导',value:'机制边界',source_ids:[],conditions:[]};
const node=sample.result.nodes[0];
const branch={id:'branch',clue_key:'C1',clue_snapshot:clue,state:'proposed',hypothesis_index:0,idea:{node,route:'mechanism',derivation:'推导',new_knowledge:'增量',changed_assumption:'改变条件'},version_ids:['v1'],reviews:[],versions:[{request_id:'v1',created_at:'2026-12-03',result:{summary:'总结',nodes:[node],observations:[]},saved_candidates:{},sources:[]}]};
const run={request_id:'run',created_at:'2026-12-03',status:'waiting_selection',request:{question:'测试研究问题与初始条件',constraints:'资源条件',context:'已有观察',document_ids:['doc'],max_usd:.2,max_rounds:2},model_calls:2,max_calls:16,accounted_usd:.01,sources:[],data:{phase:'branches',clues:[clue],branches:[branch],pairs:[],checks:[],events:[],diagnoses:[],receipts:{},rounds_used:0}};
let posts=0;
function browser(){
  const nodes=new Map(),get=key=>{if(!nodes.has(key))nodes.set(key,new Element('div'));return nodes.get(key);};
  const context={GapFlow:require(path.join(dir,'gap-flow.js')),GapControls:require(path.join(dir,'gap-controls.js')),GapEvidence:{matrix:()=>({columns:[],structured:false,number:1}),dimensions:{}},
    document:{querySelector:get,body:new Element('body')},sessionStorage:saved,localStorage:pending,sessionRevision:1,state:{actorId:'actor',project:'project',view:'exploration',candidates:[]},
    LegacyExploration:{reset(){},onView(){}},el:(tag,text)=>new Element(tag,text),action:(label,fn)=>{const b=new Element('button',label);b.onclick=fn;return b;},Option:function(label,value){const n=new Element('option',label);n.value=value;return n;},
    isProjectReadOnly:()=>false,requireProjectWrite:()=>true,root:()=>'/api/project',setTimeout,clearTimeout,crypto:require('node:crypto').webcrypto,
    api:async(url,options)=>{
      if(url.includes('/materials'))return {documents:[{id:'doc',title:'论文',available:true,related:true,total_characters:100}],allow_external_queries:false};
      if(options){posts++;const p=JSON.parse(options.body);assert.equal(p.action,'save','this test must not call a model');branch.candidate_id='candidate';branch.versions[0].saved_candidates['0:'+p.hypothesis_index]='candidate';run.data.receipts[p.request_id]='accepted';return run;}
      return [run];
    }};
  context.changeView=view=>{context.state.view=view;context.Exploration.onView(view);};
  vm.createContext(context);vm.runInContext(fs.readFileSync(path.join(dir,'gap-exploration.js'),'utf8')+'\nglobalThis.Exploration=Exploration;',context);
  return {context,get,all:()=>walk(get('#exploration-host')),button(label){const b=this.all().find(n=>n.tag==='button'&&n.textContent===label);assert.ok(b,'button exists: '+label);assert.ok(!b.disabled,'button enabled: '+label);return b;}};
}
const settle=()=>new Promise(resolve=>setImmediate(resolve));
(async()=>{
  let app=browser();app.context.Exploration.onView('exploration');await settle();
  app.button('选择这个角度').onclick();
  const hyp=app.all().find(n=>n.attrs['aria-label']==='保存候选的核心假设');hyp.value='1';hyp.onchange();
  app.button('← 返回选择研究方向').onclick();app.button('选择这个角度').onclick();
  assert.equal(app.all().find(n=>n.attrs['aria-label']==='保存候选的核心假设').value,'1');
  await app.button('保存为候选').onclick();await settle();
  assert.equal(posts,1);app.button('打开已保存候选');
  app=browser();app.context.Exploration.onView('exploration');await settle();
  app.button('打开已保存候选');assert.equal(posts,1,'refresh does not save or regenerate');
  app.button('返回查看研究方向').onclick();app.button('← 返回空白线索').onclick();await settle();
  app.button('← 返回修改问题与材料').onclick();await settle();
  const question=app.all().find(n=>n.tag==='textarea'&&n.maxLength===1800);question.value='修改后的研究问题与条件，尚未提交';
  app.all().find(n=>n.tag==='fieldset').events.input();
  app=browser();app.context.state.view='exploration-start';app.context.Exploration.onView('exploration-start');await settle();
  assert.equal(app.all().find(n=>n.tag==='textarea'&&n.maxLength===1800).value,'修改后的研究问题与条件，尚未提交');
  assert.equal(posts,1,'draft and Back do not submit');
  console.log('Page controller passed: direction → hypothesis → save → result → refresh → Back → edit → draft restore.');
})().catch(e=>{console.error(e);process.exitCode=1;});
