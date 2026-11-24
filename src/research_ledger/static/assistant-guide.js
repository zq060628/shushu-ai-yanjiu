"use strict";
const ShushuGuide = {
  taskMetrics({ page, job, candidate, candidateRead }) {
    if (page !== "opportunities" || !candidate || ["loading", "failed"].includes(candidateRead?.status))
      return [];
    const item = job?.result?.opportunities?.find((o) => o.candidate_id === candidate.id);
    const pair = item?.counter_obligations?.obligations?.pairwise_comparison;
    const material = pair?.material_scope;
    if (!material) return [];
    const count = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : "未记录");
    const compared = count(material.compared_document_count);
    const total =
      material.selection_scope_complete === true &&
      Number.isSafeInteger(material.total_document_count) &&
      material.total_document_count >= material.compared_document_count
        ? material.total_document_count
        : "?";
    return [
      { label: "已比较", value: `${compared} / ${total}` },
      { label: "待比较", value: String(count(material.pending_document_count)) },
      {
        label: "读取缺口",
        value: Array.isArray(pair.documents_with_reading_gaps)
          ? String(new Set(pair.documents_with_reading_gaps).size)
          : "未记录",
      },
    ];
  },
  comparisonText(material, readingGaps = 0) {
    const compared = material?.compared_document_count,
      total = material?.total_document_count,
      pending = material?.pending_document_count;
    const known =
      material?.selection_scope_complete === true &&
      Number.isSafeInteger(compared) &&
      Number.isSafeInteger(total) &&
      compared >= 0 &&
      total >= compared;
    let text = known
      ? total === 0
        ? "本轮比较清单为空，尚未形成逐篇比较。"
        : `清单内已比较 ${compared} / ${total} 份材料版本。`
      : `${Number.isSafeInteger(compared) && compared >= 0 ? `已确认比较 ${compared} 份材料版本，` : ""}比较清单的完整范围未知，总数不补零。`;
    if (Number.isSafeInteger(pending) && pending > 0)
      text += `已知还有 ${pending} 份待比较材料，可在“已有工作与证据”分页打开阅读。`;
    if (Number.isSafeInteger(readingGaps) && readingGaps > 0)
      text += `历史反证中另有 ${readingGaps} 份材料存在读取缺口，先核对未读原文。`;
    return text + "待核对：原文完整性与条件差异。";
  },
  comparisonForContext({ page, job, candidate, candidateRead }) {
    if (
      page !== "opportunities" ||
      !job ||
      !candidate ||
      ["loading", "failed"].includes(candidateRead?.status)
    )
      return null;
    const item = job.result?.opportunities?.find((o) => o.candidate_id === candidate.id);
    if (!item)
      return {
        title: "先确认这张候选的反证范围",
        text: "当前所选调研没有这张候选的反证记录。可在“来源与历史”选择关联调研；不借用其他候选或其他轮次结论。",
        actions: ["candidates", "audit"],
      };
    const pair = item.counter_obligations?.obligations?.pairwise_comparison,
      material = pair?.material_scope,
      reading = Array.isArray(pair?.documents_with_reading_gaps)
        ? new Set(pair.documents_with_reading_gaps).size
        : 0;
    return {
      title:
        material?.pending_document_count > 0
          ? "先阅读待比较材料"
          : !material?.selection_scope_complete
            ? "先核对本轮的比较范围"
            : reading > 0
              ? "先核对未读原文"
              : "核对科学语义与实验条件",
      text:
        ShushuGuide.comparisonText(material, reading) +
        "同一调研的后续轮次会在允许的预算内优先比较已保存材料；新补证任务有独立预算，可能重复比较。",
      actions: ["candidates", "audit"],
    };
  },
  snapshotNote(snapshot) {
    if (snapshot?.interpretation_version !== "assistant-research-state-1")
      return "这条历史回答未记录反证状态快照，请对照当前工作台核对。";
    let text = "回答依据（发送时记录）：";
    if (snapshot.countersearch) {
      text += ShushuGuide.comparisonText(
        snapshot.countersearch.comparison_materials,
        snapshot.countersearch.model_reading?.reading_gap_document_count,
      );
    } else {
      text +=
        {
          new_form: "新调研表单步骤；未附带草稿或未选中的文献。",
          not_in_selected_job: "当时所选调研未关联这张候选，未借用其他候选的反证结论。",
          selected_job: "本轮尚未记录这张候选的反证进度。",
          candidate_only: "未选择关联调研，未推断本轮反证状态。",
          job_only: "未选择候选，整轮状态不代替逐候选反证。",
          project_only: "课题材料节选，未关联具体候选。",
        }[snapshot.association] || "问答范围未完整记录。";
    }
    const sources = snapshot.source_selection;
    if (Number.isSafeInteger(sources?.provided_count) && sources.provided_count >= 0)
      text += `本次提供 ${sources.provided_count} 份来源节选。`;
    if (Number.isSafeInteger(sources?.omitted_document_count) && sources.omitted_document_count > 0)
      text += `查询范围内另有 ${sources.omitted_document_count} 份材料未提供；未提供内容保持未知。`;
    return text + "记录可能已更新，请对照当前页面。";
  },
  availability({ loggedIn, project, configured, page, candidateRead }) {
    if (!loggedIn || !project)
      return { ready: false, text: "使用帮助可直接提问。研究问答需要先登录并进入课题。", actions: ["guide"] };
    if (project.member_role === "viewer")
      return {
        ready: false,
        text: "当前为只读成员，可使用免费操作帮助；研究问答需由有权限的成员使用。",
        actions: [],
      };
    if (page === "opportunities" && ["loading", "failed"].includes(candidateRead?.status))
      return {
        ready: false,
        text:
          candidateRead.status === "loading"
            ? "正在读取候选，读取完成后可发送研究问题。"
            : "候选读取失败，请先在详情中重新读取。",
        actions: [],
      };
    const missing = [];
    if (!configured) missing.push("连接课题模型");
    if (!project.config?.allow_model_egress) missing.push("由课题所有者确认模型资料外发权限");
    return missing.length
      ? {
          ready: false,
          text: "研究问答尚未就绪：" + missing.join("；") + "。使用帮助不受影响。",
          actions: ["model"],
        }
      : { ready: true, text: "研究问答已具备接入条件；发送时使用课题模型与预算。", actions: [] };
  },
  answer(question, context) {
    const q = question.trim().replace(/[\s，。！？、,.!?]/g, "");
    const guide = this.forContext(context);
    if (
      /^(我|我们)?(应该|该|可以|要)?(怎么|如何)(使用|用|操作|开始)(这个|本)?(系统|工作台|助手|鼠鼠助手|软件|项目)?$/.test(
        q,
      ) ||
      /^(使用帮助|使用指南|怎么用|你能做什么)$/.test(q)
    )
      return {
        answer:
          context.project?.member_role === "viewer"
            ? "你在此课题中是只读成员，可以：\n1. 阅读论文与保存的原文。\n2. 核对候选与已有工作的覆盖、差异和未知。\n3. 查看运行记录、检索边界和费用。\n4. 导出方向卡或交接包，交给有权限的成员继续处理。\n调研、修改和正式复核需由其他有权限的成员完成。"
            : "可以按这条路径开始：\n1. 点击“新建调研”，写下你想研究的问题。\n2. 填写时间范围、数据、设备与个人能力，未知条件可以留空。\n3. 先选“收集文献”阅读材料；要生成候选，再连接模型并确认资料外发权限。\n4. 调研完成后，依次阅读证据、核对已有工作、查看最小验证实验。\n\n你现在：" +
              guide.title +
              "。" +
              guide.text,
        actions: context.loggedIn && context.project ? ["overview", "guide"] : ["guide"],
      };
    if (
      /^(我|我们)?(现在|接下来)?(应该|该|可以|要)?(做什么|怎么做|干什么)$/.test(q) ||
      /^(下一步|下一步做什么|下一步怎么做|当前步骤)$/.test(q)
    )
      return { answer: guide.title + "。\n" + guide.text, actions: guide.actions };
    if (/^(怎么|如何)(连接|配置)(课题)?模型$/.test(q))
      return {
        answer:
          "在课题顶部打开“模型设置”，填写服务地址、模型名称、密钥和价格。课题所有者确认允许外发后保存。保存本身不会调用模型；返回助手选择“研究问答”后再发送问题。",
        actions: ["model"],
      };
    if (/^(怎么|如何)(阅读|读|核对)(论文)?证据$/.test(q))
      return {
        answer:
          "先打开论文与证据，选一篇与问题接近的工作。\n依次核对：研究任务、数据、实验条件、方法限制。\n再对照候选的已有工作，记录已覆盖、明确差异与未知。引用和检索命中都需要回到原文核实。",
        actions: ["literature", "candidates"],
      };
    return null;
  },
  forContext({ loggedIn, project, job, page, candidate, candidateRead, formStep, detailTab }) {
    if (!loggedIn)
      return {
        title: "先进入你的课题",
        text: "使用账号和密码登录，再选择课题。登录后我会跟随你的研究进度。",
        actions: ["guide"],
      };
    if (!project)
      return {
        title: "先建立课题空间",
        text: "点击“新课题”，为研究问题、材料和候选建立独立空间。",
        actions: ["guide"],
      };
    if (
      page === "opportunities" &&
      detailTab === "experiment" &&
      candidate &&
      !["loading", "failed"].includes(candidateRead?.status)
    )
      return {
        title: project.member_role === "viewer" ? "以只读身份核对实验方案" : "写清最小实验的验证条件",
        text:
          project.member_role === "viewer"
            ? "核对基线、数据、指标与停止条件，可阅读和导出。修改及正式复核由有权限的成员处理。"
            : "核对基线、数据、指标、资源上限和停止条件，再决定是否投入。方案尚待实际执行和独立复核。",
        actions: ["experiment", "candidates"],
      };
    if (project.member_role === "viewer")
      return ShushuGuide.comparisonForContext({ page, job, candidate, candidateRead })
        ? {
            title: "以只读身份核对当前反证进度",
            text:
              ShushuGuide.comparisonForContext({ page, job, candidate, candidateRead }).text +
              "你当前为只读成员，可以阅读和导出；调研与正式复核由其他有权限的成员处理。",
            actions: ["literature", "candidates", "audit"],
          }
        : {
            title: "以只读身份核对证据",
            text: "可以阅读原文、查看候选与运行记录，并导出交接材料。调研、修改和正式复核由有权限的成员处理。",
            actions: ["literature", "candidates", "audit"],
          };
    if (page === "overview" && formStep)
      return {
        title: ["", "先说清想研究的问题", "把范围和资源写具体", "确认产出与预算再提交"][formStep],
        text:
          [
            "",
            "描述研究对象、遇到的问题和希望改善的方面。方向未定也可以先提出兴趣，不必预先证明新颖性。",
            "填写时间范围、关键词、可用数据、设备和个人能力；不知道的条件保持未知。",
            "核对收集文献或候选发现模式、来源覆盖与费用上限，再提交。助手不会替你启动付费调研。",
          ][formStep] + " 未提交草稿不会自动发送给模型，需要讨论的内容请写在问题中。",
        actions: ["guide"],
      };
    if (page === "evaluations")
      return {
        title: "由独立成员复核",
        text: "先冻结待验收材料，再由至少两名指定成员阅读和标注。我可以解释步骤，不能代替成员签署科研判断。",
        actions: ["guide"],
      };
    if (page === "opportunities" && ["loading", "failed"].includes(candidateRead?.status))
      return {
        title: candidateRead.status === "loading" ? "先等候选读取完成" : "先恢复候选读取",
        text:
          candidateRead.status === "loading"
            ? "正在读取所选候选。输入的问题会保留，完成后再核对问答范围并发送。"
            : "当前详情没有读取成功，不能据上一候选回答新问题。在候选详情点击“重新读取这张候选”或“重新读取上一张候选”，这些操作只读取已保存记录。",
        actions: [],
      };
    if (page === "opportunities")
      return (
        ShushuGuide.comparisonForContext({ page, job, candidate, candidateRead }) ||
        (candidate
          ? {
              title: "先核对覆盖条件，再投入实验",
              text: "阅读最接近的已有工作，区分已有覆盖、明确差异和未知。实验方案需写明基线、数据、指标与停止条件。",
              actions: ["candidates", "experiment"],
            }
          : {
              title: "先选择一项候选",
              text: "当前没有选中候选。零候选是合法结果，可先阅读材料或调整下一轮研究问题。",
              actions: ["literature", "overview"],
            })
      );
    if (page === "literature" || page === "atlas")
      return {
        title: "从原文核对相关性",
        text: "先阅读研究任务、数据与限制，再对照关系图查看原文。",
        actions: ["literature", "candidates"],
      };
    if (page === "audit" || ["needs_attention", "cancelled"].includes(job?.status))
      return {
        title: "检查未完成原因和覆盖缺口",
        text: "查看失败来源、截断、费用和停止原因。已完成材料仍可读；结果未知的付费请求不要直接重试。",
        actions: ["audit", "literature"],
      };
    if (["queued", "running"].includes(job?.status))
      return {
        title: job.status === "queued" ? "任务已保存，等待执行" : "调研正在进行",
        text: "可先阅读已取得的材料，调研结束后继续核对候选与已有工作。",
        actions: ["literature", "audit"],
      };
    if (job)
      return {
        title: "把本轮结果转成可验证的问题",
        text: job.result?.candidate_ids?.length
          ? "进入本轮候选，先读已有工作与证据，再核对假设和最小实验。"
          : "本轮尚无候选。先阅读论文和覆盖缺口，再决定补材料还是调整问题。",
        actions: ["literature", job.result?.candidate_ids?.length ? "candidates" : "overview"],
      };
    return {
      title: "从一个想法开始",
      text: "点击“新建调研”，描述研究对象、想改善的方面和可用条件；不必事先知道研究空白。",
      actions: ["overview", "guide"],
    };
  },
};
if (typeof module !== "undefined") module.exports = ShushuGuide;
