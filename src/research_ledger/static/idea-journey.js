"use strict";
const IdeaJourney=(()=>{
  const h=(tag,text,cls)=>el(tag,text,cls);
  const btn=(text,fn,cls="")=>{const b=action(text,fn);b.className=cls;return b;};
  const identity=()=>JSON.stringify([state.actorId,state.project,sessionRevision]);
  const endpoint=()=>root()+"/idea-workspaces";
  async function openReplay(id,thread){
    const d=h("details",undefined,"journey-dialog"),content=h("div"),s=identity();
    thread.querySelector(".journey-dialog")?.remove();
    d.append(h("summary","问题演变"),content);d.open=true;thread.append(d);
    d.scrollIntoView({block:"nearest"});
    let playback=null;
    d.addEventListener("toggle",()=>{if(!d.open)clearInterval(playback);});
    try{const r=await api(endpoint()+"/"+id+"/replay");if(s!==identity()||!d.isConnected)return;if(!r.frames.length){content.append(h("p","暂无可回放事件。"));return;}
      content.append(h("p",r.question));if(r.legacy_note)content.append(h("p",r.legacy_note,"journey-badge"));
      const controls=h("div",undefined,"journey-play-controls"),range=h("input"),stage=h("div",undefined,"journey-replay-stage"),count=h("span");range.type="range";range.min="0";range.max=String(r.frames.length-1);range.value="0";range.setAttribute("aria-label","回放进度");let index=0;
      const play=btn("播放",()=>{if(r.frames.length<2)return;if(playback){pause();return;}if(index===r.frames.length-1)index=0;play.textContent="暂停";draw();playback=setInterval(()=>{if(s!==identity()||!d.isConnected){pause();return;}index++;draw();if(index>=r.frames.length-1)pause();},1800);});
      function pause(){clearInterval(playback);playback=null;play.textContent="播放";}
      function seek(i){pause();index=Math.max(0,Math.min(r.frames.length-1,i));draw();}
      range.oninput=()=>seek(Number(range.value));controls.append(btn("上一步",()=>seek(index-1)),play,btn("下一步",()=>seek(index+1)),range,count);content.append(controls,stage);
      function draw(){range.value=String(index);count.textContent=(index+1)+" / "+r.frames.length;stage.replaceChildren();const f=r.frames[index],e=f.event,detail=h("article");detail.append(h("small",(e.speaker==="ai"?"AI":"用户")+" · "+new Date(e.at).toLocaleString("zh-CN")),h("h3",e.message),e.speaker==="ai"?ReplyMarkdown.block(e.detail):h("p",e.detail));if(e.user_input)detail.append(h("p","相关输入："+e.user_input));(e.evidence||[]).forEach(x=>{const source=h("details");source.append(h("summary",x.title),h("blockquote",x.quote));detail.append(source);});stage.append(detail);
        const tree=h("section",undefined,"journey-replay-tree");tree.append(h("h3","当时的问题树"));if(!f.tree_available)tree.append(h("p","该事件没有完整树快照，仅展示真实记录的文字。"));else{function branch(n){const li=h("li"),box=h("div",n.question);if(n.id===e.node_id)box.className="current";li.append(box);if(n.state==="parked")li.append(h("small","已搁置"));if(n.candidate_id)li.append(h("small","已保存候选"));const children=f.nodes.filter(x=>x.parent_id===n.id);if(children.length){const ul=h("ul");children.forEach(c=>ul.append(branch(c)));li.append(ul);}return li;}const ul=h("ul");f.nodes.filter(n=>!n.parent_id).forEach(n=>ul.append(branch(n)));tree.append(ul);}stage.append(tree);}
      draw();
    }catch(e){content.append(h("p",e.message));}
  }
  return {openReplay};
})();
