"use strict";
// Read-only views of saved snapshots; no inference or network calls.
const GapEvidence = (() => {
  const dimensions={conditions:"研究对象与条件",method:"采用的方法",finding:"已有结论",limitation:"作者明确局限"};
  function matrix(run,clue){
    const diagnosis=run.data.diagnoses.at(-1),sources=diagnosis?.sources||run.sources||[];
    const observations=diagnosis?.result.observations||[],facts=diagnosis?.result.paper_facts||[];
    return {number:diagnosis?.number||0,at:diagnosis?.at||null,structured:Array.isArray(diagnosis?.result.paper_facts),columns:sources.map(source=>({
      source,related:!!clue?.source_ids.includes(source.id),observations:observations.filter(o=>o.source_id===source.id),
      cells:Object.fromEntries(Object.keys(dimensions).map(key=>[key,facts.filter(f=>f.source_id===source.id&&f.dimension===key&&f.observation_indexes?.length&&f.observation_indexes.every(i=>Number.isInteger(i)&&i>=0&&observations[i]?.source_id===source.id)).map(f=>({statement:f.statement,evidence:f.observation_indexes.map(i=>observations[i])}))]))
    }))};
  }
  const escape=value=>String(value??"").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/[\\\u0060*_\[\]#|]/g,"\\$&");
  function report(run,branch,version){
    const node=version?.result.nodes[0],clue=branch?.clue_snapshot||run.data.clues.find(c=>c.key===run.data.selected_clue?.key)||run.data.clues[0];
    const idea=branch&&version?.request_id===branch.version_ids.at(-1)?branch.idea:null;
    const reviews=(branch?.reviews||[]).filter(r=>r.version_id===version?.request_id);
    const out=["# 科研选题探索报告","","研究起点："+escape(run.request.question),"探索编号："+escape(run.request_id),"记录创建时间："+escape(run.created_at),"费用已计入／预留：$"+Number(run.accounted_usd||0).toFixed(6),""];
    const section=(title,text)=>out.push("## "+title,"",escape(text||"尚未记录"),"");
    section("研究条件",run.request.constraints);
    for(const clue of branch?.clue_snapshot?[branch.clue_snapshot]:(run.data.clues||[])){
      section("线索："+escape(clue.title),clue.known);section("具体未知",clue.unknown);section("为什么值得研究",clue.value);section("推导依据",clue.reasoning);
      section("线索性质",({explicit_limitation:"作者明确局限",conflicting_results:"可比较的分歧",bounded_inference:"限定材料下的推测"})[clue.basis]);
      section("待核实条件",clue.conditions.map(c=>"["+({verified:"材料支持",unknown:"待核实",invalidates:"不支持"})[c.status]+"] "+c.question+"："+c.reason).join("\n"));
    }
    if(node){
      section("选中的科学问题",node.question);section("候选版本",version.request_id);section("从线索到问题",idea?.derivation||version.result.summary);
      section("预期知识增量",idea?.new_knowledge||"历史版本未单独记录；请以本版本问题与原文为准。");
      section("研究对象与前提",[node.population,node.setting,node.assumption].join("\n"));
      node.hypotheses.forEach((h,i)=>section("H"+(i+1)+"：竞争解释",h.explanation+"\n预测："+h.prediction+"\n削弱条件："+h.falsification));
      section("验证构想（未执行）",Object.entries({intervention:"干预",control:"对照",measurement:"测量",interpretation:"区分性判据",confound:"混杂因素"}).map(([k,label])=>label+"："+node.experiment[k]).join("\n"));
      section("尚待回答",(node.unknowns||[]).join("\n"));
      section("本版本与已有工作的区别",reviews.length?reviews.map(r=>"判断："+({retain:"保留待核查",uncertain:"证据不足",revise:"修订后复查",reject:"建议停止"})[r.assessment]+"\n依据："+r.reason+"\n已解决："+r.resolved_part+"\n剩余未知："+r.remaining_unknown).join("\n\n"):"本版本尚无有效校核结论，不能确认新颖性。其他版本的校核结果不继承。");
      section("演变记录",branch.versions.map((v,i)=>(i+1)+". "+v.result.nodes[0].question+(v.request_id===version.request_id?"（本报告所选版本）":"")).join("\n"));
      out.push("## 所选版本的文献依据","");
      for(const source of version.sources||[]){
        out.push("### "+escape(source.title),"材料编号："+escape(source.id),"内容哈希："+escape(source.text_hash),"");
        for(const o of version.result.observations.filter(x=>x.source_id===source.id))out.push(escape(o.observation),"> "+escape(o.quote).replace(/\n/g,"\n> "),"");
      }
    }else section("候选进展","尚未选择研究方向。本报告记录线索及材料，不代表已经形成正式选题。");
    const m=matrix(run,clue);
    out.push("## 文献对照（本轮最新诊断快照）","","诊断版本："+m.number+"；时间："+escape(m.at)+"。这部分可能晚于所选候选版本，不作为该版本的新增依据。","");
    for(const c of m.columns){
      out.push("### "+escape(c.source.title),"材料编号："+escape(c.source.id),"内容哈希："+escape(c.source.text_hash),"");
      for(const [key,label] of Object.entries(dimensions)){
        out.push("- "+label+"："+(c.cells[key].length?c.cells[key].map(f=>escape(f.statement)).join("；"):"当前快照未提取，不能据此认定原文未研究。"));
        for(const f of c.cells[key])for(const o of f.evidence)out.push("> "+escape(o.quote).replace(/\n/g,"\n> "));
      }
      if(c.observations.length){out.push("","已保存的原文观察：");for(const o of c.observations)out.push(escape(o.observation),"> "+escape(o.quote).replace(/\n/g,"\n> "));}out.push("");
    }
    section("范围说明","文献事实为模型基于已读节选的归纳，需结合原文核对。未提取的字段不表示全领域空白；引文吻合不等于推断被证实。实验构想尚未执行。本报告由已保存记录整理，导出不调用模型。");
    return out.join("\n");
  }
  return {dimensions,matrix,report};
})();
if(typeof module!=="undefined")module.exports=GapEvidence;
