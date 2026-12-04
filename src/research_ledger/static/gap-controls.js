"use strict";
const GapControls = (() => {
  function availability(run,clue,{sending=false,readOnly=false}={}){
    const server=run.capabilities?.clues?.[clue.key];
    if(server&&!clue.archived){
      const result={...server};
      if(sending||readOnly){for(const key of ["generate","refine","supplement","restart"])result[key]=false;result.hint=readOnly?"当前课题为只读，只能查看已有结果。":"正在提交操作，请稍候。";}
      return result;
    }
    const idle=["waiting_selection","completed","limited","invalid"].includes(run.status);
    const active=["queued","running","waiting_check"].includes(run.status);
    const stopped=["cancelled","interrupted","failed","unknown"].includes(run.status);
    const exhausted=Number(run.model_calls)>=Number(run.max_calls)||Number(run.accounted_usd)>=Number(run.request.max_usd);
    const roundsUsed=run.data.rounds_used>=run.request.max_rounds;
    const editable=idle&&!sending&&!readOnly&&!exhausted;
    const available=editable&&!clue.archived&&clue.status!=="dismissed";
    let hint="";
    if(readOnly)hint="当前课题为只读，只能查看已有结果。";
    else if(sending)hint="正在提交操作，请稍候。";
    else if(active)hint="本轮正在处理，完成后按钮会自动恢复。";
    else if(stopped)hint=({
      cancelled:"本轮已停止，旧结果仍保留。可以带回原问题和材料，确认后开始新一轮。",
      interrupted:"本轮因后台中断而结束，已有结果已保留。可以带回原问题和材料开始新一轮。",
      failed:"本轮执行失败，已有结果已保留。可以调整原问题和材料后开始新一轮。",
      unknown:"上次调用结果尚未确认，请先刷新状态核对。新一轮不会恢复或重放上次请求，并会另计费用。"
    })[run.status];
    else if(exhausted)hint="本轮预算或模型调用次数已达上限。已有结果仍可查看；新一轮需要重新确认预算。";
    else if(run.status==="invalid")hint="本轮模型输出未通过校验，当前不会继续分析。可以查看失败说明，再决定是否重新分析一次。";
    else if(clue.archived)hint="这是历史线索，请切换到本轮最新线索。";
    else if(clue.status==="dismissed")hint="这条线索暂不成立，可以选择其他线索。";
    else if(clue.status==="material_missing")hint=roundsUsed
      ?"本轮自动补查次数已用完。可直接补充你已确认的研究条件，或更换材料开始新一轮。"
      :"关键条件尚未核实，可以补查这条线索，或补充你已确认的研究条件。";
    return {generate:available&&clue.status==="ready",refine:available&&!roundsUsed,
      supplement:available&&clue.status==="material_missing",restart:!sending&&!readOnly&&!active&&(stopped||exhausted||roundsUsed),hint};
  }
  return {availability};
})();
if(typeof module!=="undefined")module.exports=GapControls;
