// Exercises the actual UI controller with a small DOM and explicit mock API.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
class E{
 constructor(tag,text='',cls=''){this.tag=tag;this.textContent=text||'';this.className=cls;this.children=[];this.dataset={};this.attrs={};this.value='';this.style={};this.events={};this.classList={add(){},toggle(){}};this.isConnected=true;}
 append(...xs){for(const x of xs){if(typeof x==="string"){this.textContent+=x;continue;}this.children.push(x);x.parent=this;}}
 replaceChildren(...xs){this.children=[];this.append(...xs);}
 setAttribute(k,v){this.attrs[k]=v;}
 addEventListener(k,f){this.events[k]=f;}
 querySelectorAll(q){return walk(this).filter(n=>q==='[data-send]'?n.dataset.send:q.includes('textarea')?n.tag==='textarea':q.includes('input')?n.tag==='input'&&(!q.includes(':checked')||n.checked):false);}
 querySelector(q){if(q.startsWith('.')&&!q.includes(' '))return walk(this).find(n=>n.className===q.slice(1));return this.querySelectorAll(q)[0];}
 focus(){} dispatchEvent(){this.oninput?.();}
 showModal(){} close(){this.remove();} remove(){this.isConnected=false;if(this.parent)this.parent.children=this.parent.children.filter(n=>n!==this);} scrollIntoView(){}
}
const walk=n=>[n,...n.children.flatMap(walk)];
const map=new Map(),storage={getItem:k=>map.get(k)||null,setItem:(k,v)=>map.set(k,String(v)),removeItem:k=>map.delete(k)};
storage.setItem('idea-workspace:a:p',JSON.stringify({id:'w',node:'n'}));
let record={id:'w',question:'初始研究问题',nodes:[{id:'n',parent_id:null,question:'初始研究问题',revision:1,origin:'user',state:'active',constraints:'固定导频',versions:[],candidate_id:null}],sources:[],turns:[],events:[],receipts:{},cost:0};
let posts=[];
const host=new E('div'),body=new E('body'),yilaSettings=new E('button');body.append(host);
const ctx={Event:class {},document:{body,querySelector:q=>q==='#yila-settings'?yilaSettings:host},state:{actorId:'a',project:'p'},sessionRevision:1,sessionStorage:storage,
 el:(t,x,c)=>new E(t,x,c),action:(x,f)=>{const b=new E('button',x);b.onclick=f;return b;},Option:function(x,v){const n=new E('option',x);n.value=v;return n;},
 root:()=>'/api/projects/p',isProjectReadOnly:()=>false,requireProjectWrite:()=>true,crypto:require('node:crypto').webcrypto,requestAnimationFrame:f=>f(),setTimeout:()=>1,clearTimeout(){},
 refresh:async()=>{},api:async(url,opt)=>{if(!opt)return structuredClone(record);const d=JSON.parse(opt.body);posts.push(d);
 if(url.endsWith('/chat')){record.turns.push({id:d.request_id,node_id:d.node_id,revision:d.revision,message:d.message,mode:d.mode,status:'answered',at:new Date().toISOString(),events:[],evidence:[],reply:{message:'这是可能的解释，需要进一步查证。',suggestions:[{question:'固定条件后跟踪能力是否仍然限制误差？',reason:'区分导频与算法因素',constraints:'固定导频',kind:'branch'}],candidate:d.mode==='prepare'?{question:'固定条件后跟踪能力是否仍然限制误差？',significance:'区分两种解释',hypotheses:[{explanation:'跟踪能力',prediction:'误差随速度变化',falsification:'误差不变'},{explanation:'噪声影响',prediction:'误差随噪声变化',falsification:'误差不变'}],experiment:{control:'固定导频'},unknowns:['需要核查已有研究']}:null}});}
 if(url.endsWith('/edit')&&d.action==='save'){record.nodes.find(n=>n.id===d.node_id).candidate_id='saved-candidate';record.receipts[d.request_id]={node_id:d.node_id};}
 else if(url.endsWith('/edit')){record.nodes.push({id:'child',parent_id:'n',question:'固定条件后跟踪能力是否仍然限制误差？',revision:1,origin:'discussed',state:'active',constraints:'固定导频',versions:[]});record.receipts[d.request_id]={node_id:'child'};record.events.push({adoption:d.turn_id+':0'});}
 return structuredClone(record);}};
vm.createContext(ctx);
for(const script of ['vendor/marked.umd.js','reply-markdown.js'])
 vm.runInContext(fs.readFileSync(path.join(__dirname,'../src/research_ledger/static',script),'utf8'),ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname,'../src/research_ledger/static/idea-workspace.js'),'utf8')+'\nglobalThis.IdeaWorkspace=IdeaWorkspace;',ctx);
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
 const firstChoice=all().find(n=>n.attrs['aria-label']==='保存候选的核心假设');
 assert.equal(firstChoice.value,'');assert.equal(find('确认保存到候选方向').disabled,true);
 await find('确认保存到候选方向').onclick();assert.equal(posts.at(-1).mode,'prepare');
 firstChoice.value='1';firstChoice.onchange();assert.equal(find('确认保存到候选方向').disabled,false);
 await find('确认保存到候选方向').onclick();await tick();assert.equal(posts.at(-1).action,'save');assert.equal(posts.at(-1).hypothesis_index,1);
 assert.equal(record.nodes.length,2);find('打开已保存候选');
 console.log('UI passed: chat → adoption → draft restore → candidate preview → selected hypothesis save; navigation is read-only.');
 assert.equal(posts[0].mode,'guide');
 ctx.state.projects=[{id:'p',config:{allow_external_queries:false}}];
 let permissionOpens=0;
 ctx.permissionsForm=()=>{permissionOpens++;};
 record.turns.push({...record.turns.at(-1),id:'review',mode:'guide',message:'核对已有研究',
   guide:{focus:{question:'跟踪能力如何影响误差？',assumptions:[],local_only:true},searches:[],works:[],read_count:0,
     directions:[{target:'focus',question:'跟踪能力如何影响误差？'}],follow_up:{question:'选哪组数据？',options:['公开集']}}});
 ctx.IdeaWorkspace.onView('overview');ctx.IdeaWorkspace.onView('idea');await tick();
 assert.ok(!all().some(n=>n.textContent==='采用并继续核查'),'do not re-adopt the checked focus');
 assert.ok(all().some(n=>n.textContent.includes('未检索公开文献')));
 assert.ok(!all().some(n=>n.textContent==='联网检索本题'||n.className==='desk-permissions'));
 assert.equal(permissionOpens,0);
 const option=all().find(n=>n.className==='guide-options').children[0];
 await option.onclick();await tick();
 assert.equal(posts.at(-1).choice.turn_id,'review');
 assert.equal(posts.at(-1).choice.index,0);
 input=all().find(n=>n.attrs['aria-label']==='你的想法或问题');input.value='你帮我总结一下前人做到什么程度';
 await all().find(n=>n.className==='idea-composer').onsubmit({preventDefault(){}});await tick();
 assert.deepEqual(posts.slice(-2).map(d=>[d.mode,d.message]),[['discuss','公开集'],['discuss','你帮我总结一下前人做到什么程度']]);
 console.log('PASS 首轮核查后，点选数据和输入总结请求均继续讨论');
 const fixtures=JSON.parse(fs.readFileSync(path.join(__dirname,'idea_stage0.json'),'utf8'));
 const works=fixtures.sorting.materials.map(m=>({id:m.id,title:m.title,kind:'abstract',fields:Object.fromEntries(Object.entries(m.relations).map(([key,relation])=>[key,{relation,finding:m.quote}]))}));
 const old=record.turns.find(t=>t.id==='review');
 ctx.state.projects[0].config.allow_external_queries=true;
 record.turns.push({...old,id:'misrouted-adoption',guide:null,identification:{state:'blocked',drafts:[],choices:[],comparisons:[]}});
 ctx.IdeaWorkspace.onView('overview');ctx.IdeaWorkspace.onView('idea');await tick();
 const retry=find('联网检索本题');
 const beforeEnable=posts.length;
 await retry.onclick();await tick();
 assert.equal(posts.length,beforeEnable+1);
 assert.equal(posts.at(-1).node_id,old.node_id);
 assert.equal(posts.at(-1).mode,'guide');
 assert.equal(posts.at(-1).message,'请按当前课题权限检索最接近本题的研究，优先核对能推翻新意的先例和实验差异。');
 assert.equal(permissionOpens,0);
 console.log('PASS 本地限制保留，原节点联网重查一次，权限询问 0 次');
 const menu=all().find(n=>n.id==='composer-tools');
 menu.matches=()=>false;
 const promptBox=all().find(n=>n.attrs['aria-label']==='你的想法或问题');
 promptBox.value='机械臂抓取';
 const posted=posts.length;
 await find('只查题录').onclick();
 assert.equal(promptBox.value,'只查题录：机械臂抓取');
 assert.equal(posts.length,posted);
 assert.ok(!walk(body).some(n=>n.tag==='dialog'));
 for(const name of ['课题预算','调研进度与结果','正式调研并入库','候选方向','运行记录','科研验收'])
   assert.ok(!all().some(n=>n.textContent===name),name);
 console.log('PASS 研究操作仅填入同一个输入框，无旧页面、预算或确认表单');
 const api=ctx.api;
 let authorized=true;
 ctx.api=async(url,opt)=>{
   assert.equal(url,'/api/projects/p/yila');
   if(opt?.method==='DELETE')authorized=false;
   return {authorized};
 };
 const connection=()=>walk(walk(body).find(n=>n.tag==='dialog'));
 await yilaSettings.events.click();
 assert.ok(connection().some(n=>n.textContent.includes('本账号的新旧对话')));
 assert.ok(connection().some(n=>n.textContent==='检查检索工具'));
 connection()[0].remove();
 ctx.state.projects[0].config.allow_external_queries=false;
 await find('Yila MCP 连接').onclick();
 assert.ok(connection().some(n=>n.textContent==='本账号已授权 Yila。'));
 assert.ok(!connection().some(n=>['检查检索工具','重新连接'].includes(n.textContent)));
 await connection().find(n=>n.textContent==='断开本账号所有对话的连接').onclick();
 assert.ok(connection().some(n=>n.textContent==='本账号尚未连接 Yila。'));
 connection()[0].remove();
 ctx.state.projects[0].config.allow_external_queries=true;
 ctx.api=api;
 console.log('PASS Yila 侧栏与对话菜单共用账号授权，禁联网时只能查看或断开');
 const compose=all().find(n=>n.attrs['aria-label']==='你的想法或问题');
 ctx.Event=class Event{};
 compose.value='XL-MIMO 信道估计';
 compose.dispatchEvent=()=>compose.oninput();
 compose.form={requestSubmit:()=>compose.parent.onsubmit({preventDefault(){}})};
 await find('写文献综述').onclick();
 assert.equal(posts.length,beforeEnable+1,'a shortcut must not submit a draft');
 record.review_features=['survey'];
 ctx.IdeaWorkspace.onView('overview');ctx.IdeaWorkspace.onView('idea');await tick();
 const updated=all().find(n=>n.attrs['aria-label']==='你的想法或问题');
 updated.value=compose.value;updated.dispatchEvent=()=>updated.oninput();
 updated.form={requestSubmit:()=>updated.parent.onsubmit({preventDefault(){}})};
 all().find(n=>n.id==='composer-tools').matches=()=>false;
 await find('写文献综述').onclick();await tick();
 assert.equal(posts.length,beforeEnable+1);await updated.form.requestSubmit();await tick();
 assert.equal(posts.at(-1).message,'文献综述：XL-MIMO 信道估计');
 const paragraph={text:'同一导频条件下比较',refs:['S1.P1']};
 ctx.state.documents=[];
 record.turns.push({...old,guide:null,id:'survey',evidence:[{passage_id:'S1.P1',title:'A',quote:'verified excerpt',explanation:'方法'},
   {passage_id:'S2.P1',title:'B',quote:'unrelated excerpt',explanation:'方法'}],receipt:{status:'partial',missing:['有限样本']},
   survey:{years:[2024,2026],attempts:[{source:'openalex',stage:'初检',route:'导频',query:'pilot',status:'succeeded',request_sent:true,count:1,returned:1}],
     pool:[{number:1,sources:['openalex'],title:'A',url:'https://doi.org/10.1234/test',rank:1,primary:true,direct:true,
       year:2024,doi:'10.1234/test',impact_factor:4.9,impact_factor_year:2025,quality_labels:['IF 3.9']},
       {number:2,sources:['openalex'],title:'B',year:'2017',publication_type:'preprint',earlier:true,primary:true}],
     reading:[],returned:3,primary_count:1,direct_count:1,earlier_count:1,full_text_count:1,target:30,yila:'not_used',
     outline:{angle:paragraph,questions:['可比吗？']},draft:{title:'导频对照',paragraphs:{引言:paragraph},references:{S1:{title:'A'}}}}});
 ctx.IdeaWorkspace.onView('overview');ctx.IdeaWorkspace.onView('idea');await tick();
 assert.ok(all().some(x=>x.textContent==='导频对照 · 草稿'));
 assert.ok(all().some(x=>x.textContent.includes('本轮未使用 Yila')));
 assert.ok(all().some(x=>x.textContent.includes('返回 3 条 · 去重后 2 篇候选 · 目标年份内原始研究初筛 1 / 30 篇')));
 assert.ok(all().some(x=>x.textContent.includes('早期先例 · 1 篇（单独计数）')));
 assert.ok(all().some(x=>x.textContent==='优先精读的 1 篇'));
 assert.ok(all().some(x=>x.textContent.includes('2024 · DOI 10.1234/test · IF 4.9（2025）')));
 assert.ok(all().some(x=>x.textContent.includes('2017 · DOI 未提供 · IF 不适用')));
 assert.ok(!all().some(x=>x.textContent.includes('IF 3.9')));
 console.log('PASS 论文年份、DOI、IF 年度分列，预印本标明不适用');
 await find('〔S1.P1〕').onclick();
 const passage=all().find(n=>n.className==='idea-evidence-list');
 assert.deepEqual(walk(passage).filter(n=>n.tag==='blockquote').map(n=>n.textContent),['verified excerpt']);
 passage.remove();
 console.log('PASS 文献综述入口、来源标记和段落原文定位，同一对话提交');
 find('建立文献池');
 const staged=record.turns.at(-1).survey;
 delete staged.draft;delete staged.outline;
 staged.pool_turn='survey';
 staged.shortfall=29;
 ctx.IdeaWorkspace.onView('overview');ctx.IdeaWorkspace.onView('idea');await tick();
 find('细分补检');
 assert.ok(all().some(n=>n.textContent.includes('还差 29 篇')));
 staged.full_text_count=5;staged.verified_tables=1;staged.shortfall=0;
 staged.matrix={themes:[],caveats:[],rows:[{title:'A',document_id:'paper',version:'v1',
    fields:{task:'问题',method:'方法',data:'设定',finding:'结果',limitation:'边界'},refs:{},relevance:'direct',
    table:{row:'Baseline',column:'Accuracy (%)',value:'91.2',unit:'%',table:'Table 1',pages:[7],refs:['S1.P1']}}],
    reading_scope:{paper:{provided_characters:60,saved_characters:60}}};
 ctx.IdeaWorkspace.onView('overview');ctx.IdeaWorkspace.onView('idea');await tick();
 find('提炼综述切入点');
 assert.ok(all().some(n=>n.textContent==='核心方法与基线'));
 assert.ok(all().some(n=>String(n.textContent).includes('PDF 第 7 页')&&n.textContent.includes('91.2%')));
 staged.summary={new_problem:paragraph,shift:paragraph,milestone:paragraph};
 staged.outline={angle:paragraph,questions:['可比吗？']};
 ctx.IdeaWorkspace.onView('overview');ctx.IdeaWorkspace.onView('idea');await tick();
 for(const label of ['新结果带来的问题','研究重心是否转向','综述切入点','下一步里程碑'])
   assert.ok(all().some(n=>n.textContent===label));
 find('按大纲写综述');
 console.log('PASS 建池与补检、原表行列和页码、阶段总结、按需写稿');
 record.turns.push({...old,id:'legacy-overlap',guide:{...old.guide,status:'overlap',reason:'已有部分依据',read_count:3,works,follow_up:null}});
 ctx.IdeaWorkspace.onView('overview');ctx.IdeaWorkspace.onView('idea');await tick();
 assert.ok(all().some(n=>n.textContent==='证据不足'));
 assert.ok(!all().some(n=>String(n.textContent).startsWith('最接近 · ')||String(n.textContent).includes('已有部分依据')));
 console.log('PASS 选项绑定来源轮次与序号，三篇摘要无相符项不展示“最接近”或“已有部分依据”');
 record.turns.push({...old,id:'bounded',guide:{...old.guide,full_text_count:1,abstract_count:2,
   searches:[{source:'arxiv',status:'succeeded',count:3,total_available:210,truncated:true}],
   works:[{...works[0],kind:'full_text'},works[1],works[2]],follow_up:null}});
 ctx.IdeaWorkspace.onView('overview');ctx.IdeaWorkspace.onView('idea');await tick();
 assert.ok(all().some(n=>String(n.textContent).includes('来源报告 210 条，结果截断')));
 await find('按 30+ 篇目标建池并精读 5 篇').onclick();await tick();
 assert.equal(posts.at(-1).message,'文献综述：'+record.nodes.find(n=>n.id===old.node_id).question);
 record.turns.pop();
 ctx.IdeaWorkspace.onView('overview');ctx.IdeaWorkspace.onView('idea');await tick();
 console.log('PASS 返回数、去重数、近年初筛、早期先例分开显示，旧对话可按原题重新建池');
 await find('用对照的 1 篇正文生成证据矩阵').onclick();await tick();
 assert.deepEqual(posts.at(-1).document_ids,[works[0].id]);
 assert.deepEqual(posts.at(-1).retrieval,{deliverable:'matrix'});
 console.log('PASS 检索截断可见，核查报告转矩阵只带本次对照的正文');
 const message='**结论：**先核对**采样间隔**。\n\n- 计算 `x ** 2`\n- <img src=x>';
 record.turns.push({...old,id:'markdown',message:'保留 **原话**',guide:{},reply:{message}});
 ctx.IdeaWorkspace.onView('overview');ctx.IdeaWorkspace.onView('idea');await tick();
 const reply=walk(all().filter(n=>n.className==='reply-markdown').at(-1));
 assert.deepEqual(reply.filter(n=>n.tag==='strong').map(n=>n.textContent),['结论：','采样间隔']);
 assert.equal(reply.filter(n=>n.tag==='li').length,2);
 assert.equal(reply.find(n=>n.tag==='code').textContent,'x ** 2');
 assert.ok(!reply.some(n=>n.tag==='img')&&reply.some(n=>n.textContent==='<img src=x>'));
 assert.ok(all().some(n=>n.tag==='p'&&n.textContent==='保留 **原话**'));
 console.log('PASS 中文加粗、列表、代码和用户原话，HTML 仅显示为文字');
 const picked={id:'exact-selected-version',title:'Selected source',kind:'abstract',version:'v2'};
 record.turns.push({...old,guide:null,id:'records-turn',receipt:{status:'completed',missing:[]},
   retrieval:{deliverable:'records',attempts:[],records:[{...picked,id:'other',version:'v1'},picked]}});
 ctx.IdeaWorkspace.onView('overview');ctx.IdeaWorkspace.onView('idea');await tick();
 const selectVersion=()=>{
   const check=all().find(x=>x.tag==='input'&&x.type==='checkbox'&&x.parent.children[1]?.textContent.endsWith('v2'));
   check.checked=true;check.onchange();
 };
 selectVersion();
 await find('生成选定文献矩阵').onclick();await tick();
 assert.deepEqual(posts.at(-1).document_ids,[picked.id]);
 assert.deepEqual(posts.at(-1).retrieval,{deliverable:'matrix',records_turn:'records-turn'});
 selectVersion();
 all().find(n=>n.attrs['aria-label']==='单项补证问题').value='是否报告更新耗时？';
 await find('只核对这一项').onclick();await tick();
 assert.deepEqual(posts.at(-1).document_ids,[picked.id]);
 assert.deepEqual(posts.at(-1).retrieval,{deliverable:'evidence',records_turn:'records-turn'});
 console.log('PASS 题录勾选 v2 → 独立矩阵 / 单项补证，绑定原回执，未夹带 v1');
 record.turns.push({...old,guide:null,id:'matrix',receipt:{status:'completed',missing:[]},
   retrieval:{deliverable:'matrix',themes:[],caveats:[],reading_scope:{D7:{provided_characters:21,saved_characters:21}},
     rows:[{document_id:'D7',title:'原论文',version:'v2',relevance:'method',refs:{finding:['S1.P1']},
       fields:{task:'包裹分拣',method:'A 与 B',data:'同一预算',finding:'更新延迟更长',limitation:'未知'}}]}});
 ctx.IdeaWorkspace.onView('overview');ctx.IdeaWorkspace.onView('idea');await tick();
 assert.ok(all().some(n=>n.tag==='caption'&&n.textContent==='选定文献证据矩阵'));
 assert.ok(all().some(n=>n.tag==='td'&&n.textContent==='更新延迟更长'&&n.children[0].textContent.includes('S1.P1')));
 console.log('PASS 矩阵逐列展示，负结果与来源编号同格可查');
 await find('从这份矩阵识别候选缺口').onclick();await tick();
 assert.deepEqual(posts.at(-1).identification,{matrix_turn:'matrix'});
 assert.ok(!all().some(n=>n.textContent==='从实测结果设计复现实验'));
 const measured=structuredClone(record.turns.find(t=>t.id==='matrix'));
 record.review_features=['replication'];
 measured.id='measured';measured.retrieval.rows[0].relevance='direct';
 record.turns.push(measured);
 ctx.IdeaWorkspace.onView('overview');ctx.IdeaWorkspace.onView('idea');await tick();
 await find('从实测结果设计复现实验').onclick();await tick();
 assert.deepEqual(posts.at(-1).identification,{matrix_turn:'measured',replication:true});
 const example=JSON.parse(fs.readFileSync(path.join(__dirname,'idea_stage3.json'),'utf8'));
 const identify={...old,id:'i4',guide:null,reply:{suggestions:[],message:'请选择研究目标'},identification:{
   state:'choose',choices:['C1','C2'],drafts:[],comparisons:[],diagnosis_number:1,
   diagnosis:{clues:[...example.diagnosis.clues,{...example.diagnosis.clues[0],key:'C2'}]}}};
 record.turns.push(identify);
 const reopen=async()=>{ctx.IdeaWorkspace.onView('overview');ctx.IdeaWorkspace.onView('idea');await tick();};
 await reopen();
 await find('选择 C2 生成草稿').onclick();await tick();
 assert.deepEqual(posts.at(-1).identification,{selection_turn:'i4',clue_key:'C2',diagnosis_number:1});
 const draft={version_id:'b7',idea:example.draft.result.branches[0],check:example.draft.checks[0],duplicate_of:null,suggestion_index:0};
 record.turns.push({...identify,id:'draft-turn',identification:{...identify.identification,state:'draft',choices:[],drafts:[draft]}});
 await reopen();
 await find('用反查词查课题库先例').onclick();await tick();
 assert.deepEqual(posts.at(-1).retrieval,{deliverable:'records',sources:['local'],queries:draft.check.counter_queries,date_from:'1900-01-01',limit:15});
 console.log('PASS 复现实验绑定实测矩阵，反查只用本地库和草稿自拟词');
 await find('只读初核草稿').onclick();await tick();
 assert.deepEqual(posts.at(-1).verification,{draft_version:'b7',allow_supplement:false});
 assert.equal(posts.at(-1).action,undefined);
 const before=posts.length;
 const original=ctx.api;
 ctx.api=async(url,opt)=>{
   if(!url.endsWith('/edit')||!opt||JSON.parse(opt.body).action!=='adopt')return original(url,opt);
   const data=JSON.parse(opt.body);posts.push(data);
   record.nodes.push({id:'adopted-draft',parent_id:data.node_id,revision:1,origin:'discussed',state:'active',
     question:draft.idea.node.question,constraints:'',versions:[],draft_ref:{turn_id:data.turn_id,version_id:data.draft_version}});
   record.receipts[data.request_id]={node_id:'adopted-draft'};return structuredClone(record);
 };
 await find('采纳为新问题').onclick();await tick();
 assert.equal(posts.length,before+1);assert.equal(posts.at(-1).draft_version,'b7');
 const core=all().find(x=>x.attrs['aria-label']==='保存候选的核心假设');
 assert.equal(core.value,'');assert.equal(find('确认保存到候选方向').disabled,true);
 core.value='0';core.onchange();core.value='1';core.onchange();
 assert.equal(posts.length,before+1,'changing hypotheses must not save');
 await find('确认保存到候选方向').onclick();await tick();
 assert.equal(posts.at(-1).turn_id,'draft-turn');assert.equal(posts.at(-1).draft_version,'b7');
 assert.equal(posts.at(-1).hypothesis_index,1);assert.equal(posts.at(-1).node_id,'adopted-draft');
 console.log('PASS 矩阵 → 选择 C2 → 采纳新问题 → 默认未选 → H1 改 H2 → 确认后才保存');
 const saved=record.nodes.find(n=>n.id==='adopted-draft');
 saved.saved_choice={version_id:'b7',hypothesis_index:1};saved.candidate_version=2;
 await reopen();
 await find('在课题库反查 H2').onclick();await tick();
 assert.deepEqual(posts.at(-1).verification,{candidate_id:'saved-candidate',expected_candidate_version:2,public_queries:[]});
 assert.ok(!all().some(x=>x.tag==='input'&&x.type==='checkbox'&&x.parent.textContent.startsWith('逐段核对')));
 record.review_features=['segmented','baseline'];await reopen();
 const checkBox=all().find(n=>n.attrs['aria-label']==='你的想法或问题');
 checkBox.value='逐段反查当前候选';
 await checkBox.parent.onsubmit({preventDefault(){}});await tick();
 assert.equal(posts.at(-1).verification.comparison_reading,'segmented');
 console.log('PASS B7 只读初核 → H2 已保存 → 确认本地反查 v2，默认无公开词');
 record.turns.push({...record.turns.at(-1),id:'v12',verification:{formal:true,planned_complete:true,
   scope:{date_to:'2026-12-20',sources:['local']},actual_queries:[],claims:[{claim_id:'P1',question:'基线',coverage:'answered',remaining:[]}],
   criteria:{P1:{defeat_if:'有计数',partial_if:'缺分母'}},comparisons:[],applicability_reason:'限仿真'}});
 await reopen();
 await find('写已复核的实验边界说明').onclick();await tick();
 assert.deepEqual(posts.at(-1).review,{verification_turn:'v12',expected_candidate_version:2,scope:'baseline'});
 console.log('PASS 用户选择逐段读全文，P1 实验说明与 P2 正式综述请求分离');
 await find('生成正式综述').onclick();await tick();
 assert.deepEqual(posts.at(-1).review,{verification_turn:'v12',expected_candidate_version:2});
 assert.equal(posts.at(-1).verification,undefined);
 const book={id:'D31',title:'抓放实验',authors:[],version:'v1'};
 const proof={source_id:'D31',passage_id:'quote2',title:book.title,version:'v1',start:300,end:310,quote:'720 trials',parse_hash:'parse1'};
 record.turns.at(-1).review={state:'current',version:1,turn_id:record.turns.at(-1).id,rewritten:[],boundary:'截至 2026-12-20',
   paragraphs:['已有研究','研究缺口','研究价值'].map(heading=>({heading,text:heading+'正文'})),
   sentences:[{id:'T1',text:'各组抓放计数',refs:['E1'],depends_on:[]},{id:'T2',text:'尚缺对照',refs:['J1','E1'],depends_on:['T1']},
     {id:'T3',text:'拟验证分层监测',refs:['H2'],depends_on:['T2']}],catalog:{E1:proof},books:{D31:book},
   comparisons:[{strongest:true,document:'D31',boundary:{difference:'计数不能证明误报率'}}],
   reviews:[{}],judgment:{question:'是否减少误报？',basis:'只报告计数'},plan:{limits:'限仿真',significance:'判断是否投入',hypothesis:'H2',experiment:'复用日志'},
   references:[{number:1,versions:[book]}]};
 await reopen();
 assert.ok(all().some(x=>x.textContent==='参考文献（1 项作品）'));
 assert.ok(all().some(x=>x.textContent.includes('最强先例')&&x.textContent.includes('计数不能证明误报率')));
 let located;ctx.ConversationDesk={readAlong:(id,quote,exact,e)=>{located=[id,e.passage_id,e.start,e.end,e.parse_hash];},display(){}};
 find('定位原文 E1').onclick();
 assert.deepEqual(located,['D31','quote2',300,310,'parse1']);
 Object.assign(record.turns.at(-1).review,{state:'withdrawn',affected:['T2','T3']});
 record.turns.at(-1).reply.message='历史综述，仅供回查。';
 const calls=posts.length;await reopen();
 assert.ok(all().some(x=>x.tag==='summary'&&x.textContent.startsWith('回查历史稿')));
 assert.ok(all().some(x=>x.textContent==='暂停引用 T2、T3'));
 assert.equal(posts.length,calls);
 console.log('PASS 正式综述绑定 v2 → 原文定位 [300,310) → 撤下结论后折叠为历史稿');
 const shell=fs.readFileSync(path.join(__dirname,'../src/research_ledger/static/workbench.html'),'utf8');
 assert.doesNotMatch(shell,/id="(?:overview-view|chat-task|chat-activity|research-form|opportunities-view|research-context|audit-view|shushu-assistant)"/);
 assert.doesNotMatch(shell,/确认调研范围|课题预算|调研进度与结果|workspace-flow\.js|guidance\.js/);
 const claims=['P1','P2'].map(claim_id=>({claim_id,question:claim_id,reviews:[],comparison_refs:['comparison']}));
 const records=claims.map(c=>({claim_id:c.claim_id,comparison_id:'comparison',title:'D31',document:{id:'D31',version:'v1'},
   facets:{task:{verdict:'supported',reasoning:'证据核对',evidence_ids:['q']}},rationale:'只适用 '+c.claim_id,
   groups:[],issues:[],missing:['constraints'],same_experiment:'yes'}));
 const fixture={candidate:{id:'saved-candidate',version:2},comparisons:[{id:'comparison',document_id:'D31',content:{rationale:'仅核心'}}],
   evidence:[{id:'q',quote:'720 trials',start:0,end:10}],verification:{claims,job_id:'job',job_status:'awaiting_review',
     snapshot_version:1,current_version:2,blocks:[],comparisons:records,
     criteria:{P1:{checks:{task:'背景'}},P2:{checks:{task:'核心'}}}}};
 ctx.state.card=fixture;ctx.loadCard=async()=>{};
 ctx.api=async(url,opt)=>{assert.ok(url.endsWith('/saved-candidate/reviews'));posts.push(JSON.parse(opt.body));};
 const reviewHost=new E('div');
 ctx.renderClaimChecks(fixture,reviewHost,false);
 assert.ok(!walk(reviewHost).some(e=>e.textContent.startsWith('选择复核')));
 let approval;
 reviewHost.replaceChildren();ctx.renderClaimChecks(fixture,reviewHost,true,(prefix,confirm)=>{approval={prefix,confirm};});
 const count=posts.length;
 assert.ok(!walk(reviewHost).some(e=>['select','textarea','input'].includes(e.tag)));
 walk(reviewHost).find(e=>e.textContent==='选择复核 P1').onclick();
 assert.equal(posts.length,count);
 assert.match(approval.prefix,/确认复核 P1/);
 await approval.confirm('核对了三类抓放的原始分母');
 assert.deepEqual(posts.at(-1).verification.claims,['P1']);
 assert.equal(posts.at(-1).comparison.rationale,'只适用 P1');
 assert.equal(posts.at(-1).expected_candidate_version,2);
 console.log('PASS 独立复核无默认主张，单独提交 P1 不夹带 P2，绑定当前 v2');

})().catch(e=>{console.error(e);process.exitCode=1;});
