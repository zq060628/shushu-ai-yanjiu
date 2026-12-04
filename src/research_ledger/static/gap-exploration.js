"use strict";
const Exploration = (() => {
  let scope="", mode="gap", visible=false, runs=[], runId=null, clueKey=null, branchId=null;
  let material=null, timer, loading=0, materialLoading=0, materialPending=false, sending=false, stamp="", tab="actions", versions={};
  let host, status, picker, form, fields, origin, question, constraints, note, docs, amount, rounds, publicSearch, fullText, mission, tree, center, aside;
  let page="exploration-start", heroTitle, heroIntro, welcome, layout, evidence, auditMode="investigation", legacyVisible=false, allHistory=false;
  const pages=["exploration-start","exploration-clues","exploration"];
  const pageCopy={"exploration-start":["你对什么问题感兴趣？","写下问题，选择作为依据的论文。"],"exploration-clues":["哪个尚未回答的问题值得研究？","先选一个问题，再决定是否深入。材料不足的，可以在这里补查。"],exploration:["你想从哪个角度研究它？","选择一个研究角度，下一步比较可能的解释。"]};
  const t=(tag,text,cls)=>el(tag,text,cls);
  const b=(label,fn,cls)=>{const n=action(label,fn);if(cls)n.classList.add(cls);return n;};
  const identity=()=>JSON.stringify([state.actorId,state.project,sessionRevision]);
  const current=s=>s===scope&&s===identity()&&mode==="gap";
  const endpoint=()=>root()+"/gap-explorations";
  const pendingKey=()=>"shushu-gap-pending:"+state.actorId+":"+state.project;
  let generationTarget=null;
  function followGeneration(p,r){
    if(p.kind!=="action"||!(p.payload.action==="generate"||p.payload.action==="retry"&&r?.data.phase==="generate"))return;
    generationTarget={runId:p.runId,clueKey:p.payload.clue_key||r.data.focus_clue};
  }
  function advanceGeneration(){
    const target=generationTarget,r=selected();
    if(!target||r?.request_id!==target.runId||busy(r))return;
    generationTarget=null;
    const branch=r.data.branches.find(x=>x.clue_key===target.clueKey);
    if(!branch||r.status==="invalid"||page!=="exploration-clues"||state.view!==page||clueKey!==target.clueKey)return;
    branchId=branch.id;flow=GapFlow.transition(flow,{type:"SELECT_DIRECTION"});remember();changeView("exploration");
    say("研究方向已生成。请选择一个方向查看；也可以返回空白线索。");
  }
  function viewDirections(c){
    clueKey=c.key;branchId=selected()?.data.branches.find(x=>x.clue_key===c.key)?.id||null;flow=GapFlow.transition(flow,{type:"SELECT_DIRECTION"});remember();changeView("exploration");
  }
  const selectionKey=()=>"shushu-gap-selection:"+state.actorId+":"+state.project;
  const uiKey=()=>selectionKey()+":ui";
  const draftKey=()=>selectionKey()+":draft";
  let flow=GapFlow.initial(),steps,sourceRunId=null,draftRestored=false;
  function remember(){try{if(runId)sessionStorage.setItem(selectionKey(),runId);else sessionStorage.removeItem(selectionKey());sessionStorage.setItem(uiKey(),JSON.stringify({runId,branchId,clueKey,versions,flow,generationTarget}));}catch{}}
  function transition(event){flow=GapFlow.transition(flow,event);remember();render();}
  function selectRun(id,destination){if(runId!==id){flow=GapFlow.initial();versions={};}runId=id;branchId=null;clueKey=null;generationTarget=null;remember();changeView(destination);}
  function saveDraft(){
    if(!question||!docs||!material)return;
    try{sessionStorage.setItem(draftKey(),JSON.stringify({candidate:origin.value,question:question.value,constraints:constraints.value,note:note.value,documents:[...docs.querySelectorAll("input:checked")].map(n=>n.value),amount:amount.value,rounds:rounds.value,publicSearch:publicSearch.checked,fullText:fullText.checked,sourceRunId}));}catch{}
  }
  function restoreDraft(){
    if(draftRestored)return;draftRestored=true;
    try{const d=JSON.parse(sessionStorage.getItem(draftKey())||"null");if(!d)return;
      question.value=d.question||"";constraints.value=d.constraints||"";note.value=d.note||"";origin.value=d.candidate||"";
      const ids=new Set(d.documents||[]);docs.querySelectorAll("input").forEach(n=>n.checked=!n.disabled&&ids.has(n.value));
      amount.value=d.amount||"0.2";rounds.value=d.rounds||"2";publicSearch.checked=!publicSearch.disabled&&!!d.publicSearch;fullText.checked=!fullText.disabled&&!!d.fullText;sourceRunId=d.sourceRunId||null;
    }catch{}
  }
  function history(){auditMode="exploration";changeView("audit");}
  const selected=()=>runs.find(r=>r.request_id===runId);
  const busy=r=>r&&["queued","running","waiting_check"].includes(r.status);
  const editable=r=>r&&["waiting_selection","completed","limited","invalid"].includes(r.status)&&!sending&&!isProjectReadOnly();
  const stateNames={queued:"等待开始",running:"正在分析",waiting_check:"原流程正在校核",waiting_selection:"等待你选择",completed:"本轮结束",limited:"达到本次上限",cancelled:"已停止",interrupted:"后台中断",unknown:"调用结果待确认",invalid:"输出未通过校验",failed:"本阶段未完成"};
  const clueNames={material_missing:"待补查材料",ready:"可推导候选",dismissed:"线索不成立"};
  const branchNames={proposed:"待选择",checking:"校核中",retained:"保留候选",uncertain:"证据仍不足",revised:"已修订",rejected:"建议停止",discarded:"已停止分支",merged:"已归并"};
  const routes={mechanism:"解释原因",boundary:"寻找适用边界",disagreement:"比较不同解释"};
  const basisNames={explicit_limitation:"作者明确局限",conflicting_results:"可比较的分歧",bounded_inference:"限定材料下的推测"};
  const say=msg=>{if(status)status.textContent=msg;};
  const money=n=>"$"+Number(n||0).toFixed(6);
  function explain(e){return ({model_not_configured:"请先在顶部模型设置中录入模型配置。",gap_materials_still_missing:"关键材料仍不足，请先补查条件。",gap_version_changed:"记录已有更新，请刷新后重新选择。",gap_budget_insufficient:"剩余预算不足，已有结果仍已保存。",gap_version_already_checked:"这个版本已经送交校核，不会重复提交。",gap_run_busy_or_stopped:"本轮正在运行或已停止，请刷新状态。",gap_tool_limit:"已用完本次补查轮数。",gap_clue_already_generated:"这条线索已生成过分支，请在左侧查看。",external_queries_disabled_for_project:"课题未允许联网检索，请关闭公开补查选项。",gap_checked_hypothesis_changed:"已校核版本的核心假设不能在这里更换。"})[e.code]||e.message;}
  function field(label,input,parent){const wrap=t("label",label);wrap.append(input);parent.append(wrap);return input;}
  function section(title,text,parent){const x=t("section",undefined,"gap-block");x.append(t("h4",title),t("p",text));parent.append(x);return x;}
  function badge(text,kind=""){return t("span",text,"gap-badge "+kind);}
  function pending(){try{return JSON.parse(localStorage.getItem(pendingKey())||"null");}catch{return null;}}
  function build(){
    host=document.querySelector("#exploration-host");host.replaceChildren();
    const hero=t("header",undefined,"ex-hero ex-agent-hero");
    heroTitle=t("h2");heroIntro=t("p","","ex-intro");hero.append(t("span","发现与探索","ex-eyebrow"),heroTitle,heroIntro);host.append(hero);
    steps=t("nav",undefined,"gap-stepper");steps.setAttribute("aria-label","探索步骤");host.append(steps);
    const toolbar=t("div",undefined,"ex-toolbar");picker=t("span","","gap-current-label");
    toolbar.append(picker,b("切换探索 / 查看历史",history),b("刷新状态",()=>load(true)));host.append(toolbar);
    status=t("p","","ex-status");status.setAttribute("role","status");host.append(status);
    welcome=t("div",undefined,"gap-start-cards");host.append(welcome);
    form=t("details",undefined,"ex-panel ex-form");form.open=true;const summary=t("summary");
    summary.append(t("span","开始一次新探索"),t("small","研究兴趣 · 论文材料"));form.append(summary);host.append(form);
    mission=t("section",undefined,"ex-panel ex-mission");host.append(mission);
    layout=t("div",undefined,"ex-layout gap-layout");tree=t("nav",undefined,"ex-panel ex-tree");tree.setAttribute("aria-label","本次探索内容");
    center=t("section",undefined,"ex-content");layout.append(tree,center);host.append(layout);
    evidence=t("details",undefined,"ex-panel gap-evidence-drawer");evidence.append(t("summary","查看文献依据与本次行动"));
    aside=t("aside",undefined,"ex-evidence");evidence.append(aside);host.append(evidence);
    renderForm();render();
  }
  function renderForm(){
    if(!form)return;while(form.children.length>1)form.lastChild.remove();
    if(!material){form.append(t("p","正在读取课题文献…","ex-note"));return;}
    fields=t("fieldset");fields.disabled=sending||isProjectReadOnly();
    origin=t("select");origin.setAttribute("aria-label","发现起点");origin.append(new Option("从新的研究问题开始",""));
    state.candidates.forEach(c=>origin.append(new Option(c.content.title,c.id)));origin.value=material.candidate?.id||"";
    origin.onchange=()=>choose(origin.value).catch(e=>say(explain(e)));field("以哪个问题为起点？",origin,fields);
    const grid=t("div",undefined,"ex-form-grid"),left=t("div",undefined,"gap-input-panel"),right=t("div",undefined,"ex-source-picker");grid.append(left,right);fields.append(grid);
    left.append(t("h3","研究兴趣"));
    question=field("研究问题或感兴趣的现象",t("textarea"),left);question.rows=3;question.maxLength=1800;question.value=material.candidate?.content.title||"";
    question.placeholder="例如：OFDM 信道估计中，导频开销与估计误差的关系在什么条件下会改变？";
    const more=t("details",undefined,"gap-extra-conditions");more.append(t("summary","补充条件与已有观察 · 选填"));left.append(more);
    constraints=field("研究条件与资源",t("textarea"),more);constraints.rows=2;constraints.maxLength=1000;
    constraints.value=(material.candidate?.content.facets?.constraints||"").slice(0,1000);
    note=field("已有观察或重点疑问",t("textarea"),more);note.rows=2;note.maxLength=2500;
    right.append(t("h3","论文材料"),t("p","选择 1–6 份课题文献，作为本次探索的依据。","ex-note"));
    docs=t("div",undefined,"ex-materials");
    material.documents.forEach((d,i)=>{const label=t("label"),input=t("input");input.type="checkbox";input.value=d.id;input.disabled=!d.available;input.checked=d.available&&d.related&&i<3;
      const title=t("span",d.title);title.append(t("small",(d.text_kind==="abstract"?"摘要":"文本节选")+" · "+Number(d.total_characters||0).toLocaleString("zh-CN")+" 字符","ex-note"));label.append(input,title);docs.append(label);});right.append(docs);
    if(!material.documents.length)right.append(b("添加论文材料",()=>changeView("literature")));
    const options=t("details",undefined,"ex-agent-options");options.append(t("summary","高级设置 · 补查范围"));
    const permissions=t("div",undefined,"ex-agent-permissions");
    publicSearch=t("input");fullText=t("input");[publicSearch,fullText].forEach(n=>{n.type="checkbox";n.checked=!!material.allow_external_queries;n.disabled=!material.allow_external_queries;});
    field("检索公开论文",publicSearch,permissions);field("获取公开正文",fullText,permissions);
    rounds=t("select");rounds.append(new Option("最多 2 轮","2"),new Option("最多 1 轮","1"));field("条件补查",rounds,permissions);
    options.append(permissions,t("p","诊断、分支生成和原流程校核共用预算，最多 16 次模型调用；每个分支最多修订并复查一次。","ex-note"));fields.append(options);
    const footer=t("div",undefined,"ex-form-footer");amount=field("整轮预算上限 · 美元",t("input"),footer);amount.type="number";amount.min="0.001";amount.max="1";amount.step="0.001";amount.value="0.2";
    footer.append(t("p","材料会发送给已配置模型。开始后前往“空白线索”查看结果。","ex-note"),b("分析这些材料",start,"ex-primary"));fields.append(footer);form.append(fields);
    restoreDraft();fields.addEventListener("input",saveDraft);fields.addEventListener("change",saveDraft);
    if(sourceRunId)form.append(t("p","正在修改已有探索的输入。提交后会创建新一轮；旧线索、方向和已保存候选保留在原记录中。","gap-next-hint"));
  }
  async function choose(id){const s=scope,rev=++materialLoading;materialPending=true;material=null;renderForm();
    try{const data=await api(root()+"/agent-explorations/materials"+(id?"?candidate_id="+encodeURIComponent(id):""));if(current(s)&&rev===materialLoading){material=data;renderForm();}}
    catch(e){if(current(s)&&rev===materialLoading){while(form.children.length>1)form.lastChild.remove();form.append(t("p","材料读取失败，请重试。","ex-note"),b("重新读取材料",()=>choose(id)));}throw e;}
    finally{if(current(s)&&rev===materialLoading)materialPending=false;}
  }
  async function load(force=false){
    const s=scope,rev=++loading;const data=await api(endpoint());if(!current(s)||rev!==loading)return;
    runs=data;if(!runs.some(r=>r.request_id===runId)){runId=runs.find(busy)?.request_id||null;clueKey=null;branchId=null;remember();}
    const p=pending();if(p&&runs.some(r=>p.kind==="start"?r.request_id===p.payload.request_id:r.request_id===p.runId&&r.data.receipts[p.payload.request_id]))localStorage.removeItem(pendingKey());
    const next=JSON.stringify([runs,runId,branchId,clueKey]);if(force||stamp!==next){stamp=next;render();renderHistory();}

    clearTimeout(timer);if(visible&&runs.some(busy))timer=setTimeout(()=>load().catch(e=>{if(current(s))say(explain(e));}),2500);
    advanceGeneration();
  }
  async function send(p){
    if(sending||!requireProjectWrite())return;
    const s=scope,key=pendingKey(),from=state.view,previousRun=runId;sending=true;if(fields)fields.disabled=true;localStorage.setItem(key,JSON.stringify(p));render();say("正在提交…");
    try{const data=await api(p.kind==="start"?endpoint():endpoint()+"/"+p.runId+"/actions",{method:"POST",body:JSON.stringify(p.payload)});
      if(!current(s))return;localStorage.removeItem(key);
      const stillHere=state.view===from&&runId===previousRun;
      if(stillHere){runId=data.request_id;if(p.kind==="start"){branchId=null;clueKey=null;flow=GapFlow.initial();}followGeneration(p,selected());}remember();await load(true);
      if(stillHere&&state.view===from&&p.kind==="start"){flow=GapFlow.initial();changeView("exploration-clues");}
      if(stillHere&&state.view===from&&p.kind==="action"&&p.payload.action==="save")showSaved(p);
      if(!stillHere){say("刚才提交的操作已受理，可在探索历史中查看结果。");return;}
      say(selected()?.status==="invalid"?failureMessage(selected()):p.kind==="start"?"已开始分析，结果会出现在空白线索页。":p.payload.action==="generate"?busy(selected())?"正在生成研究方向，请留在本页；完成后会自动进入下一步。":"研究方向已生成，可选择一个方向查看。":p.payload.action==="refine"?"正在补查材料，完成后会在本页更新条件判断。":p.payload.action==="save"?"已保存到候选方向，可点击“打开已保存候选”查看。":"操作已保存。");}
    catch(e){if(current(s)){if(e.status>=400&&e.status<500&&e.status!==408&&e.code!=="assistant_request_in_progress")localStorage.removeItem(key);say(explain(e));}}
    finally{if(current(s)){sending=false;if(fields)fields.disabled=isProjectReadOnly();remember();render();}}
  }
  function showSaved(p){
    const r=selected();if(r?.request_id!==p.runId)return;
    const branch=r.data.branches.find(x=>x.id===p.payload.branch_id);
    const version=branch?.versions.find(x=>x.request_id===p.payload.version_id);
    const id=version?.saved_candidates?.["0:"+p.payload.hypothesis_index]||branch?.candidate_id;
    if(!id)return;branchId=branch.id;flow=GapFlow.transition(flow,{type:"SAVED",id});remember();changeView("exploration");
  }
  async function recover(){
    const p=pending();if(!p||sending)return;const s=scope;
    if(p.kind==="action"){const answer=await api(endpoint()+"/"+p.runId+"/actions/"+p.payload.request_id);if(!current(s))return;
      if(answer.accepted){localStorage.removeItem(pendingKey());runId=p.runId;remember();followGeneration(p,selected());await load(true);if(p.payload.action==="save")showSaved(p);say("上次操作已经保存。");return;}
    }else{
      const answer=await api(root()+"/request-intents/"+p.payload.request_id+"?endpoint=assistant%2Fturns");if(!current(s))return;
      if(answer.state==="accepted"){localStorage.removeItem(pendingKey());runId=p.payload.request_id;remember();await load(true);changeView("exploration-clues");say("上次发现任务已受理。");return;}
      if(answer.state==="sealed"){localStorage.removeItem(pendingKey());render();say("上次请求已关闭，可以重新开始。");return;}
    }
    say("尚未查到受理记录。重发会使用同一请求编号，避免重复创建。");status.append(b("重发原请求",()=>send(p)));
  }
  async function start(){
    if(pending()){await recover();return;}
    const ids=[...docs.querySelectorAll("input:checked")].map(n=>n.value),cost=Number(amount.value);
    if(question.value.trim().length<10){say("请填写至少 10 个字的研究问题。");question.focus();return;}
    if(ids.length<1||ids.length>6){say("请选择 1–6 份文献。");return;}if(!(cost>0&&cost<=1)){say("预算应大于 0 且不超过 1 美元。");return;}
    branchId=null;clueKey=null;
    saveDraft();await send({kind:"start",payload:{request_id:crypto.randomUUID(),candidate_id:origin.value||null,parent_version_id:sourceRunId,question:question.value.trim(),constraints:constraints.value.trim(),context:note.value.trim(),document_ids:ids,max_usd:cost,max_rounds:Number(rounds.value),allow_public_search:publicSearch.checked,allow_full_text:fullText.checked}});
  }
  async function act(action,extra={}){
    if(pending()){await recover();return;}const r=selected();if(!r)return;
    await send({kind:"action",runId:r.request_id,payload:{request_id:crypto.randomUUID(),action,...extra}});
  }
  function supplement(){
    const r=selected();modal("补充研究条件",body=>{const input=field("你能确认的条件或新的疑问",t("textarea"),body);input.rows=4;input.maxLength=600;
      body.append(t("p","沿用本轮预算重新诊断。你的说明会作为补充条件，仍与论文证据分开记录。","ex-note"));
      body.append(b("加入本轮诊断",async()=>{if(input.value.trim().length<5)return;document.querySelector("#modal").close();if(selected()?.request_id===r.request_id)await act("supplement",{note:input.value.trim()});},"ex-primary"));});
  }
  function failureMessage(r){return r.data.events.filter(e=>e.kind==="finished").at(-1)?.message||"模型输出未通过校验，本轮已停止分析。";}
  function retryAnalysis(r){
    modal("重新分析一次",body=>{
      body.append(t("p","使用本轮已保存的材料，重新调用模型完成失败的阶段。不会新建探索，也不会重置已用费用或调用次数。"),
        t("p","已计入／预留 "+money(r.accounted_usd)+"，本轮总预算 "+money(r.request.max_usd)+"。这次操作会产生新的模型费用。","ex-note"),
        b("确认重新分析",async()=>{document.querySelector("#modal").close();if(selected()?.request_id===r.request_id)await act("retry");},"ex-primary"));
    });
  }
  async function prepareRestart(r){
    if(sending||!requireProjectWrite())return;
    if(pending()){await recover();return;}
    const s=scope,request=r.request;
    try{
      if(sourceRunId===r.request_id&&question){changeView("exploration-start");form.open=true;question.focus();return;}
      await choose(request.candidate_id||"");
      if(!current(s))return;
      question.value=request.question;constraints.value=request.constraints||"";note.value=request.context||"";
      const wanted=new Set(request.document_ids||[]);let matched=0;
      docs.querySelectorAll("input").forEach(input=>{input.checked=!input.disabled&&wanted.has(input.value);if(input.checked)matched++;});
      amount.value=request.max_usd;rounds.value=String(request.max_rounds);
      publicSearch.checked=!publicSearch.disabled&&!!request.allow_public_search;
      fullText.checked=!fullText.disabled&&!!request.allow_full_text;
      sourceRunId=r.request_id;saveDraft();
      form.append(t("p","修改输入后将创建新一轮，旧结果仍属于原材料版本，不会自动沿用为新结论。","gap-next-hint"));
      changeView("exploration-start");form.open=true;form.scrollIntoView({block:"start"});question.focus();
      say("已带回原问题、条件和 "+matched+" 份可用材料。请检查后点击“开始分析，发现线索”；现在尚未调用模型，旧记录保持不变。"+(matched<wanted.size?" 部分原材料已不可用，请重新选择。":""));
    }catch(e){if(current(s))say(explain(e));}
  }
  function render(){
    if(!tree||mode!=="gap")return;const r=selected(),starting=page==="exploration-start",cluesPage=page==="exploration-clues";
    host.dataset.stage=starting?"start":cluesPage?"clues":"questions";
    heroTitle.textContent=pageCopy[page][0];heroIntro.textContent=pageCopy[page][1];
    renderSteps(r);
    if(!starting&&!cluesPage&&flow.step==="confirm"){heroTitle.textContent="你想优先检验哪种解释？";heroIntro.textContent="选择要保留的假设。保存后仍可回看其他解释。";}
    if(!starting&&!cluesPage&&flow.step==="result"){heroTitle.textContent="已保存到候选方向";heroIntro.textContent="本次选择已完成，可以打开这条候选。";}
    picker.textContent=r?"当前探索："+r.request.question:"尚未选择探索，可从起点开始或从历史继续。";
    if(r?.status==="invalid"&&!sending)say(failureMessage(r));
    form.hidden=!starting;welcome.hidden=!starting;layout.hidden=starting;evidence.hidden=starting||!r;mission.hidden=starting||!r;
    welcome.replaceChildren();
    const latest=r||runs[0],resume=t("section",undefined,"ex-panel gap-start-card");
    const ended=latest&&["cancelled","interrupted","failed","unknown"].includes(latest.status);
    resume.append(t("span",ended?"保留的探索记录":"已发起的探索","ex-eyebrow"),t("h3",latest?(ended?(stateNames[latest.status]||"本轮已结束"):(r?"当前探索":"最近一次探索")):"从你的研究兴趣开始"),t("p",latest?latest.request.question:"在下方填写问题并选择论文，已有调研也可作为探索起点。","ex-note"));
    if(latest){
      const viewLabel=ended?(latest.status==="cancelled"?"查看已停止记录":"查看已有结果"):busy(latest)?"查看当前进度":latest.data.branches.length?"查看已有研究方向":"查看已有线索";
      resume.append(b(viewLabel,()=>selectRun(latest.request_id,latest.data.branches.length?"exploration":"exploration-clues")));
      if(!ended)resume.append(t("p","打开记录不会重新生成，也不会发起新的模型调用。","ex-note"));
      if(ended){
        resume.append(t("p","打开记录只会查看已有结果。若要继续研究，可带回原问题和材料，确认后开始新一轮。","ex-note"));
        if(!sending&&!isProjectReadOnly())resume.append(b("用原问题和材料重新开始",()=>prepareRestart(latest),"ex-primary"));
      }
    }
    const saved=t("section",undefined,"ex-panel gap-start-card");saved.append(t("span","课题成果","ex-eyebrow"),t("h3","已保存的候选方向"),t("p","保存后的方向进入课题候选库，继续使用已有校核与管理功能。","ex-note"),b("查看候选方向",()=>showCandidate(null)));
    welcome.append(resume,saved);
    mission.replaceChildren();
    if(r){const copy=t("div",undefined,"ex-mission-copy");
      const hint=busy(r)?r.data.current_action?.target_gap||(r.status==="waiting_check"?"已有工作核查正在进行，结果会回到本次探索。":"后台正在分析，可以切换栏目，结果会自动更新。"):
        r.status==="invalid"?"本次生成未通过校验，尚未得到新的结果。请查看原因后重试。":r.status==="limited"?"本轮已达到预算或调用上限，已有结果仍保留。":r.status==="cancelled"?"本轮已停止。可以查看旧结果，或修改材料开始新一轮。": ["failed","interrupted","unknown"].includes(r.status)?"本阶段未完成。请在费用与更多操作中查看记录；不会自动重复调用模型。":cluesPage?"选择下方线索查看依据，材料充分时可继续发展研究方向。":"比较本次研究方向，选择核心假设后保存到候选方向。";
      copy.append(t("p",busy(r)||["invalid","failed","interrupted","cancelled","unknown","limited"].includes(r.status)?hint:flow.step==="result"&&!cluesPage?"保存完成。下一步可以打开候选，也可以返回修改选择。":cluesPage?"已整理出 "+r.data.clues.length+" 个问题，请选择一个。":flow.step==="confirm"?"选定一种解释后，点击「保存为候选」。":"已整理出 "+r.data.branches.length+" 个研究角度，请选择一个。","gap-step-status"));
      if(r.status==="invalid"){
        copy.append(t("p",failureMessage(r),"gap-next-hint"));
        if(editable(r)&&r.model_calls<r.max_calls&&r.accounted_usd<r.request.max_usd)
          copy.append(b("重新分析一次（调用模型）",()=>retryAnalysis(r),"ex-primary"));
        copy.append(b("查看本轮记录",history));
      }
      const controls=t("details",undefined,"ex-mission-controls gap-run-options");controls.append(t("summary","费用与更多操作"),t("p","已计入／预留 "+money(r.accounted_usd)+" / "+money(r.request.max_usd)+" · "+r.model_calls+"/"+r.max_calls+" 次调用","ex-note"),t("p","条件补查 "+r.data.rounds_used+"/"+r.request.max_rounds+" 轮","ex-note"));
      if(editable(r))controls.append(b(r.status==="invalid"?"补充并重新分析":"补充条件",supplement));
      if(busy(r)||editable(r))controls.append(b("停止本轮",async()=>{await api(endpoint()+"/"+r.request_id+"/stop",{method:"POST"});await load(true);}));
      controls.append(t("small","材料版本："+r.request_id.slice(0,8)+(r.request.parent_version_id?" · 从 "+r.request.parent_version_id.slice(0,8)+" 修改输入后新建":" · 本轮独立输入快照"),"ex-note"));
      mission.append(copy,controls);if(pending()&&!sending)mission.append(b("查询上次操作是否已保存",recover));}
    tree.replaceChildren(t("span",cluesPage?"选择值得追问的未知":"比较可研究的方向","ex-eyebrow"),t("h3",cluesPage?"本次空白线索":"本次研究方向"));
    if(pending()&&!sending)tree.append(b("查询上次操作状态",recover));
    const allClues=r?[...r.data.clues]:[];
    r?.data.branches.forEach(x=>{if(!allClues.some(c=>c.key===x.clue_key))allClues.push({...x.clue_snapshot,archived:true});});
    if(!clueKey&&allClues.length)clueKey=allClues[0].key;
    if(cluesPage&&!allClues.length)tree.append(t("p",r?.status==="invalid"?"本次输出未通过校验，尚无有效线索。请使用上方恢复入口。":r&&busy(r)?"分析完成后，线索会出现在这里。":r?"本轮没有生成可展示的线索。":"从探索起点开始，或从运行记录继续。","ex-tree-empty"));
    allClues.filter(c=>cluesPage&&!c.archived).forEach(c=>{
      const group=t("div",undefined,"gap-path-group"),button=b(c.title,()=>{clueKey=c.key;branchId=null;render();},"gap-clue-link");
      button.setAttribute("aria-pressed",String(clueKey===c.key));button.prepend(badge(c.key+" · "+(c.archived?"此前线索":clueNames[c.status]),c.status));group.append(button);
      tree.append(group);
    });
    if(!cluesPage){
      if(r&&!r.data.branches.some(x=>x.id===branchId))branchId=r.data.branches.find(x=>x.clue_key===clueKey)?.id||r.data.branches[0]?.id||null;
      (r?.data.branches||[]).forEach((x,i)=>{const link=b("",()=>{branchId=x.id;clueKey=x.clue_key;transition({type:"SELECT_DIRECTION"});},"gap-branch-link");link.setAttribute("aria-pressed",String(branchId===x.id));link.title=x.idea.node.question;link.append(t("strong","角度 "+(i+1)+" · "+routes[x.idea.route]),t("span",x.idea.node.question,"gap-choice-question"));tree.append(link);});
      if(!r?.data.branches.length)tree.append(t("p","先从空白线索中选择一条，生成研究方向。","ex-tree-empty"));
    }
    center.replaceChildren();
    const branch=!cluesPage&&r?.data.branches.find(x=>x.id===branchId),clue=allClues.find(x=>x.key===clueKey);
    if(branch)renderBranch(r,branch);else if(cluesPage&&clue)renderClue(r,clue);else{const card=t("section",undefined,"ex-panel ex-empty");
      const processing=r&&busy(r);card.append(t("h3",processing?"正在分析，请稍候":cluesPage?"还没有可展示的空白线索":"先选择一条空白线索"),t("p",processing?"结果会自动更新，切换栏目不会重新提交任务。":cluesPage?"从研究兴趣与论文开始，或到运行记录选择一条已有探索。":"这个栏目只展示研究方向、竞争解释与验证方案。请先在空白线索页选择要深入的问题。"));
      if(!processing)card.append(b(cluesPage?"前往探索起点":"前往空白线索",()=>changeView(cluesPage?"exploration-start":"exploration-clues"),"ex-primary"));center.append(card);}
    renderAside(r,branch,clue);
    layout.classList.toggle("gap-focused-step",!cluesPage&&flow.step!=="directions");
    remember();
  }
  function renderSteps(r){
    const currentStep=page==="exploration-start"?0:page==="exploration-clues"?1:flow.step==="confirm"?3:flow.step==="result"?4:2;
    const labels=["问题与材料","选择线索","选择方向","确认保存","候选成果"];
    steps.replaceChildren();
    labels.forEach((label,index)=>{
      const button=b((index+1)+" · "+label,()=>{
        if(index===0){if(r)prepareRestart(r);else changeView("exploration-start");}
        else if(index===1)changeView("exploration-clues");
        else if(index===2){flow=GapFlow.transition(flow,{type:"BACK"});changeView("exploration");}
        else if(index===3){flow=GapFlow.transition(flow,{type:"CONFIRM_DIRECTION"});changeView("exploration");}
        else {flow={...flow,step:"result"};changeView("exploration");}
      });
      button.disabled=index===1?!r:index===2?!r?.data.branches.length:index===3?!branchId:index===4?!flow.savedCandidate:false;
      if(index===currentStep)button.setAttribute("aria-current","step");
      steps.append(button);
    });
  }
  function renderClue(r,c){
    center.append(b("← 返回修改问题与材料",()=>prepareRestart(r)));
    const card=t("article",undefined,"ex-panel gap-clue-card");card.append(badge(clueNames[c.status],c.status),badge(basisNames[c.basis]),t("h3",c.title));
    const facts=t("div",undefined,"gap-clue-facts");section("具体还不知道什么",c.unknown,facts);card.append(facts);
    const derivation=t("details",undefined,"gap-derivation");derivation.append(t("summary","为什么值得研究 · 查看依据"));section("已有工作告诉了我们什么",c.known,derivation);section("为什么形成这条线索",c.reasoning,derivation);section("值得研究的知识增量",c.value,derivation);card.append(derivation);
    const conditions=t("details",undefined,"gap-experiment");conditions.open=c.status==="material_missing";conditions.append(t("summary","需要核实的条件 · "+c.conditions.length+" 项"));
    c.conditions.forEach(x=>{const box=t("div",undefined,"gap-condition");box.append(badge(({verified:"材料已支持",unknown:"待核对",invalidates:"不支持线索"})[x.status],x.status),t("strong",x.question),t("p",x.reason,"ex-note"));if(x.blocking)box.append(t("small","关键条件：未核实前不进入候选推导。","ex-note"));conditions.append(box);});card.append(conditions);
    const controls=t("div",undefined,"gap-actions"),generated=r.data.branches.some(x=>x.clue_key===c.key);
    const extra={clue_key:c.key,diagnosis_number:r.data.diagnoses.length};
    const access=GapControls.availability(r,c,{sending,readOnly:isProjectReadOnly()});
    const generating=busy(r)&&r.data.phase==="generate"&&r.data.focus_clue===c.key;
    const refining=busy(r)&&["refine","diagnose"].includes(r.data.phase);
    const generate=b(generated?"查看已生成的研究方向":generating?"正在生成研究方向…":"研究这个问题",()=>generated?viewDirections(c):act("generate",extra),"ex-primary");generate.disabled=!generated&&!access.generate;
    const refine=b(refining?"正在补查与重新判断…":"补查这条线索",()=>act("refine",extra),c.status==="material_missing"?"ex-primary":undefined);refine.disabled=!access.refine;
    if(generate.disabled)generate.title=access.hint||"关键条件尚未核实。";
    if(refine.disabled)refine.title=access.hint||"本轮自动补查次数已用完。";
    if(access.supplement)controls.append(b("补充研究条件",supplement));

    if(c.status==="material_missing"&&!generated){controls.append(refine);if(access.generate)controls.append(generate);}else{controls.append(generate);if(access.refine)controls.append(refine);}
    const reports=t("details");reports.append(t("summary","报告与更多操作"),b("预览本轮探索报告",()=>previewReport(r)));if(access.restart)reports.append(b("修改材料，开始新一轮",()=>prepareRestart(r)));
    card.append(reports,t("p",generating?"正在沿这条线索生成研究方向。完成后将自动进入科学问题探索，无需重复点击。":refining?"正在补查材料并重新判断条件，结果会在本页更新。":c.status==="material_missing"?"先在本页补齐关键条件；补查完成后，再确认是否生成研究方向。":"“可推导”表示材料足以提出问题；是否已被研究，仍需要后续核查。","ex-note"));card.insertBefore(controls,facts);center.append(card);renderMatrix(r,c);
    if(access.hint)card.append(t("p",access.hint,"gap-next-hint"));
  }
  function renderBranch(r,branch){
    const confirming=flow.step==="confirm";
    center.append(b(confirming?"← 返回选择研究方向":"← 返回空白线索",()=>{if(confirming)transition({type:"BACK"});else{clueKey=branch.clue_key;changeView("exploration-clues");}}));
    const v=branch.versions.find(x=>x.request_id===versions[branch.id])||branch.versions.at(-1);if(!v)return;
    if(flow.step==="result"&&flow.savedCandidate){renderResult(r,branch,v);return;}
    const latest=v.request_id===branch.version_ids.at(-1),node=v.result.nodes[0],idea=latest?branch.idea:null;
    const card=t("article",undefined,"ex-panel gap-branch-card");card.append(badge(branchNames[branch.state],branch.state),badge(routes[branch.idea.route]));
    if(branch.versions.length>1){const select=t("select");select.setAttribute("aria-label","候选版本");branch.versions.forEach((x,i)=>select.append(new Option((i?"修订版":"初始版")+" · "+x.created_at.slice(0,16),x.request_id)));select.value=v.request_id;select.onchange=()=>{versions[branch.id]=select.value;transition({type:"SELECT_DIRECTION"});};card.append(select);}
    card.append(t("h3",node.question));
    const reading=t("details",undefined,"gap-reading");reading.append(t("summary","查看依据与实验细节"));
    const derivation=t("details",undefined,"gap-derivation");derivation.open=false;derivation.append(t("summary","研究方向的依据与知识增量"));section("从线索到问题",idea?.derivation||v.result.summary,derivation);
    if(idea){section("改变或检验的前提",idea.changed_assumption,derivation);section("预期增加的科学知识",idea.new_knowledge,derivation);}reading.append(derivation);
    section("待验证前提",node.assumption,derivation);section("研究对象与条件",node.population+"；"+node.setting,derivation);
    const hypotheses=t("div",undefined,"ex-hypotheses");node.hypotheses.forEach((h,i)=>{const box=t("section",undefined,"ex-hypothesis");box.append(t("span","H"+(i+1)+" · 竞争解释","ex-eyebrow"),t("h4",h.explanation));const test=t("details");test.append(t("summary","怎样验证这种解释？"));section("可观察预测",h.prediction,test);section("什么结果会削弱它",h.falsification,test);box.append(test);hypotheses.append(box);});
    if(confirming)card.append(t("h3","选择要保留的核心假设"),hypotheses);else{const detail=t("details",undefined,"gap-experiment");detail.append(t("summary","查看竞争解释 · "+node.hypotheses.length+" 个假设"),hypotheses);reading.append(detail);}
    const experiment=t("details",undefined,"gap-experiment");experiment.append(t("summary","区分性实验 · 待执行"));
    Object.entries({intervention:"干预",control:"对照",measurement:"测量",interpretation:"区分性判据",confound:"混杂因素"}).forEach(([key,name])=>section(name,node.experiment[key],experiment));reading.append(experiment);
    if(node.unknowns?.length){const unresolved=t("details",undefined,"gap-experiment");unresolved.append(t("summary","尚待核查的问题"));const list=t("ul");node.unknowns.forEach(x=>list.append(t("li",x)));unresolved.append(list);reading.append(unresolved);}
    const controls=t("div",undefined,"gap-actions"),hyp=t("select");hyp.setAttribute("aria-label","保存候选的核心假设");
    node.hypotheses.forEach((h,i)=>hyp.append(new Option("以 H"+(i+1)+" 为核心假设",String(i))));hyp.value=String(flow.hypotheses[v.request_id]??branch.hypothesis_index??0);
    const checked=r.data.checks.some(c=>c.branch_id===branch.id&&c.version_id===v.request_id);
    if(checked)hyp.value=String(branch.hypothesis_index||0);
    hyp.disabled=checked||!latest;hyp.onchange=()=>{flow=GapFlow.transition(flow,{type:"SELECT_HYPOTHESIS",version:v.request_id,index:Number(hyp.value)});remember();};if(confirming)controls.append(hyp);
    const extra=()=>({branch_id:branch.id,version_id:v.request_id,hypothesis_index:Number(hyp.value)});
    const allowed=editable(r)&&latest&&!["discarded","merged","rejected"].includes(branch.state);
    const save=b(sending?"正在保存…":"保存为候选",()=>act("save",extra()),"ex-primary");save.disabled=!allowed||r.capabilities?.branches?.[branch.id]?.save===false;
    const check=b(checked?"本版本已送校核":"保存并核查已有工作",()=>confirmCheck(extra()));check.disabled=!allowed||checked||r.capabilities?.branches?.[branch.id]?.check===false;
    if(confirming)controls.append(save);else controls.append(b("选择这个角度",()=>{transition({type:"CONFIRM_DIRECTION"});host.scrollIntoView({block:"start"});},"ex-primary"));
    const more=t("details",undefined,"gap-more-actions");more.append(t("summary","报告、校核与分支管理"));
    if(confirming)more.append(check);more.append(b("预览选题报告",()=>previewReport(r,branch,v)));controls.append(more);
    const saved=v.saved_candidates?.["0:"+hyp.value]|| (latest?branch.candidate_id:null);if(saved)more.append(b("打开已保存候选",()=>showCandidate(saved)));
    if(allowed){more.append(b("停止此分支",()=>act("discard",{...extra(),note:"用户选择停止此探索分支。"})));}
    const pitch=t("details",undefined,"gap-experiment");pitch.append(t("summary","选题价值与已有工作的区别"));
    section("已有工作解决了什么",branch.clue_snapshot.known,pitch);
    section("希望增加什么认识",idea?.new_knowledge||v.result.summary,pitch);
    const review=branch.reviews.filter(x=>x.version_id===v.request_id).at(-1);
    section("与已核查工作的区别",review?review.remaining_unknown:"本版本尚无校核结论，具体差异和新颖性仍需核查。",pitch);reading.append(pitch);
    card.append(reading);card.insertBefore(controls,card.children[3]||reading);if(!latest)card.append(t("p","正在查看历史版本。请切换到最新版本再操作。","ex-note"));center.append(card);
    const pairs=r.data.pairs.filter(x=>x.left_id===branch.id||x.right_id===branch.id);
    if(pairs.length&&!confirming){const group=t("details",undefined,"ex-panel");group.append(t("summary","比较其他方向 · 初始分支之间有什么区别"),t("p","以下比较基于最初生成的版本；修订后的问题需要重新判断。","ex-note"));
      pairs.forEach(p=>{const other=r.data.branches.find(x=>x.id===(p.left_id===branch.id?p.right_id:p.left_id));if(!other)return;
        const box=section(({distinct:"方向不同",overlapping:"部分重合",same:"方向相同"})[p.relation]+" · "+routes[other.idea.route],p.reason,group);
        box.append(b("查看另一分支",()=>{branchId=other.id;render();}));
        if(p.relation!=="distinct"&&allowed&&!["discarded","merged","rejected"].includes(other.state))box.append(b("归并到另一分支",()=>act("merge",{...extra(),target_branch_id:other.id,note:p.reason})));
      });group.append(t("p","归并会停止当前分支，并保留它的历史与正式候选。不会合并改写科学主张。","ex-note"));center.append(group);}
    branch.reviews.slice().reverse().forEach(review=>{const panel=t("section",undefined,"ex-panel gap-review");panel.append(badge("已有工作核查"),t("h3",({retain:"保留为待研究候选",uncertain:"证据仍不足",revise:"修订问题后再次核查",reject:"建议停止此分支"})[review.assessment]));
      section("判断依据",review.reason,panel);section("已有工作解决的部分",review.resolved_part,panel);section("仍待回答的问题",review.remaining_unknown,panel);
      const evidence=t("details");evidence.append(t("summary","原校核比较 · "+review.check_result.comparisons.length+" 项"));
      review.check_result.comparisons.forEach(c=>{const item=t("article",undefined,"gap-condition");item.append(t("h4",c.title||"校核文献"),t("p",c.content.rationale||c.content.summary||"已记录逐项比较。"));
        const names={task:"研究任务",population_data:"研究对象",setting:"研究条件",core_mechanism:"核心机制",constraints:"约束条件",target_outcome:"目标结果"};
        Object.entries(c.content.facets||{}).forEach(([key,f])=>section((names[key]||key)+" · "+({supported:"已有工作支持",different:"存在差异",unknown:"尚不确定"})[f.verdict],f.reasoning||"请查看文献材料核实。",item));evidence.append(item);
      });panel.append(evidence);center.append(panel);});
  }
  function renderResult(r,branch,v){
    const card=t("section",undefined,"ex-panel gap-result");
    card.append(badge("已保存"),t("h3",v.result.nodes[0].question),t("p","这条候选已经写入课题。刷新或返回查看不会重复生成，也不会再次收费。","ex-note"));
    card.append(b("打开已保存候选",()=>showCandidate(flow.savedCandidate),"ex-primary"),b("返回查看研究方向",()=>transition({type:"BACK"})));
    const extra=t("details",undefined,"gap-experiment");extra.append(t("summary","后续可选：报告与已有工作核查"),b("预览选题报告",()=>previewReport(r,branch,v)));
    const latest=v.request_id===branch.version_ids.at(-1),checked=r.data.checks.some(c=>c.branch_id===branch.id&&c.version_id===v.request_id);
    if(latest&&!checked&&editable(r)&&r.capabilities?.branches?.[branch.id]?.check!==false)extra.append(b("核查已有工作",()=>confirmCheck({branch_id:branch.id,version_id:v.request_id,hypothesis_index:flow.hypotheses[v.request_id]??branch.hypothesis_index??0})));
    if(checked)extra.append(t("p",busy(r)?"已有工作核查正在进行，可返回研究方向查看进度。":"已有工作核查结果已记录，可返回研究方向查看。","ex-note"));
    card.append(extra);center.append(card);
  }
  function confirmCheck(extra){
    const r=selected();modal("核查这个科研候选",body=>{body.append(t("p","先保存所选假设，再交给原有流程检索和比较已有工作。结果会回到本页。"));
      body.append(t("p","若发现有意义的剩余问题，最多自动修订并复查一次。共用本轮 "+money(r.request.max_usd)+" 预算，当前已计入／预留 "+money(r.accounted_usd)+"。","ex-note"));
      body.append(b("保存并开始核查",async()=>{document.querySelector("#modal").close();if(selected()?.request_id===r.request_id)await act("check",extra);},"ex-primary"));});
  }
  function renderMatrix(r,clue){
    const data=GapEvidence.matrix(r,clue),panel=t("details",undefined,"ex-panel gap-matrix");
    panel.append(t("summary","文献对照与空白定位 · "+data.columns.length+" 份材料"));
    panel.append(t("p","蓝色表头对应当前线索关联的材料。每项归纳可展开核对原文；未提取不等于原文未研究。","ex-note"));
    if(!data.structured)panel.append(t("p","这是旧版诊断，尚未按维度提取。已保存的观察和原文仍可查看；后续新诊断会同时生成结构化对照。","gap-next-hint"));
    if(data.columns.length<2)panel.append(t("p","当前只有一份材料，可检查其依据；跨论文比较需要更多材料。","ex-note"));
    const wrap=t("div",undefined,"gap-matrix-scroll"),table=t("table"),head=t("thead"),tr=t("tr");
    table.append(t("caption","第 "+data.number+" 次诊断 · 已读取的文献快照"));
    const corner=t("th","对照维度");corner.scope="col";tr.append(corner);
    data.columns.forEach(c=>{const th=t("th",undefined,c.related?"gap-matrix-related":"");th.scope="col";th.append(t("strong",c.source.title),t("small",c.source.text_kind==="abstract"?"摘要节选":"正文／文本节选"));if(c.related)th.append(badge("关联当前线索"));tr.append(th);});head.append(tr);table.append(head);
    const body=t("tbody");
    function quoted(parent,observations){const detail=t("details");detail.append(t("summary","核对原文 · "+observations.length+" 处"));observations.forEach(o=>detail.append(t("blockquote",o.quote)));parent.append(detail);}
    Object.entries(GapEvidence.dimensions).forEach(([key,label])=>{const row=t("tr"),title=t("th",label);title.scope="row";row.append(title);
      data.columns.forEach(c=>{const td=t("td");if(c.cells[key].length)c.cells[key].forEach(f=>{td.append(t("p",f.statement));quoted(td,f.evidence);});else td.append(t("span","当前快照未提取","ex-note"));row.append(td);});body.append(row);});
    const observed=t("tr"),label=t("th","已保存的原文观察");label.scope="row";observed.append(label);
    data.columns.forEach(c=>{const cell=t("td");c.observations.forEach(o=>{cell.append(t("p",o.observation));quoted(cell,[o]);});if(!c.observations.length)cell.append(t("span","尚无已提取观察","ex-note"));observed.append(cell);});body.append(observed);table.append(body);wrap.append(table);panel.append(wrap);
    panel.append(t("p","线索类型："+basisNames[clue.basis]+"。不同列按材料快照区分，同名材料可能是不同版本；模型归纳仍需人工核对。","ex-note"));center.append(panel);
  }
  function previewReport(r,branch=null,version=null){
    const report=GapEvidence.report(r,branch,version);
    modal(branch?"选题报告预览":"本轮探索报告预览",body=>{
      body.append(t("p","整理已保存的材料与版本，不调用模型。Markdown 可用于期末汇报；正式候选仍保留原有方向卡与交接包导出。","ex-note"));
      const pre=t("pre",report,"gap-report-preview");body.append(pre);
      body.append(b("下载 Markdown 报告",()=>{const blob=new Blob(["\ufeff",report],{type:"text/markdown;charset=utf-8"}),url=URL.createObjectURL(blob),link=t("a");link.href=url;link.download="research-topic-"+r.request_id.slice(0,8)+(version?"-"+version.request_id.slice(0,8):"")+".md";document.body.append(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);},"ex-primary"));
    });
  }
  function renderAside(r,branch,clue){
    aside.replaceChildren(t("h3","依据与行动"));const tabs=t("div",undefined,"ex-evidence-tabs");
    [["actions","行动记录"],["evidence","文献证据"]].forEach(([key,label])=>{const button=b(label,()=>{tab=key;render();});button.setAttribute("aria-pressed",String(tab===key));tabs.append(button);});aside.append(tabs);
    if(!r){aside.append(t("p","这里会记录实际检索、阅读和校核结果。","ex-note"));return;}
    if(tab==="actions"){
      r.data.checks.filter(c=>!branch||c.branch_id===branch.id).forEach(c=>{const box=t("div",undefined,"ex-current-action");box.append(t("strong",({queued:"等待校核队列",running:"正在检索与逐篇比较",awaiting_review:"已返回比较结果",needs_attention:"校核需要补充条件",cancelled:"校核已停止"})[c.status]||c.status),t("p","校核计入费用 "+money(c.cost)));if(c.error)box.append(t("p",c.error,"ex-note"));aside.append(box);});
      const list=t("ol",undefined,"ex-event-list");r.data.events.slice().reverse().forEach(e=>{const item=t("li");item.append(t("small",e.at?new Date(e.at).toLocaleTimeString("zh-CN"):""),t("h4",e.message||e.kind));if(e.reason)item.append(t("p",e.reason));if(e.query)item.append(t("code",e.query));(e.documents||[]).forEach(d=>item.append(t("p",d.title||String(d),"ex-event-document")));list.append(item);});aside.append(list);
    }else{
      const v=branch&&(branch.versions.find(x=>x.request_id===versions[branch.id])||branch.versions.at(-1));
      const diagnosis=r.data.diagnoses.at(-1),observations=v?.result.observations||diagnosis?.result.observations||[],sources=v?.sources||diagnosis?.sources||r.sources;
      const wanted=new Set(v?.result.nodes[0].source_ids||clue?.source_ids||sources.map(s=>s.id));
      aside.append(t("p","引文按实际输入节选逐字匹配。来源吻合不等于科学主张已被证实。","ex-note"));
      sources.filter(s=>wanted.has(s.id)).forEach(s=>{const box=t("article",undefined,"ex-source-card");box.append(badge(s.text_kind==="abstract"?"摘要":"文本节选"),t("h4",s.title));
        observations.filter(o=>o.source_id===s.id).forEach(o=>{box.append(t("blockquote",o.quote));if(o.observation)box.append(t("p",o.observation));});
        const details=t("details");details.append(t("summary","查看实际输入节选"));(s.windows||[]).forEach(w=>details.append(t("p",w.text)));box.append(details);
        if(/^https?:\/\//i.test(s.url||"")){const a=t("a","打开原始来源");a.href=s.url;a.target="_blank";a.rel="noopener noreferrer";box.append(a);}aside.append(box);});
    }
  }
  async function showCandidate(id){const s=scope;await refresh();if(!current(s))return;document.querySelector("#candidate-scope").value="all";document.querySelector("#candidate-query").value="";document.querySelector("#candidate-lifecycle").value="all";document.querySelector("#candidate-gap").value="all";renderList();changeView("opportunities");document.body.classList.add("exploration-candidate-active");if(id)await loadCard(id);else selectVisibleCandidate();}
  function renderHistory(){
    const list=document.querySelector("#gap-history-list");if(!list)return;
    list.replaceChildren();const head=t("div",undefined,"gap-history-head");
    head.append(t("div"),b("前往探索起点",()=>changeView("exploration-start")));
    head.firstChild.append(t("h3","探索历史"),t("p","按探索任务归档。旧诊断、版本和行动按需展开，原始记录均保留。","ex-note"));list.append(head);
    if(!runs.length)list.append(t("p","暂无空白探索记录。此前版本的记录可在下方查看。","ex-note"));
    (allHistory?runs:runs.slice(0,5)).forEach(r=>{
      const row=t("details",undefined,"ex-panel gap-history-row"),summary=t("summary");
      summary.append(t("span",r.request.question),t("small",new Date(r.created_at).toLocaleString("zh-CN")+" · "+(stateNames[r.status]||r.status)));row.append(summary);
      row.append(t("p",r.data.clues.length+" 条线索 · "+r.data.branches.length+" 个研究方向 · "+r.data.diagnoses.length+" 次诊断 · 已计入／预留 "+money(r.accounted_usd),"ex-note"));
      const links=t("div",undefined,"gap-history-links");links.append(b("查看本次线索",()=>selectRun(r.request_id,"exploration-clues")));
      if(r.data.branches.length)links.append(b("查看研究方向",()=>selectRun(r.request_id,"exploration")));
      row.append(links);
      const versions=t("details");versions.append(t("summary","诊断与版本记录"));
      r.data.diagnoses.forEach(d=>{const version=t("section",undefined,"gap-history-version");version.append(t("h4","第 "+d.number+" 次诊断"),t("p",d.result.summary));versions.append(version);});
      r.data.branches.forEach(branch=>{const version=t("section",undefined,"gap-history-version");version.append(t("h4",branch.idea.node.question),t("p",(branchNames[branch.state]||branch.state)+" · "+branch.version_ids.length+" 个版本"));versions.append(version);});row.append(versions);
      const events=t("details");events.append(t("summary","实际行动与费用记录"));const items=t("ol",undefined,"ex-event-list");
      r.data.events.slice().reverse().forEach(e=>{const li=t("li");li.append(t("small",e.at?new Date(e.at).toLocaleString("zh-CN"):""),t("p",e.message||e.kind));items.append(li);});events.append(items);row.append(events);list.append(row);
    });
    if(runs.length>5)list.append(b(allHistory?"只看最近 5 次":"显示全部 "+runs.length+" 次探索",()=>{allHistory=!allHistory;renderHistory();}));
  }
  function showAudit(kind){
    auditMode=kind;const exploring=kind==="exploration";
    document.querySelector("#audit-content").hidden=exploring;
    document.querySelector("#export-investigation").hidden=exploring;
    document.querySelector("#exploration-history").hidden=!exploring;
    document.querySelector("#audit-investigation-tab").setAttribute("aria-pressed",String(!exploring));
    document.querySelector("#audit-exploration-tab").setAttribute("aria-pressed",String(exploring));
    document.body.classList.toggle("exploration-history-active",state.view==="audit"&&exploring);
    if(legacyVisible)LegacyExploration.onView(state.view==="audit"&&exploring?"exploration":"off");
  }
  function onView(view){
    document.body.classList.remove("exploration-candidate-active");
    if(view!==page)say("");
    if(view!=="exploration-clues")generationTarget=null;
    visible=pages.includes(view)||view==="audit";
    if(identity()!==scope){generationTarget=null;LegacyExploration.reset();legacyVisible=false;mode="gap";clearTimeout(timer);scope=identity();runs=[];runId=null;branchId=null;clueKey=null;material=null;versions={};flow=GapFlow.initial();sourceRunId=null;draftRestored=false;sending=false;stamp="";allHistory=false;
      try{runId=sessionStorage.getItem(selectionKey());const saved=JSON.parse(sessionStorage.getItem(uiKey())||"null");if(saved?.runId===runId){branchId=saved.branchId;clueKey=saved.clueKey;versions=saved.versions||{};flow=GapFlow.restore(saved.flow);generationTarget=view==="exploration-clues"?saved.generationTarget:null;}}catch{}
      document.querySelector("#legacy-exploration-host").replaceChildren();document.querySelector("#legacy-history-panel").open=false;document.querySelector("#load-legacy-history").hidden=false;
      materialLoading++;materialPending=false;page=pages.includes(view)?view:"exploration-start";build();renderHistory();}
    if(pages.includes(view)){page=view;document.querySelector("#"+view+"-view").append(host);render();}
    showAudit(auditMode);
    if(!visible){clearTimeout(timer);return;}const s=scope;
    load(true).catch(e=>{if(current(s)){say(explain(e));if(view==="audit")document.querySelector("#gap-history-list").textContent="探索记录读取失败："+explain(e);}});
    if(pages.includes(view)&&!material&&!materialPending)choose("").catch(e=>{if(current(s))say(explain(e));});
  }
  async function open(id){changeView("exploration-start");const s=scope;await choose(id);if(current(s)){form.open=true;question.focus();}}
  document.querySelector("#audit-investigation-tab").onclick=()=>showAudit("investigation");
  document.querySelector("#audit-exploration-tab").onclick=()=>{showAudit("exploration");load(true).catch(e=>{document.querySelector("#gap-history-list").textContent="探索记录读取失败："+explain(e);});};
  document.querySelector("#load-legacy-history").onclick=()=>{legacyVisible=true;LegacyExploration.reset();LegacyExploration.onView("exploration");document.querySelector("#load-legacy-history").hidden=true;};
  return {onView,open};
})();
