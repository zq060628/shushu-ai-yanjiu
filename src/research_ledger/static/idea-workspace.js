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
  const key=()=>"idea-workspace:"+state.actorId+":"+state.project;
  const selected=()=>record?.nodes.find(n=>n.id===nodeId)||record?.nodes[0];
  const busy=()=>record?.turns.some(t=>["queued","running"].includes(t.status));
  const names={user:"我的想法",ai:"AI 建议",discussed:"讨论后形成",existing:"已有探索"};
  const states={queued:"等待回复",waiting_check:"等待核查回执",running:"正在处理",answered:"已回复",invalid:"输出未通过检查",failed:"本次未完成",unknown:"调用结果待确认",limited:"本轮已暂停",interrupted:"后台中断",cancelled:"已停止"};
  const errors={idea_verification_scope:"当前范围不允许扩大检索，请核对所选材料和授权。",idea_draft_expired:"草稿版本已变化，请重新选择。",idea_recheck_busy:"此候选已有反查在途，请先查看进度。",candidate_version_conflict:"候选已有更新，请刷新后核实版本。",idea_selection_expired:"线索或材料已变化，请使用当前诊断。",idea_adopt_first:"请先采纳这个新问题。",idea_hypothesis_required:"请明确选择一条核心假设。",idea_unsettled_call:"上一笔调用费用待核实，未重复发起。",idea_choice_expired:"该选项已过期，请查看当前问题下的最新条件。",idea_material_changed:"指定材料已变化，请重新选择。",idea_node_changed:"这个问题已更新，请刷新后针对新版继续。",idea_turn_busy:"上一条消息还在处理中。",model_not_configured:"请点击对话输入框下方的“配置模型”。",model_egress_disabled_for_project:"当前课题未允许发送材料给模型，请先检查课题权限。",idea_node_parked:"这个问题已搁置，请先恢复探索。",idea_candidate_not_ready:"请先整理候选并查看预览。",idea_question_too_short:"请用至少 5 个字描述问题。"};
  function say(text,error=false){if(notice){notice.textContent=text;notice.className="idea-notice"+(error?" error":"");}}
  function remember(){if(record)sessionStorage.setItem(key(),JSON.stringify({id:record.id,node:nodeId}));}
  function dialog(title){const d=h("dialog",undefined,"idea-dialog");const top=h("header");top.append(h("h2",title),button("关闭",()=>d.close(),"idea-quiet"));d.append(top);document.body.append(d);d.addEventListener("close",()=>d.remove());d.showModal();return d;}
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
    const turn=next.turns.at(-1);
    if(record?.id===next.id&&!busy()&&record.turns.some(t=>t.status==="waiting_check")
       &&record.events.length===next.events.length&&record.turns.length===next.turns.length
       &&record.turns.every((t,i)=>t.id===next.turns[i].id&&t.status===next.turns[i].status&&JSON.stringify(t.waiting)===JSON.stringify(next.turns[i].waiting))){
      schedule();return;
    }
    const pendingReply=record?.id===next.id&&busy()&&!turn?.review&&record.turns.at(-1).id===turn?.id
      &&record.events.length===next.events.length;
    record=next;
    if(!record.nodes.some(n=>n.id===nodeId))nodeId=turn?.node_id||record.nodes[0].id;
    remember();say("");
    if(pendingReply){
      // Only the active reply changes. Leave the reader's tree, evidence and draft in place.
      const thread=body.querySelector(".idea-thread"),top=thread.scrollTop;
      const ai=thread.querySelector(".idea-message.ai[data-running]");
      const follow=thread.scrollHeight-top-thread.clientHeight<32&&!thread.querySelector("details[open]");
      if(ai)renderReply(ai,turn,selected(),true);
      if(!busy()){
        const panel=body.querySelector(".idea-chat-panel");
        panel.dataset.waiting="false";
        panel.querySelector(".idea-stop")?.remove();
        const send=panel.querySelector("[data-send]"),prepare=header.querySelector(".idea-prepare");
        if(send)send.hidden=false;
        if(prepare)prepare.hidden=false;
        ConversationDesk.display(record);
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
  function composerBar(input,send){
    const bar=h("div",undefined,"idea-compose-bar");
    const menu=(id,label,cls,title)=>{
      const toggle=h("button",label,cls),panel=h("div",undefined,"composer-menu");
      toggle.type="button";toggle.title=title;
      toggle.setAttribute("aria-label",title);
      toggle.setAttribute("popovertarget",id);
      panel.id=id;
      panel.setAttribute("popover","auto");
      panel.setAttribute("role","group");
      panel.setAttribute("aria-label",title);
      panel.onbeforetoggle=e=>{
        if(e.newState!=="open")return;
        const rect=toggle.getBoundingClientRect();
        const above=rect.top>window.innerHeight-rect.bottom;
        const rightAligned=id==="composer-models";
        const width=Math.min(rightAligned?340:312,window.innerWidth-20);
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
    const tools=input?menu("composer-tools","","desk-plus","添加材料和研究工具"):
      menu("composer-tools","查看研究资料","desk-browse","查看研究资料");
    const search=h("input");
    search.type="search";search.autocomplete="off";search.placeholder="搜索对话操作";
    search.setAttribute("aria-label","搜索对话操作");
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
        const text=input.value.trim();
        if(input.form?.dataset?.importing)return input.focus();
        const topic=text.replace(/^(?:找论文|只查题录|建立文献池|发现方向|文献综述|现象与疑问|跨领域启发)[：:]\s*/,"");
        input.value=prefix+topic;
        input.dispatchEvent(new Event("input"));
        input.focus();
      },keywords,cls);
      tool("导入原文",importText,"导入 摘要 原文","desk-attach-source");
      tool(record?"阅读课题文件":"选择论文",()=>ConversationDesk.selectFiles(),"材料 文件",record?"desk-evidence":"desk-attach");
      prompt("找论文","找论文：","检索 文献","desk-collect");
      prompt("只查题录","只查题录：","检索 不下载","desk-collect");
      prompt("建立文献池","建立文献池：","初筛 补检","desk-collect");
      prompt("发现方向","发现方向：","问题 空白 反证","desk-discover");
      prompt("写文献综述","文献综述：","建池 精读 草稿","desk-collect");
      prompt("现象与疑问","现象与疑问：","观察 解释 条件","desk-conditions");
      prompt("跨领域启发","跨领域启发：","方法 迁移 类比","desk-discover");
    }
    tools.append(h("small","设置","command-group"));
    tool("Yila MCP 连接",yilaDialog,"文献检索 账号 全局 接入");
    tool("检索服务",()=>sourceSettingsForm(),"检索接入 密钥");
    tool("模型设置",()=>modelSettingsForm(),"配置模型 连接模型 服务商 API Key");
    tool("课题权限",()=>modelSettingsForm("permissions"),"联网 外发");
    tools.append(h("small","没有匹配的操作。","command-empty"));
    if(!input)return bar;
    menu("composer-models","配置模型","desk-model","切换模型");
    input.addEventListener("input",()=>{
      if(!sending)ConversationDesk.updateSend(send,input);
    });
    bar.append(send);
    return bar;
  }
  function importText(){
    const form=body.querySelector(".idea-start-form, .idea-composer");
    if(!form||busy()||sending||!requireProjectWrite())return;
    const input=form.querySelector(":scope > textarea");
    if(form.dataset.importing)return input.focus();
    const oldValue=input.value,oldLimit=input.maxLength,oldPlaceholder=input.placeholder;
    const steps=[
      ["title","这篇材料的标题是什么？",1000],
      ["url","请粘贴原始来源链接。只保存链接，不自动访问。",500],
      ["license_note","请说明材料的来源或使用许可。",1000],
      ["text","请粘贴原文。默认按摘录保存，全文或摘要请在首行单独注明“全文”或“摘要”。",200000],
    ];
    const material={kind:"paper"},s=scope;
    let index=0;
    form.dataset.importing="true";
    const restore=()=>{
      delete form.dataset.importing;
      form.removeEventListener("submit",advance,true);
      input.value=oldValue;input.maxLength=oldLimit;input.placeholder=oldPlaceholder;
      input.dispatchEvent(new Event("input"));say("");input.focus();
    };
    const ask=()=>{
      input.maxLength=steps[index][2];input.value="";input.placeholder=steps[index][1];
      say("导入原文 · 仅保存到课题　"+steps[index][1]);
      notice.append(button("取消导入",restore,"idea-quiet"));
      input.dispatchEvent(new Event("input"));input.focus();
    };
    async function advance(event){
      event.preventDefault();event.stopImmediatePropagation();
      if(input.disabled||!input.value.trim())return;
      const key=steps[index][0],value=input.value.trim();
      if(value==="取消导入")return restore();
      if(key==="url"&&!ConversationDesk.sourceLink(value)){
        say("请使用完整的 http 或 https 来源链接。输入“取消导入”可退出。",true);return;
      }
      if(key!=="text"){material[key]=value;index++;ask();return;}
      const label=input.value.match(/^(全文|摘要)\r?\n/);
      material.external_id=material.url;
      material.text_kind=label?(label[1]==="全文"?"full_text":"abstract"):"manual_excerpt";
      material.text=input.value.slice(label?.[0].length||0);
      if(!material.text.trim())return;
      input.disabled=true;
      notice.replaceChildren(h("span","正在保存原文…"));
      try {
        await api(root()+"/documents",{method:"POST",body:JSON.stringify(material)});
        if(!alive(s)||!form.isConnected)return;
        input.disabled=false;restore();say("已保存《"+material.title+"》，可在文件栏核对。");
        await refresh({background:true});
      } catch(error){
        if(!alive(s)||!form.isConnected)return;
        input.disabled=false;say(error.message,true);
        if(form.dataset.importing)notice.append(button("取消导入",restore));
      }
    }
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
    question.placeholder="说说你想研究什么，哪怕只有一个初步想法…";
    const go=h("button",undefined,"idea-primary");
    go.type="submit";go.disabled=true;go.setAttribute("aria-label","发送问题");go.title="发送问题（Enter）";
    const bar=composerBar(question,go);
    const attachments=h("div",undefined,"desk-attachments");
    attachments.setAttribute("aria-label","已选论文");
    form.append(attachments,question,bar);
    ConversationDesk.materials([],true);
    renderIdeaAccess();
    refreshMaterials(candidate,true);
    form.onsubmit=async e=>{
      e.preventDefault();
      if(go.disabled||sending)return;
      const message=question.value.trim();
      if(!message||message.length>1800){say("请输入想法，最多 1800 个字。",true);question.focus();return;}
      go.disabled=true;
      const result=await submit(endpoint(),{request_id:crypto.randomUUID(),question:message,constraints:candidate?.content.facets?.constraints||"",document_ids:ConversationDesk.selected()});
      if(result){nodeId=result.nodes[0].id;await chat(message);}
      else renderIdeaAccess();
    };
  }
  function render(candidate,question){
    if(!header)return;
    header.replaceChildren();
    const title=h("div"),actions=h("div",undefined,"idea-header-actions");
    host.dataset.stage=record?"chat":"start";
    if(typeof ConversationDesk!=="undefined"&&active)ConversationDesk.display(record);
    const heading=h("h2",record?record.nodes[0].question:isProjectReadOnly()?"浏览课题资料":"你想研究什么问题？");
    heading.title=heading.textContent;title.append(heading);
    if(record)actions.append(button("问题演变",evolution));
    else if(!isProjectReadOnly())title.append(h("p","说说你想研究的现象。我会根据问题找论文、核对已有工作，再和你一起确定怎样验证。","guide-intro"));
    header.append(title,actions);
    if(!record){
      if(isProjectReadOnly())body.replaceChildren(h("p","从左侧历史对话查看已有讨论，或从右侧打开课题文件。"),composerBar());
      else start(candidate,question);
      return;
    }
    body.replaceChildren();
    const treePanel=h("section",undefined,"idea-tree-panel"),treeHead=h("header");treeHead.append(h("h3","研究问题树"),h("span","蓝色：AI 建议　绿色：我的想法 / 讨论形成","idea-small"));treePanel.append(treeHead);
    const viewport=h("div",undefined,"idea-tree-viewport"),tree=h("div",undefined,"idea-tree");tree.style.zoom=zoom;
    function branch(n){const wrap=h("div",undefined,"idea-tree-branch"),card=button("",()=>selectNode(n.id),"idea-node "+(n.origin==="user"||n.origin==="discussed"?"personal ":"")+(selected()?.id===n.id?"selected ":"")+(n.state==="parked"?"parked":""));card.setAttribute("aria-pressed",String(selected()?.id===n.id));card.append(h("span",names[n.origin]||"研究问题","idea-tag"),h("strong",n.question));if(n.state==="parked")card.append(h("small","暂时搁置"));if(n.candidate_id)card.append(h("small","已保存候选"));wrap.append(card);const children=record.nodes.filter(c=>c.parent_id===n.id);if(children.length){const row=h("div",undefined,"idea-tree-children");children.forEach(c=>row.append(branch(c)));wrap.append(row);}return wrap;}
    record.nodes.filter(n=>!n.parent_id).forEach(n=>tree.append(branch(n)));viewport.append(tree);treePanel.append(viewport);
    const foot=h("footer");if(!isProjectReadOnly())foot.append(button("＋ 添加我的问题",()=>manual("add")));const controls=h("div");controls.append(button("−",()=>{zoom=Math.max(.45,zoom-.1);render();}),button(Math.round(zoom*100)+"%",()=>{zoom=1;render();}),button("＋",()=>{zoom=Math.min(1.4,zoom+.1);render();}),button("定位当前",()=>body.querySelector(".idea-node.selected")?.scrollIntoView({block:"nearest",inline:"center"})));foot.append(controls);treePanel.append(foot);
    const panel=h("section",undefined,"idea-chat-panel");
    body.append(panel);renderChat(panel,actions,treePanel);
    if(typeof renderIdeaAccess==="function"&&active)renderIdeaAccess();
  }
  function renderChat(panel,actions,treePanel){
    const n=selected();
    if(n.candidate_id)actions.append(h("small","候选 C"+(record.nodes.indexOf(n)+1)),button("打开已保存候选",()=>openCandidate(n.candidate_id)));
    else if(!n.draft_ref&&!isProjectReadOnly()&&n.state!=="parked"){
      const prepare=button("整理为候选",()=>chat("请将当前问题整理为研究候选预览，保留我确认的条件，并说明假设、依据、验证思路和未决问题。","prepare"));
      prepare.hidden=!!busy();prepare.className="idea-prepare";prepare.title="调用课题模型生成预览，确认后才保存";actions.append(prepare);
    }
    const context=h("details",undefined,"idea-current");
    const summary=n.parent_id?n.question:"问题树与依据";
    context.append(h("summary",n.state==="parked"?"已搁置 · "+summary:summary));
    if(n.constraints)context.append(h("p","当前条件："+n.constraints));
    const opts=h("div",undefined,"idea-node-tools");opts.append(button("查看依据",()=>evidence()));if(!isProjectReadOnly())opts.append(button("修改问题",()=>manual("revise")),button(n.state==="parked"?"恢复探索":"暂时搁置",()=>edit({action:n.state==="parked"?"restore":"park"})));context.append(opts,treePanel);panel.append(context);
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
    if(!history.length&&!n.draft_ref){const intro=h("div",undefined,"idea-chat-empty");intro.append(h("h4","你想从哪里继续？"),h("p",n.reason||"可以听听 AI 的建议，也可以直接写下自己的判断。"));thread.append(intro);}
    history.forEach(t=>{
      const user=h("article",undefined,"idea-message user");user.dataset.at=t.at;user.append(h("small","你 · "+new Date(t.at).toLocaleTimeString("zh-CN",{hour:"2-digit",minute:"2-digit"})+(t.revision!==n.revision?" · 旧版问题":"")),h("p",t.message));thread.append(user);
      const ai=h("article",undefined,"idea-message ai");ai.setAttribute("aria-label","助手");
      renderReply(ai,t,n,t===history.at(-1));thread.append(ai);
    });
    if(isProjectReadOnly()||n.state==="parked"){context.open=n.state==="parked";panel.append(composerBar());return;}
    panel.dataset.waiting=String(!!busy());
    const form=h("form",undefined,"idea-composer"),input=h("textarea");input.rows=3;input.maxLength=3000;input.placeholder="输入回答，或补充你的研究条件…";input.setAttribute("aria-label","你的想法或问题");
    const draftKey=key()+":"+record.id+":"+n.id+":draft";input.value=sessionStorage.getItem(draftKey)||"";input.oninput=()=>{if(!form.dataset.importing)sessionStorage.setItem(draftKey,input.value);};
    const send=h("button",undefined,"idea-primary");send.setAttribute("aria-label","发送");send.title="发送（Enter）";send.type="submit";send.dataset.send="true";send.disabled=!!busy()||n.state==="parked"||isProjectReadOnly();
    const bar=composerBar(input,send);
    form.append(input,bar);
    panel.append(form);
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
        :await chat(value);
      if(result){
        sessionStorage.removeItem(draftKey);
        if(selected()?.id===n.id){
          const box=body.querySelector(".idea-composer textarea");
          if(box){
            box.value="";
            body.querySelector("[data-send]").disabled=true;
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
    const check=t.first_check||t.guide?.previous;
    if(check&&!ai.querySelector(".guide-pivot"))previousCheck(ai,check);
    let progress=ai.querySelector(".idea-progress");
    if(!t.reply){
      if(!progress){
        progress=h("div",undefined,"idea-progress");
        progress.append(h("p"),h("small"));ai.append(progress);
      }
      const status=states[t.status]||t.status,message=t.events.at(-1)?.message||"";
      if(progress.firstChild.textContent!==status)progress.firstChild.textContent=status;
      if(progress.lastChild.textContent!==message)progress.lastChild.textContent=message;
      if(!["queued","running"].includes(t.status))progress.append(h("p","原问题和历史仍保留。你可以修改消息后重新发送；不会自动重试。","idea-small"));
    }else progress?.remove();
    if(["queued","running"].includes(t.status))ai.dataset.running=t.id;
    else delete ai.dataset.running;
    if(t.events.length>1){
      let steps=ai.querySelector(".idea-steps");
      if(!steps){
        steps=h("details",undefined,"idea-steps");
        steps.append(h("summary","查看本次研究过程"));ai.append(steps);
      }
      for(const event of t.events.slice(steps.childElementCount-1))steps.append(h("p",event.message));
    }
    if(t.status==="waiting_check"&&t.waiting?.stage)
      ai.append(h("p",t.waiting.stage+" · "+t.waiting.attempts+" 条检索记录，已比较 "+t.waiting.compared+" 份材料。","idea-small"));
    if(t.status==="waiting_check"&&!isProjectReadOnly()){
      ai.append(button("停止等待核查",()=>submit(endpoint()+"/"+record.id+"/stop/"+t.id,{})));
    }
    if(t.status==="interrupted"&&t.reply)ai.append(h("p",t.events.at(-1)?.message));
    if(t.survey&&!t.reply&&!["queued","running"].includes(t.status))renderSurvey(ai,t,n);
    if(t.reply&&t.guide)renderGuide(ai,t,n,latest);
    else if(t.reply){
      if(t.review?.sentences)renderReview(ai,t);
      else if(!t.retrieval?.rows?.length||t.retrieval.deliverable!=="matrix")ai.append(replyBody(t.reply.message));
      if(t.retrieval)renderRetrieval(ai,t,n);
      if(t.survey)renderSurvey(ai,t,n);
      if(t.verification)renderVerification(ai,t,n);
      if(t.identification){
        renderIdentification(ai,t,n);
        if(latest&&t.mode==="guide"&&t.identification.state==="blocked"&&n.origin==="discussed"
           &&t.revision===n.revision&&n.state==="active"&&!isProjectReadOnly()){
          ai.append(h("p","本轮未发起文献检索。可以直接核查已采纳的问题，无需先制作矩阵。"));
          offerPublicSearch(ai);
        }
      }
      else (t.reply.suggestions||[]).forEach((s,i)=>{const card=h("div",undefined,"idea-suggestion");card.append(h("small",s.kind==="branch"?"建议的新方向":"建议修改当前问题"),replyField("strong",s.question),replyField("p",s.reason));if(s.constraints)card.append(replyField("small","保留条件："+s.constraints));
        const adopted=record.events.some(e=>e.adoption===t.id+":"+i),stale=t.revision!==n.revision;
        const use=button(adopted?"✓ 已采用":stale?"来自旧版问题":"采用这个建议",()=>edit({action:"adopt",turn_id:t.id,suggestion_index:i}),"idea-adopt");use.disabled=adopted||stale||isProjectReadOnly();card.append(use);ai.append(card);});
      if(t.evidence.length&&!t.review?.sentences)ai.append(button("查看这条回复的 "+t.evidence.length+" 条依据",()=>evidence(t)));
      if(t.reply.candidate)ai.append(candidatePreview(t,n));
      for(const item of t.candidates||[]){
        const section=h("details",undefined,"idea-candidate");
        section.append(h("summary","核对依据 · "+item.title));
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
  }
  document.querySelector("#yila-settings").addEventListener("click",yilaDialog);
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
  function renderSurvey(ai,t,n){
    const s=t.survey,details=h("details");
    const link=(node,paper,label)=>{
      if(!/^https?:\/\//i.test(paper.url||""))return node.append(h("span",label));
      const a=h("a",label);a.href=paper.url;a.target="_blank";a.rel="noopener noreferrer";node.append(a);
    };
    const paragraph=(container,item)=>{
      const p=replyField("p",item.text);
      p.append(button("〔"+item.refs.join(" · ")+"〕",()=>evidence({...t,evidence:t.evidence.filter(e=>item.refs.includes(e.passage_id))}),"idea-quiet"));
      container.append(p);
      if(item.measurement&&!item.text.includes(item.measurement.text))paragraph(container,item.measurement);
    };
    const sources=[...new Set(s.attempts.filter(a=>a.request_sent).map(a=>a.source))];
    if(s.venues?.length)ai.append(h("small","限定来源　"+s.venues.join(" / ")));
    if(s.stage==="replay")ai.append(h("p","沿用原文献池和本地原文快照，本轮无新增检索或下载。"));
    if(s.identifier_count>s.pool.length)ai.append(h("small","按标识归组 "+s.identifier_count+" 条，跨版本再合并 "+(s.identifier_count-s.pool.length)+" 条。"));
    if(s.shortfall>0)ai.append(h("p","距 "+s.target+" 篇相关原始研究还差 "+s.shortfall+" 篇。早期先例和重复版本不计入。"));
    ai.append(h("small",[s.years?.join("–"),sources.join(" / ")||"无新增检索",
      s.yila==="not_used"?"本轮未使用 Yila":"",s.returned!=null?"返回 "+s.returned+" 条":"",
      "去重后 "+s.pool.length+" 篇候选",s.primary_count!=null?"目标年份内原始研究初筛 "+s.primary_count+" / "+s.target+" 篇":"",
      s.full_text_count!=null?"已取正文 "+s.full_text_count+" 篇":""].filter(Boolean).join(" · ")));
    if(s.direct_count!=null)ai.append(h("p","初筛中 "+s.direct_count+" 篇可能直接对应原题，另有 "+(s.primary_count-s.direct_count)+" 篇方法或场景相关。"
      +(s.earlier_count?"早期先例 "+s.earlier_count+" 篇另列。":"")+"是否有直接实证仍需核对原文。","idea-small"));
    const paperLine=paper=>{
      const line=h("p"),read=s.reading.find(r=>r.number===paper.number);
      link(line,paper,"["+paper.number+"] "+paper.title);
      const relevance=paper.scene_reference?"场景参考":paper.excluded||(paper.primary?(paper.earlier?"早期先例":paper.direct?"可能直接相关":"方法或场景相关"):"");
      line.append(h("small"," "+[citationLabel(paper),paper.routes?.join(" / "),paper.sources.join(" / "),relevance,
        paper.quality_labels?.filter(s=>!/^IF\s/i.test(s)).join(" · "),read?"原文 "+read.status:""].filter(Boolean).join(" · ")));
      if(paper.impact_factor_source?.startsWith("https://"))link(line,{url:paper.impact_factor_source}," IF 来源");
      if(paper.version_records)line.append(h("small"," 归并来源　"+paper.version_records.map(v=>"["+v.number+"] "+(v.year||"")+" "+(v.doi||v.venue||"")).join(" / ")));
      if(paper.direct_basis)line.append(h("small"," 摘要依据　"+paper.direct_basis));
      return line;
    };
    const core=s.pool.filter(p=>p.rank<=5).sort((a,b)=>a.rank-b.rank);
    if(core.length){
      ai.append(h("h4","优先精读的 "+core.length+" 篇"));
      core.forEach(p=>{
        ai.append(paperLine(p));
        if(p.reason)ai.append(replyField("p","初筛理由　"+p.reason));
      });
    }
    const related=s.pool.filter(p=>p.primary&&!p.earlier).sort((a,b)=>
      b.year-a.year||Number(b.direct)-Number(a.direct)||(a.rank||99)-(b.rank||99)||(a.venue||"").localeCompare(b.venue||""));
    if(related.length){
      const list=h("details");list.append(h("summary","目标年份内初筛清单 · "+related.length+" 篇"));
      related.forEach(p=>list.append(paperLine(p)));ai.append(list);
    }
    if(s.scene_count){
      const scenes=h("details");scenes.append(h("summary","场景参考 · "+s.scene_count+" 篇（单独保留）"));
      scenes.append(h("p","仅作场景、任务与评测条件参考，不计入原始研究初筛或直接实证。"));
      s.pool.filter(p=>p.scene_reference).forEach(p=>scenes.append(paperLine(p)));ai.append(scenes);
    }
    if(s.earlier_count){
      const earlier=h("details");earlier.append(h("summary","早期先例 · "+s.earlier_count+" 篇（单独计数）"));
      s.pool.filter(p=>p.primary&&p.earlier).forEach(p=>earlier.append(paperLine(p)));ai.append(earlier);
    }
    details.append(h("summary","检索记录与全部候选 · "+s.pool.length+" 篇"));
    for(const [i,a] of s.attempts.entries())details.append(h("p",[a.stage,a.route,a.source,a.query,i<s.reused_attempts?"沿用上轮":a.request_sent?"已发送":"未发出",a.status,
      "保留 "+a.count+" / 返回 "+a.returned,a.truncated?"结果截断"+(a.total!=null?"，来源报告 "+a.total+" 条":""):"",
      i<s.reused_attempts?"":a.replay?"复用 Yila 结果":a.credits_charged!=null?"Yila "+a.credits_charged+" 积分":""].filter(Boolean).join(" · ")));
    if(s.supplement)details.append(h("p","补检依据　"+s.supplement));
    if(s.screening)details.append(h("p","选文依据　"+s.screening));
    s.pool.forEach(p=>details.append(paperLine(p)));
    ai.append(details);
    if(s.matrix){
      const matrix=h("details");matrix.append(h("summary","原文对照表 · "+s.matrix.rows.length+" 篇"));
      renderRetrieval(matrix,{...t,receipt:t.receipt||{missing:[],status:"partial"},retrieval:{...s.matrix,deliverable:"survey"}},n);
      ai.append(matrix);
      if(s.verified_tables!=null){
        const checks=h("details");
        checks.append(h("summary","原表实测值 · 已定位 "+s.verified_tables+" / "+s.matrix.rows.length+" 篇"));
        for(const row of s.matrix.rows){
          const cell=row.table;
          checks.append(h("strong",row.title));
          if(!cell){checks.append(h("p",row.table_note||"待核表，未引用实测值。"));continue;}
          paragraph(checks,tableReading(cell));
        }
        ai.append(checks);
      }
    }
    if(s.summary){
      ai.append(h("h4","新结果带来的问题"));paragraph(ai,s.summary.new_problem);
      ai.append(h("h4","研究重心是否转向"));paragraph(ai,s.summary.shift);
    }
    if(s.outline){
      ai.append(h("h4","综述切入点"));paragraph(ai,s.outline.angle);
      const outline=h("details");outline.append(h("summary","问题大纲"));
      s.outline.questions.forEach((q,i)=>outline.append(h("p",(i+1)+". "+q)));ai.append(outline);
    }
    if(s.summary&&!s.draft){
      ai.append(h("h4","下一步里程碑"));paragraph(ai,s.summary.milestone);
    }
    if(s.pool_turn&&record.turns.at(-1)?.id===t.id&&t.status==="answered"&&t.node_id===n.id&&t.revision===n.revision&&n.state==="active"&&!isProjectReadOnly()){
      const next=(label,message)=>ai.append(button(label,()=>chat(message,"discuss"),"guide-action"));
      if(s.draft&&s.verified_tables&&s.verified_tables>(s.draft.inline_tables?.length||0))
        next("把已核原表写入正文（本地）","把已核原表写入综述正文，沿用原稿，不检索、不下载、不调用模型。");
      if(s.matrix?.rows?.length&&s.matrix.rows.every(r=>r.version?.endsWith(":read-500000"))){
        const targets=s.matrix.rows.filter(r=>r.table).map(r=>["核表 #"+r.number,r.table.table,r.table.row,r.table.column].join(" | "));
        next("用缓存重跑（仅模型费用）",["沿用原文献池和上次原文重跑综述，不检索、不下载，重新核表并成稿。",...targets].join("\n"));
      }
      if(!s.matrix||s.shortfall>0)next("细分补检","细分路线补检：根据已有文献池补查覆盖薄弱的方向，合并去重。");
      if(!s.matrix&&core.length===5)next("精读 5 篇核心论文","从这份文献池精读 5 篇核心论文，横向比较并核对原表。");
      if(s.matrix&&!s.summary)next("提炼综述切入点","基于刚才的对比做阶段总结，分析新问题和研究重心是否转向，提炼核心切入点。");
      if(s.summary&&s.outline&&!s.draft&&!s.shortfall&&s.full_text_count===5)
        next("按大纲写综述","基于本次对照和切入点写文献综述。");
    }
    if(s.draft){
      if(s.review_notes?.length){
        const notes=h("details");notes.append(h("summary","模型核稿记录 · "+s.review_notes.length));
        s.review_notes.forEach(note=>notes.append(h("p",note)));ai.append(notes);
      }
      ai.append(h("h3",s.draft.title+" · 草稿"));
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
      const gaps=h("details");gaps.append(h("summary","范围与待核实事项 · "+t.receipt.missing.length));
      t.receipt.missing.forEach(m=>gaps.append(h("p",m)));ai.append(gaps);
    }
  }
  function renderRetrieval(ai,t,n){
    const result=t.retrieval;
    const labels={completed:"已完成",partial:"部分完成",blocked:"受阻",cancelled:"已取消"};
    ai.append(h("small",(labels[t.receipt.status]||"")+(result.reused_receipt?" · 复用上次取材记录":"")));
    const details=h("details"),selectedIds=new Set();
    details.append(h("summary","查看取材范围与依据"));
    for(const attempt of result.attempts||[]){
      const info=attempt.details;
      details.append(h("p",[attempt.source,info.compiled_query||attempt.query,info.matching||info.date_semantics,
        "第 "+attempt.page+" 页",attempt.status,attempt.request_sent?"已发出":"未外发",
        attempt.source==="yila"&&info.total_available!=null?"Yila 返回 "+info.returned+" / "+info.total_available+" 条":"",
        attempt.source==="yila"&&(result.reused_receipt||info.replay)?"复用结果":info.credits_charged!=null?info.credits_charged+" 积分":""].filter(Boolean).join(" · ")));
    }
    for(const item of result.records||[]){
      const label=h("label"),box=h("input");box.type="checkbox";
      box.onchange=()=>{if(box.checked)selectedIds.add(item.id);else selectedIds.delete(item.id);};
      label.append(box,h("span",[item.title,citationLabel(item),item.metadata_only?"仅题录，缺摘要":item.kind,item.version].filter(Boolean).join(" · ")));
      if(/^https?:\/\//i.test(item.url||"")){
        const link=h("a","查看来源");link.href=item.url;link.target="_blank";link.rel="noreferrer noopener";
        label.append(link);
      }
      ai.append(label);
    }
    if(result.records?.length&&t.revision===n.revision&&n.state==="active"&&!isProjectReadOnly()){
      const q=h("textarea");q.placeholder="要核对的具体问题，例如是否测量了单次更新耗时";q.maxLength=1000;
      q.setAttribute("aria-label","单项补证问题");
      const read=kind=>{
        if(!selectedIds.size||selectedIds.size>6){say("请勾选 1 至 6 个文献版本。",true);return;}
        if(kind==="evidence"&&!q.value.trim()){say("请填写要核对的具体问题。",true);return;}
        return chat(kind==="matrix"?"只将选定版本做成证据矩阵":"单项补证："+q.value.trim(),"discuss",
          undefined,{deliverable:kind,records_turn:t.id},[...selectedIds]);
      };
      ai.append(h("small","选中 1 至 6 个版本后，仅将所选材料的片段交给课题模型。"),
        button("生成选定文献矩阵",()=>read("matrix")),q,button("只核对这一项",()=>read("evidence")));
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
      const columns=result.deliverable==="survey"
        ?{task:"研究问题",method:"核心方法与基线",data:"实验设定",finding:"主要结论",limitation:"作者明示局限"}
        :{task:"任务",data:"对象与条件",method:"方法与对照",finding:"结果",limitation:"作者明示局限"};
      scroll.style.overflowX="auto";scroll.tabIndex=0;
      table.append(h("caption","选定文献证据矩阵"));
      for(const title of ["文献版本",...Object.values(columns)])head.append(h("th",title));
      const header=h("thead");header.append(head);table.append(header,body);
      for(const row of result.rows){
        const tr=h("tr"),paper=h("th",row.title+" · "+row.version);
        paper.append(h("small"," "+citationLabel(row)));tr.append(paper);
        for(const key of Object.keys(columns)){
          const td=replyField("td",row.fields[key]);td.style.minWidth="9em";
          if(row.refs[key])td.append(h("small"," 〔"+row.refs[key].join(" · ")+"〕"));
          tr.append(td);
        }
        body.append(tr);
      }
      scroll.append(table);ai.append(scroll);
      for(const topic of result.themes)ai.append(replyField("p",topic.name+" · "+topic.description));
      for(const text of [...result.caveats,...t.receipt.missing])ai.append(replyField("small",text));
    }
    for(const row of result.rows||[]){
      const scope=result.reading_scope[row.document_id];
      details.append(h("p",row.title+" · "+row.version+" · "+row.relevance+" · 已读 "+scope.provided_characters+"/"+scope.saved_characters+" 字符"));
      for(const [field,refs] of Object.entries(row.refs))details.append(replyField("p",row.fields[field]+" 〔"+refs.join(" · ")+"〕"));
    }
    for(const limitation of t.receipt.missing)details.append(h("p",limitation));
    ai.append(details);
    if(result.deliverable==="matrix"&&result.rows?.length&&n.revision===t.revision&&n.state==="active"&&!isProjectReadOnly()){
      ai.append(button("从这份矩阵识别候选缺口",()=>chat("从这份矩阵识别候选缺口","discuss",undefined,undefined,undefined,
        {matrix_turn:t.id}),"idea-primary"));
      if(record.review_features?.includes("replication")&&result.rows.some(row=>row.relevance==="direct"&&row.refs?.finding?.length))
        ai.append(button("从实测结果设计复现实验",()=>chat("依据实测基线设计单因素配对复现实验，保留原题。","discuss",undefined,undefined,undefined,
          {matrix_turn:t.id,replication:true})));
    }
  }
  async function chat(message,mode,choice,retrieval,document_ids,identification,verification,review){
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
    return submit(endpoint()+"/"+record.id+"/chat",{
      request_id:crypto.randomUUID(),node_id:n.id,revision:n.revision,message,mode,choice,retrieval,document_ids,identification,verification,review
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
        button("在论文中定位",()=>ConversationDesk.readAlong(citation.source_id,citation.quote)));
    }
    check.searches.forEach(item=>box.append(h("small",item.source+" · "+item.query+" · "+item.status)));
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
        decision.append(button("跳到回答选项",()=>{
          const follow=area.querySelector(".guide-next");
          follow.scrollIntoView({block:"start"});
          follow.querySelector("button").focus({preventScroll:true});
        },"guide-jump"));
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
      if(Number.isInteger(report.full_text_count)){
        const cited=new Set(report.works.filter(w=>w.kind==="full_text").map(w=>w.id)).size;
        area.append(h("small","已取正文 "+report.full_text_count+" 篇 · 仅摘要 "+report.abstract_count+" 篇 · 正文对照 "+cited+" 篇"));
        if(cited&&interactive){
          const ids=[...new Set(report.works.filter(w=>w.kind==="full_text").map(w=>w.id))];
          area.append(control("用对照的 "+cited+" 篇正文生成证据矩阵",()=>chat(
            "仅将本轮对照的正文做成证据矩阵，保留原题。","discuss",undefined,{deliverable:"matrix"},ids)));
        }
      }
      if(report.searches.some(s=>s.truncated||s.pagination_unknown||s.source_incomplete||s.missing_abstract_count||s.unknown_date_count))
        area.append(h("small","只读入部分检索结果。没找到的对照仍待核查，不能据此认定空白。"));
      const scope=h("details");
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
              button("在论文中定位",()=>ConversationDesk.readAlong(citation.source_id,citation.quote)));
            row.append(quote);
          }
          paper.append(row);
        }
        if(work.limitation)paper.append(h("p","支持局限判断的原文"),h("blockquote",work.limitation));
        scope.append(paper);
      }
      scope.append(h("strong","检索记录 · "+new Date(turn.at).toLocaleDateString("zh-CN")));
      report.searches.forEach(item=>{
        let result=["ok","succeeded"].includes(item.status)?"读入 "+item.count+" 篇":"未成功 · "+item.status;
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
        const block=h(first?"section":"details",undefined,"guide-route");
        const badge=direction.defer?"暂缓":first?"优先验证":"备选";
        block.append(replyField(first?"h4":"summary",first&&direction.target==="focus"?"为什么优先验证这个方向":badge+" · "+direction.question));
        if(direction.target==="alternative")block.append(h("small","这个新问题还需要单独核查已有工作。"));
        block.append(replyField("p",direction.value));
        const feasibility={unknown:"条件待确认",plausible:"按现有条件可尝试",blocked:"暂缺条件"}[direction.feasibility];
        block.append(replyField("p",feasibility+"　"+direction.requirement));
        const pilot=h("p",undefined,"guide-pilot");
        pilot.append(h("b",first&&!report.follow_up?"下一步":"先做什么"),replyField("span",direction.pilot));
        const risk=h("p",undefined,"guide-risk");
        risk.append(h("b","何时改题"),replyField("span",direction.stop_if));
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
        }
        area.append(block);
      });
    }else area.append(replyBody(turn.reply.message));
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
        if(!choices.some(x=>/不确定|不清楚|没想好/.test(x)))choices.push("还不确定，先按低成本方案继续");
        choices.forEach((answer,index)=>{
          const send=button("",()=>chat(answer,undefined,{turn_id:turn.id,index}),"guide-action");
          const number=h("span",String(index+1),"guide-number");
          number.setAttribute("aria-hidden","true");
          send.append(number,replyField("span",answer));
          send.title="发送这个回答，继续推进研究";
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
    if(!items.length)d.append(h("p","当前问题尚未形成引用依据。可以在对话中请求查证；已选材料不等于支持该问题。"));
    items.forEach(e=>{
      const box=h("article",undefined,"idea-evidence");
      box.append(h("h3",(turn?.survey?e.passage_id+" · ":"")+e.title),h("blockquote",e.quote),replyField("p",e.explanation));
      if(turn?.survey&&e.pages?.length)box.append(h("small","PDF 第 "+e.pages.join("、")+" 页 · 字符位置 "+e.start+"–"+e.end));
      if(turn?.survey&&/^https?:\/\//i.test(e.url||"")){
        const link=h("a","打开文献来源");link.href=e.url;link.target="_blank";link.rel="noreferrer noopener";box.append(link);
      }
      if(state.documents.some(doc=>doc.id===e.source_id))
        box.append(button("在原文中查看",()=>ConversationDesk.readAlong(e.source_id,e.quote,true)));
      d.append(box);
    });const sources=h("details");sources.append(h("summary","探索起点选择的材料（不代表结论已证实）"));record.sources.forEach(s=>sources.append(h("p",s.title)));d.append(sources);d.scrollIntoView({block:"nearest"});
  }
  function evolution(){return IdeaJourney.openReplay(record.id,body.querySelector(".idea-thread"));}
  function renderIdentification(ai,t,n){
    const info=t.identification,readOnly=isProjectReadOnly()||t.revision!==n.revision||n.state!=="active";
    if(info.scope_audit){
      const scope=h("details");
      scope.append(h("summary","查看复现实验的资源与数量核算"));
      for(const line of info.scope_audit.calculations)scope.append(replyField("p",line));
      ai.append(scope);
    }
    const relation={same:"同一预测",overlapping:"部分重叠",distinct:"不同方向"};
    for(const c of info.diagnosis?.clues||[]){
      const card=h("details",undefined,"idea-candidate");
      card.open=info.state==="choose"||c.key===info.selected_clue;
      card.append(replyField("summary",c.key+" · "+c.title),replyField("p","已知　"+c.known),
        replyField("p","待核实　"+c.unknown),replyField("p","推导依据　"+c.reasoning),
        replyField("p","决策价值　"+c.value));
      for(const condition of c.conditions){
        const label={verified:"已核对",invalidates:"前提不成立",unknown:"未决"};
        card.append(replyField("small",label[condition.status]+" · "+condition.question+"　"+condition.reason));
      }
      if(!readOnly&&info.choices.includes(c.key)){
        const used=record.turns.some(turn=>turn.identification?.selection_turn===t.id&&turn.identification.selected_clue===c.key);
        const choose=button(used?"已选 "+c.key:"选择 "+c.key+" 生成草稿",()=>chat("选择线索 "+c.key+" 生成候选草稿","discuss",undefined,undefined,undefined,
          {selection_turn:t.id,clue_key:c.key,diagnosis_number:info.diagnosis_number}),"idea-primary");
        choose.disabled=used||busy();card.append(choose);
      }
      ai.append(card);
    }
    for(const draft of info.drafts)ai.append(candidatePreview(t,n,draft));
    for(const pair of info.comparisons)ai.append(replyField("p",
      "草稿 "+(pair.left+1)+" 与 "+(pair.right+1)+" · "+relation[pair.relation]+"　"+pair.reason));
  }
  function renderVerification(ai,t,n){
    const v=t.verification,box=h("details",undefined,"idea-candidate");
    box.append(h("summary",v.formal?"查看反查范围、逐项比较和待复核内容":"查看只读初核与原文依据"));
    box.append(h("p","截至 "+v.scope.date_to+" · "+(v.formal?v.scope.sources.join("、"):"所选 "+v.scope.sources.length+" 份材料")+
      " · 实际查询 "+v.actual_queries.length+" 次 · "+(v.planned_complete?"计划内完成":"覆盖有限")));
    v.actual_queries.forEach(q=>box.append(h("p",q.source+" · "+q.query+" · "+q.status)));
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
          f.evidence_ids.forEach(id=>{const e=t.evidence.find(p=>p.passage_id===id);if(e)item.append(h("blockquote",e.quote));});
        });
        if(r.boundary)item.append(h("p",r.boundary.difference+"　"+r.boundary.value));
        box.append(item);
      }
    }
    box.append(h("p","实施条件　"+v.applicability_reason));
    if(v.formal&&n.candidate_id)box.append(button("查看候选与最新独立复核",()=>openCandidate(n.candidate_id)));
    if(v.can_revise&&!isProjectReadOnly()&&n.revision===t.revision&&n.state==="active")
      box.append(button("保留反例，另拟一份草稿",()=>chat("允许基于本次核查结果另拟一份实质不同的草稿，不自动保存。",
        "discuss",null,null,undefined,{verification_turn:t.id})));
    ai.append(box);
    if(v.formal&&n.candidate_id&&n.candidate_version&&!isProjectReadOnly()&&n.state==="active"&&n.revision===t.revision
        &&record.turns.filter(x=>x.node_id===n.id&&x.revision===n.revision&&x.verification?.formal).at(-1)?.id===t.id){
      const write=button("生成正式综述",()=>chat("请用已复核的材料写正式综述，不新增检索。","discuss",
        undefined,undefined,undefined,undefined,undefined,{verification_turn:t.id,expected_candidate_version:n.candidate_version}));
      write.title="先检查当前核心主张的独立复核，符合条件才调用模型写作和逐句核引。";
      if(record.review_features?.includes("baseline")&&v.claims.some(c=>c.claim_id==="P1"&&c.coverage==="answered")&&!v.claims.some(c=>c.claim_id==="P2"&&c.coverage==="answered")){
        const explain=button("写已复核的实验边界说明",()=>chat("只用已复核基线整理实验结果、适用边界和待验证方案，不新增检索。","discuss",
          undefined,undefined,undefined,undefined,undefined,{verification_turn:t.id,expected_candidate_version:n.candidate_version,scope:"baseline"}));
        explain.title="须独立复核 P1 并读完已保存正文。只说明实验的适用条件，不确认研究缺口。";
        ai.append(explain);
      }
      ai.append(write);
    }
  }
  function renderReview(ai,t){
    const doc=t.review,current=doc.state==="current";
    const baseline=doc.judgment.claim_id==="P1";
    const title=(baseline?"实验边界说明":"研究缺口综述草稿")+" · 第 "+doc.version+" 版";
    const body=h(current?"section":"details",undefined,"idea-candidate");
    if(!current){
      ai.append(h("p",t.reply.message));
      if(doc.affected.length)ai.append(h("small","暂停引用 "+doc.affected.join("、")));
    }
    body.append(h(current?"h3":"summary",current?title:"回查历史稿 · "+title),h("small",doc.boundary));
    if(t.id!==doc.turn_id)body.append(h("p","已复用这版综述，未再次调用模型。","idea-small"));
    if(doc.rewritten.length)body.append(h("p","本版重核 "+doc.rewritten.join("、"),"idea-small"));
    for(const p of doc.paragraphs)body.append(h("h4",p.heading),h("p",p.text));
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
    box.open=true;
    box.append(h("summary",draft?.replication?"复现实验草稿 · 新意待核查":draft?"候选缺口草稿":"研究候选预览"),
      replyField("h4",c.question),replyField("p",c.significance));
    if(draft){
      box.append(replyField("p",draft.check.locations.join("、")+" · "+draft.idea.changed_assumption),
        replyField("p","待验证前提　"+c.assumption),replyField("p","新意会被哪项先例推翻　"+draft.check.overturning_evidence),
        replyField("p","所需条件　"+draft.check.feasibility_reason));
    }
    c.hypotheses.forEach((hyp,i)=>{
      const item=h("section");
      item.append(replyField("strong","H"+(i+1)+" · "+hyp.explanation),replyField("p","可观察预测　"+hyp.prediction),
        replyField("p","削弱它的结果　"+hyp.falsification));box.append(item);
    });
    const experiment=h("details");experiment.append(h("summary","验证思路与未决问题"));
    Object.entries(c.experiment).forEach(([k,v])=>experiment.append(replyField("p",
      ({intervention:"干预",control:"对照",measurement:"测量",interpretation:"判断",confound:"混杂"}[k]||k)+"　"+v)));
    c.unknowns.forEach(x=>experiment.append(replyField("p",x)));box.append(experiment);
    const editable=!isProjectReadOnly()&&n.state==="active"&&(n.id!==t.node_id||n.revision===t.revision);
    if(draft&&draft.duplicate_of!==null){
      box.append(h("p","与草稿 "+(draft.duplicate_of+1)+" 重复，保留用于对照。"));return box;
    }
    if(editable&&draft&&n.saved_choice?.version_id!==draft.version_id){
      const queries=draft.check.counter_queries;
      if(queries?.length&&queries.every(q=>q.trim()&&q.length<=500)){
        const lookup=button("用反查词查课题库先例",()=>chat("只查题录："+queries.join(" / "),"discuss",undefined,
          {deliverable:"records",sources:["local"],queries,date_from:"1900-01-01",limit:15}));
        lookup.title="只查本地资料，每词最多 15 条，结果可勾选补证";
        box.append(replyField("small","反查词　"+queries.join(" / ")),lookup);
      }
      const allow=h("input");allow.type="checkbox";
      const label=h("label","允许在所选原文中补读一项未决事实");label.append(allow);
      box.append(label,button("只读初核草稿",()=>chat("只核对这份草稿和原材料，不保存、不改题。","discuss",null,null,undefined,null,
        {draft_version:draft.version_id,allow_supplement:!!allow.checked})));
    }
    if(draft&&draft.suggestion_index!==null&&t.node_id===n.id){
      const branch=record.nodes.find(a=>a.draft_ref?.version_id===draft.version_id);
      if(branch)box.append(button("打开已采纳的问题",()=>selectNode(branch.id)));
      else if(editable)box.append(button("采纳为新问题",()=>edit({action:"adopt",turn_id:t.id,
        suggestion_index:draft.suggestion_index,draft_version:draft.version_id}),"idea-adopt"));
      return box;
    }
    if(n.candidate_id){
      const saved=n.saved_choice;
      box.append(h("p",saved?.version_id===(draft?.version_id||t.version_id)&&saved?
        "已保存核心假设 H"+(saved.hypothesis_index+1)+"。":"当前问题已有保存的候选。"));
      if(editable&&draft&&saved?.version_id===draft.version_id&&n.candidate_version){
        box.append(button("在课题库反查 H"+(saved.hypothesis_index+1),()=>chat("确认反查当前已保存候选。","discuss",null,null,undefined,null,
          {candidate_id:n.candidate_id,expected_candidate_version:n.candidate_version,public_queries:[]})));
      }
      return box;
    }
    if(!editable)return box;
    const choice=h("select");choice.setAttribute("aria-label","保存候选的核心假设");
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
    box.append(choice,save);
    return box;
  }
  function openCandidate(id){
    const node=record.nodes.find(n=>n.candidate_id===id);
    if(!node||node.id!==nodeId)return;
    return chat("查看当前候选","discuss");
  }
  function onView(view){
    if(active&&view==="idea"&&alive(scope))return;
    active=view==="idea";document.body.classList.toggle("idea-active",active);clearTimeout(timer);if(!active)return;
    if(identity()!==scope){
      scope=identity();record=null;nodeId=null;sending=false;generation++;build();
      let saved;
      try{saved=JSON.parse(sessionStorage.getItem(key())||"null");}catch{}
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
    if(sending&&alive(scope)){say("正在提交，请稍后切换对话。",true);return;}
    sessionStorage.setItem(key(),JSON.stringify({id,node}));
    const initialized=identity()===scope;
    nodeId=node;record=null;onView("idea");
    if(initialized){ConversationDesk.display(null);body.replaceChildren(h("p","正在读取对话…"));load(id);}
  }
  return {onView,open,resume,refreshMaterials,importText};
})();

// The selected claim is bound to this version. Only an explicit message can submit a review.
function renderClaimChecks(card,host,canReview,choose){
  const {candidate,verification}=card;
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
