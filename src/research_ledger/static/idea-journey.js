"use strict";
const IdeaJourney=(()=>{
  const labels={observation:"现象与疑问",transfer:"跨领域启发",literature:"文献与问题探索"};
  let active="",scope="",record=null,timer=null,host=null,working=false,serial=0;
  const h=(tag,text,cls)=>el(tag,text,cls);
  const btn=(text,fn,cls="")=>{const b=action(text,fn);b.className=cls;return b;};
  const identity=()=>JSON.stringify([state.actorId,state.project,sessionRevision]);
  const key=()=>"idea-entry:"+state.actorId+":"+state.project+":"+active;
  const endpoint=()=>root()+"/idea-workspaces";
  const live=(s,k)=>s===identity()&&s===scope&&k===key();
  const busy=()=>record?.turns.some(t=>["running","queued"].includes(t.status));
  function notice(text){let n=host?.querySelector(".journey-notice");if(n){n.textContent=text;n.hidden=!text;}}
  function modal(title){const d=h("dialog",undefined,"idea-dialog journey-dialog"),head=h("header");head.append(h("h2",title),btn("关闭",()=>d.close()));d.append(head);document.body.append(d);d.addEventListener("close",()=>d.remove());d.showModal();return d;}
  function pending(){try{return JSON.parse(sessionStorage.getItem(key()+":pending")||"null");}catch{return null;}}
  async function submit(path,data){
    if(working||!requireProjectWrite())return null;
    const previous=pending();if(previous&&(previous.path!==path||JSON.stringify(previous.data)!==JSON.stringify(data))){notice("请先核实上次提交，避免重复执行。");return null;}
    const s=scope,k=key();working=true;sessionStorage.setItem(k+":pending",JSON.stringify({path,data}));
    try{const r=await api(path,{method:"POST",body:JSON.stringify(data)});sessionStorage.removeItem(k+":pending");if(!live(s,k))return null;
      record=r;sessionStorage.setItem(k,r.id);render();schedule();return r;
    }catch(e){if(e.status&&e.status<500)sessionStorage.removeItem(k+":pending");if(live(s,k)){renderPending();notice(e.message);}return null;
    }finally{working=false;}
  }
  function renderPending(){const n=host?.querySelector(".journey-pending");if(!n)return;n.replaceChildren();const p=pending();if(p)n.append(h("p","上次提交的结果尚未确认。"),btn("核实上次提交",()=>submit(p.path,p.data)));}
  function schedule(){clearTimeout(timer);if(active&&busy())timer=setTimeout(()=>load(record.id),2200);}
  async function load(id){const s=scope,k=key(),v=++serial;try{const r=await api(endpoint()+"/"+id);if(!live(s,k)||v!==serial)return;record=r;render();schedule();}catch(e){if(live(s,k))notice(e.message);}}
  function field(form,name,label,value="",tag="textarea"){
    const l=h("label",label),i=h(tag);i.name=name;i.value=value;i.maxLength=name==="question"?220:1500;
    if(tag==="textarea")i.rows=name==="question"?2:3;l.append(i);form.append(l);return i;
  }
  function render(){
    if(!host)return;host.replaceChildren();const head=h("header",undefined,"journey-head"),text=h("div");
    text.append(h("span","发现与探索 · "+(active==="observation"?"从自己的观察开始":"从其他领域获得启发"),"idea-eyebrow"),h("h2",labels[active]));
    const actions=h("div");actions.append(btn("新建",()=>{if(pending()){notice("请先核实上次提交。");return;}sessionStorage.removeItem(key());record=null;render();}),btn("继续已有记录",()=>history(null,active)));
    actions.append(btn("模型设置",()=>document.querySelector("#model-settings")?.click()));if(record)actions.append(btn("回放形成过程",()=>openReplay(record.id)));head.append(text,actions);host.append(head,h("p",undefined,"journey-notice"),h("div",undefined,"journey-pending"));
    renderPending();if(record)renderResult();else renderForm();
  }
  async function renderForm(){
    const s=scope,k=key(),form=h("form",undefined,"journey-form"),intro=h("section",undefined,"journey-intro");
    intro.append(h("h3",active==="observation"?"先说清楚：你遇到了什么？":"给一个问题，看看别的领域怎样处理类似难题"),h("p",active==="observation"?"观察可以来自实验、阅读或日常经历。AI 帮你区分看到的现象、个人解释和需要补充的条件。":"AI 将提供方法启发，并说明对应关系、成立条件和迁移困难。你选择值得继续的方向。"));host.append(intro,form);
    let draft={};try{draft=JSON.parse(sessionStorage.getItem(k+":draft")||"{}");}catch{}
    const fields={};fields.question=field(form,"question","你想追问的核心问题",draft.question||"");fields.question.required=true;fields.question.minLength=5;
    if(active==="observation"){
      fields.observation=field(form,"observation","你观察到或读到的情况",draft.observation||"");fields.observation.required=true;
      fields.expectation=field(form,"expectation","原本预期是什么？ · 选填",draft.expectation||"");
      fields.interpretation=field(form,"interpretation","你自己的解释或猜想 · 选填",draft.interpretation||"");
    }else{
      fields.target_domain=field(form,"target_domain","当前研究领域",draft.target_domain||"","input");fields.target_domain.required=true;fields.target_domain.maxLength=120;
      fields.source_domain=field(form,"source_domain","想借鉴哪个领域？ · 留空让 AI 提议",draft.source_domain||"","input");fields.source_domain.maxLength=120;
      fields.desired_change=field(form,"desired_change","希望获得怎样的启发？",draft.desired_change||"");fields.desired_change.required=true;
    }
    fields.constraints=field(form,"constraints","需要保留的研究条件 · 选填",draft.constraints||"");
    form.addEventListener("input",()=>sessionStorage.setItem(k+":draft",JSON.stringify(Object.fromEntries(Object.entries(fields).map(([n,e])=>[n,e.value])))));
    const materials=h("details",undefined,"journey-materials");materials.append(h("summary","选择已有论文作为依据 · 最多 6 篇"));const docs=h("div");docs.append(h("p","正在读取课题材料…"));materials.append(docs);form.append(materials);
    const budget=field(form,"budget","本轮预算上限（美元）","0.05","input");budget.type="number";budget.min="0.001";budget.max="0.3";budget.step="0.001";budget.required=true;
    let external=null;if(active==="transfer"){const l=h("label",undefined,"journey-check");external=h("input");external.type="checkbox";l.append(external,h("span","本轮允许公开文献检索（需要课题已授权）"));form.append(l);}
    const hint=h("p",active==="observation"?"使用已配置模型，最多 1 次调用；澄清后由你选择问题。":"最多 3 次模型调用、2 轮文献工具；没有原文依据的方法会标为待查证启发。","idea-small");form.append(hint);
    const start=h("button",active==="observation"?"请 AI 帮我澄清":"寻找跨领域启发","idea-primary");start.type="submit";start.disabled=isProjectReadOnly();form.append(start);
    let ready=false;try{const m=await api(root()+"/agent-explorations/materials");if(!live(s,k)||!form.isConnected)return;docs.replaceChildren();m.documents.forEach(d=>{const l=h("label",undefined,"journey-check"),c=h("input");c.type="checkbox";c.value=d.id;c.disabled=!d.available;l.append(c,h("span",d.title));docs.append(l);});if(!m.documents.length)docs.append(h("p","暂无论文，可以先澄清问题；后续通过文献查证。"));ready=true;}catch(e){hint.textContent=e.message;}
    form.onsubmit=async e=>{e.preventDefault();if(!ready||working)return;const ids=[...docs.querySelectorAll("input:checked")].map(c=>c.value);if(ids.length>6){hint.textContent="请最多选择 6 篇论文。";return;}
      start.disabled=true;const context=Object.fromEntries(Object.entries(fields).filter(([n])=>!["question","constraints"].includes(n)).map(([n,i])=>[n,i.value.trim()]));
      const amount=Number(budget.value),publicSearch=!!external?.checked;
      const result=await submit(endpoint(),{request_id:crypto.randomUUID(),question:fields.question.value.trim(),constraints:fields.constraints.value.trim(),document_ids:ids,entry_kind:active,entry_context:context});
      if(result){sessionStorage.setItem(k+":budget",String(amount));sessionStorage.setItem(k+":external",String(publicSearch));await analyze();}else start.disabled=false;
    };
  }
  async function analyze(){if(!record||busy())return;const n=record.nodes[0];return submit(endpoint()+"/"+record.id+"/chat",{request_id:crypto.randomUUID(),node_id:n.id,revision:n.revision,
    mode:active==="observation"?"observe":"transfer",message:active==="observation"?"请区分我报告的观察、个人解释和未知条件，提出值得继续追问的研究问题。":"请围绕我的问题提供跨领域方法启发，逐项说明对应关系、适用条件、差异与验证办法；有条件时核对文献。",
    max_usd:Number(sessionStorage.getItem(key()+":budget")||.05),allow_public_search:active==="transfer"&&sessionStorage.getItem(key()+":external")==="true"});}
  function renderResult(){
    const rootNode=record.nodes[0],turn=[...record.turns].reverse().find(t=>t.mode===(active==="observation"?"observe":"transfer"));
    const overview=h("section",undefined,"journey-intro");overview.append(h("h3",rootNode.question));const details=h("details");details.append(h("summary","查看我的原始输入"));Object.entries(record.entry_context||{}).filter(([,v])=>v).forEach(([k,v])=>details.append(h("p",({observation:"观察",expectation:"预期",interpretation:"个人猜想",source_domain:"借鉴领域",target_domain:"当前领域",desired_change:"希望获得的启发"}[k]||k)+"："+v)));overview.append(details);host.append(overview);
    if(busy()){const box=h("section",undefined,"journey-intro");box.append(h("h3","正在分析，请稍候"),h("p","结果会显示在这里，不会自动采用方向。"),btn("刷新状态",()=>load(record.id)),btn("停止本轮分析",()=>{const t=record.turns.find(t=>["queued","running"].includes(t.status));if(t)submit(endpoint()+"/"+record.id+"/stop/"+t.id,{});}));host.append(box);return;}
    if(!turn?.reply){const box=h("section",undefined,"journey-intro");box.append(h("h3",turn?"本轮没有产生可用结果":"已保存输入，下一步请 AI 分析"),h("p",turn?.events?.at(-1)?.message||"使用当前保存的输入与材料。"),btn(turn?"重新分析（调用模型）":"开始分析（调用模型）",analyze,"idea-primary"));host.append(box);return;}
    const reply=turn.reply;
    if(reply.observation_analysis){const grid=h("div",undefined,"journey-analysis");const a=reply.observation_analysis;[["你报告的观察",a.observation],["待验证的解释",a.interpretation],["仍需弄清楚",a.unknowns.join("\n")]].forEach(([title,value])=>{const card=h("section");card.append(h("h3",title),h("p",value));grid.append(card);});host.append(grid);}
    const summary=h("details",undefined,"journey-summary");summary.append(h("summary","查看 AI 分析与文献依据"),h("p",reply.message));turn.evidence.forEach(e=>{summary.append(h("h4",e.title),h("blockquote",e.quote),h("p",e.explanation));});host.append(summary,h("h3","选一个你愿意继续思考的问题"));
    const cards=h("div",undefined,"journey-options");reply.suggestions.forEach((s,i)=>{const card=h("article");card.append(h("span",s.transfer?s.transfer.source_domain:"研究问题","idea-tag"),h("h3",s.question),h("p",s.reason));
      if(s.transfer){const extra=h("details",undefined,"journey-transfer-details");extra.append(h("summary","查看适用条件、差异与验证办法"));card.append(h("p",turn.evidence.length?"本轮有引用依据，迁移仍待验证":"类比启发 · 尚无原文依据","journey-badge"));Object.entries(s.transfer).filter(([k])=>k!=="source_domain").forEach(([k,v])=>{const section=h("section");section.append(h("h4",({method:"借鉴的方法",correspondence:"两边怎样对应",conditions:"成立条件",differences:"关键差异",verification:"怎样验证迁移"}[k]||k)),h("p",v));(k==="method"||k==="correspondence"?card:extra).append(section);});card.append(extra);}
      const adopted=record.events.some(e=>e.adoption===turn.id+":"+i);card.append(btn(adopted?"已采用 · 进入点子探索":"选择这个问题，继续探索",async()=>{if(adopted){const event=record.events.find(e=>e.adoption===turn.id+":"+i);IdeaWorkspace.resume(record.id,event.node_id);return;}
        const id=crypto.randomUUID(),r=await submit(endpoint()+"/"+record.id+"/edit",{request_id:id,node_id:rootNode.id,revision:rootNode.revision,action:"adopt",turn_id:turn.id,suggestion_index:i});if(r)IdeaWorkspace.resume(r.id,r.receipts[id]?.node_id);},"idea-primary"));cards.append(card);});host.append(cards);
    const mine=h("details",undefined,"journey-summary");mine.append(h("summary","我有自己的问题"));const form=h("form"),q=field(form,"question","写下你真正想追问的内容");q.required=true;q.minLength=5;
    const go=h("button","用我的问题继续","idea-primary");go.type="submit";form.append(go);form.onsubmit=async e=>{e.preventDefault();const id=crypto.randomUUID(),r=await submit(endpoint()+"/"+record.id+"/edit",{request_id:id,node_id:rootNode.id,revision:rootNode.revision,action:"add",question:q.value.trim(),constraints:rootNode.constraints,reason:"从入口分析中提出自己的问题"});if(r)IdeaWorkspace.resume(r.id,r.receipts[id]?.node_id);};mine.append(form);host.append(mine);
  }
  async function history(candidate=null,kind=null){const d=modal(candidate?"这个候选的形成过程":"探索历史与回放"),list=h("div");d.append(list);const s=identity();try{const rows=await api(endpoint());if(s!==identity()||!d.isConnected)return;const visible=rows.filter(r=>(!kind||r.entry_kind===kind)&&(!candidate||r.candidate_ids?.includes(candidate)));
    if(!visible.length)list.append(h("p",candidate?"该候选暂无点子探索回放记录。原有调研与核查记录仍可在运行记录中查看。":"还没有这类探索记录。"));
    visible.forEach(r=>{const card=h("section",undefined,"journey-history-row");card.append(h("small",labels[r.entry_kind]||labels.literature),h("h3",r.question),btn("回放",()=>{d.close();openReplay(r.id);}),btn("继续探索",()=>{d.close();if(kind){record=null;sessionStorage.setItem(key(),r.id);load(r.id);}else IdeaWorkspace.resume(r.id,null);}));list.append(card);});}catch(e){list.append(h("p",e.message));}}
  async function openReplay(id){const d=modal("探索过程回放"),content=h("div");d.append(content);const s=identity();let playback=null;
    d.addEventListener("close",()=>clearInterval(playback));
    try{const r=await api(endpoint()+"/"+id+"/replay");if(s!==identity()||!d.isConnected)return;if(!r.frames.length){content.append(h("p","暂无可回放事件。"));return;}
      content.append(h("p",r.question));if(r.legacy_note)content.append(h("p",r.legacy_note,"journey-badge"));
      const controls=h("div",undefined,"journey-play-controls"),range=h("input"),stage=h("div",undefined,"journey-replay-stage"),count=h("span");range.type="range";range.min="0";range.max=String(r.frames.length-1);range.value="0";range.setAttribute("aria-label","回放进度");let index=0;
      const play=btn("播放",()=>{if(r.frames.length<2)return;if(playback){pause();return;}if(index===r.frames.length-1)index=0;play.textContent="暂停";draw();playback=setInterval(()=>{if(s!==identity()||!d.isConnected){pause();return;}index++;draw();if(index>=r.frames.length-1)pause();},1800);});
      function pause(){clearInterval(playback);playback=null;play.textContent="播放";}
      function seek(i){pause();index=Math.max(0,Math.min(r.frames.length-1,i));draw();}
      range.oninput=()=>seek(Number(range.value));controls.append(btn("上一步",()=>seek(index-1)),play,btn("下一步",()=>seek(index+1)),range,count);content.append(controls,stage);
      function draw(){range.value=String(index);count.textContent=(index+1)+" / "+r.frames.length;stage.replaceChildren();const f=r.frames[index],e=f.event,detail=h("article");detail.append(h("small",(e.speaker==="ai"?"AI":"用户")+" · "+new Date(e.at).toLocaleString("zh-CN")),h("h3",e.message),h("p",e.detail));if(e.user_input)detail.append(h("p","相关输入："+e.user_input));(e.evidence||[]).forEach(x=>{const source=h("details");source.append(h("summary",x.title),h("blockquote",x.quote));detail.append(source);});stage.append(detail);
        const tree=h("section",undefined,"journey-replay-tree");tree.append(h("h3","当时的问题树"));if(!f.tree_available)tree.append(h("p","该事件没有完整树快照，仅展示真实记录的文字。"));else{function branch(n){const li=h("li"),box=h("div",n.question);if(n.id===e.node_id)box.className="current";li.append(box);if(n.state==="parked")li.append(h("small","已搁置"));if(n.candidate_id)li.append(h("small","已保存候选"));const children=f.nodes.filter(x=>x.parent_id===n.id);if(children.length){const ul=h("ul");children.forEach(c=>ul.append(branch(c)));li.append(ul);}return li;}const ul=h("ul");f.nodes.filter(n=>!n.parent_id).forEach(n=>ul.append(branch(n)));tree.append(ul);}stage.append(tree);}
      draw();
    }catch(e){content.append(h("p",e.message));}
  }
  function onView(view){clearTimeout(timer);const next=["observation","transfer"].includes(view)?view:"";document.body.classList.toggle("journey-active",!!next);if(!next){active="";serial++;return;}
    active=next;scope=identity();host=document.querySelector("#"+active+"-host");record=null;render();const saved=sessionStorage.getItem(key());if(saved)load(saved);
  }
  document.querySelector("#idea-replay-history")?.addEventListener("click",()=>history());
  return {onView,openReplay,history};
})();
