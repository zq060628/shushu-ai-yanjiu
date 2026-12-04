"use strict";
const IdeaWorkspace = (() => {
  let scope="", active=false, record=null, nodeId=null, timer=null, generation=0, sending=false, zoom=1;
  let host, header, body, notice, pendingBox, draftCandidate=null;
  const h=(tag,text,cls)=>el(tag,text,cls);
  const button=(text,fn,cls="")=>{const b=action(text,fn);b.className=cls;return b;};
  const identity=()=>JSON.stringify([state.actorId,state.project,sessionRevision]);
  const endpoint=()=>root()+"/idea-workspaces";
  const key=()=>"idea-workspace:"+state.actorId+":"+state.project;
  const selected=()=>record?.nodes.find(n=>n.id===nodeId)||record?.nodes[0];
  const busy=()=>record?.turns.some(t=>["queued","running"].includes(t.status));
  const names={user:"我的想法",ai:"AI 建议",discussed:"讨论后形成",existing:"已有探索"};
  const states={queued:"等待回复",running:"正在处理",answered:"已回复",invalid:"输出未通过检查",failed:"本次未完成",unknown:"调用结果待确认",limited:"达到本次上限",interrupted:"后台中断",cancelled:"已停止"};
  const errors={idea_node_changed:"这个问题已更新，请刷新后针对新版继续。",idea_turn_busy:"上一条消息还在处理中。",model_not_configured:"请先在顶部模型设置中配置模型。",model_egress_disabled_for_project:"当前课题未允许发送材料给模型，请先检查课题权限。",idea_node_parked:"这个问题已搁置，请先恢复探索。",idea_candidate_not_ready:"请先整理候选并查看预览。",idea_question_too_short:"请用至少 5 个字描述问题。"};
  function say(text,error=false){if(notice){notice.textContent=text;notice.className="idea-notice"+(error?" error":"");}}
  function remember(){if(record)sessionStorage.setItem(key(),JSON.stringify({id:record.id,node:nodeId}));}
  function dialog(title){const d=h("dialog",undefined,"idea-dialog");const top=h("header");top.append(h("h2",title),button("关闭",()=>d.close(),"idea-quiet"));d.append(top);document.body.append(d);d.addEventListener("close",()=>d.remove());d.showModal();return d;}
  function field(parent,label,tag="input",value=""){const l=h("label",label),i=h(tag);i.value=value;l.append(i);parent.append(l);return i;}
  function alive(s){return s===identity()&&s===scope;}
  function selectNode(id){nodeId=id;remember();render();}
  function pending(){try{return JSON.parse(sessionStorage.getItem(key()+":pending")||"null");}catch{return null;}}
  function renderPending(){pendingBox.replaceChildren();if(pending())pendingBox.append(h("span","上次提交尚未确认。可用同一个请求编号核实，避免重复执行。"),button("核实上次提交",()=>submit(pending().path,pending().data)));}
  async function submit(path,data){
    if(sending||!requireProjectWrite())return null;
    const p=pending();if(p&&(p.path!==path||JSON.stringify(p.data)!==JSON.stringify(data))){say("请先核实上次提交，再进行新操作。",true);return null;}
    const s=scope,storage=key()+":pending";sending=true;sessionStorage.setItem(storage,JSON.stringify({path,data}));renderPending();
    try{
      const result=await api(path,{method:"POST",body:JSON.stringify(data)});
      sessionStorage.removeItem(storage);if(!alive(s))return null;
      record=result;nodeId=result.receipts?.[data.request_id]?.node_id||nodeId;
      if(!record.nodes.some(n=>n.id===nodeId))nodeId=record.nodes[0].id;
      remember();say("");render();schedule();return result;
    }catch(e){if(alive(s)){if(e.status&&e.status<500)sessionStorage.removeItem(storage);say(errors[e.code]||e.message,true);}return null;
    }finally{if(alive(s)){sending=false;renderPending();body?.querySelectorAll('[data-send]').forEach(b=>b.disabled=!!busy()||isProjectReadOnly());}}
  }
  function schedule(){clearTimeout(timer);if(active&&record&&busy())timer=setTimeout(()=>load(record.id),2200);}
  async function load(id){const s=scope,rev=++generation;try{const r=await api(endpoint()+"/"+id);if(!alive(s)||rev!==generation)return;record=r;if(!r.nodes.some(n=>n.id===nodeId))nodeId=r.nodes[0].id;remember();render();schedule();}catch(e){if(alive(s))say(e.message,true);}}
  function build(){
    host=document.querySelector("#idea-host");host.replaceChildren();
    header=h("header",undefined,"idea-header");notice=h("p",undefined,"idea-notice");notice.setAttribute("role","status");
    pendingBox=h("div",undefined,"idea-pending");body=h("div",undefined,"idea-body");host.append(header,notice,pendingBox,body);render();renderPending();
  }
  async function start(candidate){
    const s=scope,d=dialog("从你的研究兴趣开始"),form=h("form",undefined,"idea-start-form");d.append(form);
    const question=field(form,"你想研究什么？","textarea",candidate?.content.title||"");question.rows=3;question.required=true;question.minLength=5;question.maxLength=220;
    question.placeholder="可以写一个现象、疑问或初步猜想，不必已经有题目。";
    const constraints=field(form,"需要保留的条件 · 选填","textarea",candidate?.content.facets?.constraints||"");constraints.rows=2;constraints.maxLength=1500;
    const group=h("fieldset",undefined,"idea-documents");group.append(h("legend","选择作为依据的论文 · 最多 6 篇"),h("p","正在读取课题材料…"));form.append(group);
    const hint=h("p","开始后使用已配置模型讨论；本条回复预算上限 $0.05。没有选材料时仅帮助梳理兴趣，不作有依据的文献结论。","idea-small");form.append(hint);
    const go=h("button","开始探索","idea-primary");go.type="submit";form.append(go);
    let ready=false;
    try{const m=await api(root()+"/agent-explorations/materials"+(candidate?"?candidate_id="+candidate.id:""));if(!alive(s)||!d.isConnected)return;group.replaceChildren(h("legend","选择作为依据的论文 · 最多 6 篇"));m.documents.forEach(doc=>{const l=h("label"),c=h("input");c.type="checkbox";c.value=doc.id;c.disabled=!doc.available;c.checked=!!doc.related&&doc.available;l.append(c,h("span",doc.title));group.append(l);});if(!m.documents.length)group.append(h("p","暂无论文，可以先讨论兴趣；查证和保存前需要补充文献。"));ready=true;}catch(e){hint.textContent=e.message;}
    form.onsubmit=async e=>{e.preventDefault();if(!ready||sending)return;const ids=[...group.querySelectorAll("input:checked")].map(c=>c.value);if(ids.length>6){hint.textContent="请最多选择 6 篇论文。";return;}
      go.disabled=true;const result=await submit(endpoint(),{request_id:crypto.randomUUID(),question:question.value.trim(),constraints:constraints.value.trim(),document_ids:ids});
      if(result){d.close();nodeId=result.nodes[0].id;await chat("请结合我的兴趣与所选材料，帮助我梳理值得追问的问题，给出少量建议，并说明它们的区别。","discuss");}else go.disabled=false;
    };
  }
  async function history(){
    const d=dialog("继续已有探索"),list=h("div",undefined,"idea-history");d.append(list);const s=scope;
    try{const rows=await api(endpoint());if(!alive(s)||!d.isConnected)return;
      rows.forEach(r=>list.append(button(r.question,()=>{d.close();nodeId=null;load(r.id);},"idea-history-item")));
      if(!rows.length)list.append(h("p","还没有新的对话探索记录。"));
      const more=h("details");more.append(h("summary","导入旧探索 · 原记录保留"));list.append(more);
      const old=await api(root()+"/gap-explorations");if(!alive(s)||!d.isConnected)return;
      old.forEach(r=>more.append(button(r.request.question,async()=>{const result=await submit(endpoint(),{request_id:crypto.randomUUID(),question:r.request.question,document_ids:[],import_run_id:r.request_id});if(result){nodeId=result.nodes[0].id;render();d.close();}},"idea-history-item")));
      more.append(button("查看旧版探索与运行记录",()=>{d.close();changeView("audit");}));
    }catch(e){list.append(h("p",e.message));}
  }
  function render(){
    if(!header)return;header.replaceChildren();const title=h("div");title.append(h("span","发现与探索","idea-eyebrow"),h("h2","边讨论，边形成你的研究问题"));
    const actions=h("div",undefined,"idea-header-actions");actions.append(button("新探索",()=>start()),button("继续 / 历史",history));if(record)actions.append(button("问题演变",evolution));actions.append(button("模型设置",()=>document.querySelector("#model-settings")?.click()));header.append(title,actions);
    body.replaceChildren();if(!record){const empty=h("section",undefined,"idea-welcome");empty.append(h("h3","从你的疑问开始，不必先想好题目"),h("p","AI 提供方向与依据，你可以选择、质疑，也可以提出自己的解释。采用后，想法会出现在问题树上。"),button("选择论文，开始探索",()=>start(),"idea-primary"),button("继续已有探索",history));body.append(empty);return;}
    const treePanel=h("section",undefined,"idea-tree-panel"),treeHead=h("header");treeHead.append(h("h3","研究问题树"),h("span","蓝色：AI 建议　绿色：我的想法 / 讨论形成","idea-small"));treePanel.append(treeHead);
    const viewport=h("div",undefined,"idea-tree-viewport"),tree=h("div",undefined,"idea-tree");tree.style.zoom=zoom;
    function branch(n){const wrap=h("div",undefined,"idea-tree-branch"),card=button("",()=>selectNode(n.id),"idea-node "+(n.origin==="user"||n.origin==="discussed"?"personal ":"")+(selected()?.id===n.id?"selected ":"")+(n.state==="parked"?"parked":""));card.setAttribute("aria-pressed",String(selected()?.id===n.id));card.append(h("span",names[n.origin]||"研究问题","idea-tag"),h("strong",n.question));if(n.state==="parked")card.append(h("small","暂时搁置"));if(n.candidate_id)card.append(h("small","已保存候选"));wrap.append(card);const children=record.nodes.filter(c=>c.parent_id===n.id);if(children.length){const row=h("div",undefined,"idea-tree-children");children.forEach(c=>row.append(branch(c)));wrap.append(row);}return wrap;}
    record.nodes.filter(n=>!n.parent_id).forEach(n=>tree.append(branch(n)));viewport.append(tree);treePanel.append(viewport);
    const foot=h("footer");foot.append(button("＋ 添加我的问题",()=>manual("add")));const controls=h("div");controls.append(button("−",()=>{zoom=Math.max(.45,zoom-.1);render();}),button(Math.round(zoom*100)+"%",()=>{zoom=1;render();}),button("＋",()=>{zoom=Math.min(1.4,zoom+.1);render();}),button("定位当前",()=>body.querySelector(".idea-node.selected")?.scrollIntoView({block:"nearest",inline:"center"})));foot.append(controls);treePanel.append(foot);
    const panel=h("section",undefined,"idea-chat-panel");body.append(treePanel,panel);renderChat(panel);
  }
  function renderChat(panel){
    const n=selected(),head=h("header"),top=h("div");top.append(h("h3","与 AI 讨论"),h("small","围绕当前问题 · 第 "+n.revision+" 版"));head.append(top,button(n.candidate_id?"打开已保存候选":"整理为候选",()=>n.candidate_id?openCandidate(n.candidate_id):chat("请将当前问题整理为研究候选预览，保留我确认的条件，并说明假设、依据、验证思路和未决问题。","prepare")));panel.append(head);
    const context=h("div",undefined,"idea-current");context.append(h("strong",n.question));if(n.constraints)context.append(h("p","当前条件："+n.constraints));
    const opts=h("div",undefined,"idea-node-tools");opts.append(button("查看依据",evidence),button("修改问题",()=>manual("revise")),button(n.state==="parked"?"恢复探索":"暂时搁置",()=>edit({action:n.state==="parked"?"restore":"park"})));context.append(opts);panel.append(context);
    const thread=h("div",undefined,"idea-thread");thread.setAttribute("aria-label","当前问题的讨论记录");panel.append(thread);
    const history=record.turns.filter(t=>t.node_id===n.id);
    if(!history.length){const intro=h("div",undefined,"idea-chat-empty");intro.append(h("h4","你想从哪里继续？"),h("p",n.reason||"可以听听 AI 的建议，也可以直接写下自己的判断。"));thread.append(intro);}
    history.forEach(t=>{
      const user=h("article",undefined,"idea-message user");user.append(h("small","你 · "+new Date(t.at).toLocaleTimeString("zh-CN",{hour:"2-digit",minute:"2-digit"})+(t.revision!==n.revision?" · 旧版问题":"")),h("p",t.message));thread.append(user);
      const ai=h("article",undefined,"idea-message ai");ai.append(h("small","AI"));
      if(t.reply){ai.append(h("p",t.reply.message));
        (t.reply.suggestions||[]).forEach((s,i)=>{const card=h("div",undefined,"idea-suggestion");card.append(h("small",s.kind==="branch"?"建议的新方向":"建议修改当前问题"),h("strong",s.question),h("p",s.reason));if(s.constraints)card.append(h("small","保留条件："+s.constraints));
          const adopted=record.events.some(e=>e.adoption===t.id+":"+i),stale=t.revision!==n.revision;
          const use=button(adopted?"✓ 已采用":stale?"来自旧版问题":"采用这个建议",()=>edit({action:"adopt",turn_id:t.id,suggestion_index:i}),"idea-adopt");use.disabled=adopted||stale||isProjectReadOnly();card.append(use);ai.append(card);});
        if(t.evidence.length)ai.append(button("查看这条回复的 "+t.evidence.length+" 条依据",()=>evidence(t)));
        if(t.reply.candidate)ai.append(candidatePreview(t,n));
      }else{ai.append(h("p",states[t.status]||t.status));if(t.events.length)ai.append(h("small",t.events.at(-1).message));if(!["queued","running"].includes(t.status))ai.append(h("p","原问题和历史仍保留。你可以修改消息后重新发送；不会自动重试。","idea-small"));}
      if(t.events.some(e=>e.kind==="tool_started")){const steps=h("details");steps.append(h("summary","查看本次查证过程"));t.events.forEach(e=>steps.append(h("p",e.message)));ai.append(steps);}thread.append(ai);
    });
    const chips=h("div",undefined,"idea-chips");chips.append(button("给我几个方向",()=>chat("请围绕当前问题提出少量值得研究的方向，说明区别和依据，不修改现有问题。")),button("帮我理解",()=>chat("请用易懂的话解释当前问题及其研究意义，区分已知事实和猜想。")),button("查文献依据",()=>chat("请针对当前问题与限制查找支持、反对和适用条件的文献依据。","investigate")));panel.append(chips);
    const form=h("form",undefined,"idea-composer"),input=h("textarea");input.rows=3;input.maxLength=3000;input.placeholder="说说你的想法，也可以直接提问…";input.setAttribute("aria-label","你的想法或问题");
    const draftKey=key()+":"+record.id+":"+n.id+":draft";input.value=sessionStorage.getItem(draftKey)||"";input.oninput=()=>sessionStorage.setItem(draftKey,input.value);
    const bar=h("div",undefined,"idea-compose-bar"),mode=h("select");mode.setAttribute("aria-label","本条消息的处理方式");mode.append(new Option("讨论与建议","discuss"),new Option("查证我的判断","investigate"));mode.value=sessionStorage.getItem(draftKey+":mode")||"discuss";mode.onchange=()=>sessionStorage.setItem(draftKey+":mode",mode.value);
    const send=h("button","发送","idea-primary");send.type="submit";send.dataset.send="true";send.disabled=!!busy()||n.state==="parked"||isProjectReadOnly();bar.append(mode,send);form.append(input,bar);
    const settings=h("details",undefined,"idea-chat-settings");settings.append(h("summary","本条预算与检索设置"));const amount=field(settings,"预算上限（美元）","input",sessionStorage.getItem(key()+":budget")||"0.05");amount.type="number";amount.min="0.001";amount.max="0.3";amount.step="0.001";amount.onchange=()=>sessionStorage.setItem(key()+":budget",amount.value);
    const external=field(settings,"查证时允许公开论文检索","input");external.type="checkbox";external.checked=sessionStorage.getItem(key()+":external")==="true";external.onchange=()=>sessionStorage.setItem(key()+":external",String(external.checked));settings.append(h("small","使用课题已配置模型。每条讨论最多 1 次模型调用，查证最多 3 次；累计计入／预留 $"+record.cost.toFixed(6)));form.append(settings);panel.append(form);
    form.onsubmit=async e=>{e.preventDefault();const value=input.value.trim();if(!value)return;const result=await chat(value,mode.value);if(result){sessionStorage.removeItem(draftKey);if(selected()?.id===n.id){const box=body.querySelector(".idea-composer textarea");if(box)box.value="";}}};
    panel.append(h("p","讨论不会自动改写问题；采用后才更新。","idea-small idea-chat-note"));
    const running=record.turns.find(t=>["queued","running"].includes(t.status));if(running)panel.append(button("停止本次回复",()=>submit(endpoint()+"/"+record.id+"/stop/"+running.id,{}),"idea-stop"));
    requestAnimationFrame(()=>{thread.scrollTop=thread.scrollHeight;});
  }
  async function chat(message,mode="discuss"){
    if(!record||busy()||sending){say("请等待当前回复完成，或先停止本次回复。",true);return null;}
    const n=selected();return submit(endpoint()+"/"+record.id+"/chat",{request_id:crypto.randomUUID(),node_id:n.id,revision:n.revision,message,mode,max_usd:Number(sessionStorage.getItem(key()+":budget")||.05),allow_public_search:mode==="investigate"&&sessionStorage.getItem(key()+":external")==="true"});
  }
  async function edit(data){const n=selected();return submit(endpoint()+"/"+record.id+"/edit",{request_id:crypto.randomUUID(),node_id:n.id,revision:n.revision,...data});}
  function manual(mode){const n=selected(),d=dialog(mode==="add"?"添加我的问题":"修改当前问题"),form=h("form");d.append(form);const q=field(form,"研究问题","textarea",mode==="revise"?n.question:"");q.required=true;q.minLength=5;q.maxLength=220;const c=field(form,"保留的条件","textarea",n.constraints);const reason=field(form,"为什么这样想？ · 选填","textarea");const go=h("button",mode==="add"?"加入问题树":"保存修改","idea-primary");go.type="submit";form.append(go);form.onsubmit=async e=>{e.preventDefault();go.disabled=true;const result=await edit({action:mode,question:q.value.trim(),constraints:c.value.trim(),reason:reason.value.trim()});if(result)d.close();else go.disabled=false;};}
  function evidence(turn){const d=dialog("文献依据"),items=turn?.evidence||record.turns.filter(t=>t.node_id===selected().id).flatMap(t=>t.evidence);
    if(!items.length)d.append(h("p","当前问题尚未形成引用依据。可以在对话中请求查证；已选材料不等于支持该问题。"));
    items.forEach(e=>{const box=h("article",undefined,"idea-evidence");box.append(h("h3",e.title),h("blockquote",e.quote),h("p",e.explanation));d.append(box);});const sources=h("details");sources.append(h("summary","探索起点选择的材料（不代表结论已证实）"));record.sources.forEach(s=>sources.append(h("p",s.title)));d.append(sources);
  }
  function evolution(){if(typeof IdeaJourney!=="undefined")return IdeaJourney.openReplay(record.id);const d=dialog("研究问题如何形成"),list=h("ol",undefined,"idea-evolution");record.events.forEach(e=>{const item=h("li");item.append(h("small",new Date(e.at).toLocaleString("zh-CN")),h("h3",e.message));if(e.question)item.append(h("p",e.question));if(e.user_input)item.append(h("p","你的判断："+e.user_input));if(e.reason)item.append(h("p","调整依据："+e.reason));list.append(item);});d.append(list);record.nodes.filter(n=>n.versions.length).forEach(n=>{const details=h("details");details.append(h("summary",n.question+" · 历史版本"));n.versions.forEach(v=>details.append(h("p","第 "+v.revision+" 版："+v.question)));d.append(details);});}
  function candidatePreview(t,n){const c=t.reply.candidate,box=h("details",undefined,"idea-candidate");box.open=true;box.append(h("summary","研究候选预览"),h("h4",c.question),h("p",c.significance));c.hypotheses.forEach((hyp,i)=>{const item=h("section");item.append(h("strong","H"+(i+1)+"："+hyp.explanation),h("p","预测："+hyp.prediction),h("p","削弱它的结果："+hyp.falsification));box.append(item);});const experiment=h("details");experiment.append(h("summary","验证思路与未决问题"));Object.entries(c.experiment).forEach(([k,v])=>experiment.append(h("p",({intervention:"干预",control:"对照",measurement:"测量",interpretation:"判断",confound:"混杂"}[k]||k)+"："+v)));c.unknowns.forEach(x=>experiment.append(h("p",x)));box.append(experiment);
    const choice=h("select");choice.setAttribute("aria-label","保存候选的核心假设");c.hypotheses.forEach((_,i)=>choice.append(new Option("以 H"+(i+1)+" 为核心假设",i)));const save=button("确认保存到候选方向",async()=>{const result=await edit({action:"save",turn_id:t.id,hypothesis_index:Number(choice.value)});if(result){say("候选已保存，可以打开查看并使用原有核查功能。");await refresh({background:true});}},"idea-primary");save.disabled=t.revision!==n.revision||isProjectReadOnly();box.append(choice,save);return box;
  }
  async function openCandidate(id){const s=scope;await refresh();if(!alive(s))return;document.querySelector("#candidate-scope").value="all";document.querySelector("#candidate-query").value="";document.querySelector("#candidate-lifecycle").value="all";document.querySelector("#candidate-gap").value="all";renderList();changeView("opportunities");document.body.classList.add("exploration-candidate-active");await loadCard(id);}
  function onView(view){active=view==="idea";document.body.classList.toggle("idea-active",active);clearTimeout(timer);if(!active)return;
    if(identity()!==scope){scope=identity();record=null;nodeId=null;sending=false;generation++;build();let saved;try{saved=JSON.parse(sessionStorage.getItem(key())||"null");}catch{}if(saved){nodeId=saved.node;load(saved.id);}else if(draftCandidate){const c=draftCandidate;draftCandidate=null;start(c);}}
    else{render();if(record)load(record.id);}
  }
  function open(candidate){draftCandidate=candidate;changeView("idea");if(draftCandidate){const c=draftCandidate;draftCandidate=null;start(c);}}
  function resume(id,node){sessionStorage.setItem(key(),JSON.stringify({id,node}));nodeId=node;record=null;changeView("idea");load(id);}
  return {onView,open,resume};
})();
