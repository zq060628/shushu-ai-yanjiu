// Exercises the actual UI controller with a small DOM and explicit mock API.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
class E{
 constructor(tag,text='',cls=''){this.tag=tag;this.textContent=text||'';this.className=cls;this.children=[];this.dataset={};this.attrs={};this.value='';this.style={};this.events={};this.classList={add(){},toggle(){}};this.isConnected=true;}
 append(...xs){for(const x of xs){this.children.push(x);x.parent=this;}}
 replaceChildren(...xs){this.children=[];this.append(...xs);}
 setAttribute(k,v){this.attrs[k]=v;}
 addEventListener(k,f){this.events[k]=f;}
 querySelectorAll(q){return walk(this).filter(n=>q==='[data-send]'?n.dataset.send:q.includes('textarea')?n.tag==='textarea':q.includes('input')?n.tag==='input'&&(!q.includes(':checked')||n.checked):false);}
 querySelector(q){return this.querySelectorAll(q)[0];}
 showModal(){} close(){this.remove();} remove(){this.isConnected=false;if(this.parent)this.parent.children=this.parent.children.filter(n=>n!==this);} scrollIntoView(){}
}
const walk=n=>[n,...n.children.flatMap(walk)];
const map=new Map(),storage={getItem:k=>map.get(k)||null,setItem:(k,v)=>map.set(k,String(v)),removeItem:k=>map.delete(k)};
storage.setItem('idea-workspace:a:p',JSON.stringify({id:'w',node:'n'}));
let record={id:'w',question:'初始研究问题',nodes:[{id:'n',parent_id:null,question:'初始研究问题',revision:1,origin:'user',state:'active',constraints:'固定导频',versions:[],candidate_id:null}],sources:[],turns:[],events:[],receipts:{},cost:0};
let posts=[];
const host=new E('div'),body=new E('body');body.append(host);
const ctx={document:{body,querySelector:()=>host},state:{actorId:'a',project:'p'},sessionRevision:1,sessionStorage:storage,
 el:(t,x,c)=>new E(t,x,c),action:(x,f)=>{const b=new E('button',x);b.onclick=f;return b;},Option:function(x,v){const n=new E('option',x);n.value=v;return n;},
 root:()=>'/api/projects/p',isProjectReadOnly:()=>false,requireProjectWrite:()=>true,crypto:require('node:crypto').webcrypto,requestAnimationFrame:f=>f(),setTimeout:()=>1,clearTimeout(){},
 refresh:async()=>{},api:async(url,opt)=>{if(!opt)return structuredClone(record);const d=JSON.parse(opt.body);posts.push(d);
 if(url.endsWith('/chat')){record.turns.push({id:d.request_id,node_id:d.node_id,revision:d.revision,message:d.message,mode:d.mode,status:'answered',at:new Date().toISOString(),events:[],evidence:[],reply:{message:'这是可能的解释，需要进一步查证。',suggestions:[{question:'固定条件后跟踪能力是否仍然限制误差？',reason:'区分导频与算法因素',constraints:'固定导频',kind:'branch'}],candidate:d.mode==='prepare'?{question:'固定条件后跟踪能力是否仍然限制误差？',significance:'区分两种解释',hypotheses:[{explanation:'跟踪能力',prediction:'误差随速度变化',falsification:'误差不变'},{explanation:'噪声影响',prediction:'误差随噪声变化',falsification:'误差不变'}],experiment:{control:'固定导频'},unknowns:['需要核查已有研究']}:null}});}
 if(url.endsWith('/edit')&&d.action==='save'){record.nodes.find(n=>n.id===d.node_id).candidate_id='saved-candidate';record.receipts[d.request_id]={node_id:d.node_id};}
 else if(url.endsWith('/edit')){record.nodes.push({id:'child',parent_id:'n',question:'固定条件后跟踪能力是否仍然限制误差？',revision:1,origin:'discussed',state:'active',constraints:'固定导频',versions:[]});record.receipts[d.request_id]={node_id:'child'};record.events.push({adoption:d.turn_id+':0'});}
 return structuredClone(record);}};
vm.createContext(ctx);vm.runInContext(fs.readFileSync(path.join(__dirname,'../src/research_ledger/static/idea-workspace.js'),'utf8')+'\nglobalThis.IdeaWorkspace=IdeaWorkspace;',ctx);
const all=()=>walk(host),find=text=>{const b=all().find(n=>n.tag==='button'&&n.textContent===text);assert.ok(b,text);return b;};
const tick=()=>new Promise(r=>setImmediate(r));
(async()=>{
 ctx.IdeaWorkspace.onView('idea');await tick();assert.equal(posts.length,0);
 let input=all().find(n=>n.attrs['aria-label']==='你的想法或问题');input.value='我怀疑算法跟踪能力，请保持导频不变';input.oninput();
 await all().find(n=>n.className==='idea-composer').onsubmit({preventDefault(){}});await tick();
 assert.equal(posts[0].message,'我怀疑算法跟踪能力，请保持导频不变');assert.equal(record.nodes.length,1,'chat cannot mutate tree');
 assert.equal(all().find(n=>n.attrs['aria-label']==='你的想法或问题').value,'','sent draft cleared');
 await find('采用这个建议').onclick();await tick();assert.equal(record.nodes.length,2);assert.equal(posts[1].action,'adopt');
 assert.ok(all().some(n=>n.className.includes('idea-current')&&walk(n).some(x=>x.textContent==='固定条件后跟踪能力是否仍然限制误差？')));
 input=all().find(n=>n.attrs['aria-label']==='你的想法或问题');input.value='尚未发送的想法';input.oninput();
 ctx.IdeaWorkspace.onView('overview');ctx.IdeaWorkspace.onView('idea');await tick();
 assert.equal(all().find(n=>n.attrs['aria-label']==='你的想法或问题').value,'尚未发送的想法');assert.equal(posts.length,2,'navigation does not call model');
 await find('整理为候选').onclick();await tick();assert.equal(posts.at(-1).mode,'prepare');
 all().find(n=>n.attrs['aria-label']==='保存候选的核心假设').value='1';
 await find('确认保存到候选方向').onclick();await tick();assert.equal(posts.at(-1).action,'save');assert.equal(posts.at(-1).hypothesis_index,1);
 assert.equal(record.nodes.length,2);find('打开已保存候选');
 console.log('UI passed: chat → adoption → draft restore → candidate preview → selected hypothesis save; navigation is read-only.');
})().catch(e=>{console.error(e);process.exitCode=1;});
