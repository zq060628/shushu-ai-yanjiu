"use strict";
const LegacyExploration = (() => {
  let visible = false;
  let scope = "", runs = [], runId = null, versionId = null, nodeIndex = 0, material = null;
  let timer, loading = false, sending = false, readVersion = 0, materialRevision = 0, parentVersion = null;
  let rightTab = "actions", showDiff = false, rendered = "";
  let host, status, picker, runPicker, form, fields, question, constraints, note, checks, budget, rounds, publicSearch, fullText;
  let mission, tree, content, evidence;
  const states = {queued:"等待后台开始",running:"探索进行中",stopping:"正在停止",waiting_input:"需要你补充",completed:"探索已结束",limited:"已达到探索上限",cancelled:"已停止",interrupted:"后台已中断",unknown:"请求结果待确认",invalid:"输出校验未通过",failed:"探索中断"};
  const conclusions = {testable_question:"已形成可检验问题",needs_experiment:"需要实验区分解释",insufficient_evidence:"现有证据仍不足",round_limit:"已达到补查轮数上限",no_new_action:"没有新的有效补查行动",user_stopped:"已按你的要求停止",model_cost_budget_exhausted:"已达到预算上限",model_call_budget_exhausted:"已达到调用次数上限",worker_interrupted:"后台中断，未自动重试",model_outcome_unknown:"模型请求结果未知，未自动重试"};
  const assessmentNames = {partial_support:"部分支持",weakened:"受到削弱",conditional:"适用条件待核查",unresolved:"尚无法区分"};
  const identity = () => JSON.stringify([state.actorId, state.project, sessionRevision]);
  const current = s => s === scope && s === identity();
  const endpoint = () => root() + "/agent-explorations";
  const pendingKey = () => "shushu-agent-pending:" + state.actorId + ":" + state.project;
  const active = run => run && ["queued","running","stopping"].includes(run.status);
  const t = (tag, value, cls) => el(tag, value, cls);
  const b = (label, fn, cls) => { const button = action(label, fn); if (cls) button.classList.add(cls); return button; };
  const say = message => { if (status) status.textContent = message; };
  const selectedRun = () => runs.find(r => r.request_id === runId);
  const selectedVersion = run => run?.versions.find(v => v.request_id === versionId);
  function field(label, input, parent) { const wrapper=t("label",label); wrapper.append(input); parent.append(wrapper); return input; }
  function head(number, title, description) { const h=t("div",undefined,"ex-section-head"), copy=t("div"); copy.append(t("h3",title)); if(description) copy.append(t("p",description,"ex-note")); h.append(t("span",number,"ex-section-number"),copy); return h; }
  function explain(error) { return ({model_not_configured:"请先在顶部“模型设置”中配置模型。",external_queries_disabled_for_project:"当前课题未允许联网检索，请关闭公开补查选项或调整课题设置。",exploration_scientific_source_required:"请选择有可读文本的论文或技术报告。",exploration_agent_not_active:"这次探索已结束，可以从选中的版本发起新探索。"})[error.code] || error.message; }

  function build() {
    host=document.querySelector("#legacy-exploration-host"); host.replaceChildren();
    const hero=t("div",undefined,"ex-hero ex-agent-hero"), copy=t("div",undefined,"ex-hero-copy");
    copy.append(t("span","让证据推动问题演化","ex-eyebrow"),t("h2","科学问题探索"),t("p","提出竞争解释，主动补查关键疑点，留下每一次修订的依据。","ex-intro"));
    hero.append(copy); host.append(hero);
    const toolbar=t("div",undefined,"ex-toolbar");
    runPicker=t("select"); runPicker.setAttribute("aria-label","探索记录");
    runPicker.addEventListener("change",()=>{runId=runPicker.value; versionId=null; nodeIndex=0; showDiff=false; render();});
    const label=t("label","探索记录","ex-origin"); label.append(runPicker);
    toolbar.append(label,b("新探索",()=>{parentVersion=null; form.open=true; question?.focus();}),b("刷新记录",()=>load(true))); host.append(toolbar);
    status=t("p","","ex-status"); status.setAttribute("role","status"); host.append(status);
    form=t("details",undefined,"ex-panel ex-form"); form.open=true;
    const summary=t("summary"); summary.append(t("span","探索设置"),t("small","问题与材料 · 补查范围 · 总预算")); form.append(summary); host.append(form);
    mission=t("section",undefined,"ex-mission ex-panel"); mission.setAttribute("aria-label","本次探索状态"); host.append(mission);
    const layout=t("div",undefined,"ex-layout");
    tree=t("nav",undefined,"ex-panel ex-tree"); tree.setAttribute("aria-label","问题版本路径");
    content=t("section",undefined,"ex-content"); evidence=t("aside",undefined,"ex-panel ex-evidence"); layout.append(tree,content,evidence); host.append(layout);
    renderForm(); render();
  }

  function renderForm() {
    while(form.children.length>1) form.lastChild.remove();
    if(!material) { form.append(t("p","正在读取课题文献…","ex-note")); return; }
    fields=t("fieldset"); fields.disabled=sending || isProjectReadOnly();
    const origin=t("div",undefined,"ex-start-origin");
    picker=t("select"); picker.setAttribute("aria-label","探索起点候选");
    picker.append(new Option("从新研究问题开始","")); state.candidates.forEach(c=>picker.append(new Option(c.content.title,c.id)));
    picker.value=material.candidate?.id || "";
    picker.addEventListener("change",()=>{parentVersion=null; choose(picker.value).catch(e=>say(explain(e)));});
    field("探索起点",picker,origin); fields.append(origin);
    const grid=t("div",undefined,"ex-form-grid"), left=t("div"), right=t("div",undefined,"ex-source-picker"); grid.append(left,right); fields.append(grid);
    question=field("想研究什么？",t("textarea"),left); question.rows=3; question.maxLength=1800; question.value=material.candidate?.content.title || "";
    question.placeholder="例如：固定总导频能量后，导频密度为什么仍可能影响信道估计误差？";
    constraints=field("研究条件与资源限制",t("textarea"),left); constraints.rows=2; constraints.maxLength=1000; constraints.value=(material.candidate?.content.facets?.constraints || "").slice(0,1000);
    note=field("你的观察、疑点或补充要求",t("textarea"),left); note.rows=2; note.maxLength=2500;
    right.append(t("h3","作为起点的文献"),t("p","选择 1–6 份。Agent 可继续在课题文献中寻找相关材料。","ex-note"));
    checks=t("div",undefined,"ex-materials");
    material.documents.forEach((d,i)=>{const label=t("label"),input=t("input"); input.type="checkbox"; input.value=d.id; input.disabled=!d.available; input.checked=d.available&&d.related&&i<3; const name=t("span",d.title);name.append(t("small",d.text_kind==="abstract"?"摘要":"文本节选","ex-note"));label.append(input,name);checks.append(label);}); right.append(checks);
    if(!material.documents.length) right.append(b("去论文与证据添加材料",()=>changeView("literature")));
    const advanced=t("details",undefined,"ex-agent-options"); advanced.append(t("summary","补查范围与轮数"));
    const permissions=t("div",undefined,"ex-agent-permissions");
    publicSearch=t("input"); publicSearch.type="checkbox"; publicSearch.checked=!!material.allow_external_queries; publicSearch.disabled=!material.allow_external_queries;
    fullText=t("input"); fullText.type="checkbox"; fullText.checked=!!material.allow_external_queries; fullText.disabled=!material.allow_external_queries;
    field("允许检索公开论文",publicSearch,permissions); field("允许获取公开正文",fullText,permissions);
    rounds=t("select"); rounds.append(new Option("最多 2 轮补查","2"),new Option("最多 1 轮补查","1")); field("自动补查轮数",rounds,permissions);
    advanced.append(permissions,t("p",material.allow_external_queries?"使用已有检索渠道；每次探索最多 6 次模型调用，总费用受下方预算限制。":"当前课题未开放外部检索，本次只使用课题文献。最多 6 次模型调用。","ex-note")); fields.append(advanced);
    const footer=t("div",undefined,"ex-form-footer"); budget=field("总预算上限 · 美元",t("input"),footer); budget.type="number";budget.min="0.001";budget.max="1";budget.step="0.001";budget.value="0.1";
    footer.append(t("p","所选材料和补充将发送给已配置模型；公开补查会发送生成的检索词。费用按配置价格估算。","ex-note"),b("开始自动探索",start,"ex-primary"));fields.append(footer);form.append(fields);
  }

  async function choose(id) {
    const s=scope, revision=++materialRevision; material=null; renderForm();
    const result=await api(endpoint()+"/materials"+(id?"?candidate_id="+encodeURIComponent(id):""));
    if(!current(s)||revision!==materialRevision) return;
    material=result; renderForm();
  }

  async function load(force=false) {
    if(!state.project || !state.token) return;
    const s=scope, revision=++readVersion;
    const [fresh,legacy]=await Promise.all([api(endpoint()),api(root()+"/explorations")]);
    if(!current(s)||revision!==readVersion) return;
    const old=selectedRun(), following=!versionId || versionId===old?.versions.at(-1)?.request_id;
    runs=[...fresh,...legacy.map(v=>({request_id:v.request_id,request:v.request,created_at:v.created_at,legacy:true,status:v.status==="answered"?"completed":v.status,versions:v.result?[v]:[],events:[],model_calls:1,accounted_usd:v.accounted_usd,cost_known:v.cost_known}))].sort((a,b)=>b.created_at.localeCompare(a.created_at));
    if(!runs.some(r=>r.request_id===runId)) {runId=runs[0]?.request_id || null;versionId=null;nodeIndex=0;}
    const selected=selectedRun(); if(following&&selected?.versions.length)versionId=selected.versions.at(-1).request_id;
    const pending=localStorage.getItem(pendingKey());
    if(pending && runs.some(r=>r.request_id===pending))localStorage.removeItem(pendingKey());
    const stamp=JSON.stringify([runs,runId,versionId]);
    if(force||stamp!==rendered){rendered=stamp;render();}
    clearTimeout(timer); if(visible&&runs.some(active)&&state.view==="audit")timer=setTimeout(()=>load().catch(e=>{if(current(s))say(explain(e));}),2500);
  }

  async function recover() {
    const id=localStorage.getItem(pendingKey()); if(!id)return;
    const s=scope, result=await api(root()+"/request-intents/"+id+"?endpoint=assistant%2Fturns"); if(!current(s))return;
    if(result.state==="accepted"){runId=id;await load(true);say("上次探索已受理，状态已更新。");}
    else if(result.state==="sealed"){localStorage.removeItem(pendingKey());say("上次未受理的请求已关闭，可以开始新探索。");render();}
    else if(result.state==="missing"){
      say("尚未确认上次是否被受理。可先关闭该请求，避免延迟提交后重复启动。");
      status.append(b("关闭未受理请求",async()=>{const answer=await api(root()+"/request-intents/"+id+"/seal",{method:"POST",body:JSON.stringify({endpoint:"assistant/turns"})});if(!current(s))return;if(answer.state==="sealed"){localStorage.removeItem(pendingKey());say("已关闭，可以重新开始。");render();}else await load(true);}));
    }else say("正在确认上次生成状态，请稍后查询。");
  }

  async function start() {
    if(sending||!material||!requireProjectWrite())return;
    if(localStorage.getItem(pendingKey())){await recover();return;}
    const docs=[...checks.querySelectorAll("input:checked")].map(n=>n.value),amount=Number(budget.value);
    if(question.value.trim().length<10){say("请填写至少 10 个字的研究问题。");question.focus();return;}
    if(!docs.length||docs.length>6){say("请选择 1–6 份起点文献。");return;}
    if(!(amount>0&&amount<=1)){say("预算应大于 0 且不超过 1 美元。");return;}
    const s=scope,key=pendingKey(), id=crypto.randomUUID();
    const payload={request_id:id,candidate_id:picker.value||null,document_ids:docs,question:question.value.trim(),constraints:constraints.value.trim(),context:note.value.trim(),max_usd:amount,max_rounds:Number(rounds.value),allow_public_search:publicSearch.checked,allow_full_text:fullText.checked,parent_version_id:parentVersion};
    localStorage.setItem(key,id);sending=true;fields.disabled=true;say("正在提交探索任务…");
    try{const run=await api(endpoint(),{method:"POST",body:JSON.stringify(payload)});if(!current(s))return;localStorage.removeItem(key);runs.unshift(run);runId=run.request_id;versionId=null;nodeIndex=0;showDiff=false;rightTab="actions";form.open=false;render();say("探索已启动。后台会自动补查和修订，刷新页面也能找回进度。");await load(true);}
    catch(e){if(!current(s))return;if(e.status>=400&&e.status<500&&![408,409].includes(e.status))localStorage.removeItem(key);say(explain(e));render();}
    finally{if(current(s)){sending=false;fields.disabled=isProjectReadOnly();}}
  }

  async function stop(run) {const s=scope;await api(endpoint()+"/"+run.request_id+"/stop",{method:"POST"});if(current(s))await load(true);}
  function supplement(run) {
    const s=scope,id=crypto.randomUUID();
    modal(run.status==="waiting_input"?"补充信息并继续探索":"补充本轮要求",body=>{
      if(run.question_for_user)body.append(t("p",run.question_for_user));
      const input=field("你的补充",t("textarea"),body);input.rows=4;input.maxLength=2000;
      const message=t("p","将在下一次分析时纳入，沿用本次总预算。","ex-note");body.append(message);
      body.append(b("提交补充",async()=>{if(!current(s))return;if(input.value.trim().length<5){message.textContent="请至少填写 5 个字。";return;}try{await api(endpoint()+"/"+run.request_id+"/feedback",{method:"POST",body:JSON.stringify({request_id:id,note:input.value.trim()})});if(!current(s))return;document.querySelector("#modal").close();await load(true);}catch(e){if(current(s))message.textContent=explain(e);}}));
    });
  }

  function render() {
    if(!tree)return;
    const run=selectedRun();
    runPicker.replaceChildren(); if(!runs.length)runPicker.append(new Option("尚未开始探索",""));
    runs.forEach(r=>runPicker.append(new Option((r.legacy?"此前探索 · ":"")+r.request.question,r.request_id)));runPicker.value=runId||"";
    mission.replaceChildren();mission.hidden=!run;
    if(run){
      const copy=t("div",undefined,"ex-mission-copy");copy.append(t("span",run.legacy?"此前保存的探索":states[run.status]||run.status,"ex-run-state"),t("h3",run.request.question));
      copy.append(t("p",run.current_action?.target_gap || (run.status==="running"?"正在分析材料，更新问题与竞争解释。":run.status==="queued"?"等待后台任务开始，刷新不会重复提交。":conclusions[run.stop_reason]||run.question_for_user||"可以查看各版本、证据，并选择假设保存。"),"ex-note"));
      const controls=t("div",undefined,"ex-mission-controls");controls.append(t("span",`${run.cost_known?"估算费用":"已计入／预留"} $${Number(run.accounted_usd||0).toFixed(6)}${run.legacy?"":` / $${Number(run.request.max_usd).toFixed(2)}`} · ${run.model_calls||0} 次调用`,"ex-note"));
      if(!run.legacy){controls.append(t("span",`补查 ${run.rounds_used||0} / ${run.request.max_rounds} 轮`,"ex-note"));if(active(run)||run.status==="waiting_input"){if(run.status!=="stopping")controls.append(b("补充要求",()=>supplement(run)),b("停止探索",()=>stop(run)));}}
      mission.append(copy,controls);
    }
    tree.replaceChildren(head("↳","问题演化","保留每一次修订与依据"));
    const pending=localStorage.getItem(pendingKey());if(pending&&!sending)tree.append(b("查询上次生成状态",recover));
    if(!run?.versions.length){tree.append(t("p",run?"第一个版本将在分析完成后出现。":"开始探索后，版本会出现在这里。","ex-tree-empty"));}
    if(run?.versions.length&&!run.versions.some(v=>v.request_id===versionId))versionId=run.versions.at(-1).request_id;
    run?.versions.forEach((v,i)=>{
      const branch=t("div",undefined,"ex-branch");branch.append(t("small",run.legacy?"此前探索":i===0?"V1 · 初始问题":`V${i+1} · 修订版本`));
      v.result.nodes.forEach((node,j)=>{const button=b("",()=>{versionId=v.request_id;nodeIndex=j;showDiff=false;render();});button.append(t("span",i===run.versions.length-1?"最新版本":"历史版本","ex-node-meta"),t("span",node.question,"ex-node-title"));button.setAttribute("aria-label",node.question);button.setAttribute("aria-current",String(versionId===v.request_id&&nodeIndex===j));button.title=node.question;branch.append(button);});tree.append(branch);
    });
    content.replaceChildren();evidence.replaceChildren();
    if(!run){content.append(t("div","填写研究问题，选择文献，Agent 会围绕关键疑点自主补查并修订。","ex-panel ex-empty"));evidence.append(head("↗","行动与依据","工具执行和文献片段会保留在这里。"));return;}
    const version=selectedVersion(run),node=version?.result?.nodes[nodeIndex];
    if(!node){const empty=t("div",undefined,"ex-panel ex-empty");empty.append(t("h3",active(run)?"正在准备第一版研究问题":states[run.status]||"暂无可展示版本"),t("p",run.events.at(-1)?.message||"任务已经保存，可以离开页面后再回来查看。"));content.append(empty);renderEvidence(run,null,null);return;}
    const q=t("div",undefined,"ex-question ex-panel"),meta=t("div",undefined,"ex-question-meta");
    meta.append(t("span","待检验问题 · 尚未核查新颖性","ex-badge"),t("span",run.legacy?"此前探索":`版本 ${run.versions.indexOf(version)+1} / ${run.versions.length}`,"ex-cost"));q.append(meta,t("h3",node.question),t("p",node.significance,"ex-significance"));
    if(version.change_reason){const change=t("div",undefined,"ex-revision-note");change.append(t("b",run.versions.indexOf(version)?"本轮调整与依据":"如何从起点收敛"),t("p",version.change_reason));q.append(change);}
    const assumption=t("div",undefined,"ex-assumption");assumption.append(t("b","待验证前提"),t("p",node.assumption));q.append(assumption);
    const i=run.versions.indexOf(version);
    if(i>0){q.append(b(showDiff?"收起版本比较":"与上一版比较",()=>{showDiff=!showDiff;render();}));if(showDiff)renderDiff(q,run.versions[i-1].result.nodes[0],node);}
    content.append(q,head("01","比较竞争假设","证据状态表示当前判断，仍需核对适用条件。"));
    const hypotheses=t("div",undefined,"ex-hypotheses");
    node.hypotheses.forEach((h,j)=>{
      const card=t("article",undefined,"ex-hypothesis"), top=t("div",undefined,"ex-hypothesis-head");top.append(t("span",`H${j+1}`,"ex-hypothesis-id"),t("h4","推测性解释"));card.append(top,t("p",h.explanation,"ex-explanation"));
      const a=version.assessments?.find(a=>a.hypothesis_index===j);
      if(a){const assessment=t("div",undefined,"ex-assessment");assessment.append(t("strong",assessmentNames[a.status]),t("p",a.reason));if(a.source_ids.length)assessment.append(b("查看关联证据",()=>{rightTab="sources";renderEvidence(run,version,node,a.source_ids);evidence.scrollIntoView({behavior:"smooth",block:"start"});}));card.append(assessment);}
      [["可观察预测",h.prediction],["反证条件",h.falsification]].forEach(([label,value])=>{const block=t("div",undefined,"ex-hypothesis-detail");block.append(t("b",label),t("p",value));card.append(block);});
      card.append(b(version.saved_candidates?.[`${nodeIndex}:${j}`]?"查看已保存候选":"以此假设保存候选",()=>save(version,nodeIndex,j),version.saved_candidates?.[`${nodeIndex}:${j}`]?"ex-saved":"ex-save"));hypotheses.append(card);
    });content.append(hypotheses);
    const experiment=t("section",undefined,"ex-panel ex-experiment");experiment.append(head("02","区分性实验","待执行 · 通过什么结果区分不同解释"));
    Object.entries({intervention:"干预",control:"对照",measurement:"测量",interpretation:"区分解释的判据",confound:"混杂与限制"}).forEach(([key,label],i)=>{const step=t("div",undefined,"ex-experiment-step"),copy=t("div");copy.append(t("b",label),t("p",node.experiment[key]));step.append(t("span",String(i+1).padStart(2,"0"),"ex-step-number"),copy);experiment.append(step);});content.append(experiment);
    const unknowns=t("details",undefined,"ex-panel ex-unknowns");unknowns.open=true;unknowns.append(t("summary",`尚待核查 · ${node.unknowns.length} 项`));const ul=t("ul");node.unknowns.forEach(value=>ul.append(t("li",value)));unknowns.append(ul);content.append(unknowns);
    const next=t("div",undefined,"ex-panel ex-next");next.append(head("03",active(run)?"Agent 正在继续探索":conclusions[run.stop_reason]||"选择下一步",run.question_for_user||run.events.at(-1)?.message||"可以保存选中的假设，接回原有候选校核流程。"));
    if(run.status==="waiting_input")next.append(b("补充信息并继续",()=>supplement(run),"ex-primary"));
    else if(!active(run))next.append(b("从这一版发起新探索",()=>continueFrom(version,node)));
    content.append(next);renderEvidence(run,version,node);
  }

  function renderDiff(parent,before,after) {
    const diff=t("div",undefined,"ex-version-diff");
    const entries=[["研究问题",before.question,after.question],["待验证前提",before.assumption,after.assumption],...[0,1,2].map(i=>[`H${i+1}`,before.hypotheses[i]?.explanation||"未设置",after.hypotheses[i]?.explanation||"已移除"]),["实验干预",before.experiment.intervention,after.experiment.intervention],["实验对照",before.experiment.control,after.experiment.control],["实验测量",before.experiment.measurement,after.experiment.measurement],["结果判据",before.experiment.interpretation,after.experiment.interpretation]];
    let count=0;for(const [label,oldValue,newValue] of entries){if(oldValue===newValue)continue;count++;const item=t("div");item.append(t("b",label),t("p","上一版："+oldValue,"ex-diff-before"),t("p","这一版："+newValue,"ex-diff-after"));diff.append(item);}if(!count)diff.append(t("p","主要问题、解释和实验保持一致；本轮可能更新了证据判断或待核查事项。","ex-note"));parent.append(diff);
  }

  function renderEvidence(run,version,node,sourceIds=null) {
    evidence.replaceChildren(head("↗","行动与依据"));
    const tabs=t("div",undefined,"ex-evidence-tabs");[ ["actions","行动记录"],["sources","文献依据"] ].forEach(([key,label])=>{const button=b(label,()=>{rightTab=key;renderEvidence(run,version,node);});button.setAttribute("aria-pressed",String(rightTab===key));tabs.append(button);});evidence.append(tabs);
    if(rightTab==="actions"){
      if(run.legacy){evidence.append(t("p","此前的手动探索没有自动工具行动记录。可在文献依据中查看当时使用的材料。","ex-note"));return;}
      if(run.current_action){const currentAction=t("div",undefined,"ex-current-action");currentAction.append(t("b","当前正在核查"),t("p",run.current_action.target_gap));evidence.append(currentAction);}
      const events=t("ol",undefined,"ex-event-list");
      [...run.events].reverse().forEach(e=>{const item=t("li");item.append(t("small",new Date(e.at).toLocaleTimeString("zh-CN",{hour:"2-digit",minute:"2-digit"})),t("h4",e.message));if(e.reason)item.append(t("p",e.reason));if(e.query)item.append(t("code",e.query));if(e.note)item.append(t("p",e.note));e.documents?.forEach(d=>item.append(t("p",d.title,"ex-event-document")));events.append(item);});evidence.append(events);return;
    }
    evidence.append(t("p","以下是本版本实际使用的节选。引文一致性校验不等于科学结论已证实。","ex-note"));
    if(!version||!node)return;
    const ids=sourceIds||node.source_ids;
    version.result.observations.filter(o=>ids.includes(o.source_id)).forEach((o,i)=>{const source=version.sources.find(s=>s.id===o.source_id),card=t("article",undefined,"ex-source-card");card.append(t("span",`线索 ${i+1} · ${source?.text_kind==="abstract"?"摘要":"文本节选"}`,"ex-source-meta"),t("h4",source?.title||o.source_id),t("p",o.observation),t("blockquote",o.quote));
      if(source){const detail=t("details");detail.append(t("summary","查看实际读取片段"),t("p",source.text),t("small",`读取 ${source.windows?.reduce((n,w)=>n+w.text.length,0)||source.text.length} / ${source.total_characters} 字符`));card.append(detail);if(source.url){try{const u=new URL(source.url);if(["https:","http:"].includes(u.protocol)){const link=t("a","打开文献来源 ↗");link.href=u.href;link.target="_blank";link.rel="noopener noreferrer";card.append(link);}}catch{}}}evidence.append(card);});
  }

  async function continueFrom(version,node) {
    const s=scope;await choose(version.request.candidate_id||"");if(!current(s))return;
    parentVersion=version.request_id;question.value=node.question;constraints.value=version.request.constraints||"";note.value="请围绕尚待核查事项继续探索，优先检查能区分竞争解释的证据。";
    checks.querySelectorAll("input").forEach(input=>input.checked=version.sources.slice(0,6).some(source=>source.id===input.value));form.open=true;question.focus();say("已带入选中的问题与材料。确认预算后开始新探索。");
  }

  async function save(version,index,hypothesis) {
    const saved=version.saved_candidates?.[`${index}:${hypothesis}`];if(saved){await showCandidate(saved);return;}if(!requireProjectWrite())return;
    const s=scope;
    modal("保存研究候选",body=>{const title=field("科学问题标题",t("textarea"),body);title.value=version.result.nodes[index].question;title.maxLength=220;
      body.append(t("p","将保存这个版本的假设、预测、实验和证据来源，之后可使用原有流程核查新颖性。"));const feedback=t("p","");feedback.setAttribute("role","status");body.append(feedback);
      const submit=b("保存候选",async()=>{if(!current(s))return;if(title.value.trim().length<10){feedback.textContent="标题至少需要 10 个字。";return;}feedback.textContent="正在保存…";
        try{const result=await api(root()+"/explorations/"+version.request_id+"/candidate",{method:"POST",body:JSON.stringify({node_index:index,hypothesis_index:hypothesis,title:title.value.trim()})});if(!current(s))return;version.saved_candidates={...version.saved_candidates,[`${index}:${hypothesis}`]:result.candidate_id};submit.hidden=true;title.disabled=true;feedback.textContent="已保存到候选方向。";body.append(b("打开已保存候选",async()=>{if(!current(s))return;document.querySelector("#modal").close();await showCandidate(result.candidate_id);}));render();}catch(e){if(current(s))feedback.textContent=explain(e);}});body.append(submit);});
  }
  async function showCandidate(id){const s=scope;await refresh();if(!current(s))return;document.querySelector("#candidate-scope").value="all";document.querySelector("#candidate-query").value="";document.querySelector("#candidate-lifecycle").value="all";document.querySelector("#candidate-gap").value="all";renderList();changeView("opportunities");await loadCard(id);}
  function onView(view){
    visible = view === "exploration";
    if(identity()!==scope){clearTimeout(timer);scope=identity();runs=[];runId=null;versionId=null;nodeIndex=0;material=null;parentVersion=null;rendered="";sending=false;loading=false;rightTab="actions";showDiff=false;build();}
    if(view!=="exploration"){clearTimeout(timer);return;}
    const s=scope;
    load(true).then(()=>{if(current(s)&&runs.length&&!question?.value.trim())form.open=false;}).catch(e=>{if(current(s))say(explain(e));});
    if(!material&&!loading){loading=true;choose("").catch(e=>{if(current(s))say(explain(e));}).finally(()=>{if(current(s))loading=false;});}
  }
  async function open(id){changeView("exploration");const s=scope;await choose(id);if(current(s)){parentVersion=null;form.open=true;question.focus();}}
  return {onView,open,reset:()=>{clearTimeout(timer);visible=false;scope="";}};
})();
