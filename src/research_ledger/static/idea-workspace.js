"use strict";
const IdeaWorkspace = (() => {
  let scope="", active=false, record=null, nodeId=null, timer=null, generation=0, sending=false, zoom=1;
  let host, header, body, notice, pendingBox;
  let reviewDraft=null;
  const h=(tag,text,cls)=>el(tag,text,cls);
  const {block:replyBody,inline:replyField}=ReplyMarkdown;
  const button=(text,fn,cls="")=>{const b=action(text,fn);b.className=cls;return b;};
  const identity=()=>JSON.stringify([state.actorId,state.project,sessionRevision]);
  const endpoint=()=>root()+"/idea-workspaces";
  const key=(project=state.project)=>"idea-workspace:"+state.actorId+":"+project;
  const selected=()=>record?.nodes.find(n=>n.id===nodeId)||record?.nodes[0];
  const busy=()=>record?.turns.some(t=>["queued","running"].includes(t.status));
  const names={user:"我的想法",ai:"AI 建议",discussed:"讨论后形成",existing:"已有探索"};
  const states={queued:"等待开始",waiting_check:"先例核查中",running:"进行中",answered:"已回复",invalid:"结果未通过核验",failed:"未完成",unknown:"费用待确认",limited:"已暂停",interrupted:"已中断",cancelled:"已停止"};
  const activities={pool:"文献检索",iterate:"扩展检索",citations:"引文检索",supplement:"补充检索",screen:"文献初筛",read:"获取正文",read_more:"补充原文",matrix:"原文对照",survey:"文献综述",identify:"研究假设"};
  function activity(t){
    if(t.check_progress)return "草稿初核";
    if(t.waiting||t.verification?.formal)return "正式反查";
    if(t.verification)return "草稿初核";
    if(t.review)return "研究综述";
    if(t.identification)return "研究假设";
    return activities[t.workflow?.steps.at(-1)]||
      ({survey:"文献调研",retrieve:"文献检索",identify:"研究假设",verify:"先例核查",review:"研究综述"})[t.activity||t.decision?.next]||
      (t.mode==="prepare"?"候选方向":"研究问题");
  }
  function progressText(t){
    const c=t.check_progress;
    if(c)return c.criteria_ready?"草稿初核 · 已比对 "+c.compared+"/"+c.total+" 篇文献":"草稿初核 · 正在确定核查标准";
    if(t.waiting?.stage)return t.waiting.stage+" · 已比对 "+t.waiting.compared+" 篇文献";
    return activity(t)+" · "+states[t.status];
  }
  const errors={idea_confirmation_expired:"当前没有待确认的反查，请先指定已保存的候选编号。",idea_receipt_mismatch:"任务回执与原版本不一致，请重新核对本轮材料。",idea_verification_scope:"当前范围不允许扩大检索，请核对所选材料和授权。",idea_draft_expired:"草稿版本已变化，请重新选择。",idea_recheck_busy:"此候选已有反查在途，请先查看进度。",candidate_version_conflict:"候选已有更新，请刷新后核实版本。",idea_selection_expired:"线索或材料已变化，请使用当前诊断。",idea_adopt_first:"请先采纳这个新问题。",idea_hypothesis_required:"请明确选择一条核心假设。",idea_unsettled_call:"上一笔调用费用待核实，未重复发起。",idea_choice_expired:"该选项已过期，请查看当前问题下的最新条件。",idea_material_changed:"指定材料已变化，请重新选择。",idea_node_changed:"这个问题已更新，请刷新后针对新版继续。",idea_turn_busy:"上一条消息还在处理中。",model_not_configured:"请点击对话输入框下方的“配置模型”。",model_egress_disabled_for_project:"当前课题未允许发送材料给模型，请先检查课题权限。",idea_node_parked:"这个问题已搁置，请先恢复探索。",idea_candidate_not_ready:"请先整理候选并查看预览。",idea_question_too_short:"请用至少 5 个字描述问题。"};
  function say(text,error=false){if(notice){notice.textContent=text;notice.className="idea-notice"+(error?" error":"");}}
  function remember(){if(record)sessionStorage.setItem(key(),JSON.stringify({id:record.id,node:nodeId}));}
  function dialog(title){const d=h("dialog",undefined,"idea-dialog");const top=h("header");top.append(h("h2",title),button("关闭",()=>d.close(),"idea-quiet"));d.append(top);document.body.append(d);d.addEventListener("close",()=>d.remove());d.showModal();return d;}
  function alive(s){return s===identity()&&s===scope;}
  function selectNode(id){nodeId=id;remember();render();}
  function stored(name){try{return JSON.parse(sessionStorage.getItem(name)||"null");}catch{return null;}}
  function pending(){return stored(key()+":pending");}
  function renderPending(){
    pendingBox.replaceChildren();
    const request=pending();
    if(request&&!sending)pendingBox.append(h("span","上次提交尚未确认。可用同一个请求编号核实，避免重复执行。"),
      button("核实上次提交",()=>submit(request.path,request.data)));
  }
  async function submit(path,data){
    if(sending||!requireProjectWrite())return null;
    const p=pending();if(p&&(p.path!==path||JSON.stringify(p.data)!==JSON.stringify(data))){say("请先核实上次提交，再进行新操作。",true);return null;}
    const s=scope,storage=key()+":pending";sending=true;sessionStorage.setItem(storage,JSON.stringify({path,data}));renderPending();
    try{
      const result=await api(path,{method:"POST",body:JSON.stringify(data)});
      sessionStorage.removeItem(storage);if(!alive(s))return null;
      nodeId=result.receipts?.[data.request_id]?.node_id||nodeId;
      receive(result);return result;
    }catch(e){if(alive(s)){if(e.status&&e.status<500)sessionStorage.removeItem(storage);say(errors[e.code]||e.message,true);}return null;
    }finally{if(alive(s)){sending=false;renderPending();}}
  }
  function schedule(){clearTimeout(timer);if(active&&record&&(busy()||record.turns.some(t=>t.status==="waiting_check")))timer=setTimeout(()=>load(record.id),2200);}
  async function load(id){
    const s=scope,rev=++generation;
    try{
      const r=await api(endpoint()+"/"+id);
      if(!alive(s)||rev!==generation)return;
      receive(r);
    }catch(e){
      if(!alive(s)||rev!==generation)return;
      if(e.code==="idea_not_found"){ConversationDesk.forgetThread(state.project,id);return;}
      say(e.message,true);
      if(!record)body.replaceChildren(button("重新读取对话",()=>load(id)));
    }
  }
  function showLatestReply(thread){
    const guide=thread.querySelector(":scope > .idea-message.ai:last-child > .research-guide");
    const jump=guide?.querySelector(".guide-jump");
    if(jump)jump.hidden=guide.offsetHeight<=thread.clientHeight;
    // Start long answers at the conclusion. Short answers still fit above the composer.
    thread.scrollTop=guide?guide.offsetTop-12:thread.scrollHeight;
  }
  function receive(next){
    const request=pending();
    if(request?.path===endpoint()+"/"+next.id+"/chat"&&next.turns.some(t=>t.id===request.data.request_id)){
      sessionStorage.removeItem(key()+":pending");
      renderPending();
    }
    const turn=next.turns.at(-1);
    if(record?.id===next.id&&!busy()&&record.turns.some(t=>t.status==="waiting_check")
       &&record.events.length===next.events.length&&record.turns.length===next.turns.length
       &&record.turns.every((t,i)=>t.id===next.turns[i].id&&t.status===next.turns[i].status&&JSON.stringify(t.waiting)===JSON.stringify(next.turns[i].waiting))){
      schedule();return;
    }
    // When a selection settles, the parent card must also update its available actions.
    const pendingReply=record?.id===next.id&&busy()&&!turn?.review&&record.turns.at(-1).id===turn?.id
      &&!turn.verification&&(!turn.check_progress||["queued","running"].includes(turn.status))
      &&(!turn.automatic||["queued","running"].includes(turn.status))
      &&(["queued","running"].includes(turn.status)||!record.turns.some(t=>t.identification?.design_audit?.issues?.length))
      &&record.events.length===next.events.length;
    record=next;
    if(!record.nodes.some(n=>n.id===nodeId))nodeId=turn?.node_id||record.nodes[0].id;
    remember();say("");
    if(pendingReply){
      // Only the active reply changes. Leave the reader's tree, evidence and draft in place.
      const thread=body.querySelector(".idea-thread"),top=thread.scrollTop;
      const ai=thread.querySelector(".idea-message.ai[data-running]");
      const follow=thread.scrollHeight-top-thread.clientHeight<32&&!thread.querySelector("details[open]");
      if(busy())ConversationDesk.updateResearch(record);
      else ConversationDesk.display(record);
      if(ai)renderReply(ai,turn,selected(),true);
      researchPath(body.querySelector(".research-path"),selected());
      if(!busy()){
        const panel=body.querySelector(".idea-chat-panel");
        panel.dataset.waiting="false";
        panel.querySelector(".idea-stop")?.remove();
        const send=panel.querySelector("[data-send]"),prepare=header.querySelector(".idea-prepare");
        if(send){
          send.hidden=false;
          composerGuide(send.form,ai?turn:null,ai);
        }
        if(prepare)prepare.hidden=false;
        renderIdeaAccess();
      }
      if(follow)showLatestReply(thread);
      else thread.scrollTop=top;
    }else render();
    if(pendingReply && !busy() && (turn.guide?.searches || turn.survey || turn.retrieval || turn.verification))
      refresh({background:true}).catch(error=>say(error.message,true));
    schedule();
  }
  function build(){
    host=document.querySelector("#idea-host");host.replaceChildren();
    header=h("header",undefined,"idea-header");notice=h("p",undefined,"idea-notice");notice.setAttribute("role","status");
    pendingBox=h("div",undefined,"idea-pending");body=h("div",undefined,"idea-body");host.append(header,notice,pendingBox,body);renderPending();
  }
  async function refreshMaterials(candidate, newDraft=false) {
    const form=body?.querySelector(".idea-start-form");
    if(!form||record||!alive(scope))return;
    const s=scope,go=form.querySelector("button[type=submit]");
    try{
      const m=await api(root()+"/agent-explorations/materials"+(candidate?"?candidate_id="+candidate.id:""));
      if(!alive(s)||!form.isConnected)return;
      ConversationDesk.materials(m.documents,newDraft);
      go.dataset.ideaSubmit="";
      renderIdeaAccess();
    }catch(e){
      if(alive(s)&&form.isConnected){
        say("未能读取可选论文。"+e.message,true);
        notice.append(button("重试",()=>{say("");return refreshMaterials(candidate,newDraft);}));
      }
    }
  }
  const reportDownloads={
    pdf:["正式报告 PDF","Research_Report.pdf"],md:["可编辑报告 Markdown","Research_Report.md"],
    xlsx:["文献矩阵 Excel","Literature_Matrix.xlsx"],bib:["参考文献 BibTeX","References.bib"],
    csv:["证据映射 CSV","Evidence.csv"],json:["结构化数据 JSON","Research_Gaps.json"],
    zip:["完整研究资料包","Research_Package.zip"]
  };
  let reader=null;
  async function exportReport(format,version="",status=say){
    const s=scope,id=record.id;
    status("正在生成"+reportDownloads[format][0]+"…");
    try{
      const blob=await api(endpoint()+"/"+id+"/report?format="+format+(version?"&snapshot_id="+version:""),{},"blob");
      if(!alive(s)||record?.id!==id)return;
      const link=h("a");
      link.href=URL.createObjectURL(blob);
      link.download=reportDownloads[format][1];
      link.click();
      setTimeout(()=>URL.revokeObjectURL(link.href),1000);
      status("已生成 "+link.download);
    }catch(e){
      if(alive(s)&&record?.id===id)status(e.code==="idea_report_changed"?"报告已更新，请重新打开后下载。":errors[e.code]||e.message,true);
    }
  }
  function reportFigure(data){
    const figure=h("figure",undefined,"report-figure "+data.kind);
    figure.setAttribute("aria-label",data.title);
    for(const row of data.rows){
      const band=h("div");
      if(data.kind==="routes"){
        row.forEach((value,i)=>{
          const step=h("div");
          step.append(h("strong",["任务","方法","结果"][i]),h("span",value));band.append(step);
        });
      }else band.append(h("strong",row[0]),h("span",row[1]));
      figure.append(band);
    }
    return figure;
  }
  function citation(source,label){
    const open=button(label,()=>ConversationDesk.readAlong(source.source_id,source.quote,true,source),"paper-citation");
    open.title="定位原文 · "+source.title;
    return open;
  }
  function appendCitations(container,refs,evidence){
    for(const ref of refs){
      const entry=evidence.find(e=>e.passage_id===ref);
      const label="〔"+ref+"〕";
      container.append(entry?citation(entry,label):h("small",label));
    }
  }
  function answerText(turn){
    const info=turn.identification,audit=info?.design_audit;
    if(audit?.issues?.length){
      return replyBody("实验设计有 **"+audit.issues.length+" 处问题**需要修订。");
    }
    if(info?.state==="zero"){
      const clue=info.diagnosis?.clues.find(c=>c.key===info.selected_clue);
      if(info.scope_audit?.blockers.length)return replyBody(info.scope_audit.blockers[0]);
      if(clue&&!info.revision&&!info.scope_audit){
        const reason=info.stop_reason?.split(/[。\n]/,1)[0];
        if(reason&&reason.length<=80&&!/按规则|按要求|推导|返回|草稿|输出/.test(reason))return replyBody(reason+"。");
        return replyBody("**待验证**　"+clue.unknown);
      }
    }
    if(info?.pattern_review)return replyBody("**"+info.selected_clue+"**　"+info.pattern_review.innovation.move);
    if(turn.retrieval?.deliverable==="records"){
      const result=turn.retrieval,count=result.records.length;
      const auth=result.attempts.some(a=>a.source==="yila"&&["not_configured","authorization_expired"].includes(a.status));
      const summary=count?"找到 **"+count+" 条文献记录**，尚未核对正文。":"未找到可用的文献记录。";
      return replyBody(summary+(auth?"请在设置中完成 Yila 授权。":turn.receipt.status!=="completed"?"检索范围不完整。":""));
    }
    const s=turn.survey;
    if(s?.stage==="read"&&s.matrix&&turn.status==="answered"&&!turn.identification){
      const count=s.matrix.rows.length;
      const verified=s.verified_tables;
      const summary="已对照 **"+count+" 篇论文**的正文"+(turn.evidence.length?"，整理出 **"+turn.evidence.length+" 条原文依据**":"")+"。";
      return replyBody(summary+(verified==null?"":verified===0?
        "\n\n还没找到关键实测值在原表中的位置，暂时无法核实这些数值。":
        "\n\n其中 **"+verified+" 篇**的关键实测值已核对到原表。"));
    }
    const message=info?.missing?.length?turn.reply.message.split("\n仍需核实：")[0]:turn.reply.message;
    const content=replyBody(turn.verification
      ?message.replace(/^((?:基线实验（P1）|核心主张（P2）)· [\p{Script=Han}]+)。/gmu,"**$1**。")
      :message);
    if(!turn.evidence.length||!/(?:S\d+\.P|E)\d+/.test(message))return content;
    const entries=new Map(turn.evidence.map(e=>[e.passage_id,e]));
    const walker=document.createTreeWalker(content,NodeFilter.SHOW_TEXT),nodes=[];
    while(walker.nextNode())if(!walker.currentNode.parentElement.closest("a,code,pre"))nodes.push(walker.currentNode);
    for(const node of nodes){
      const parts=node.data.split(/(\b(?:S\d+\.P|E)\d+\b)/);
      if(parts.some(id=>entries.has(id)))node.replaceWith(...parts.map(id=>entries.has(id)?citation(entries.get(id),id):id));
    }
    return content;
  }
  function linkEvidence(article,back,entries,dialog){
    const targets=new Map();
    for(const mark of article.querySelectorAll("p > strong:first-child")){
      if(/^E\d+$/.test(mark.textContent)&&mark.parentElement.nextElementSibling?.tagName==="BLOCKQUOTE")
        targets.set(mark.textContent,mark.parentElement);
    }
    const nodes=document.createTreeWalker(article,NodeFilter.SHOW_TEXT),links=[];
    while(nodes.nextNode()){
      const node=nodes.currentNode;
      if(!node.parentElement.closest("blockquote,a")&&/〔[^〕]*E\d+/.test(node.data))links.push(node);
    }
    for(const node of links){
      const parts=node.data.split(/(〔[^〕]*〕)/g);
      const output=document.createDocumentFragment();
      for(const part of parts){
        if(!part.startsWith("〔")){output.append(part);continue;}
        output.append("〔");
        part.slice(1,-1).split("、").forEach((id,i)=>{
          if(i)output.append("、");
          const source=entries[id];
          if(source){
            const mark=button(id,()=>{
              dialog.close();
              return ConversationDesk.readAlong(source.source_id,source.quote,true,source);
            },"report-ref");
            mark.title="定位论文原文 "+id;
            output.append(mark);
            return;
          }
          const target=targets.get(id);
          if(!target){output.append(id);return;}
          const mark=button(id,()=>{
            article.querySelector(".report-cited")?.classList.remove("report-cited");
            target.classList.add("report-cited");
            target.tabIndex=-1;target.focus({preventScroll:true});
            target.scrollIntoView({block:"center"});
            back.hidden=false;
            back.onclick=()=>{mark.focus({preventScroll:true});mark.scrollIntoView({block:"center"});back.hidden=true;};
          },"report-ref");
          mark.title="查看原文 "+id;output.append(mark);
        });
        output.append("〕");
      }
      node.replaceWith(output);
    }
  }
  async function readReport(){
    const s=scope,id=record.id;
    const d=dialog("研究报告");
    reader=d;
    d.id="research-report";
    d.addEventListener("close",()=>{if(reader===d)reader=null;});
    const status=h("div","正在核对会话与证据版本…","report-status");
    status.setAttribute("role","status");d.append(status);
    let view;
    try{view=await api(endpoint()+"/"+id+"/report?format=view");}
    catch(error){status.textContent=errors[error.code]||error.message;return;}
    if(!alive(s)||record?.id!==id||!d.open){d.close();return;}
    const nav=h("nav"),main=h("div",undefined,"report-layout");
    nav.setAttribute("aria-label","报告目录");
    const printedAt=new Date(view.metadata.generated_at).toLocaleString("zh-CN",{dateStyle:"medium",timeStyle:"short"});
    const article=replyBody(view.markdown.replace(view.metadata.generated_at,printedAt),"report-paper");
    article.tabIndex=0;article.setAttribute("role","document");
    article.setAttribute("aria-label",view.metadata.question);
    const diagrams=[...article.querySelectorAll("pre")].filter(pre=>/^flowchart (LR|TD)\n/.test(pre.textContent));
    view.figures.forEach((figure,i)=>diagrams[i].replaceWith(reportFigure(figure)));
    const chapters=[...article.querySelectorAll("h2")];
    const contents=chapters.map((title,i)=>{
      const go=button(title.textContent,()=>{
        if(i===0)article.scrollTop=0;else title.scrollIntoView({block:"start"});
      });
      nav.append(go);return go;
    });
    function follow(){
      const top=article.getBoundingClientRect().top+55;
      const page=article.scrollHeight-article.scrollTop-article.clientHeight<2?chapters.length-1:
        Math.max(0,chapters.findLastIndex(x=>x.getBoundingClientRect().top<=top));
      contents.forEach((b,i)=>b.setAttribute("aria-current",i===page?"location":"false"));
    }
    const toolbar=h("div",undefined,"report-actions");
    const back=h("button","返回引用处","report-back");back.type="button";back.hidden=true;
    const formats=h("select");
    formats.setAttribute("aria-label","选择下载格式");
    for(const [key,[label]] of Object.entries(reportDownloads))if(key!=="zip")formats.append(new Option(label,key));
    const download=async format=>{
      const controls=toolbar.querySelectorAll("button,select");
      controls.forEach(b=>b.disabled=true);
      await exportReport(format,view.metadata.snapshot_id,message=>status.textContent=message);
      controls.forEach(b=>b.disabled=false);
    };
    toolbar.append(back,formats,button("下载",()=>download(formats.value)),
      button("完整资料包 ZIP",()=>download("zip"),"report-bundle"));
    const top=d.querySelector("header");
    top.insertBefore(toolbar,top.lastElementChild);
    linkEvidence(article,back,view.evidence,d);
    main.append(nav,article);d.insertBefore(main,status);
    status.textContent="版本 "+view.metadata.snapshot_id.slice(0,12)+"　点击正文中的证据编号可回查引文。";
    article.addEventListener("scroll",follow,{passive:true});follow();
  }
  const undecided=/不确定|不清楚|没想好/;
  function guideTarget(control,label,hint){
    control.dataset.guideLabel=label;
    control.dataset.guideHint=hint;
    return control;
  }
  function focusStep(control){
    const card=control.closest("details");
    if(card)card.open=true;
    const question=control.closest(".guide-next");
    if(question)question.scrollIntoView({block:"start"});
    else control.scrollIntoView({block:"center"});
    control.focus({preventScroll:true});
  }
  function sendPrompt(form,message){
    const input=form.querySelector("textarea");
    if(form.dataset.importing)return input.focus();
    if(sending||busy())return say("请等待当前回复完成，或先停止本次回复。",true);
    input.value=message;
    input.dispatchEvent(new Event("input"));
    const send=form.querySelector("button[type=submit]");
    if(send.disabled)return input.focus();
    form.requestSubmit(send);
  }
  const corePapers=s=>s.pool.filter(p=>p.rank>0&&p.rank<=5).sort((a,b)=>a.rank-b.rank);
  const readPrompt=count=>"从这份文献池精读 "+count+" 篇核心论文，横向比较并核对原表。";
  function composerGuide(form,turn,reply){
    const input=form.querySelector("textarea"),guide=form.querySelector(".composer-guide");
    guide.replaceChildren();
    guide.hidden=!!input.value.trim()||!!busy();
    if(busy()){
      input.placeholder="输入后续问题…";
      return;
    }
    const shortcut=(label,text,cls)=>button(label,()=>sendPrompt(form,text),cls);
    input.placeholder="询问后续问题或补充条件…";
    const node=selected(),step=record?.next_steps?.[node?.id];
    const origin=step&&record.turns.find(t=>t.id===step.turn_id);
    const panel=origin&&origin.id!==turn?.id?body.querySelector('[data-turn-id="'+origin.id+'"]'):reply;
    const checked=(origin||turn)?.verification;
    const draft=checked&&!checked.formal&&!checked.can_revise?checked.draft_version:node?.draft_ref?.version_id;
    const target=reply?.querySelector("[data-guide-hint]:enabled")||reply?.querySelector("summary[data-guide-hint]")||
      (draft&&body.querySelector('[data-draft-version="'+draft+'"] [data-guide-hint]:enabled'))||
      panel?.querySelector("[data-guide-hint]:enabled");
    const poolId=record?.reading_pools?.[node?.id];
    const needsChoice=turn?.guide?.follow_up||turn?.check_confirmation||
      (node?.saved_choice&&origin?.identification?.drafts.some(d=>d.version_id===node.saved_choice.version_id));
    if(!record){
      guide.hidden=true;
      input.placeholder="描述研究问题，或添加参考文献…";
    }else if(turn?.decision?.next==="ask"&&turn.decision.question_slot==="research_topic"){
      guide.append(h("span","请补充研究对象或主题。"));
      input.placeholder="例如，弱光下的机器人分拣";
    }else if(step?.evidence_question&&!needsChoice){
      const fill=(label,text)=>button(label,()=>{
        if(input.value.trim()||form.dataset.importing)return input.focus();
        input.value=text;
        input.dispatchEvent(new Event("input"));
        input.focus();
      });
      const question=step.evidence_question.replace(/^S\d+\s*的\s*/,"");
      guide.append(fill("查找相关文献","搜索论文："+question),
        fill("设计对照实验","只讨论：针对「"+step.experiment_topic+"」，如何设计最小对照实验来回答「"+question+"」？请明确两组的唯一区别、共同样本、评价指标和判断标准。"));
      input.placeholder="补充材料或提出问题…";
    }else if(origin?.review?.sentences&&!needsChoice&&!turn?.candidates?.length){
      if(origin.review.state==="current"){
        guide.append(h("span","综述已生成。","step-hint"),
          button("查看研究报告",readReport,"step-action"));
      }else{
        guide.append(h("span","此版综述已暂停引用。请核对受影响的主张与原始文献。","step-hint"),
          button("查看历史稿",()=>openResult(origin.id,"review")));
      }
    }else if(step?.design_clue&&!needsChoice&&!poolId){
      guide.append(h("span","请说明对照组、共同样本和主要指标。","step-hint"),button("补充 "+step.design_clue+" 实验条件",
        ()=>proposeDesign(origin),"step-action"));
      input.placeholder="输入实验条件或其他问题…";
    }else if(step?.label&&!needsChoice&&!poolId){
      const hint=h("span",undefined,"step-hint");
      const check=origin?.check_progress;
      const draftCheck=panel?.querySelector(".draft-check");
      if(draftCheck&&origin.identification?.state==="draft"){
        hint.append("仅核对已读文献，不保存候选。",h("small","按模型用量计费"));
        guide.append(hint,button("查看初核选项",()=>focusStep(draftCheck)));
      }else{
        if(check&&check.compared<check.total)hint.append(h("strong","剩余 "+(check.total-check.compared)+" 篇待核查"));
        else if(!check)hint.append(step.hint);
        hint.append(h("small","按模型用量计费"));
        guide.append(hint,button(step.label,()=>chat(step.label,"discuss",undefined,undefined,undefined,
          undefined,undefined,undefined,step.turn_id),"step-action"));
      }
    }else if(target&&(needsChoice||!poolId)){
      const hint=h("span",target.dataset.guideHint,"step-hint");
      guide.append(hint,button(target.dataset.guideLabel,()=>{
        form.querySelector(".composer-feedback").textContent="";
        focusStep(target);
      }));
      if(turn?.guide?.follow_up){
        hint.className="composer-question";
        hint.title=hint.textContent;
        const word=turn.guide.follow_up.options.join("\n").match(undecided)?.[0]||"不确定";
        input.placeholder="输入回答，或选择「"+word+"」等选项…";
      }
    }else if(step&&!step.label){
      if((origin.status==="answered"&&origin.identification)||origin.status==="waiting_check"||origin.status==="cancelled"){
        guide.hidden=true;
        return;
      }
      guide.append(h("span",step.hint,"step-hint"));
      if(origin.status==="unknown")guide.append(shortcut("查看调用费用","查看调用费用"));
      else guide.append(button("查看相关记录",()=>openResult(origin.id,
        origin.review?"review":origin.verification?"verification":"analysis")));
    }else if(poolId){
      const source=record.turns.find(t=>t.id===poolId);
      const core=corePapers(source.survey);
      guide.append(
        h("span","对照核心论文的实验方法和结果。","step-hint"),
        button("精读 "+core.length+" 篇核心论文",()=>chat(readPrompt(core.length),"discuss"),"shortcut-next"),
        button("查看清单",()=>{
          const list=dialog("优先精读的 "+core.length+" 篇");
          list.append(h("p",source.survey.primary_count+" 篇通过目标年份初筛，早期先例另计。"));
          for(const p of core){
            list.append(h("p","["+p.number+"] "+p.title+(p.earlier?"（早期先例）":"")));
            if(p.reason)list.append(h("small","初筛理由　"+p.reason));
          }
        },"shortcut-progress"));
      guide.firstChild.append(h("small","获取正文，按模型用量计费"));
    }else{
      guide.append(
        shortcut("研究建议","根据已有信息，我下一步可以先做什么？请说明原因，暂不新增检索。","shortcut-next"),
        shortcut("查看进度","当前进度","shortcut-progress"));
    }
  }
  const toolPrefix=/^(?:搜索论文|找论文|只查题录|检索课题库|多源检索|建立文献池|自主迭代检索|跨论文变量发现|诊断科研瓶颈|发现方向|文献综述|现象与疑问|跨领域启发)[：:]\s*/;
  const currentTopic=()=>selected()?.question.replace(toolPrefix,"").trim()||"";
  async function uploadFiles(form,files){
    if(!files.length||!requireProjectWrite())return;
    if(files.length+ConversationDesk.selected().length>6)return say("每次最多附加 6 份材料，请减少选择或先移除附件。",true);
    const s=scope,failures=[];
    form.dataset.uploading="true";
    renderIdeaAccess();
    try{
      for(const file of files){
        say("正在上传并读取 "+file.name+"…");
        try{
          const doc=await api(root()+"/documents/upload",{method:"POST",body:file,
            headers:{"Content-Type":"application/octet-stream","X-File-Name":encodeURIComponent(file.name)}});
          if(!alive(s)||!form.isConnected)return;
          ConversationDesk.attach(doc);
        }catch(error){
          if(!alive(s)||!form.isConnected)return;
          failures.push(file.name+" · "+error.message);
        }
      }
      if(failures.length<files.length)await refresh({background:true});
      if(!alive(s)||!form.isConnected)return;
      say(failures.join("；")||"已保存到课题。点击附件上的 × 可将它从本条消息移除。",!!failures.length);
      form.querySelector("textarea").focus();
    }catch(error){
      if(alive(s)&&form.isConnected)say(error.message,true);
    }finally{
      delete form.dataset.uploading;
      if(alive(s)&&form.isConnected)renderIdeaAccess();
    }
  }
  function composerBar(form,input,send){
    const bar=h("div",undefined,"idea-compose-bar");
    if(input){
      const attachments=h("div",undefined,"desk-attachments");
      attachments.setAttribute("aria-label","已选材料");
      form.append(attachments);
      const picker=h("input");
      picker.type="file";picker.hidden=true;picker.multiple=true;
      picker.accept=".pdf,.txt,.md,.csv,.tsv,.json";
      picker.onchange=()=>{
        const files=Array.from(picker.files);
        picker.value="";
        return uploadFiles(form,files);
      };
      const upload=button("",()=>picker.click(),"desk-plus");
      upload.title="上传文件到当前课题（PDF、TXT、Markdown、CSV、TSV、JSON）";
      upload.setAttribute("aria-label","上传文件");
      form.append(picker);
      bar.append(upload);
    }
    const menu=(id,label,cls,title)=>{
      const toggle=h("button",label,cls),panel=h("div",undefined,"composer-menu");
      toggle.type="button";toggle.title=title;
      toggle.setAttribute("aria-label",title);
      toggle.setAttribute("popovertarget",id);
      if(id==="composer-tools")toggle.setAttribute("aria-keyshortcuts","Control+k Meta+k");
      panel.id=id;
      panel.setAttribute("popover","auto");
      panel.setAttribute("role","group");
      panel.setAttribute("aria-label",title);
      panel.onbeforetoggle=e=>{
        if(e.newState!=="open")return;
        const rect=toggle.getBoundingClientRect();
        const above=rect.top>window.innerHeight-rect.bottom;
        const rightAligned=id==="composer-models";
        const width=Math.min(rightAligned?340:356,window.innerWidth-20);
        panel.style.width=width+"px";
        const left=rightAligned?rect.right-width:rect.left;
        panel.style.left=Math.max(10,Math.min(left,window.innerWidth-width-10))+"px";
        panel.style.top=above?"auto":rect.bottom+6+"px";
        panel.style.bottom=above?window.innerHeight-rect.top+6+"px":"auto";
        panel.style.maxHeight=(above?rect.top:window.innerHeight-rect.bottom)-18+"px";
      };
      bar.append(toggle,panel);
      return panel;
    };
    const tools=input?menu("composer-tools","功能选择","desk-tools","功能选择"):
      menu("composer-tools","导出资料","desk-browse","导出资料");
    const search=h("input");
    search.type="search";search.autocomplete="off";search.placeholder="搜索功能";
    search.setAttribute("aria-label",search.placeholder);
    const searchBar=h("div",undefined,"command-search");
    searchBar.append(search,h("kbd","Ctrl K"));
    tools.append(searchBar);
    const tool=(label,fn,keywords="",cls="")=>{
      const item=button(label,()=>{
        if(tools.matches(":popover-open"))tools.hidePopover();
        return fn();
      },cls);
      item.dataset.command=label;
      item.dataset.keywords=keywords;
      tools.append(item);
    };
    if(input){
      const prompt=(label,prefix,keywords,cls)=>tool(label,()=>{
        const topic=input.value.trim().replace(toolPrefix,"")||currentTopic();
        sendPrompt(form,prefix+topic);
      },keywords,cls);
      tools.append(h("small",record?"选择后发送，留空则使用当前问题。":"输入主题后选择功能即可发送。","command-hint"));
      tools.append(h("small","文献检索","command-group desk-collect"));
      prompt("搜索论文","搜索论文：","找论文 只查题录 检索 文献 摘要 不下载","desk-collect");
      prompt("多源检索","多源检索：","OpenAlex arXiv Crossref DBLP OpenReview","desk-collect");
      prompt("建立文献池","建立文献池：","初筛 补检","desk-collect");
      prompt("自主迭代检索","自主迭代检索：","多轮 检索 新术语 相似论文","desk-collect");
      prompt("写文献综述","文献综述：","建池 精读 草稿","desk-collect");
      tools.append(h("small","研究分析","command-group desk-discover"));
      prompt("跨论文变量发现","跨论文变量发现：","变量表 证据矩阵 假设","desk-discover");
      prompt("诊断科研瓶颈","诊断科研瓶颈：","已有工作 未解问题 创新模式","desk-discover");
      prompt("发现方向","发现方向：","问题 空白 反证","desk-discover");
      prompt("现象与疑问","现象与疑问：","观察 解释 条件","desk-conditions");
      prompt("跨领域启发","跨领域启发：","方法 迁移 类比","desk-discover");
      tools.append(h("small","课题资料","command-group desk-materials"));
      tool("查看候选方向",()=>{
        if(record)return chat("查看候选方向","discuss");
        if(input.value.trim()||ConversationDesk.selected().length)return say("请先保留或发送已填写的问题和附件。",true);
        sendPrompt(form,"查看候选方向");
      },"复核 先例 假设 研究方向","desk-materials");
      tool("导入原文",importText,"导入 摘要 原文","desk-attach-source");
      tool(record?"阅读课题文件":"选择课题文件",()=>ConversationDesk.selectFiles(),"材料 文件 论文",record?"desk-materials":"desk-attach");
    }
    if(record){
      tools.append(h("small","快捷导出","command-group desk-evidence"));
      tool("下载完整资料包（ZIP）",()=>exportReport("zip"),"研究报告 PDF Excel CSV BibTeX 下载","desk-evidence");
      tool("导出研究报告（Markdown）",()=>exportReport("md"),"下载 报告 科研空白 研究提案 md","desk-evidence");
      tool("导出研究数据（JSON）",()=>exportReport("json"),"下载 报告 科研空白 研究提案 证据","desk-evidence");
    }
    tools.append(h("small","没有匹配的功能。","command-empty"));
    if(!input)return bar;
    menu("composer-models","配置模型","desk-model","切换模型");
    const guide=h("div",undefined,"composer-guide"),feedback=h("p",undefined,"composer-feedback");
    guide.id="composer-guide";guide.setAttribute("role","status");
    feedback.id="composer-feedback";feedback.setAttribute("role","status");
    input.setAttribute("aria-describedby","composer-guide composer-feedback");
    bar.append(send);
    form.append(guide,feedback,input,bar);
    const validate=()=>{
      const value=input.value.trim();
      guide.hidden=!form.dataset.importing&&(!!value||send.hidden||!guide.children.length);
      let hint="",topic="";
      if(!form.dataset.importing&&value){
        if(!value.replace(toolPrefix,"")){
          if(value.startsWith("现象与疑问"))hint="写下实际观察到的现象，以及它和预期有什么不同。";
          else if(value.startsWith("跨领域启发"))hint="写下想借用的方法，以及你想用它解决的问题。";
          else {
            hint="在冒号后补一个主题，例如「弱光下的机器人分拣」。";
            topic=currentTopic();
          }
        }else if(record&&/^(添加问题|修改问题)[：:]\s*.{0,4}$/su.test(value))hint="在冒号后用至少 5 个字写出研究问题。";
      }
      feedback.textContent=hint;
      if(topic)feedback.append(button("沿用当前问题并发送",()=>sendPrompt(form,value+topic)));
      input.setCustomValidity(hint);
    };
    if(input.value)validate();
    input.addEventListener("input",()=>{
      validate();
      if(!sending)ConversationDesk.updateSend(send,input);
    });
    return bar;
  }
  function importText(){
    const form=body.querySelector(".idea-start-form, .idea-composer");
    if(!form||form.dataset.uploading||busy()||sending||!requireProjectWrite())return;
    const input=form.querySelector(":scope > textarea");
    if(form.dataset.importing)return input.focus();
    const guide=form.querySelector(".composer-guide"),feedback=form.querySelector(".composer-feedback");
    const oldGuide=[...guide.childNodes];
    const oldValue=input.value,oldLimit=input.maxLength,oldPlaceholder=input.placeholder;
    const steps=[
      ["title","先填写材料标题，按回车继续。","输入或粘贴论文标题",1000],
      ["url","粘贴来源链接。只保存链接，不会自动访问。","粘贴以 https:// 或 http:// 开头的完整网址",500],
      ["license_note","说明材料来源或使用许可。","例如，从作者公开的项目主页获取",1000],
      ["text","粘贴原文，按回车保存到课题。默认保存为摘录。","如需保存全文或摘要，请在首行写「全文」或「摘要」，按 Shift + Enter 换行后粘贴内容。",200000],
    ];
    const material={kind:"paper"},s=scope;
    let index=0;
    form.dataset.importing="true";
    const restore=()=>{
      delete form.dataset.importing;
      form.removeEventListener("submit",advance,true);
      guide.replaceChildren(...oldGuide);
      input.value=oldValue;input.maxLength=oldLimit;input.placeholder=oldPlaceholder;
      input.dispatchEvent(new Event("input"));say("");input.focus();
    };
    const ask=()=>{
      const [,prompt,example,limit]=steps[index];
      input.maxLength=limit;input.value="";input.placeholder=example;
      guide.replaceChildren(h("span","导入原文 "+(index+1)+"/"+steps.length+" · "+prompt),button("取消导入",restore));
      input.dispatchEvent(new Event("input"));input.focus();
    };
    async function advance(event){
      event.preventDefault();event.stopImmediatePropagation();
      if(input.disabled||!input.value.trim())return;
      const key=steps[index][0],value=input.value.trim();
      if(value==="取消导入")return restore();
      if(key==="url"&&!ConversationDesk.sourceLink(value)){
        feedback.textContent="请补全来源链接，网址应以 http:// 或 https:// 开头。";input.focus();return;
      }
      if(key!=="text"){material[key]=value;index++;ask();return;}
      const label=input.value.match(/^(全文|摘要)(?:\r?\n|$)/);
      material.external_id=material.url;
      material.text_kind=label?(label[1]==="全文"?"full_text":"abstract"):"manual_excerpt";
      material.text=input.value.slice(label?.[0].length||0);
      if(!material.text.trim()){
        feedback.textContent="还缺少正文。请在标记后按 Shift + Enter 换行，再粘贴内容。";input.focus();return;
      }
      input.disabled=true;
      guide.replaceChildren(h("span","正在保存原文…"));
      try {
        const saved=await api(root()+"/documents",{method:"POST",body:JSON.stringify(material)});
        if(!alive(s)||!form.isConnected)return;
        ConversationDesk.restoreFile(saved);
        input.disabled=false;restore();say("已保存《"+material.title+"》，可在文件栏核对。");
        await refresh({background:true});
      } catch(error){
        if(!alive(s)||!form.isConnected)return;
        input.disabled=false;say(error.message,true);
        if(form.dataset.importing)guide.replaceChildren(h("span","保存未完成，原文已保留。"),button("取消导入",restore));
      }
    }
    say("");
    form.addEventListener("submit",advance,true);
    ask();
  }

  function start(candidate, initialQuestion=""){
    const form=h("form",undefined,"idea-start-form");
    body.replaceChildren(form);
    const question=h("textarea");
    question.setAttribute("aria-label","研究问题");
    question.value=candidate?.content.title||initialQuestion||"";
    question.rows=3;question.required=true;question.maxLength=1800;
    const go=h("button",undefined,"idea-primary");
    go.type="submit";go.disabled=true;go.setAttribute("aria-label","发送问题");go.title="发送问题（Enter）";
    composerBar(form,question,go);
    composerGuide(form);
    ConversationDesk.materials([],true);
    renderIdeaAccess();
    refreshMaterials(candidate,true);
    form.onsubmit=async e=>{
      e.preventDefault();
      if(go.disabled||sending)return;
      const message=question.value.trim();
      if(!message||message.length>1800){say("请输入想法，最多 1800 个字。",true);question.focus();return;}
      go.disabled=true;
      const ids=ConversationDesk.selected();
      const result=await submit(endpoint(),{request_id:crypto.randomUUID(),question:message,constraints:candidate?.content.facets?.constraints||"",document_ids:ids});
      if(result){
        nodeId=result.nodes[0].id;
        const uploaded=result.sources.some(doc=>doc.url?.startsWith("urn:sha256:"));
        await chat(message,undefined,undefined,undefined,uploaded?ids:undefined);
      }
      else renderIdeaAccess();
    };
  }
  function render(candidate,question){
    if(!header)return;
    header.replaceChildren();
    const title=h("div"),actions=h("div",undefined,"idea-header-actions");
    host.dataset.stage=record?"chat":"start";
    if(typeof ConversationDesk!=="undefined"&&active)ConversationDesk.display(record);
    const heading=h("h2",record?record.nodes[0].question:isProjectReadOnly()?"课题资料":"想研究什么？");
    heading.title=heading.textContent;title.append(heading);
    const options=h("div",undefined,"thread-options");
    if(record){
      const more=h("button","", "thread-more");
      more.type="button";more.title="对话选项";more.setAttribute("aria-label",more.title);
      more.setAttribute("popovertarget","thread-options");
      options.id="thread-options";options.setAttribute("popover","auto");
      options.addEventListener("click",e=>{if(e.target.closest("button"))options.hidePopover();});
      options.append(button("问题演变",evolution));
      const report=button("研究报告",readReport,"thread-report");
      report.title="研究报告";report.setAttribute("aria-label",report.title);
      actions.append(report,more,options);
    }else if(!isProjectReadOnly())title.append(h("p","查找文献、比较证据，或从一个想法开始。","guide-intro"));
    header.append(title,actions);
    if(!record){
      if(isProjectReadOnly())body.replaceChildren(h("p","从左侧历史对话查看已有讨论，或从右侧打开课题文件。"));
      else start(candidate,question);
      return;
    }
    body.replaceChildren();
    const treePanel=h("section",undefined,"idea-tree-panel"),treeHead=h("header");treeHead.append(h("h3","问题分支"));treePanel.append(treeHead);
    const viewport=h("div",undefined,"idea-tree-viewport"),tree=h("div",undefined,"idea-tree");tree.style.zoom=zoom;
    function branch(n){const wrap=h("div",undefined,"idea-tree-branch"),card=button("",()=>selectNode(n.id),"idea-node "+(n.origin==="user"||n.origin==="discussed"?"personal ":"")+(selected()?.id===n.id?"selected ":"")+(n.state==="parked"?"parked":""));card.setAttribute("aria-pressed",String(selected()?.id===n.id));card.append(h("span",names[n.origin]||"研究问题","idea-tag"),h("strong",n.question));if(n.state==="parked")card.append(h("small","暂时搁置"));if(n.candidate_id)card.append(h("small","已保存候选"));wrap.append(card);const children=record.nodes.filter(c=>c.parent_id===n.id);if(children.length){const row=h("div",undefined,"idea-tree-children");children.forEach(c=>row.append(branch(c)));wrap.append(row);}return wrap;}
    record.nodes.filter(n=>!n.parent_id).forEach(n=>tree.append(branch(n)));viewport.append(tree);treePanel.append(viewport);
    const foot=h("footer");if(!isProjectReadOnly())foot.append(button("＋ 添加我的问题",()=>manual("add")));const controls=h("div");controls.append(button("−",()=>{zoom=Math.max(.45,zoom-.1);render();}),button(Math.round(zoom*100)+"%",()=>{zoom=1;render();}),button("＋",()=>{zoom=Math.min(1.4,zoom+.1);render();}),button("定位当前",()=>body.querySelector(".idea-node.selected")?.scrollIntoView({block:"nearest",inline:"center"})));foot.append(controls);treePanel.append(foot);
    const panel=h("section",undefined,"idea-chat-panel");
    body.append(panel);renderChat(panel,options,treePanel);
    if(typeof renderIdeaAccess==="function"&&active)renderIdeaAccess();
  }
  function researchPath(path,n){
    const history=record.turns.filter(t=>t.node_id===n.id&&t.revision===n.revision);
    const source=n.draft_ref&&record.turns.find(t=>t.id===n.draft_ref.turn_id);
    const basis=source?record.turns.filter(t=>t.node_id===source.node_id&&t.revision===source.revision&&t.at<=source.at):[];
    const materials=[...basis,...history];
    const search=materials.findLast(t=>t.survey?.pool.length||t.retrieval?.records?.length||t.guide?.works?.length);
    const matrix=materials.findLast(t=>t.survey?.matrix?.rows.length||t.retrieval?.rows?.length);
    const idea=history.findLast(t=>t.identification||t.reply?.candidate);
    const check=history.findLast(t=>t.verification||t.check_progress||t.waiting);
    const review=history.findLast(t=>t.review?.sentences||t.candidates?.length);
    const steps=[
      ["文献检索",search,"screening",!!search],
      ["原文对照",matrix,"matrix",!!matrix],
      ["研究假设",idea,idea?.identification?.drafts[0]?.version_id||"analysis",
        !!(idea?.identification?.drafts.length||idea?.reply?.candidate||n.draft_ref||n.saved_choice)],
      ["先例核查",check,"verification",!!check?.verification?.formal],
      ["复核与综述",review,"review",review?.review?.state==="current"]
    ];
    path.hidden=!steps.some(([,turn,,done])=>turn||done);
    if(path.hidden)return;
    const recent=history.findLast(t=>steps.some(([,turn])=>t===turn));
    const current=recent?steps.findLastIndex(([,turn])=>turn===recent):steps.findLastIndex(([,turn,,done])=>turn||done);
    path.replaceChildren();
    steps.forEach(([name,turn,result,done],index)=>{
      const jump=turn?()=>openResult(turn.id,result):index===2&&n.draft_ref?()=>focusStep(body.querySelector("[data-draft-version] > summary")):null;
      const item=h("li"),link=jump?button("",jump):h("span");
      const here=current===index;
      item.dataset.state=here?"current":done?"done":"pending";
      if(here)item.setAttribute("aria-current","step");
      const status=done?"已有结果":turn?(turn.verification?"已完成初核":states[turn.status]):"暂无结果";
      link.title=name+" · "+status;
      link.setAttribute("aria-label",link.title);
      link.append(h("b",done?"✓":String(index+1)),h("span",name));
      item.append(link);path.append(item);
    });
  }
  function renderChat(panel,actions,treePanel){
    const n=selected();
    if(n.candidate_id)actions.append(h("small","候选 C"+(record.nodes.indexOf(n)+1)),button("打开已保存候选",()=>openCandidate(n.candidate_id)));
    else if(!n.draft_ref&&!isProjectReadOnly()&&n.state!=="parked"){
      const prepare=button("整理为候选",()=>chat("请将当前问题整理为研究候选预览，保留我确认的条件，并说明假设、依据、验证思路和未决问题。","prepare"));
      prepare.hidden=!!busy();prepare.className="idea-prepare";prepare.title="调用课题模型生成预览，确认后才保存";actions.append(prepare);
    }
    const context=h("details",undefined,"idea-current");
    const summary="研究问题";
    context.append(h("summary",n.state==="parked"?"已搁置 · "+summary:summary));
    context.firstChild.title=n.question;
    context.append(h("p",n.question));
    if(n.constraints)context.append(h("p","当前条件："+n.constraints));
    const opts=h("div",undefined,"idea-node-tools");opts.append(button("查看依据",()=>evidence()));if(!isProjectReadOnly())opts.append(button("修改问题",()=>manual("revise")),button(n.state==="parked"?"恢复探索":"暂时搁置",()=>edit({action:n.state==="parked"?"restore":"park"})));context.append(opts,treePanel);
    const path=h("ol",undefined,"research-path"),barTop=h("div",undefined,"research-context");
    path.setAttribute("aria-label","当前问题的研究进度");
    researchPath(path,n);barTop.append(context,path);panel.append(barTop);
    reviewDraft=null;
    const thread=h("div",undefined,"idea-thread");thread.setAttribute("aria-label","当前问题的讨论记录");thread.setAttribute("role","log");panel.append(thread);
    const history=record.turns.filter(t=>t.node_id===n.id);
    if(n.draft_ref){
      const origin=record.turns.find(t=>t.id===n.draft_ref.turn_id);
      const draft=origin?.identification?.drafts.find(d=>d.version_id===n.draft_ref.version_id);
      if(draft){
        const card=h("article",undefined,"idea-message ai");card.append(candidatePreview(origin,n,draft));
        card.append(button("查看草稿依据",()=>evidence(origin)));thread.append(card);
      }
    }
    if(!history.length&&!n.draft_ref){const intro=h("div",undefined,"idea-chat-empty");intro.append(h("h4","研究问题"),h("p",n.reason||n.question));thread.append(intro);}
    let priorChecks;
    history.forEach((t,index)=>{
      if(!t.automatic?.parent){
        const user=h("article",undefined,"idea-message user");user.dataset.at=t.at;
        user.title=new Date(t.at).toLocaleString("zh-CN",{dateStyle:"short",timeStyle:"short"});
        user.setAttribute("aria-label","你 · "+user.title);
        if(t.revision!==n.revision)user.append(h("small","旧版问题"));
        user.append(h("p",t.message));(priorChecks||thread).append(user);
      }
      const ai=h("article",undefined,"idea-message ai");ai.setAttribute("aria-label","助手");ai.dataset.turnId=t.id;
      renderReply(ai,t,n,t===history.at(-1));
      const next=history[index+1];
      const retryCheck=t.check_progress&&next?.message==="继续初核"&&next.events.some(e=>e.kind==="verification_resumed"&&e.prior===t.id);
      const retryAnalysis=t.diagnosis_problem&&!t.survey&&t.analysis_matrix&&next?.analysis_matrix===t.analysis_matrix&&
        next.revision===t.revision&&["重试诊断","从这份矩阵识别候选缺口"].includes(next.message);
      if(retryCheck||retryAnalysis){
        if(!priorChecks){
          priorChecks=h("details",undefined,"prior-checks");
          priorChecks.append(h("summary",retryAnalysis?"此前的分析记录":"此前的初核记录"));
        }
        priorChecks.append(ai);
        return;
      }
      if(priorChecks){
        (ai.querySelector(".reply-meta")||ai).append(priorChecks);
        priorChecks=null;
      }
      thread.append(ai);
    });
    if(isProjectReadOnly()||n.state==="parked"){context.open=n.state==="parked";panel.append(composerBar());return;}
    panel.dataset.waiting=String(!!busy());
    const form=h("form",undefined,"idea-composer"),input=h("textarea");input.rows=3;input.maxLength=3000;input.setAttribute("aria-label","你的想法或问题");
    const draftKey=key()+":"+record.id+":"+n.id+":draft";input.value=sessionStorage.getItem(draftKey)||"";
    input.oninput=()=>{
      if(form.dataset.importing)return;
      if(input.value)sessionStorage.setItem(draftKey,input.value);
      else sessionStorage.removeItem(draftKey);
    };
    const send=h("button",undefined,"idea-primary");send.setAttribute("aria-label","发送");send.title="发送（Enter）";send.type="submit";send.dataset.send="true";send.disabled=!!busy()||n.state==="parked"||isProjectReadOnly();
    const bar=composerBar(form,input,send);
    panel.append(form);
    const last=history.at(-1);
    composerGuide(form,last?.revision===n.revision?last:null,thread.lastElementChild);
    form.onsubmit=async e=>{
      e.preventDefault();
      const value=input.value.trim();
      if(!value||send.disabled)return;
      if(/^确认复核/.test(value)){
        if(!reviewDraft||!value.startsWith(reviewDraft.prefix))return say("请先在对应论文下选择要复核的主张。",true);
        const reason=value.slice(reviewDraft.prefix.length).trim();
        if(reason.length<5||reason.length>1500)return say("请输入 5 至 1500 字的复核依据。",true);
        const selectedReview=reviewDraft;
        send.disabled=true;
        try{
          await selectedReview.confirm(reason);
          if(reviewDraft!==selectedReview)return;
          reviewDraft=null;input.value="";sessionStorage.removeItem(draftKey);
          await chat("查看候选方向","discuss");
        }catch(error){if(reviewDraft===selectedReview){say(error.message,true);send.disabled=false;}}
        return;
      }
      const change=value.match(/^(添加问题|修改问题)[：:]\s*(.+)$/s);
      const result=change
        ?await edit({action:change[1]==="添加问题"?"add":"revise",question:change[2],constraints:n.constraints,reason:""})
        :await chat(value,undefined,undefined,undefined,ConversationDesk.selected());
      if(result){
        sessionStorage.removeItem(draftKey);
        if(selected()?.id===n.id){
          const box=body.querySelector(".idea-composer textarea");
          if(box){
            box.value="";
            box.dispatchEvent(new Event("input"));
          }
        }
      }
    };
    const running=record.turns.find(t=>["queued","running"].includes(t.status));
    if(running){
      send.hidden=true;
      const stop=button("",()=>submit(endpoint()+"/"+record.id+"/stop/"+running.id,{}),"idea-primary idea-stop");
      stop.title="停止本次回复";stop.setAttribute("aria-label",stop.title);bar.append(stop);
    }
    requestAnimationFrame(()=>showLatestReply(thread));
  }
  function renderReply(ai,t,n,latest){
    if(t.reply||!["queued","running"].includes(t.status))ai.querySelector(".live-survey")?.remove();
    let progress=ai.querySelector(".idea-progress");
    if(!t.reply){
      if(!progress){
        progress=h("div",undefined,"idea-progress");
        progress.append(h("p"),h("small"));ai.append(progress);
      }
      const pending=["queued","running","waiting_check"].includes(t.status);
      const check=t.check_progress;
      const status=pending?progressText(t):check?.problem?"草稿初核暂停":t.diagnosis_problem?"研究假设分析暂停":activity(t)+" · "+states[t.status];
      const message=pending?"":check?.problem||t.diagnosis_problem||errors[t.error]||({
        unknown:"请核对上次请求的费用，避免重复计费。",
        limited:"请核对课题用量和权限。",interrupted:"请核对当前问题和材料版本。"
      })[t.status]||(check?.compared?"已比对 "+check.compared+" / "+check.total+" 篇文献。":"");
      progress.dataset.state=pending?"active":t.status;
      if(progress.firstChild.textContent!==status)progress.firstChild.textContent=status;
      if(progress.children[1].textContent!==message)progress.children[1].textContent=message;
    }else progress?.remove();
    if(["queued","running"].includes(t.status)){
      ai.dataset.running=t.id;
      return;
    }
    delete ai.dataset.running;
    const meta=h("div",undefined,"reply-meta"),records=h("details",undefined,"idea-steps");
    records.append(h("summary",t.receipt?.delivery?"详情与费用":"查看详情"));
    const check=t.first_check||t.guide?.previous;
    if(check)previousCheck(records,check);
    const plan=t.decision?.plan,brief=plan?.brief;
    if(brief){
      const panel=h("details",undefined,"idea-plan");
      const labels={pool:"检索与初筛",read:"精读",matrix:"证据矩阵",survey:"综述草稿",identify:"候选方向（最多 "+plan.max_branches+" 个）"};
      panel.append(h("summary","研究范围与目标"),h("p",brief.research_brief),h("p",plan.steps.map(step=>labels[step]).join(" → ")));
      const {start,end}=brief.time_range;
      if(start||end)panel.append(h("p","发表年份　"+(start||"不限")+" – "+(end||"至今")));
      if(brief.authors.length)panel.append(h("p","作者　"+brief.authors.join("、")));
      if(brief.venues.length)panel.append(h("p","发表来源　"+brief.venues.join("、")));
      for(const c of brief.criteria.required||[])panel.append(h("p","必要条件　"+c.description));
      for(const c of brief.criteria.preferred||[])panel.append(h("p","优先考虑　"+c.description));
      records.append(panel);
    }
    if(t.workflow){
      const outcomes={completed:"已完成",partial:"部分完成",blocked:"条件不足",awaiting_choice:"待选择线索",no_candidate:"未形成候选",reused:"已有同类草稿"};
      records.append(h("p","研究记录 · "+(outcomes[t.workflow.state]||states[t.status])),
        h("p",t.workflow.steps.map(s=>activities[s]).join(" → ")));
    }
    if(t.receipt?.delivery){
      const roles={retrieval:"文献检索与精读",survey:"文献调研",identification:"候选识别",verification:"反证核查",review:"正式综述"};
      const status={completed:"已完成",partial:"部分完成",blocked:"受阻",cancelled:"已取消"};
      for(const receipt of [t.matrix_receipt,t.receipt]){
        const d=receipt?.delivery;if(!d)continue;
        const cost=d.actual_usd==null?"费用待核实":"$"+d.actual_usd.toFixed(6);
        const outcome=d.role==="identification"&&t.identification?.state==="zero"?"未形成候选":status[receipt.status];
        records.append(h("p",roles[d.role]+" · "+outcome+" · 模型 "+d.model_calls+" 次 · 外部检索 "+d.search_requests+" 次 · "+cost));
        for(const s of d.supplements)records.append(h("p","补充核查 "+(s.claim_id||s.clue_key)+" · "+s.question+" · "+status[s.status]));
      }
    }
    if(t.status==="waiting_check"&&t.waiting?.stage&&t.reply)
      ai.append(h("p",progressText(t),"idea-small"));
    if(t.status==="waiting_check"&&!isProjectReadOnly()){
      ai.append(button("停止等待核查",()=>submit(endpoint()+"/"+record.id+"/stop/"+t.id,{})));
    }
    if(t.status==="interrupted"&&t.reply)ai.append(h("p","研究已中断，以下为已保存的结果。"));
    if(t.survey&&!t.reply&&!["queued","running"].includes(t.status))renderSurvey(ai,t,n);
    if(t.reply&&t.guide)renderGuide(ai,t,n,latest);
    else if(t.reply){
      const info=t.identification;
      const hasCards=info?.drafts.length||info?.state==="choose"&&!info.pattern_review;
      const hasMatrix=t.retrieval?.deliverable==="matrix"&&t.retrieval.rows?.length;
      if(t.review?.sentences)renderReview(ai,t);
      else if(!hasCards&&!hasMatrix)ai.append(answerText(t));
      if(t.check_confirmation&&latest&&n.state==="active"&&t.revision===n.revision&&!isProjectReadOnly()){
        const c=t.check_confirmation;
        if(n.candidate_version===c.version)ai.append(guideTarget(button(c.label,()=>chat(c.label,"discuss"),"idea-primary"),
          "核对范围","反查还没开始。先核对候选和范围，确认后才会执行。"));
        else ai.append(h("small","候选已换版，请重新核对版本后再反查。"));
      }
      if(t.retrieval)renderRetrieval(ai,t,n);
      if(t.survey)renderSurvey(ai,t,n);
      if(t.verification)renderVerification(ai,t,n);
      if(t.identification){
        renderIdentification(ai,t,n,records);
        if(latest&&t.mode==="guide"&&t.identification.state==="blocked"&&n.origin==="discussed"
           &&t.revision===n.revision&&n.state==="active"&&!isProjectReadOnly()){
          offerPublicSearch(ai);
        }
      }
      else (t.reply.suggestions||[]).forEach((s,i)=>{const card=h("div",undefined,"idea-suggestion");card.append(h("small",s.kind==="branch"?"建议的新方向":"建议修改当前问题"),replyField("strong",s.question),replyField("p",s.reason));if(s.constraints)card.append(replyField("small","保留条件："+s.constraints));
        const adopted=record.events.some(e=>e.adoption===t.id+":"+i),stale=t.revision!==n.revision;
        const use=button(adopted?"✓ 已采用":stale?"来自旧版问题":"采用这个建议",()=>edit({action:"adopt",turn_id:t.id,suggestion_index:i}),"idea-adopt");use.disabled=adopted||stale||isProjectReadOnly();card.append(use);ai.append(card);});
      if(t.evidence.length&&!t.review?.sentences&&!t.survey?.matrix){
        const references=button("原文依据 · "+t.evidence.length+" 条",()=>evidence(t),"source-evidence");
        const actions=t.identification?.drafts.length===1&&ai.querySelector(".draft-actions");
        if(actions&&!actions.querySelector(".draft-option"))actions.append(references);
        else meta.append(references);
      }
      if(t.reply.candidate)ai.append(candidatePreview(t,n));
      for(const item of t.candidates||[]){
        const section=h("details",undefined,"idea-candidate");
        section.append(h("summary","核对依据 · "+item.title));
        if(latest&&item===t.candidates[0])guideTarget(section.firstChild,"查看候选依据","展开候选方向，逐篇核对主张和引文。核心主张由另一位课题成员复核。");
        section.ontoggle=async()=>{
          if(!section.open||section.childElementCount>1)return;
          const content=h("div","正在读取当前版本…");section.append(content);
          const s=scope;
          try{
            const card=await api(root()+"/candidates/"+encodeURIComponent(item.id));
            if(!alive(s)||!section.isConnected)return;
            content.replaceChildren();
            renderClaimChecks(card,content,card.can_assess_priority,(prefix,confirm)=>{
              const input=body.querySelector(".idea-composer textarea");
              if(!input)return;
              if(input.value.trim()&&input.value!==reviewDraft?.prefix)return say("请先处理输入框中的草稿。",true);
              reviewDraft={prefix,confirm};input.value=prefix;input.dispatchEvent(new Event("input"));input.focus();
              say("请在输入框补充核对依据。发送后只确认所选主张。");
            });
          }catch(error){if(alive(s))content.textContent=error.message;}
        };
        ai.append(section);
      }
    }
    if(records.children.length>1)meta.append(records);
    if(latest&&t.status!=="waiting_check"&&(t.survey||t.retrieval||t.guide?.papers?.length||t.verification)&&typeof ConversationDesk!=="undefined")
      ConversationDesk.appendPaperDownloads(ai.querySelector(".survey-files")||meta);
    if(meta.children.length)ai.append(meta);
  }
  const settings=document.querySelector("#settings-menu");
  settings.addEventListener("click",async event=>{
    const item=event.target.closest("button");
    if(!item)return;
    settings.hidePopover();
    if(!state.project)return showNotice("请先点击「新对话」创建课题。",true);
    const panel=item.dataset.setting;
    try{
      if(panel==="yila")await yilaDialog();
      else if(panel==="sources")await sourceSettingsForm();
      else await modelSettingsForm(panel);
    }catch(error){showNotice(error.message,true);}
  });
  async function yilaDialog(){
    const s=identity(),path=root()+"/yila",d=dialog("Yila MCP 连接"),stateLine=h("p","正在读取连接状态…");
    const current=()=>s===identity()&&d.isConnected;
    const online=!isProjectReadOnly()&&state.projects.find(p=>p.id===state.project)?.config.allow_external_queries;
    stateLine.setAttribute("role","status");
    d.append(stateLine,h("p","授权一次，本账号的新旧对话都能使用 Yila。其他成员不共享授权，各课题的联网权限仍然有效。"),
      h("p","建池先检索 3–4 个方向，再补查 1–2 条路线。Yila 可保存检索词和结果，积分按服务商规则计费。未连接时使用原有检索源。"));
    if(!online)d.append(h("p","当前课题只读或未开启联网检索。请在允许联网且可编辑的课题中连接或检查 Yila。"));
    const controls=h("div");d.append(controls);
    let pendingLogin=false;
    const refresh=async()=>{
      try{
        const status=await api(path);
        if(!current())return;
        if(pendingLogin&&!status.authorized){
          stateLine.textContent="还没收到 Yila 授权。请在此浏览器完成登录，10 分钟内可继续使用下方链接。";
          return;
        }
        pendingLogin=false;
        stateLine.textContent=status.authorized?"本账号已授权 Yila。":"本账号尚未连接 Yila。";
        controls.replaceChildren();
        if(online)controls.append(button(status.authorized?"重新连接":"连接 Yila",async()=>{
          if(!current())return;
          try{
            const result=await api(path+"/connect",{method:"POST",body:"{}"});
            if(!current())return;
            const link=h("a","打开 Yila 登录授权页");
            link.href=result.url;link.target="_blank";link.rel="noreferrer noopener";
            pendingLogin=true;
            stateLine.textContent="在 Yila 完成授权后，回到这里刷新连接状态。";
            controls.replaceChildren(link,button("刷新连接状态",refresh),button("链接已过期",()=>{pendingLogin=false;return refresh();}));
          }catch(e){stateLine.textContent="无法发起 Yila 连接。"+e.message;}
        }));
        if(status.authorized&&online)controls.append(button("检查检索工具",async()=>{
          if(!current())return;
          try{
            const result=await api(path+"/check",{method:"POST",body:"{}"});
            stateLine.textContent=result.search_available?"Yila 已返回文献检索工具。尚未发起检索。":"未确认检索工具，请核对账号连接与网络。";
          }catch(e){stateLine.textContent="检查失败。"+e.message;}
        }));
        if(status.authorized)controls.append(button("断开本账号所有对话的连接",async()=>{
          if(!current())return;
          await api(path,{method:"DELETE"});await refresh();
        }));
      }catch(e){stateLine.textContent="无法读取 Yila 状态，请检查工作台服务版本。"+e.message;}
    };
    await refresh();
  }
  function citationLabel(paper){
    const year=paper.year||paper.published_on?.slice(0,4);
    const doi=paper.doi||paper.identifiers?.find(id=>id.startsWith("doi:"))?.slice(4);
    const unranked=["preprint","conference-paper","conference-abstract","dissertation","book","book-chapter"].includes(paper.publication_type);
    const label=paper.quality_labels?.find(s=>/^IF\s+[\d.]+$/i.test(s));
    const factor=paper.impact_factor??label?.split(/\s+/)[1];
    const metric=unranked?"不适用":factor==null?"未提供":factor+"（"+(paper.impact_factor_year||"年度未注明")+"）";
    return [year||"年份未提供",paper.venue,"DOI "+(doi||"未提供"),"IF "+metric].filter(Boolean).join(" · ");
  }
  function tableReading(cell){
    const pages=cell.pages.length?"PDF 第 "+cell.pages.join("、")+" 页":"";
    const unit=cell.unit&&!cell.value.endsWith(cell.unit)?(/^[%％‰]/.test(cell.unit)?"":" ")+cell.unit:"";
    return {text:[cell.table,pages,"行 "+cell.row,"指标列 "+cell.column,
      "实测值 "+cell.value+unit].filter(Boolean).join(" · "),refs:cell.refs};
  }
  function citedTable(s,q,p){
    if(p.measurement||s.held?.includes(q)||!s.outline?.questions?.includes(q))return;
    const cells=(s.matrix?.rows||[]).map(row=>row.table).filter(cell=>
      cell?.refs?.length&&cell.refs.every(ref=>p.refs.includes(ref)));
    if(cells.length===1)return tableReading(cells[0]);
  }
  function rankingNote(node,ranking){
    if(!ranking)return;
    node.append(h("small",ranking.reranked===0?"没有可精排的候选，未运行语义模型。":ranking.local
      ?"本机 "+ranking.recall+" 召回 · "+ranking.reranker+" 精排 · ScholarQA 按最高分片段汇总。分数只表示相关性，结论须核对原文。"
      :"本轮未启用本机语义模型，沿用关键词或来源排序。","idea-small"));
  }
  function matchNote(hit){
    if(!hit)return "";
    const section=hit.section==="abstract"?"摘要":hit.section==="full_text"?"正文":"题名";
    const span=hit.end>hit.start?"第 "+(hit.start+1)+"–"+hit.end+" 字符":"";
    const score=hit.rerank<0.001?"<0.001":hit.rerank.toFixed(3);
    return (hit.semantic_only?"语义补召回 · ":"")+"精排 "+score+" · "+section+span;
  }
  function surveySection(label,count){
    const section=h("details"),title=h("summary",label);
    title.append(h("span",count));
    section.append(title);
    return section;
  }
  const sourceStates={succeeded:"成功",ok:"成功",cached:"已缓存",failed:"未成功",timeout:"请求超时",tool_error:"检索服务异常",not_found:"未找到",rate_limited:"访问频率受限",blocked:"访问受限",unavailable:"服务不可用",skipped:"未检索",no_results:"无匹配结果",unauthorized:"未授权",partial:"部分结果",disabled:"未启用"};
  const sourceStatus=code=>sourceStates[code]||"未获取结果";
  function limitation(text){
    return text.replace(/ · ([a-z_]+)$/,(line,code)=>sourceStates[code]?" · "+sourceStates[code]:line);
  }
  function renderSurvey(ai,t,n){
    const s=t.survey,details=h("details",undefined,"search-records");
    const files=s.matrix?h("div",undefined,"survey-files"):ai;
    const screening=surveySection(s.matrix?"检索与初筛":"文献清单与筛选依据",s.primary_count!=null?s.primary_count+" 篇通过初筛":s.pool.length+" 篇候选");
    screening.dataset.result="screening";
    const actions=s.matrix?h("div",undefined,"survey-actions"):ai;
    const more=s.matrix?h("div",undefined,"survey-extra"):ai;
    const link=(node,paper,label)=>{
      if(!/^https?:\/\//i.test(paper.url||""))return node.append(h("span",label));
      const a=h("a",label);a.href=paper.url;a.target="_blank";a.rel="noopener noreferrer";node.append(a);
    };
    const paragraph=(container,item)=>{
      const p=replyField("p",item.text);
      appendCitations(p,item.refs,s.matrix_evidence||t.evidence);
      container.append(p);
      if(item.measurement&&!item.text.includes(item.measurement.text))paragraph(container,item.measurement);
    };
    const sources=[...new Set(s.attempts.filter(a=>a.request_sent).map(a=>a.source))];
    if(s.venues?.length)screening.append(h("small","限定来源　"+s.venues.join(" / ")));
    if(s.stage==="replay")screening.append(h("p","沿用已有文献和原文，未新增检索或下载。"));
    details.append(h("summary","检索记录与全部候选 · "+s.pool.length+" 篇"));
    if(s.identifier_count>s.pool.length)details.append(h("small","按标识归组 "+s.identifier_count+" 条，跨版本再合并 "+(s.identifier_count-s.pool.length)+" 条。"));
    if(s.shortfall>0)(s.matrix?screening:ai).append(h("p","距 "+s.target+" 篇相关原始研究还差 "+s.shortfall+" 篇。早期先例和重复版本不计入。"));
    details.append(h("small",[s.years?.join("–"),sources.join(" / ")||"无新增检索",
      s.yila==="not_used"?"本轮未使用 Yila":"",s.returned!=null?"返回 "+s.returned+" 条":"",
      "去重后 "+s.pool.length+" 篇候选",s.primary_count!=null?"目标年份内原始研究初筛 "+s.primary_count+" / "+s.target+" 篇":"",
      s.full_text_count!=null?"已取正文 "+s.full_text_count+" 篇":""].filter(Boolean).join(" · ")));
    if(s.direct_count!=null)screening.append(h("p","初筛中 "+s.direct_count+" 篇可能直接对应原题，另有 "+(s.primary_count-s.direct_count)+" 篇方法或场景相关。"
      +(s.earlier_count?"早期先例 "+s.earlier_count+" 篇另列。":"")+"是否有直接实证仍需核对原文。","idea-small"));
    rankingNote(details,s.ranking);
    const challenges=s.pool.filter(p=>p.counter_basis);
    if(challenges.length){
      const review=h("details");
      review.append(h("summary","反例线索与正文核对 · "+challenges.length+" 篇"));
      for(const p of challenges){
        const row=s.matrix?.rows.find(r=>r.number===p.number);
        const read=s.reading.find(r=>r.number===p.number);
        const status=row?.check_counter?"已定位正文结果":row?"正文未确认可比结果":
          read?["cached","succeeded"].includes(read.status)?"已取正文，矩阵未完成":"正文未取得 · "+sourceStatus(read.status):
          p.rank<=5?"待精读":"未进入本次精读";
        const line=h("p");
        link(line,p,"["+p.number+"] "+p.title);
        line.append(h("small"," "+status));
        review.append(line,replyField("small","初筛引文　"+p.counter_basis));
        if(row?.check_counter)review.append(replyField("p","正文结果　"+row.fields.finding));
      }
      review.append(h("small","初筛引文用于选读。是否构成反例，仍须对齐对象、对照和测量条件。"));
      screening.append(review);
    }
    const paperLine=paper=>{
      const line=h("p",undefined,"paper-record"),read=s.reading.find(r=>r.number===paper.number);
      link(line,paper,"["+paper.number+"] "+paper.title);
      const relevance=paper.scene_reference?"场景参考":paper.excluded||(paper.primary?(paper.earlier?"早期先例":paper.direct?"可能直接相关":"方法或场景相关"):"");
      line.append(h("small"," "+[citationLabel(paper),paper.routes?.join(" / "),paper.sources.join(" / "),relevance,matchNote(paper.semantic),
        paper.quality_labels?.filter(s=>!/^IF\s/i.test(s)).join(" · "),
        paper.possible_version_of?"可能与第 "+paper.possible_version_of+" 篇同属一项工作，版本待核":"",
        read?"原文 "+sourceStatus(read.status):""].filter(Boolean).join(" · ")));
      if(paper.impact_factor_source?.startsWith("https://"))link(line,{url:paper.impact_factor_source}," IF 来源");
      if(paper.version_records)line.append(h("small"," 归并来源　"+paper.version_records.map(v=>"["+v.number+"] "+(v.year||"")+" "+(v.doi||v.venue||"")).join(" / ")));
      if(paper.direct_basis)line.append(h("small",(paper.text_kind==="full_text"?" 正文依据　":" 摘要依据　")+paper.direct_basis));
      return line;
    };
    const core=corePapers(s);
    if(core.length){
      screening.append(h("h4","优先精读的 "+core.length+" 篇"));
      core.forEach(p=>{
        screening.append(paperLine(p));
        if(p.reason)screening.append(replyField("p","初筛理由　"+p.reason));
      });
    }
    const related=s.pool.filter(p=>p.primary&&!p.earlier).sort((a,b)=>
      b.year-a.year||Number(b.direct)-Number(a.direct)||(a.rank||99)-(b.rank||99)||(a.venue||"").localeCompare(b.venue||""));
    if(related.length){
      const list=h("details");list.append(h("summary","目标年份内初筛清单 · "+related.length+" 篇"));
      related.forEach(p=>list.append(paperLine(p)));screening.append(list);
    }
    if(s.scene_count){
      const scenes=h("details");scenes.append(h("summary","场景参考 · "+s.scene_count+" 篇（单独保留）"));
      scenes.append(h("p","仅作场景、任务与评测条件参考，不计入原始研究初筛或直接实证。"));
      s.pool.filter(p=>p.scene_reference).forEach(p=>scenes.append(paperLine(p)));screening.append(scenes);
    }
    if(s.earlier_count){
      const earlier=h("details");earlier.append(h("summary","早期先例 · "+s.earlier_count+" 篇（单独计数）"));
      s.pool.filter(p=>p.primary&&p.earlier).forEach(p=>earlier.append(paperLine(p)));screening.append(earlier);
    }
    for(const [i,a] of s.attempts.entries())details.append(h("p",[a.stage,a.route,a.details?.provider||a.source,a.seed_title||a.query,a.hop?"第 "+a.hop+" 跳":"",a.page?"第 "+a.page+" 页":"",i<s.reused_attempts?"已有结果":a.request_sent?"已发送":"未发出",sourceStatus(a.status),
      "保留 "+a.count+" / 返回 "+a.returned,a.truncated?"结果截断"+(a.total!=null?"，来源报告 "+a.total+" 条":""):"",
      i<s.reused_attempts?"":a.replay?"复用 Yila 结果":a.credits_charged!=null?"Yila "+a.credits_charged+" 积分":""].filter(Boolean).join(" · ")));
    if(s.iteration&&(s.iteration.explicit||s.iteration.round_number)){
      const log=h("details",undefined,"idea-candidate");
      const actions={KeywordQuery:"新关键词",PaperQuery:"相似论文",GetReferences:"参考文献"};
      log.append(h("summary","检索迭代记录 · "+s.iteration.rounds.length+" 次扩检 · 最多 "+s.iteration.limit+" 轮（含初筛）"));
      for(const r of s.iteration.rounds){
        log.append(h("strong","第 "+r.round+" 轮 · "+actions[r.action]+" · "+r.query));
        log.append(h("p","依据《"+r.title+"》"+(r.term?"中的术语 “"+r.term+"”":"")));
        log.append(h("p",r.reason));
        log.append(h("small","外部请求 "+r.requests+" 次 · 新增去重论文 "+r.new_works+" 篇 · "+
          (r.new_primary==null&&r.new_works?"待初筛":"初筛净增 "+(r.new_primary||0)+" 篇")));
      }
      if(s.iteration.stop_reason)log.append(h("p","停止原因　"+s.iteration.stop_reason));
      screening.append(log);
    }
    if(s.supplement)details.append(h("p","补检依据　"+s.supplement));
    if(s.screening)details.append(h("p","选文依据　"+s.screening));
    s.pool.forEach(p=>details.append(paperLine(p)));
    screening.append(details);
    if(!s.matrix)ai.append(screening);
    if(s.matrix){
      const matrix=surveySection("原文对照表",s.matrix.rows.length+" 篇");
      renderRetrieval(matrix,{...t,receipt:{status:t.receipt?.status||"partial",missing:[]},retrieval:{...s.matrix,deliverable:"survey"}},n);
      files.append(matrix);
      if(s.matrix_turn&&(t.status==="answered"||(["invalid","failed","limited"].includes(t.status)&&
        ["completed","partial"].includes(t.matrix_receipt?.status))))matrixActions(actions,t,n,s.matrix,s.matrix_turn,more);
      if(s.verified_tables!=null){
        const checks=surveySection("原表实测值","已定位 "+s.verified_tables+" / "+s.matrix.rows.length+" 篇");
        for(const row of s.matrix.rows){
          const cell=row.table;
          checks.append(h("strong",row.title));
          if(!cell){checks.append(h("p",row.table_note||"待核表，未引用实测值。"));continue;}
          paragraph(checks,tableReading(cell));
        }
        files.append(checks);
      }
      if(t.evidence.length&&!t.review?.sentences){
        const quotes=surveySection("原文依据",t.evidence.length+" 条");
        quotes.ontoggle=()=>{
          if(quotes.open&&quotes.children.length===1)appendEvidence(quotes,t.evidence,t);
        };
        files.append(quotes);
      }
    }
    if(s.summary){
      const heading=h("h4","新结果带来的问题");heading.dataset.result="summary";
      ai.append(heading);paragraph(ai,s.summary.new_problem);
      ai.append(h("h4","研究重心是否转向"));paragraph(ai,s.summary.shift);
    }
    if(s.outline){
      ai.append(h("h4","综述切入点"));paragraph(ai,s.outline.angle);
      const outline=h("details");outline.append(h("summary","问题大纲"));
      s.outline.questions.forEach((q,i)=>outline.append(h("p",(i+1)+". "+q)));ai.append(outline);
    }
    if(s.summary&&!s.draft){
      ai.append(h("h4","验证目标"));paragraph(ai,s.summary.milestone);
    }
    if(s.pool_turn&&record.turns.at(-1)?.id===t.id&&t.status==="answered"&&t.node_id===n.id&&t.revision===n.revision&&n.state==="active"&&!isProjectReadOnly()){
      const next=(label,message,container=actions)=>{
        const action=button(label,()=>chat(message,"discuss"),"guide-action");
        if(!t.identification&&container===actions)guideTarget(action,s.matrix?"查看分析选项":"查看检索选项",s.matrix?"根据原文对照结果选择研究方向或综述主题。":
          core.length>=2?"已筛选核心论文，可精读原文或补充检索。":"可补充检索或调整研究范围。");
        container.append(action);
      };
      if(s.draft&&s.verified_tables&&s.verified_tables>(s.draft.inline_tables?.length||0))
        next("把已核原表写入正文（本地）","把已核原表写入综述正文，沿用原稿，不检索、不下载、不调用模型。");
      if(s.matrix?.rows?.length&&s.matrix.rows.every(r=>r.version?.endsWith(":read-500000"))){
        const targets=s.matrix.rows.filter(r=>r.table).map(r=>["核表 #"+r.number,r.table.table,r.table.row,r.table.column].join(" | "));
        next("用缓存重跑（仅模型费用）",["沿用原文献池和上次原文重跑综述，不检索、不下载，重新核表并成稿。",...targets].join("\n"),more);
      }
      if(!s.matrix||s.shortfall>0)next("细分补检","细分路线补检：根据已有文献池补查覆盖薄弱的方向，合并去重。",more);
      if(s.primary_count&&(!s.matrix||s.shortfall>0))
        next("继续迭代检索","沿用这份文献池继续迭代检索，最多3轮，仅更新初筛清单。",more);
      if(!s.matrix&&core.length>=2&&record.reading_pools?.[n.id]!==t.id)next("精读 "+core.length+" 篇核心论文",readPrompt(core.length));
      if(s.matrix&&!s.summary)next("提炼综述切入点","基于刚才的对比做阶段总结，分析新问题和研究重心是否转向，提炼核心切入点。");
      if(s.summary&&s.outline&&!s.draft&&!s.shortfall&&s.full_text_count===5)
        next("按大纲写综述","基于本次对照和切入点写文献综述。");
    }
    if(s.draft){
      if(s.review_notes?.length){
        const notes=h("details");notes.append(h("summary","模型核稿记录 · "+s.review_notes.length));
        s.review_notes.forEach(note=>notes.append(h("p",note)));ai.append(notes);
      }
      const title=h("h3",s.draft.title+" · 草稿");title.dataset.result="survey";ai.append(title);
      if(s.draft.inline_tables?.length)ai.append(h("small","正文含 "+s.draft.inline_tables.length+" 项原表实测值，可点段末引文核对。"));
      for(const [q,p] of Object.entries(s.draft.paragraphs)){
        ai.append(h("h4",q));paragraph(ai,p);
        const cell=citedTable(s,q,p);
        if(cell){
          ai.append(h("small","本段所引原表 · 独立核验"));
          paragraph(ai,cell);
        }
      }
      ai.append(h("h4","本稿引用的原文"));
      for(const [id,paper] of Object.entries(s.draft.references)){
        const p=h("p","["+id+"] ");link(p,paper,paper.title);
        p.append(h("small"," "+[paper.authors?.slice(0,3).join(", "),citationLabel(paper)].filter(Boolean).join(" · ")));ai.append(p);
      }
    }
    if(t.receipt?.missing?.length){
      const gaps=surveySection("范围与待核实事项",t.receipt.missing.length+" 项");
      t.receipt.missing.forEach(m=>gaps.append(h("p",limitation(m))));files.append(gaps);
    }
    if(s.matrix){
      files.append(screening);
      ai.append(files);
      if(more.children.length){
        more.hidden=true;
        const toggle=button("更多操作",()=>{
          more.hidden=!more.hidden;
          toggle.setAttribute("aria-expanded",String(!more.hidden));
          if(!more.hidden)more.scrollIntoView({block:"nearest"});
        },"survey-more");
        toggle.setAttribute("aria-expanded","false");
        actions.append(toggle,more);
      }
      if(actions.children.length)ai.append(actions);
    }
  }
  function renderRetrieval(ai,t,n){
    const result=t.retrieval;
    const labels={completed:"已完成",partial:"部分完成",blocked:"受阻",cancelled:"已取消"};
    const details=h("details"),selectedIds=new Set();
    if(result.deliverable==="evidence")details.dataset.result="evidence";
    details.append(h("summary","查看取材范围与依据"));
    details.append(h("small",(labels[t.receipt.status]||"")+(result.reused_receipt?" · 复用上次取材记录":"")));
    rankingNote(details,result.ranking);
    for(const attempt of result.attempts||[]){
      const info=attempt.details;
      const chain=attempt.direction?(attempt.direction==="references"?"参考文献":"被引论文")+" · 第 "+attempt.hop+" 跳":"";
      details.append(h("p",[info.provider||attempt.source,chain,attempt.seed_title||info.compiled_query||attempt.query,info.matching||info.date_semantics,
        "第 "+attempt.page+" 页",sourceStatus(attempt.status),result.reused_receipt?"已有结果":attempt.request_sent?"已发出":"未外发",
        info.pagination_followed_by_attempt_index!=null?"已续查下一页":info.truncated?"仍有结果未返回":"",
        ({page_limit:"达到页数上限",end_of_results:"已到末页",invalid_continuation:"续页信息无效"})[info.citation_stop_reason],
        attempt.source==="yila"&&info.total_available!=null?"Yila 返回 "+info.returned+" / "+info.total_available+" 条":"",
        attempt.source==="yila"&&(result.reused_receipt||info.replay)?"复用结果":info.credits_charged!=null?info.credits_charged+" 积分":""].filter(Boolean).join(" · ")));
    }
    for(const a of result.full_text_attempts||[]){
      details.append(h("p",[a.title,"定向精读",a.status==="succeeded"?"已获取公开全文":"未取得原文（"+sourceStatus(a.status)+"）",a.version].filter(Boolean).join(" · ")));
    }
    const selection=h("small",undefined,"reading-prompt");
    selection.setAttribute("role","status");
    let firstRecord;
    for(const item of result.records||[]){
      const label=h("label",undefined,"reading-option"),box=h("input");box.type="checkbox";
      firstRecord??=box;
      box.onchange=()=>{
        if(box.checked)selectedIds.add(item.id);else selectedIds.delete(item.id);
        const count=selectedIds.size;
        selection.textContent=count>6?"已选 "+count+" 个版本，生成矩阵前请取消 "+(count-6)+" 个。":
          count?"已选 "+count+" 个版本。生成矩阵时，只把所选材料的片段交给课题模型。":"请先勾选 1 至 6 个文献版本。";
      };
      const attempts=(item.attempt_indices||[]).map(i=>result.attempts[i]);
      const links=attempts.filter(a=>a.direction);
      const indexes=[...new Set(attempts.filter(a=>!a.direction).map(a=>a.source))].join(" / ");
      const origin=links.map(a=>a.direction==="references"?"参考文献来自《"+a.seed_title+"》":"引用了《"+a.seed_title+"》").join("、");
      label.append(box,h("span",[item.title,citationLabel(item),indexes,origin,item.full_text_link?"有全文链接":"",item.date_precision==="year"?"日期仅到年":item.date_precision==="month"?"日期仅到月":"",item.metadata_only?"仅题录，缺摘要":item.kind,item.version].filter(Boolean).join(" · ")));
      if(item.semantic)details.append(h("p",item.title+" · "+matchNote(item.semantic)));
      if(/^https?:\/\//i.test(item.url||"")){
        const link=h("a","查看来源");link.href=item.url;link.target="_blank";link.rel="noreferrer noopener";
        label.append(link);
      }
      ai.append(label);
    }
    if(result.records?.length&&t.revision===n.revision&&n.state==="active"&&!isProjectReadOnly()){
      guideTarget(firstRecord,"选文献","请选择 1 至 6 个文献版本。生成证据矩阵时不用填写问题。");
      const q=h("textarea");q.placeholder="例如，论文有没有测量单次更新耗时？";q.maxLength=1000;
      q.setAttribute("aria-label","单项补证问题");
      const optional="生成矩阵可留空。只想核对一项？请写下具体问题。";
      const note=h("small",optional,"reading-prompt");
      note.setAttribute("role","status");
      q.oninput=()=>{note.textContent=optional;};
      const read=(kind,full=false)=>{
        if(!selectedIds.size||selectedIds.size>6){
          if(!selectedIds.size)selection.textContent="还没选文献。请勾选 1 至 6 个版本再继续。";
          focusStep(firstRecord);return;
        }
        if(kind==="evidence"&&!q.value.trim()){
          note.textContent="请写下想核对的具体问题，或直接点「生成选定文献矩阵」。";
          q.focus();return;
        }
        if(full&&result.records.some(p=>selectedIds.has(p.id)&&!p.full_text_link)){
          say("请只勾选带公开全文链接的题录。其余版本可用已有材料核对。",true);return;
        }
        return chat(kind==="matrix"?"只将选定版本做成证据矩阵":(full?"获取公开全文并定向精读：":"单项补证：")+q.value.trim(),"discuss",
          undefined,{deliverable:kind,records_turn:t.id,...(full?{read_full_text:true}:{})},[...selectedIds]);
      };
      selection.textContent="勾选 1 至 6 个版本。生成矩阵时，只把所选材料的片段交给课题模型。";
      ai.append(selection,button("生成选定文献矩阵",()=>read("matrix")),note,q,button("只核对这一项",()=>read("evidence")));
      if(result.records.some(p=>p.full_text_link)){
        ai.append(button("取公开全文并定向精读",()=>read("evidence",true)),
          h("small","仅联网获取所选题录关联的公开全文。获取失败时保留缺口，不用摘要代替。"));
      }
      if(result.records.some(p=>p.citation_source)){
        ai.append(button("双向追踪选中论文",()=>{
          const seeds=result.records.filter(p=>selectedIds.has(p.id));
          if(!seeds.length||seeds.length>5||seeds.some(p=>!p.citation_source)){
            say("请勾选 1 至 5 篇带有可追踪标识的公开题录。",true);return;
          }
          return chat("双向追踪已选论文的参考文献和被引论文","discuss",undefined,
            {deliverable:"records",records_turn:t.id,seed_ids:seeds.map(p=>p.id),
             sources:[...new Set(seeds.map(p=>p.citation_source))],date_from:result.date_from,date_to:result.date_to,
             max_pages:2,citation_hops:1,max_citation_seeds:seeds.length});
        }),h("small","仅向原检索服务发送已选论文标识，沿用年份范围。追踪一跳，每个方向最多两页，不下载正文。"));
      }
      const drafts=record.turns.flatMap(turn=>(turn.identification?.drafts||[]).filter(d=>
        d.duplicate_of===null&&((turn.node_id===n.id&&turn.revision===n.revision)||n.draft_ref?.version_id===d.version_id)));
      if(drafts.length){
        const target=h("select");target.setAttribute("aria-label","选择只读初核的草稿");
        target.append(new Option("选择只读初核的草稿",""));
        drafts.forEach(d=>target.append(new Option(d.idea.node.question,d.version_id)));
        ai.append(target,button("用勾选的文献初核草稿",()=>{
          if(!target.value||!selectedIds.size||selectedIds.size>6){say("请选择草稿和 1 至 6 个文献版本。",true);return;}
          return chat("只用勾选的文献初核草稿，不保存、不改题。","discuss",null,null,[...selectedIds],null,
            {draft_version:target.value,records_turn:t.id});
        }));
      }
    }
    if(["matrix","survey"].includes(result.deliverable)&&result.rows?.length){
      const scroll=h("div"),table=h("table"),head=h("tr"),body=h("tbody");
      scroll.dataset.result="matrix";
      const survey=result.deliverable==="survey";
      const columns=survey
        ?{task:"研究问题",method:"核心方法与基线",data:"实验设定",finding:"主要结论",limitation:"作者明示局限"}
        :{task:"任务",data:"对象与条件",method:"方法与对照",finding:"结果",limitation:"作者明示局限"};
      scroll.style.overflowX="auto";scroll.tabIndex=0;
      table.append(h("caption","选定文献证据矩阵"));
      for(const title of ["文献版本",...Object.values(columns)])head.append(h("th",title));
      const header=h("thead");header.append(head);table.append(header,body);
      for(const row of result.rows){
        const tr=h("tr"),paper=h("th",survey?row.title:row.title+" · "+row.version);
        if(survey)paper.title=row.version;
        paper.append(h("small"," "+citationLabel(row)));tr.append(paper);
        for(const key of Object.keys(columns)){
          const td=replyField("td",row.fields[key]);td.style.minWidth="9em";
          if(row.refs[key])appendCitations(td,row.refs[key],t.survey?.matrix_evidence||t.evidence);
          tr.append(td);
        }
        body.append(tr);
      }
      scroll.append(table);ai.append(scroll);
      for(const topic of result.themes)ai.append(replyField("p",topic.name+" · "+topic.description));
      for(const text of [...result.caveats,...t.receipt.missing])ai.append(replyField("small",limitation(text)));
    }
    for(const row of result.rows||[]){
      const scope=result.reading_scope[row.document_id];
      if(scope.semantic)details.append(h("small",row.title+" · 本机选段 · "+matchNote(scope.semantic)));
      if(scope.semantic?.contexts?.length)details.append(h("small","PaperQA2 多样化选段 · 正文字符 "+
        scope.semantic.contexts.map(p=>(p.start+1)+"–"+p.end).join("、")));
      const relevance={direct:"直接相关",method:"方法相关",background:"背景资料",off_topic:"与主题无关"};
      details.append(h("p",[row.title,row.version,relevance[row.relevance],"已读 "+scope.provided_characters+"/"+scope.saved_characters+" 字符"].filter(Boolean).join(" · ")));
      for(const [field,refs] of Object.entries(row.refs)){
        const line=replyField("p",row.fields[field]);
        appendCitations(line,refs,t.survey?.matrix_evidence||t.evidence);
        details.append(line);
      }
    }
    for(const note of t.receipt.missing)details.append(h("p",limitation(note)));
    ai.append(details);
    if(result.deliverable==="matrix")matrixActions(ai,t,n,result,t.id);
  }
  function matrixActions(ai,t,n,result,turnId,more=ai){
    if(result.rows?.length&&n.id===t.node_id&&n.revision===t.revision&&n.state==="active"&&!isProjectReadOnly()){
      if(result.rows.length>=2)more.append(button("跨论文发现变量",()=>chat("跨论文发现变量，暂不生成假设","discuss",
        undefined,undefined,undefined,{matrix_turn:turnId})));
      const diagnose=button("只诊断科研瓶颈",()=>chat("只诊断科研瓶颈，暂不生成草稿","discuss",undefined,undefined,undefined,
        {matrix_turn:turnId}));
      const identify=button(more===ai?"从这份矩阵识别候选缺口":"识别候选缺口",()=>chat("从这份矩阵识别候选缺口","discuss",undefined,undefined,undefined,
        {matrix_turn:turnId}),more===ai?"idea-primary":"guide-action");
      if(!t.identification)guideTarget(more===ai?diagnose:identify,"查看分析选项","证据矩阵已生成。可分析现有研究的局限，或识别待验证的研究缺口。");
      more.append(diagnose);
      ai.append(identify);
      if(record.review_features?.includes("replication")&&result.rows.some(row=>row.relevance==="direct"&&row.refs?.finding?.length))
        more.append(button("从实测结果设计复现实验",()=>chat("依据实测基线设计单因素配对复现实验，保留原题。","discuss",undefined,undefined,undefined,
          {matrix_turn:turnId,replication:true})));
    }
  }
  async function chat(message,mode,choice,retrieval,document_ids,identification,verification,review,step_turn){
    if(body.querySelector("[data-importing]")){say("请先完成原文导入或输入“取消导入”。",true);return null;}
    if(!record||busy()||sending){say("请等待当前回复完成，或先停止本次回复。",true);return null;}
    const n=selected();
    if(!mode && n.candidate_id && n.candidate_version && n.saved_choice){
      const check=message.match(/^(逐段)?(?:正式|确认)?反查(?:当前|已保存的?)?候选(?:[：:]\s*(.{1,200}))?[。！]?$/);
      if(check)verification={candidate_id:n.candidate_id,expected_candidate_version:n.candidate_version,
        public_queries:check[2]?[check[2]]:[],comparison_reading:check[1]?"segmented":"focused"};
    }
    if(!mode && /^(?:现象与疑问|观察现象)[：:]/.test(message))mode="observe";
    if(!mode && /^(?:跨领域启发|跨领域迁移)[：:]/.test(message))mode="transfer";
    if(!mode && /^(?:请)?(?:整理为候选|整理成候选|生成候选预览)[。！]?$/.test(message))mode="prepare";
    // A review frames this revision once. Both typed replies and option clicks continue the discussion.
    if(!mode)mode=record.turns.some(t=>t.node_id===n.id&&t.revision===n.revision&&(t.guide?.focus||t.survey))?"discuss":"guide";
    const auto_research=mode==="guide"&&!document_ids?.length&&!record.turns.length&&message===n.question&&!toolPrefix.test(message);
    return submit(endpoint()+"/"+record.id+"/chat",{
      request_id:crypto.randomUUID(),node_id:n.id,revision:n.revision,message,mode,auto_research,choice,retrieval,document_ids,identification,verification,review,step_turn
    });
  }
  async function edit(data){const n=selected();return submit(endpoint()+"/"+record.id+"/edit",{request_id:crypto.randomUUID(),node_id:n.id,revision:n.revision,...data});}
  function manual(mode){
    const input=body.querySelector(".idea-composer textarea");
    if(!input)return;
    if(input.value.trim())return say("请先发送或保留输入框中的内容。",true);
    input.value=mode==="add"?"添加问题：":"修改问题："+selected().question;
    input.dispatchEvent(new Event("input"));input.focus();
  }
  function previousCheck(parent,check){
    const box=h("details",undefined,"guide-pivot");
    box.append(h("summary",check.status==="covered"?"原题有高度重合的工作，已转查差异":"已从原题进一步核查备选方向"),
      replyField("strong",check.focus.question),replyField("p",check.reason));
    for(const citation of check.evidence){
      box.append(h("p",citation.title),h("blockquote",citation.quote),
        button("在论文中定位",()=>ConversationDesk.readAlong(citation.source_id,citation.quote,true,citation)));
    }
    check.searches.forEach(item=>box.append(h("small",item.source+" · "+item.query+" · "+sourceStatus(item.status))));
    parent.append(box);
  }
  function checkPriorArt(){
    return chat("请按当前课题权限检索最接近本题的研究，优先核对能推翻新意的先例和实验差异。","guide");
  }
  function offerPublicSearch(area){
    if(state.projects.find(p=>p.id===state.project).config.allow_external_queries)
      area.append(button("联网检索本题",checkPriorArt,"guide-action"));
  }
  function renderGuide(ai,turn,node,latest){
    const report=turn.guide;
    const interactive=latest&&!report.recap&&turn.revision===node.revision&&!isProjectReadOnly()&&node.state!=="parked";
    const labels={covered:"已有工作高度重合",candidate:"候选空白，仍需反证",overlap:"已有部分依据，待核实",unverified:"证据不足"};
    const fields={setting:"对象与条件",comparison:"方法与对照",outcome:"测量与结果"};
    const sources={search_local:"课题资料",search_public:"公开检索",openalex:"OpenAlex",arxiv:"arXiv",fetch_full_text:"获取全文"};
    const area=h("div",undefined,"research-guide");
    if(report.recap){
      const details=h("details");
      details.append(h("summary","展开原核查报告与引文"),area);
      ai.append(replyBody(turn.reply.message),details);
    }else ai.append(area);
    const control=(text,fn)=>{
      const b=button(text,fn,"guide-action");
      b.dataset.guideSend="";
      return b;
    };
    if(report.focus){
      const focus=report.focus;
      const title=replyField("h4",focus.question);
      const closest=report.works.find(w=>Object.values(w.fields).some(f=>f.relation==="same"));
      const noMatch=report.works.length>0&&!closest;
      const statusName=noMatch?"unverified":report.status;
      const status=h("span",labels[statusName],"guide-status");
      status.dataset.status=statusName;
      const decision=h("div",undefined,"guide-decision");
      decision.append(status);
      if(interactive&&report.follow_up){
        decision.append(button("跳到回答选项",()=>focusStep(area.querySelector(".guide-options button")),"guide-jump"));
      }
      area.append(decision,title,replyField("p",noMatch?"所读材料没有相符项，不能确认直接覆盖或科研空白。":report.reason));
      if(report.papers?.length){
        const papers=h("details");
        papers.append(h("summary","本轮选读 "+report.papers.length+" 篇 · 年份、DOI 与 IF"));
        for(const paper of report.papers){
          const line=h("p",paper.title);
          line.append(h("small"," "+citationLabel(paper)));papers.append(line);
        }
        area.append(papers);
      }
      const scope=h("details");
      if(Number.isInteger(report.full_text_count)){
        const cited=new Set(report.works.filter(w=>w.kind==="full_text").map(w=>w.id)).size;
        if(cited&&interactive){
          const ids=[...new Set(report.works.filter(w=>w.kind==="full_text").map(w=>w.id))];
          area.append(control("用对照的 "+cited+" 篇正文生成证据矩阵",()=>chat(
            "仅将本轮对照的正文做成证据矩阵，保留原题。","discuss",undefined,{deliverable:"matrix"},ids)));
        }
      }
      if(report.searches.some(s=>s.truncated||s.pagination_unknown||s.source_incomplete||s.missing_abstract_count||s.unknown_date_count))
        area.append(h("small","只读入部分检索结果。没找到的对照仍待核查，不能据此认定空白。"));
      const publicSearch=report.searches.some(item=>["openalex","arxiv"].includes(item.source));
      if(interactive&&publicSearch&&record.review_features?.includes("survey")&&state.projects.find(p=>p.id===state.project)?.config.allow_external_queries){
        const expand=control("按 30+ 篇目标建池并精读 5 篇",()=>chat("文献综述："+node.question,"discuss"));
        expand.title="按原题重新检索、补查和撰写综述，Yila 与模型按实际使用计费";
        area.append(expand);
      }
      const scopeLabel=publicSearch?"检索与证据":"仅核对课题资料";
      if(!publicSearch){
        area.append(h("p",report.read_count===0
          ?"本轮只查了课题库，读到 0 篇。未检索公开文献，不能据此判断有无先例。"
          :"本轮仅核对课题资料，未检索公开文献。","idea-small"));
        if(interactive)offerPublicSearch(area);
      }
      if(closest){
        const delta=Object.values(closest.fields).find(f=>f.relation==="different");
        if(delta){
          const difference=h("p");
          difference.append(h("b","关键差异　"),replyField("span",delta.finding));
          area.append(difference);
        }
      }
      scope.append(h("summary",closest?"最接近 · "+closest.title:scopeLabel+" · 选读 "+report.read_count+" 篇"));
      if(Number.isInteger(report.full_text_count))
        scope.append(h("small","已取正文 "+report.full_text_count+" 篇 · 仅摘要 "+report.abstract_count+" 篇"));
      if(closest)scope.append(h("small",scopeLabel+" · 选读 "+report.read_count+" 篇 · 对照 "+new Set(report.works.map(w=>w.id)).size+" 篇"));
      Object.entries(fields).forEach(([key,label])=>scope.append(replyField("p",label+"　"+focus[key])));
      if(focus.resources)scope.append(replyField("p","已知条件　"+focus.resources));
      if(focus.assumptions.length)scope.append(replyField("p","待确认的假设　"+focus.assumptions.join("、")));
      for(const work of report.works){
        const paper=h("article",undefined,"guide-paper");
        paper.append(h("strong",work.title),h("small",citationLabel(work)+" · "+(work.kind==="full_text"?"正文节选":work.kind==="abstract"?"仅摘要":"材料节选")));
        for(const [key,label] of Object.entries(fields)){
          const field=work.fields[key];
          const row=h("div",undefined,"guide-comparison");
          const relation={same:"相符",different:"有差异",unknown:"未核实"}[field.relation];
          row.append(h("b",label+" · "+relation),replyField("span",field.finding));
          const citation=turn.evidence.find(e=>e.passage_id===field.passage_id);
          if(citation){
            const quote=h("details");
            quote.append(h("summary","查看原文依据"),h("blockquote",citation.quote),
              button("在论文中定位",()=>ConversationDesk.readAlong(citation.source_id,citation.quote,true,citation)));
            row.append(quote);
          }
          paper.append(row);
        }
        if(work.limitation)paper.append(h("p","支持局限判断的原文"),h("blockquote",work.limitation));
        scope.append(paper);
      }
      scope.append(h("strong","检索记录 · "+new Date(turn.at).toLocaleDateString("zh-CN")));
      report.searches.forEach(item=>{
        let result=["ok","succeeded"].includes(item.status)?"读入 "+item.count+" 篇":sourceStatus(item.status);
        if(Number.isInteger(item.total_available))result+="，来源报告 "+item.total_available+" 条";
        if(item.truncated)result+="，结果截断";
        if(item.missing_abstract_count)result+="，缺摘要 "+item.missing_abstract_count+" 条";
        if(item.pagination_unknown||item.source_incomplete||item.unknown_date_count)result+="，范围不完整";
        const via=item.yila_status?(item.direct_fallback?"Yila（"+item.yila_status+"，未取到可读材料）→ ":"Yila MCP · "):"";
        if(item.replay)result+="，复用 Yila 结果";
        else if(item.credits_charged!=null)result+="，Yila "+item.credits_charged+" 积分";
        scope.append(h("p",via+(sources[item.source]||item.source)+" · "+item.purpose+" · "+result+"\n"+item.query,"guide-query"));
      });
      scope.append(h("small","按论文标识合并版本，共 "+report.work_count+" 篇。判断限于本轮核对的片段，未读到的内容不能作为空白证据。"));
      if(interactive){
        if(report.bodies?.length){
          const choices=h("details"),marked=new Set();
          choices.append(h("summary","另选已取得的正文（含未被对照的论文）"));
          for(const body of report.bodies){
            const label=h("label"),box=h("input");box.type="checkbox";
            box.onchange=()=>{if(box.checked)marked.add(body.id);else marked.delete(body.id);};
            label.append(box,h("span",body.title+" · "+citationLabel(body)));choices.append(label);
          }
          choices.append(control("用勾选的正文生成矩阵",()=>{
            if(!marked.size||marked.size>6){say("请勾选 1 至 6 篇正文。",true);return;}
            return chat("仅将勾选的正文做成证据矩阵，保留原题。","discuss",undefined,{deliverable:"matrix"},[...marked]);
          }));
          scope.append(choices);
        }
        if(interactive)scope.append(button("扩大检索范围复核",()=>chat("建立文献池："+focus.question,"discuss")));
      }
      area.append(scope);
      report.directions.forEach((direction,index)=>{
        const first=index===0&&!direction.defer&&direction.target==="focus";
        const block=h("details",undefined,"guide-route");
        const badge=direction.defer?"暂缓":first?"优先验证":"备选";
        block.append(replyField("summary",first?"验证方案与适用条件":badge+" · "+direction.question));
        if(direction.target==="alternative")block.append(h("small","这个新问题还需要单独核查已有工作。"));
        block.append(replyField("p",direction.value));
        const feasibility={unknown:"条件待确认",plausible:"按现有条件可尝试",blocked:"暂缺条件"}[direction.feasibility];
        block.append(replyField("p",feasibility+"　"+direction.requirement));
        const pilot=h("p",undefined,"guide-pilot");
        pilot.append(h("b","验证方案"),replyField("span",direction.pilot));
        const risk=h("p",undefined,"guide-risk");
        risk.append(h("b","修订条件"),replyField("span",direction.stop_if));
        block.append(pilot,risk);
        const adopted=record.events.some(e=>e.adoption===turn.id+":"+index);
        const checked=direction.target==="focus"&&node.origin==="discussed"&&!report.previous;
        if(interactive&&!checked&&!direction.defer&&!adopted&&direction.question!==node.question){
          const use=control("采用并继续核查",async()=>{
            const result=await edit({action:"adopt",turn_id:turn.id,suggestion_index:index});
            if(result&&selected()?.question===direction.question)
              await checkPriorArt();
          });
          use.title="将此问题加入问题树，并使用当前模型继续核查";
          block.append(use);
          if(first)block.open=true;
        }
        area.append(block);
      });
    }else area.append(answerText(turn));
    if(report.follow_up){
      const follow=h("div",undefined,"guide-next");
      const heading=h("strong");
      heading.append(replyField("span",report.follow_up.question));
      follow.append(heading);
      if(report.follow_up.impact)follow.append(replyField("small",report.follow_up.impact));
      if(interactive){
        const options=h("div",undefined,"guide-options");
        options.setAttribute("role","group");
        options.setAttribute("aria-label",heading.textContent);
        options.setAttribute("aria-description","选择一项直接发送，也可以在下方输入回答。");
        heading.append(h("small","选择即发送"));
        const choices=[...report.follow_up.options];
        if(!choices.some(x=>undecided.test(x)))choices.push("还不确定，先按低成本方案继续");
        choices.forEach((answer,index)=>{
          const send=button("",()=>chat(answer,undefined,{turn_id:turn.id,index}),"guide-action");
          if(!index)guideTarget(send,"查看选项",heading.firstChild.textContent);
          const number=h("span",String(index+1),"guide-number");
          number.setAttribute("aria-hidden","true");
          send.append(number,replyField("span",answer));
          send.title="提交所选条件";
          options.append(send);
        });
        follow.append(options);
      }
      area.append(follow);
    }
  }
  function evidence(turn){const d=h("details",undefined,"idea-evidence-list"),items=turn?.evidence||record.turns.filter(t=>t.node_id===selected().id&&t.revision===selected().revision&&t.status==='answered').flatMap(t=>t.evidence);
    const thread=body.querySelector(".idea-thread");
    thread.querySelector(".idea-evidence-list")?.remove();
    d.open=true;d.append(h("summary","文献依据 · "+items.length));
    thread.append(d);
    appendEvidence(d,items,turn);
    d.scrollIntoView({block:"nearest"});
  }
  function appendEvidence(d,items,turn){
    if(!items.length)d.append(h("p","当前问题尚未形成引用依据。可以在对话中请求查证；已选材料不等于支持该问题。"));
    items.forEach(e=>{
      const box=h("article",undefined,"idea-evidence");
      const fromReading=turn?.survey||turn?.retrieval;
      box.append(h("h3",(fromReading?e.passage_id+" · ":"")+e.title),h("blockquote",e.quote),replyField("p",e.explanation));
      if(fromReading&&e.pages?.length)box.append(h("small","PDF 第 "+e.pages.join("、")+" 页 · 字符位置 "+e.start+"–"+e.end));
      if(fromReading&&/^https?:\/\//i.test(e.url||"")){
        const link=h("a","打开文献来源");link.href=e.url;link.target="_blank";link.rel="noreferrer noopener";box.append(link);
      }
      box.append(citation(e,"在原文中查看"));
      d.append(box);
    });const sources=h("details");sources.append(h("summary","探索起点选择的材料（不代表结论已证实）"));record.sources.forEach(s=>sources.append(h("p",s.title)));d.append(sources);
  }
  function evolution(){return IdeaJourney.openReplay(record.id,body.querySelector(".idea-thread"));}
  function renderPattern(box,design,labels,knowledge){
    const link=h("details");link.open=!knowledge;
    box.append(h("strong",labels.main==="未匹配现有模式"?"研究设计":"创新模式 · "+labels.main),replyField("p",design.move));
    if(labels.sub)box.append(h("small",design.sub_pattern+" · "+labels.sub));
    link.append(h("summary","研究设计与预期贡献"),
      replyField("p","适用条件　"+design.fit),replyField("p","简单替代方案　"+design.simple_baseline),
      replyField("p","预期增益与失效条件　"+design.added_value));
    if(knowledge)link.append(replyField("p","拟获得的知识　"+knowledge));
    const dep=design.companion_dependency;
    if(dep)link.append(h("strong","配套方法 · "+labels.companion),replyField("p","所需数据　"+dep.object),
      replyField("p","数据来源　"+dep.producer),replyField("p","用途　"+dep.consumer),
      replyField("p","移除的影响　"+dep.removal_effect));
    link.append(h("small","方法来源为 Idea-Spark。研究贡献仍需实验验证和独立查新。"));
    box.append(link);
  }
  function variableTable(ai,t,readOnly){
    const data=t.identification.variable_table;
    const roles={factor:"解释变量",outcome:"结局",control:"固定条件",moderator:"调节因素"};
    const box=h("div"),table=h("table"),head=h("tr"),header=h("thead"),body=h("tbody");
    box.dataset.result="variables";
    box.style.overflowX="auto";box.tabIndex=0;
    table.append(h("caption","跨论文变量表 · "+data.work_count+" 项工作 · "+data.records.length+" 条实验记录"));
    head.append(h("th","论文与实验"));
    const definitions=h("details");
    definitions.append(h("summary","变量定义与提取覆盖"));
    for(const col of data.columns){
      const th=h("th",col.name);
      th.append(h("small"," · "+roles[col.role]));head.append(th);
      definitions.append(replyField("p",col.name+"　"+col.coverage+"/"+data.records.length+" 条有值 · "+col.description),
        replyField("small",col.why));
    }
    header.append(head);table.append(header);
    for(const r of data.records){
      const tr=h("tr"),label=h("th",r.uuid+" · "+r.title);
      label.append(h("small"," "+r.version+" · "+r.experiment+" · 工作 "+r.work));tr.append(label);
      for(const col of data.columns){
        const cell=r.cells[col.name],td=h("td");
        if(!cell)td.append(h("span","未知"));
        else{
          const link=h("details");
          const label=h("summary",cell.value+(cell.unit?" "+cell.unit:"")+" ");
          const source=t.evidence.find(e=>e.source_id===r.paper_id&&e.passage_id===cell.passage_id);
          label.append(source?citation(source,"〔"+cell.passage_id+"〕"):"〔"+cell.passage_id+"〕");
          link.append(label);
          if(source)link.append(h("blockquote",source.quote));
          td.append(link);
        }
        tr.append(td);
      }
      body.append(tr);
    }
    table.append(body);box.append(table);ai.append(box,definitions);
    for(const pair of data.comparisons)ai.append(h("small","可比较　"+pair.factor+" 与 "+pair.outcome+
      (pair.controls.length?" · 固定 "+pair.controls.join("、"):"")+" · "+pair.uuids.join("、")));
    for(const gap of data.limitations)ai.append(replyField("p",gap));
    if(t.identification.state==="variables"&&!readOnly&&data.comparisons.length){
      const derive=button("依据变量表生成假设",()=>chat("依据这份变量表生成跨论文假设","discuss",undefined,undefined,undefined,
        {variable_turn:t.id}),"idea-primary");
      guideTarget(derive,"查看变量表","核对变量定义、对照条件和原文依据后，可生成跨论文假设。");
      derive.disabled=busy();ai.append(derive);
    }
  }
  function proposeDesign(turn){
    const info=turn.identification,clue=info.diagnosis.clues.find(c=>c.key===info.selected_clue);
    const box=dialog("补充 "+clue.key+" 实验条件"),input=h("textarea");
    const question=h("label","怎样比较两组？用什么指标判断？");
    input.rows=6;input.maxLength=3000;input.placeholder="写下对照组、干预组、共同样本和主指标。暂时拿不到的材料可注明待收集。";
    question.append(input);
    const send=button("按新条件生成草稿",async()=>{
      send.disabled=true;
      const result=await chat(input.value.trim(),"discuss",undefined,undefined,undefined,
        {selection_turn:turn.id,clue_key:clue.key,diagnosis_number:info.diagnosis_number,proposed_design:true});
      if(result)box.close();
      else send.disabled=false;
    },"idea-primary");
    input.oninput=()=>{send.disabled=input.value.trim().length<5||input.value.trim()===turn.message.trim();};
    send.disabled=true;
    box.append(replyField("p",clue.title),question,
      h("p","仅使用已有文献，不自动保存候选。按模型用量计费。"),send);
    input.focus();
  }
  function renderIdentification(ai,t,n,records){
    const info=t.identification,readOnly=isProjectReadOnly()||t.revision!==n.revision||n.state!=="active";
    if(info.variable_table)variableTable(ai,t,readOnly);
    const other=(info.missing||[]).filter(item=>!info.design_audit?.issues?.includes(item));
    if(other.length&&!t.survey){
      const gaps=h("details",undefined,"idea-steps");
      gaps.append(h("summary","证据局限与待核实事项 · "+other.length+" 项"));
      for(const item of other)gaps.append(replyField("p",limitation(item)));
      records.append(gaps);
    }
    if(info.design_audit?.issues?.length){
      const reasons=h("details");
      reasons.dataset.result="analysis";
      reasons.append(h("summary","实验设计未通过核查 · "+info.design_audit.issues.length+" 项"));
      ai.append(reasons);
      if(!readOnly&&info.state==="zero"&&info.selected_clue&&!info.revision&&!info.redesigned_from){
        const used=record.turns.some(turn=>turn.identification?.redesigned_from===t.id);
        const retry=button(used?"已修订实验设计":"按审查意见修订一次实验设计",()=>chat(
          "按审查意见修订一次实验设计，保留原题并重新核查","discuss",undefined,undefined,undefined,
          {selection_turn:t.id,clue_key:info.selected_clue,diagnosis_number:info.diagnosis_number}));
        retry.disabled=used||busy();reasons.append(guideTarget(retry,"查看审查意见",
          "先查看具体问题，再按审查意见修订 "+info.selected_clue+"。会保留原题和已读文献。"));
      }
      for(const [i,issue] of info.design_audit.issues.entries())reasons.append(replyField("p",(i+1)+". "+issue));
    }
    if(info.scope_audit){
      const scope=h("details");
      scope.append(h("summary","查看复现实验的资源与数量核算"));
      for(const line of info.scope_audit.calculations)scope.append(replyField("p",line));
      records.append(scope);
    }
    const relation={same:"同一预测",overlapping:"部分重叠",distinct:"不同方向"};
    for(const c of info.diagnosis?.clues||[]){
      const choosing=info.state==="choose"&&info.choices.includes(c.key);
      const option=h("details",undefined,"idea-candidate");
      option.dataset.result="analysis";
      option.open=choosing;
      option.append(replyField("summary",c.key+" · "+c.title));
      const card=choosing?h("details"):option;
      if(choosing){
        option.append(replyField("p",c.unknown),card);
        card.append(h("summary","研究依据"));
      }else card.append(replyField("p","**待核实问题**　"+c.unknown));
      card.append(replyField("p","**已有证据**　"+c.known),replyField("p","**研究意义**　"+c.value));
      const bottleneck=info.bottlenecks?.[c.key];
      if(bottleneck){
        const goal={method:"提出方法",theory:"理论分析",empirical_reveal:"实证辨析"}[bottleneck.contribution_type];
        card.append(h("strong","科研瓶颈 · "+goal),replyField("p",bottleneck.statement),
          replyField("p","预期观察结果　"+bottleneck.if_removed),
          h("small",bottleneck.work_count===1?"仅依据一项工作，结论限于所读材料。":"已核对 "+bottleneck.work_count+" 项相邻工作，仍需独立查新。"));
        for(const [index,a] of bottleneck.closest_adjacent.entries()){
          const work=h("details"),passage=(t.evidence||[]).find(p=>p.passage_id===a.passage_id&&p.source_id===a.source_id);
          const summary=h("summary",(index?"相关工作":"最接近的工作")+" · "+a.title+" ");
          summary.append(passage?citation(passage,"〔"+a.passage_id+"〕"):"〔"+a.passage_id+"〕");
          work.append(summary,
            h("small",a.version+(a.text_kind==="abstract"?" · 仅摘要":"")),
            replyField("p","已解决　"+a.resolved),replyField("p","仍未区分　"+a.residue));
          if(passage)work.append(h("blockquote",passage.quote));
          card.append(work);
        }
      }
      for(const condition of c.conditions){
        const label={verified:"已核对",invalidates:"前提不成立",unknown:"未决"};
        card.append(replyField("p",label[condition.status]+" · "+condition.question+"　"+condition.reason));
      }
      const theory=bottleneck?.theory;
      if(theory){
        card.append(h("strong","跨论文假设 · 待验证"),replyField("p",theory.statement),
          replyField("p","竞争解释　"+theory.alternative),
          h("small","支持记录　"+theory.supporting.join("、")+" · 反向记录　"+(theory.conflicting.join("、")||"本组未标出")));
        if(theory.unaccounted.length)card.append(h("small","本次未解释　"+theory.unaccounted.join("、")));
        for(const limit of theory.special_cases)card.append(replyField("p","适用边界　"+limit));
      }
      const match=info.selected_clue===c.key&&info.pattern_review;
      if(match)renderPattern(card,match.innovation,match.pattern_labels);
      if(!readOnly&&choosing){
        if(bottleneck&&!match){
          const analyze=button("匹配 "+c.key+" 的创新模式",()=>chat("只匹配 "+c.key+" 的创新模式，暂不生成草稿","discuss",
            undefined,undefined,undefined,{selection_turn:t.id,clue_key:c.key,diagnosis_number:info.diagnosis_number}));
          analyze.disabled=busy()||record.turns.some(turn=>turn.identification?.selection_turn===t.id&&
            turn.identification.selected_clue===c.key&&turn.identification.pattern_review);
          option.append(analyze);
        }
        const used=record.turns.some(turn=>turn.identification?.selection_turn===t.id&&turn.identification.selected_clue===c.key&&!turn.identification.pattern_review);
        if(used)option.open=false;
        const choose=button(used?"已选 "+c.key:match?"按此模式生成草稿":"选择 "+c.key+" 生成草稿",()=>chat(
          match?"按 "+c.key+" 已匹配的创新模式生成草稿":"选择线索 "+c.key+" 生成候选草稿","discuss",undefined,undefined,undefined,
          {selection_turn:t.id,clue_key:c.key,diagnosis_number:info.diagnosis_number}),"idea-primary");
        guideTarget(choose,"查看线索","生成草稿不会自动保存候选。");
        choose.disabled=used||busy();option.append(choose);
      }
      (choosing?ai:records).append(option);
    }
    for(const draft of info.drafts)ai.append(candidatePreview(t,n,draft));
    for(const pair of info.comparisons)ai.append(replyField("p",
      "草稿 "+(pair.left+1)+" 与 "+(pair.right+1)+" · "+relation[pair.relation]+"　"+pair.reason));
  }
  function renderVerification(ai,t,n){
    const v=t.verification,box=h("details",undefined,"idea-candidate");
    box.dataset.result="verification";
    box.append(h("summary",v.formal?"查看反查范围、逐项比较和待复核内容":"查看只读初核与原文依据"));
    box.append(h("p","截至 "+v.scope.date_to+" · "+(v.formal?v.scope.sources.join("、"):"所选 "+v.scope.sources.length+" 份材料")+
      " · 实际查询 "+v.actual_queries.length+" 次 · "+(v.planned_complete?"计划内完成":"覆盖有限")));
    v.actual_queries.forEach(q=>box.append(h("p",[q.route,q.source,q.query,q.status&&sourceStatus(q.status)].filter(Boolean).join(" · "))));
    renderNoveltyCheck(box,v,t.evidence);
    for(const c of v.claims){
      const criterion=v.criteria[c.claim_id];
      box.append(h("h4",c.claim_id+" · "+c.question),h("p","先例须满足　"+criterion.defeat_if),
        h("p","仅部分重合　"+criterion.partial_if));
      c.remaining.forEach(x=>box.append(h("p",x)));
      for(const r of v.comparisons.filter(x=>x.claim_id===c.claim_id)){
        const item=h("details");
        item.append(h("summary",(c.strongest===r.ref?"最强先例 · ":"")+r.title+" · "+r.document.version),
          h("p","同一实验　"+({yes:"是",no:"否",unknown:"待核"}[r.same_experiment])+"　"+r.issues.join("、")));
        r.groups.forEach(g=>item.append(h("p",[g.location,g.sample,g.baseline,g.configuration,g.measure,g.link].join(" · "))));
        Object.entries(r.facets).forEach(([k,f])=>{
          item.append(h("p",criterion.checks[k]+" · "+({supported:"覆盖",different:"明确不同",unknown:"未定"}[f.verdict])+"　"+f.reasoning));
          f.evidence_ids.forEach(id=>{const e=t.evidence.find(p=>p.passage_id===id);if(e)item.append(h("blockquote",e.quote),citation(e,"定位原文"));});
        });
        if(r.boundary)item.append(h("p",r.boundary.difference+"　"+r.boundary.value));
        box.append(item);
      }
    }
    box.append(h("p","实施条件　"+v.applicability_reason));
    if(v.formal&&n.candidate_id)box.append(guideTarget(button("查看候选与最新独立复核",()=>openCandidate(n.candidate_id)),
      "查看复核状态","正式综述须经独立复核。其他课题成员可在「功能选择」中打开「查看候选方向」核对核心主张。"));
    if(v.can_revise&&!isProjectReadOnly()&&n.revision===t.revision&&n.state==="active")
      box.append(guideTarget(button("保留反例，另拟一份草稿",()=>chat("允许基于本次核查结果另拟一份实质不同的草稿，不自动保存。",
        "discuss",null,null,undefined,{verification_turn:t.id})),"查看修订选项","先查看本次核查发现的先例，再决定是否保留反例、另拟草稿。"));
    ai.append(box);
    if(v.formal&&n.candidate_id&&n.candidate_version&&!isProjectReadOnly()&&n.state==="active"&&n.revision===t.revision
        &&record.turns.filter(x=>x.node_id===n.id&&x.revision===n.revision&&x.verification?.formal).at(-1)?.id===t.id){
      const write=button("生成正式综述",()=>chat("请用已复核的材料写正式综述，不新增检索。","discuss",
        undefined,undefined,undefined,undefined,undefined,{verification_turn:t.id,expected_candidate_version:n.candidate_version}));
      write.title="通过核心主张独立复核后，按可保留的主张撰写综述和研究提案，并核对引文。";
      if(record.review_features?.includes("baseline")&&v.claims.some(c=>c.claim_id==="P1"&&c.coverage==="answered")&&!v.claims.some(c=>c.claim_id==="P2"&&c.coverage==="answered")){
        const explain=button("写已复核的实验边界说明",()=>chat("只用已复核基线整理实验结果、适用边界和待验证方案，不新增检索。","discuss",
          undefined,undefined,undefined,undefined,undefined,{verification_turn:t.id,expected_candidate_version:n.candidate_version,scope:"baseline"}));
        explain.title="须独立复核 P1 并读完已保存正文。只说明实验的适用条件，不确认研究缺口。";
        ai.append(explain);
      }
      ai.append(write);
    }
  }
  function renderStudyPlan(host,plan){
    if(!plan)return;
    const box=h("details");
    box.dataset.result="experiment";
    box.append(h("summary","拟议实验方案与终止条件"));
    for(const d of plan.datasets)box.append(h("p",[d.name,d.split,d.sampling,d.sample_size?"拟用 "+d.sample_size+" 个样本":"样本量待定"].join(" · ")));
    if(plan.baselines.length)box.append(h("p","基线　"+plan.baselines.join("、")));
    for(const m of plan.metrics)box.append(h("p",m.name+"　"+m.definition+"　"+m.decision_rule));
    plan.steps.forEach((step,i)=>box.append(h("p",(i+1)+". "+step)));
    for(const [key,label] of Object.entries({support_rule:"支持",refute_rule:"证伪",inconclusive_rule:"未定",
      ablation:"消融",generalization:"泛化",robustness:"鲁棒性",stop_rule:"停止规则",fallback:"失败备用方案",resource_reason:"资源估算"})){
      const value=plan.inference[key]||plan[key];
      if(value)box.append(h("p",label+"　"+value));
    }
    plan.unresolved_prerequisites.forEach(x=>box.append(h("small","待确认　"+x)));
    host.append(box);
  }
  function renderReview(ai,t){
    const doc=t.review,current=doc.state==="current";
    const baseline=doc.judgment.claim_id==="P1";
    const title=(baseline?"实验边界说明":"研究缺口综述草稿")+" · 第 "+doc.version+" 版";
    const body=h(current?"section":"details",undefined,"idea-candidate");
    body.dataset.result="review";
    if(!current){
      ai.append(h("p",t.reply.message));
      if(doc.affected.length)ai.append(h("small","暂停引用 "+doc.affected.join("、")));
    }
    body.append(h(current?"h3":"summary",current?title:"回查历史稿 · "+title),h("small",doc.boundary));
    if(t.id!==doc.turn_id)body.append(h("p","已复用这版综述，未再次调用模型。","idea-small"));
    if(doc.rewritten.length)body.append(h("p","本版重核 "+doc.rewritten.join("、"),"idea-small"));
    // The same reference number may cite different passages in successive sentences.
    const numbers=new Map(doc.references.flatMap(ref=>ref.versions.map(book=>[book.id,String(ref.number)])));
    let sentence=0;
    for(const p of doc.paragraphs){
      const line=h("p");
      for(const part of p.text.split(/(〔[^〕]+〕)/)){
        if(!part.startsWith("〔")){line.append(part);continue;}
        const entries=doc.sentences[sentence++].refs.map(key=>doc.catalog[key]).filter(Boolean);
        for(const label of part.slice(1,-1).split("、")){
          const hits=entries.filter(e=>numbers.get(e.source_id)===label);
          if(!hits.length)line.append("〔"+label+"〕");
          for(const e of hits)line.append(citation(e,"〔"+label+"〕"));
        }
      }
      body.append(h("h4",p.heading),line);
    }
    if(doc.plan.minimum_claim)body.append(h("h4",doc.plan.minimum_claim.claim_id==="P2"?"已核核心问题（未拆分贡献）":"当前核查范围内的最小创新主张"),h("p",doc.plan.minimum_claim.statement));
    if(doc.proposal){
      const p=doc.proposal;
      const heading=h("h4",p.title_zh);heading.dataset.result="proposal";
      body.append(heading,h("p",p.title_en),h("p",p.abstract),h("p","研究动机　"+p.motivation),
        h("p","拟议方法　"+p.method),h("p","方法可能有效的原因　"+p.mechanism),h("p","适用边界　"+p.scope));
      for(const ref of p.refs)body.append(h("blockquote",ref+" · "+doc.catalog[ref].quote),citation(doc.catalog[ref],"定位原文"));
    }
    renderStudyPlan(body,doc.plan.experiment_plan);
    body.append(h("small","实施条件　"+doc.plan.limits));
    const proof=h("details");
    proof.append(h("summary","逐句查看依据和核查记录"));
    for(const sentence of doc.sentences){
      const item=h("details");
      item.append(h("summary",sentence.id+" · "+sentence.text));
      if(sentence.depends_on.length)item.append(h("small","依据前文 "+sentence.depends_on.join("、")));
      for(const key of sentence.refs){
        const e=doc.catalog[key];
        if(e){
          item.append(h("p",[key,e.title,e.version,"字符 ["+e.start+", "+e.end+")"].join(" · ")),
            h("blockquote",e.quote),button("定位原文 "+key,()=>ConversationDesk.readAlong(e.source_id,e.quote,true,
              {...e,document_id:e.source_id,project_id:state.project})));
        }else if(key==="J1"){
          item.append(h("p","核查 J1 · "+doc.judgment.question),h("p",doc.judgment.basis),
            h("small",(baseline?"基线实验":"核心主张")+"的独立复核共 "+doc.reviews.length+" 项。"));
          const best=doc.comparisons.find(c=>c.strongest);
          item.append(h("p",(baseline?"基线实验　":"最强先例　")+doc.books[best.document].title+" · "+best.boundary.difference));
        }else item.append(h("p","拟验证 "+key+" · "+doc.plan.significance),h("p",doc.plan.hypothesis),h("p",doc.plan.experiment));
      }
      proof.append(item);
    }
    const refs=h("details");
    refs.append(h("summary","参考文献（"+doc.references.length+" 项作品）"));
    for(const ref of doc.references)for(const book of ref.versions){
      refs.append(h("p","["+ref.number+"] "+[book.authors.join("、"),book.title,citationLabel(book),book.version].filter(Boolean).join(" · ")),
        button("查看保存版本 ["+ref.number+"]",()=>ConversationDesk.readAlong(book.id,"",true)));
    }
    body.append(proof,refs);ai.append(body);
  }
  function candidatePreview(t,n,draft){
    const c=draft?draft.idea.node:t.reply.candidate,box=h("details",undefined,"idea-candidate");
    box.dataset.result=draft?.version_id||"candidate";
    if(draft)box.dataset.draftVersion=draft.version_id;
    box.open=true;
    box.append(h("summary",draft?.replication?"复现实验草稿 · 新颖性待核查":draft?"研究假设草稿":"候选方向预览"),
      replyField("h4",c.question),replyField("p",c.significance));
    if(draft){
      const category={method_failure:"方法局限",assumption_gap:"假设局限",contradictory_findings:"研究矛盾",
        mechanism_gap:"机制缺失",evaluation_gap:"评测缺失",generalization_gap:"泛化缺失",cross_domain_transfer:"跨领域迁移"};
      const basis=h("details");
      basis.append(h("summary","文献依据与研究条件"+(category[c.gap_type]?" · "+category[c.gap_type]:"")));
      const test=draft.check.gap_test;
      if(test)basis.append(h("p","文献结果　"+test.premise),h("p","待检验差异　"+test.contrast));
      basis.append(replyField("p",draft.check.locations.join("、")+" · "+draft.idea.changed_assumption),
        replyField("p","**待验证前提**　"+c.assumption),replyField("p","**新颖性反证条件**　"+draft.check.overturning_evidence),
        replyField("p","**所需条件**　"+draft.check.feasibility_reason));
      if(draft.check.innovation&&draft.pattern_labels)
        renderPattern(basis,draft.check.innovation,draft.pattern_labels,draft.idea.new_knowledge);
      box.append(basis);
    }
    renderStudyPlan(box,draft?.check.experiment_plan||t.reply.experiment_plan);
    c.hypotheses.forEach((hyp,i)=>{
      const item=h("section",undefined,"draft-hypothesis");
      const explanation=hyp.explanation.replace(/^(?! )([\p{L}\p{N}（）() ·-]{2,24})(?<! )：/u,"**$1**：");
      item.append(h("b","H"+(i+1)),replyField("p",explanation,"hypothesis-text"));
      for(const [label,value] of [["预期结果",hyp.prediction],["反证条件",hyp.falsification]]){
        const line=h("p");
        line.append(h("span",label,"hypothesis-label"),replyField("span",value));
        item.append(line);
      }
      box.append(item);
    });
    const experiment=h("details");experiment.dataset.result="experiment";
    experiment.append(h("summary","验证方法与待核实问题"));
    Object.entries(c.experiment).forEach(([k,v])=>experiment.append(replyField("p",
      "**"+({intervention:"干预",control:"对照",measurement:"测量",interpretation:"判断",confound:"混杂"}[k]||k)+"**　"+v)));
    c.unknowns.forEach(x=>experiment.append(replyField("p",x)));box.append(experiment);
    const editable=!isProjectReadOnly()&&n.state==="active"&&(n.id!==t.node_id||n.revision===t.revision);
    if(draft&&draft.duplicate_of!==null){
      box.append(h("p","与草稿 "+(draft.duplicate_of+1)+" 重复，保留用于对照。"));return box;
    }
    const actions=h("div",undefined,"draft-actions");
    if(editable&&draft&&n.saved_choice?.version_id!==draft.version_id){
      const queries=draft.check.counter_queries;
      if(queries?.length&&queries.every(q=>q.trim()&&q.length<=500)){
        const search=h("details"),lookup=button("检索课题库",()=>chat("检索课题库："+queries.join(" / "),"discuss",undefined,
          {deliverable:"records",sources:["local"],queries,date_from:"1900-01-01",limit:15}));
        lookup.title="仅检索课题库，每个检索式最多返回 15 条题录";
        search.append(h("summary","先例检索式 · "+queries.length+" 条"));
        for(const query of queries)search.append(h("p",query));
        search.append(lookup);box.append(search);
      }
      const check=record.turns.findLast(x=>x.node_id===n.id&&x.revision===n.revision&&
        (x.check_progress?.draft_version===draft.version_id||(!x.verification?.formal&&x.verification?.draft_version===draft.version_id)));
      if(check?.verification){
        actions.append(h("span",check.verification.claims[1].coverage==="answered"?"所选材料包含相同的核心对照。":"初核已完成，仍需正式查新。"),
          button("查看初核结果",()=>openResult(check.id,"verification")));
      }
      else if(check&&["queued","running"].includes(check.status))actions.append(h("span","正在核查文献先例…"));
      else if(check&&record.next_steps?.[n.id]?.turn_id===check.id&&check.check_progress?.criteria_ready){
        if(record.turns.at(-1)!==check)actions.append(button("查看初核进度",()=>openResult(check.id,"verification")));
      }
      else{
        const allow=h("input");allow.type="checkbox";
        const label=h("label",undefined,"draft-option");
        label.append(allow,h("span","从原文补充核实一项疑问"));
        const run=button("只读初核草稿",()=>chat("核查草稿中的实验是否已有文献先例。","discuss",null,null,undefined,null,
          {draft_version:draft.version_id,allow_supplement:!!allow.checked}),"draft-check");
        run.title="仅核对原文，不保存候选或更改研究问题。模型服务按用量计费。";
        actions.append(label,run);
      }
      box.append(actions);
    }
    if(draft&&draft.suggestion_index!==null&&t.node_id===n.id){
      const branch=record.nodes.find(a=>a.draft_ref?.version_id===draft.version_id);
      if(branch)(editable?actions:box).append(button("打开已采纳的问题",()=>selectNode(branch.id)));
      else if(editable)actions.append(guideTarget(button("采纳为新问题",()=>edit({action:"adopt",turn_id:t.id,
        suggestion_index:draft.suggestion_index,draft_version:draft.version_id}),"idea-adopt"),
        "查看草稿","采纳为新问题后，可选择核心假设并保存候选方向。"));
      return box;
    }
    if(n.candidate_id){
      const saved=n.saved_choice;
      box.append(h("p",saved?.version_id===(draft?.version_id||t.version_id)&&saved?
        "已保存核心假设 H"+(saved.hypothesis_index+1)+"。":"当前问题已有保存的候选。"));
      if(editable&&saved&&saved.version_id===(draft?.version_id||t.version_id)&&n.candidate_version){
        const check=button("在课题库反查 H"+(saved.hypothesis_index+1),()=>chat("确认反查当前已保存候选。","discuss",null,null,undefined,null,
          {candidate_id:n.candidate_id,expected_candidate_version:n.candidate_version,public_queries:[]}));
        box.append(guideTarget(check,"查看候选","已保存 H"+(saved.hypothesis_index+1)+"。可以在课题库里查找相同假设的先例。"));
      }
      return box;
    }
    if(!editable)return box;
    const choice=h("select");choice.setAttribute("aria-label","保存候选的核心假设");
    guideTarget(choice,"选核心假设","请选择要验证的核心假设。确认保存后可正式反查。");
    choice.append(new Option("请先选择核心假设",""));
    c.hypotheses.forEach((_,i)=>choice.append(new Option("以 H"+(i+1)+" 为核心假设",String(i))));
    choice.value="";
    const save=button("确认保存到候选方向",async()=>{
      if(choice.value==="")return;
      const result=await edit({action:"save",turn_id:t.id,hypothesis_index:Number(choice.value),draft_version:draft?.version_id});
      if(result){say("候选已保存，尚未发起校核。");await refresh({background:true});}
    },"idea-primary");
    save.disabled=true;
    choice.onchange=()=>{save.disabled=choice.value==="";};
    const saveRow=h("div",undefined,"draft-save");
    saveRow.append(choice,save);box.append(saveRow);
    return box;
  }
  function openCandidate(id){
    const node=record.nodes.find(n=>n.candidate_id===id);
    if(!node||node.id!==nodeId)return;
    return chat("查看当前候选","discuss");
  }
  function onView(view){
    if(active&&view==="idea"&&alive(scope))return;
    reader?.close();
    active=view==="idea";document.body.classList.toggle("idea-active",active);clearTimeout(timer);if(!active)return;
    if(identity()!==scope){
      scope=identity();record=null;nodeId=null;sending=false;generation++;build();
      const saved=stored(key());
      if(saved){nodeId=saved.node;load(saved.id);}
      else if(ConversationDesk.latest())load(ConversationDesk.latest());
      else render();
    }else if(record)load(record.id);
  }
  function open(candidate, question=""){
    if(sending||pending()){say("请先等待提交完成或核实上次提交。",true);return;}
    if(!candidate&&question&&body.querySelector(".idea-start-form")){
      const input=body.querySelector(".idea-start-form textarea");
      if(!input.value.trim()){
        input.value=question;
        input.dispatchEvent(new Event("input"));
      }
      else if(input.value!==question)say("你有尚未发送的想法。请先发送或保留当前内容。");
      input.focus();return;
    }
    clearTimeout(timer);generation++;record=null;nodeId=null;
    sessionStorage.removeItem(key());say("");
    render(candidate,question);
  }
  function resume(id,node){
    reader?.close();
    if(sending&&alive(scope)){say("正在提交，请稍后切换对话。",true);return;}
    sessionStorage.setItem(key(),JSON.stringify({id,node}));
    const initialized=identity()===scope;
    nodeId=node;record=null;onView("idea");
    if(initialized){ConversationDesk.display(null);body.replaceChildren(h("p","正在读取对话…"));load(id);}
  }
  function forget(project,id){
    const prefix=key(project),saved=stored(prefix),request=stored(prefix+":pending");
    if(saved?.id===id)sessionStorage.removeItem(prefix);
    for(const name of Object.keys(sessionStorage)){
      if(name.startsWith(prefix+":"+id+":")&&name.endsWith(":draft"))sessionStorage.removeItem(name);
    }
    if(request?.data.request_id===id||request?.path.includes("/idea-workspaces/"+id+"/")){
      sessionStorage.removeItem(prefix+":pending");
      if(project===state.project)renderPending();
    }
    if(project!==state.project||(record?.id||saved?.id)!==id)return;
    const next=ConversationDesk.latest();
    if(next)resume(next,null);
    else open();
  }
  function paperAnalysis(id,done){
    const node=selected();
    if(!node||node.state!=="active"||isProjectReadOnly()||busy())return;
    const origin=record.turns.findLast(t=>t.status==="answered"&&t.node_id===node.id&&t.revision===node.revision&&
      (t.retrieval?.records?.some(p=>p.id===id)||t.survey?.matrix_turn===t.id&&t.survey.matrix.rows.some(r=>r.document_id===id)));
    if(!origin)return;
    const run=button("单篇分析",async()=>{
      if(nodeId!==node.id)return say("请选择当前研究问题下的论文。",true);
      const result=await chat("只将当前选定版本做成证据矩阵","discuss",null,
        {deliverable:"matrix",records_turn:origin.id},[id]);
      if(result)done();
    });
    run.title="只用这篇已取得的材料生成证据矩阵，可能产生模型费用";
    return run;
  }
  function openResult(turnId,section){
    const turn=record.turns.find(t=>t.id===turnId);
    if(turn.node_id!==nodeId)selectNode(turn.node_id);
    requestAnimationFrame(()=>{
      const article=body.querySelector('[data-turn-id="'+turnId+'"]');
      if(!article)return;
      const prior=article.closest(".prior-checks");
      if(prior)prior.open=true;
      if(!turn.reply&&turn.status==="running"&&turn.survey?.matrix){
        article.querySelector(".live-survey")?.remove();
        const preview=h("section",undefined,"live-survey");
        renderSurvey(preview,turn,selected());article.append(preview);
      }
      const target=article.querySelector('[data-result="'+section+'"]')||article;
      for(let parent=target;parent!==article;parent=parent.parentElement){
        if(parent.tagName==="DETAILS")parent.open=true;
      }
      target.tabIndex=-1;
      target.focus({preventScroll:true});
      target.scrollIntoView({block:"start"});
    });
  }
  return {onView,open,resume,forget,refreshMaterials,importText,openResult,readReport,paperAnalysis,progressText};
})();

function renderNoveltyCheck(host,verification,evidence){
  const labels={covered:"已有覆盖",condition_only:"仅条件差异",substantive_difference:"有实质差异依据",unknown:"证据不足"};
  for(const c of verification?.contributions||[]){
    const detail=el("details");
    detail.append(el("summary",c.claim_id+" · "+labels[c.verdict]+" · "+c.statement),el("p","反证条件　"+c.defeat_if));
    for(const paper of c.papers){
      detail.append(el("p",paper.title+" · "+labels[paper.verdict]+"　"+paper.reasoning));
      if(paper.scientific_value)detail.append(el("p","科学价值　"+paper.scientific_value));
      for(const id of paper.evidence_ids){
        const e=evidence.find(x=>(x.passage_id||x.id)===id);
        if(e)detail.append(el("blockquote",e.quote),action("定位原文 · "+c.claim_id,()=>ConversationDesk.readAlong(
          e.source_id||e.document_id,e.quote,true,{...e,document_id:e.source_id||e.document_id,project_id:state.project})));
      }
    }
    host.append(detail);
  }
  if(verification?.contribution_veto)host.append(el("p","各项创新主张均已有覆盖，暂停原提案。"));
  else if(verification?.contribution_hold)host.append(el("p",verification.contribution_hold));
  else if(verification?.minimum_claim)host.append(el("p",(verification.minimum_claim.claim_id==="P2"?"已核核心问题（未拆分贡献）　":"当前核查范围内的最小创新主张　")+verification.minimum_claim.statement));
  const novelty=verification?.novelty;
  if(!novelty)return;
  const targets=verification.criteria.axes;
  const verdicts={match:"重合",partial:"部分重合",different:"明确不同",unknown:"证据不足"};
  host.append(el("h4","四维创新性反查"),el("p",novelty.summary),
    el("small","L1 至 L5 分别表示同一篇有 4 至 0 项重合。等级只描述已核文献，实验是否直接回答问题仍看 P2。"));
  for(const [key,label] of Object.entries(novelty.labels))
    host.append(el("p",label+"　"+(targets[key]||"原题未给出，暂不判断")));
  for(const paper of novelty.papers){
    const rec=verification.comparisons.find(r=>r.ref===paper.ref);
    const item=el("details");
    item.append(el("summary",(paper.ref===novelty.closest?"最接近 · ":"")+paper.title+" · "+
      rec.document.version+" · "+paper.matches.length+"/4 重合 · "+(paper.level?"L"+paper.level:"暂不定级")));
    if(paper.limits.length)item.append(el("p",paper.limits.join("、")));
    for(const [key,label] of Object.entries(novelty.labels)){
      const finding=targets[key]&&rec.overlap?.[key];
      item.append(el("p",label+" · "+(finding?verdicts[finding.verdict]+"　"+finding.reasoning:"证据不足")));
      for(const id of finding?.evidence_ids||[]){
        const e=evidence.find(x=>(x.passage_id||x.id)===id);
        if(e)item.append(el("blockquote",e.quote),action("定位原文 · "+label,()=>ConversationDesk.readAlong(
          rec.document.id,e.quote,true,{...e,document_id:rec.document.id,project_id:state.project})));
      }
    }
    if(paper.delta)item.append(el("p","具体差异　"+paper.delta.difference),el("p","研究价值　"+paper.delta.value));
    host.append(item);
  }
}

// The selected claim is bound to this version. Only an explicit message can submit a review.
function renderClaimChecks(card,host,canReview,choose){
  const {candidate,verification}=card;
  renderNoveltyCheck(host,verification,card.evidence);
  const labels={task:"任务",population_data:"对象与数据",setting:"场景",core_mechanism:"核心方法",constraints:"资源与约束",target_outcome:"目标结果"};
  const entries=verification?.comparisons||card.comparisons.map(c=>({...c.content,comparison_id:c.id,
    title:card.documents.find(d=>d.id===c.document_id)?.content.title,document:{id:c.document_id}}));
  if(!entries.length)host.append(el("p","还没有逐篇比较。请先在对话中反查已保存的候选。"));
  for(const record of entries){
    const item=el("details"),claim=record.claim_id;
    item.append(el("summary",(claim?claim+" · ":"")+record.title),el("p",record.rationale));
    for(const [key,facet] of Object.entries(record.facets)){
      item.append(el("p",labels[key]+" · "+({supported:"已有覆盖",different:"条件不同",unknown:"证据不足"}[facet.verdict])+"　"+facet.reasoning));
      for(const id of facet.evidence_ids){
        const e=card.evidence.find(entry=>entry.id===id);
        if(e)item.append(el("blockquote",e.quote),action("核对原文",()=>ConversationDesk.readAlong(e.document_id,e.quote,true,e)));
      }
    }
    if(canReview&&claim&&verification.job_status==="awaiting_review"&&!verification.blocks.length&&
       verification.current_version===candidate.version){
      const path=root()+"/candidates/"+candidate.id+"/reviews";
      item.append(action("选择复核 "+claim,()=>choose("确认复核 "+claim+" · "+record.title+"：",reason=>
        api(path,{method:"POST",body:JSON.stringify({
          expected_candidate_version:candidate.version,
          comparison:{document_id:record.document.id,facets:record.facets,rationale:record.rationale},
          verification:{job_id:verification.job_id,comparison_id:record.comparison_id,claims:[claim],reason}
        })}))));
    }
    host.append(item);
  }
}
