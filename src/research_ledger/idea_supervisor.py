"""Central research dispatch, adapted from Open Deep Research's supervisor and
supervisor_tools (1b7d2e80, MIT, see RESEARCH_PLANNING_LICENSES.txt).

The approved plan and measured results replace unrestricted model tool calls.
Run specialists serially. The existing SQL receipts own paid calls and resumes.
"""
from typing import Literal, NamedTuple, TypedDict

from langgraph.graph import END, START, StateGraph
from langgraph.types import Command

from . import exploration_agent as base


def unsettled(row):
    return any(c.get("status") in {"reserved", "unknown_outcome"} or c.get("usage_state") == "unknown"
               for c in row.calls)


def outcome(row):
    """Derive the public result from the same dispatch log and receipts used on refresh."""
    steps = [e["node"] for e in row.response.get("events", []) if e["kind"] == "supervisor"]
    if not steps:
        return None
    state = row.status
    if state == "answered":
        state = row.response["receipt"]["status"]
        identification = row.response.get("identification", {})
        if identification.get("state") == "choose":
            state = "awaiting_choice"
        elif identification.get("state") == "zero":
            state = "no_candidate"
        elif identification.get("state") == "reused" and state == "completed":
            state = "reused"
    return {"engine": "langgraph", "steps": steps, "state": state}


class ConductResearch(NamedTuple):
    action: str
    reason: str


class ResearchComplete(NamedTuple):
    message: str
    status: str = "blocked"


class SupervisorState(TypedDict):
    research_iterations: int
    notes: dict
    dispatch: ConductResearch | ResearchComplete


def _next(notes, report, steps, online, missing):
    stage = report["stage"]
    target = report["target"]
    history = report.get("iteration")
    status = "partial" if missing else "completed"
    if not notes:
        if stage == "supplement" and history:
            return ConductResearch("screen", "沿用本题已筛论文和历史查询，不重跑初检。")
        if stage == "supplement":
            return ConductResearch("supplement", "按要求只补查原文献池，沿用原范围。")
        if online and stage not in {"read", "replay"}:
            return ConductResearch("pool", "按本题限定的方向、年份和来源初检。")
        return ConductResearch("screen", "沿用已有材料，不新增检索。")

    pool = notes.get("pool")
    can_extend = stage == "full" and pool and pool["available"] and "supplement" not in notes
    if history and (history["limit"] == 1 or history["explicit"] or "iterate" in notes):
        can_extend = False
    if "screen" not in notes:
        if (history and history["explicit"] and pool and pool["available"] and not pool["groups"]
                and history["limit"] > 1 and "supplement" not in notes):
            return ConductResearch("supplement", "初检未命中，先按原题换用一次替代检索式。")
        if history and pool and pool["groups"] and (history["explicit"] or pool["groups"] < target):
            return ConductResearch("screen", "先筛选原始研究，再从实际论文中寻找下一轮检索词。")
        if can_extend and pool["groups"] < target:
            return ConductResearch("supplement", f"初检去重仅 {pool['groups']} 篇，定向补检一次。")
        if can_extend and pool["uncovered"]:
            return ConductResearch("supplement", "、".join(pool["uncovered"]) + "没有独立命中，补查重叠或空缺的方向。")
        if can_extend and pool["truncated"]:
            return ConductResearch("supplement", "有检索结果被截断，细分检索式补查一次。")
        reason = "合并去重并筛选原始研究。"
        if can_extend:
            reason = f"初检去重 {pool['groups']} 篇，各方向都有独立结果，跳过补检，先初筛。"
        return ConductResearch("screen", reason)
    count = report["primary_count"]
    if "read" not in notes:
        last = notes["last"]
        if last in {"citations", "supplement", "iterate"} and notes[last]["groups"] > notes["screen"]["groups"]:
            label = {"citations": "引文扩展", "supplement": "补检", "iterate": "迭代检索"}[last]
            return ConductResearch("screen", label + "有新增研究，合并后更新初筛和代表作排序。")
        if report.get("citation_hops") and "citations" not in notes and notes["screen"]["ranked"]:
            return ConductResearch("citations", "按要求从初筛代表作双向追踪参考文献和被引论文，沿用原范围。")
        if can_extend and count < target and not (history and count and pool["groups"] < target):
            return ConductResearch("supplement", f"初筛仅 {count} 篇相关原始研究，按初筛缺口补检一次。")
        if history and not history["stop_reason"]:
            used = 1 + int("supplement" in notes) + len(history["rounds"])
            if used >= history["limit"]:
                history["stop_reason"] = f"已达到 {history['limit']} 轮检索上限。"
            elif not count or not notes["screen"]["ranked"]:
                history["stop_reason"] = "没有可用的已筛代表作，不依据题名猜测检索方向。"
            elif not history["explicit"] and count >= target and not report.get("unmet_required"):
                history["stop_reason"] = "已达到本轮初筛目标，停止自动扩检。"
            elif pool and "supplement" in notes and notes["supplement"]["groups"] <= pool["groups"]:
                history["stop_reason"] = "补检没有新增去重文献，已停止自动补检。"
            else:
                history["round_number"] = used + 1
                return ConductResearch("iterate", f"根据已筛论文核对未覆盖条件，判断是否需要第 {used+1} 轮检索。")
        if not notes["screen"]["readable"]:
            return ResearchComplete("已保留候选清单，缺少可判断相关性的原始研究摘要或正文。", "blocked")
        if count < target:
            missing.append(f"目标年份内初筛相关原始研究 {count} 篇，距 {target} 篇还差 {target-count} 篇。")
            status = "partial"
        read_requested = report.get("explicit_read") and notes["screen"]["ranked"] >= 2
        if stage in {"pool", "supplement"} or (online and stage == "full" and count < target and not read_requested):
            label = "迭代检索" if history and history["rounds"] else {"pool": "初检", "supplement": "补检合并"}.get(stage, "本轮检索")
            gap = f"还差 {target-count} 篇，建议按薄弱方向继续补检。" if count < target else "已达到初筛参考量。"
            if history and history["stop_reason"]:
                gap = (f"距参考量还差 {target-count} 篇。" if count < target else "") + history["stop_reason"]
            elif pool and "supplement" in notes and notes["supplement"]["groups"] <= pool["groups"]:
                gap = f"补检没有新增去重文献，还差 {target-count} 篇，已停止自动补检。"
            return ResearchComplete(f"{label}后去重得到 {len(report['pool'])} 篇候选，目标年份内初筛 {count} 篇相关原始研究。"
                                    + gap + "本轮未下载正文或撰写综述。", status)
        if not notes["screen"]["ranked"]:
            return ResearchComplete("没有可精读的代表作，未据此判断研究空白。", "blocked")
        return ConductResearch("read", f"初筛 {count} 篇，按代表作排序获取不同的正文。")

    texts = report["full_text_count"]
    if "matrix" not in notes:
        if notes["read"]["remaining"] and "read_more" not in notes:
            return ConductResearch("read_more", f"首批取得 {texts} 篇正文，只补读已排序且尚未尝试的文献。")
        if texts < 2:
            return ResearchComplete(f"初筛 {count} 组，仅获得 {texts} 篇不同正文。保留文献池，不用题名或摘要代写比较。", "blocked")
        return ConductResearch("matrix", f"取得 {texts} 篇正文，核对证据和原表。")
    if stage == "read" and "identify" not in steps:
        return ResearchComplete(f"沿用本题文献池，取得 {texts} 篇正文，{report['verified_tables']} 篇的关键实测值已定位到原表。"
                                "本轮未重新检索。", status)
    if steps[-1] == "matrix":
        return ResearchComplete(f"已完成 {texts} 篇正文的证据对照，按要求停在矩阵。", status)

    facts = notes["matrix"]
    if "survey" in steps and "survey" not in notes:
        if facts["comparable"] >= 2:
            return ConductResearch("survey", f"{facts['comparable']} 篇研究有可定位的结果，交给综述智能体。")
        message = "精读后不足两篇切题且有原文结果依据的研究，已保留对照表，未生成综述。"
        if "identify" not in steps:
            return ResearchComplete(message, "blocked")
        missing.append(message)
    if "identify" in steps:
        if not facts["eligible"]:
            message = "已保留对照表，没有可用于识别候选的原文事实，未推导方向。"
            missing.append(message)
            return ResearchComplete(message, "partial")
        return ConductResearch("identify", f"{facts['eligible']} 篇可供诊断，仅使用本轮矩阵识别候选，不保存或送检。")
    return notes["survey"]


def run(session, row, steps, report, online, missing, tools, valid, finish):
    # Each additional retrieval can return once to the existing screening node.
    extra = report.get("iteration", {}).get("limit", 1) - 1
    max_dispatches = len(tools) + 1 + ("citations" in tools) + ("identify" in steps) + 2 * extra

    def supervisor(state: SupervisorState) -> Command[Literal["supervisor_tools"]]:
        dispatch = _next(state["notes"], report, steps, online, missing)
        return Command(goto="supervisor_tools", update={
            "dispatch": dispatch, "research_iterations": state["research_iterations"] + 1})

    def supervisor_tools(state: SupervisorState) -> Command[Literal["supervisor", "__end__"]]:
        if row.status != "running" or not valid():
            return Command(goto=END)
        dispatch = state["dispatch"]
        if isinstance(dispatch, ResearchComplete):
            finish(*dispatch)
            return Command(goto=END)
        if state["research_iterations"] > max_dispatches:
            finish("已达到本轮调度上限，保留已取得的结果。", "partial")
            return Command(goto=END)
        action = dispatch.action
        row.response = base.event(row.response, "supervisor", "中央调度 · " + dispatch.reason,
                                  node=action, iteration=state["research_iterations"])
        session.commit()
        if action == "identify":
            previous = state["notes"].get("survey")
            if previous and not report.get("draft"):
                missing.append(previous.message)
            finish(previous.message if previous else f"已核对 {report['full_text_count']} 篇原文，继续从对照表识别候选缺口。",
                   "partial" if missing else "completed", identify=True)
            return Command(goto=END)
        result = tools[action]()
        if row.status != "running":
            return Command(goto=END)
        notes = {**state["notes"], action: result, "last": action}
        return Command(goto="supervisor", update={"notes": notes})

    supervisor_builder = StateGraph(SupervisorState)
    supervisor_builder.add_node("supervisor", supervisor)
    supervisor_builder.add_node("supervisor_tools", supervisor_tools)
    supervisor_builder.add_edge(START, "supervisor")
    supervisor_subgraph = supervisor_builder.compile()
    supervisor_subgraph.invoke({"notes": {}, "research_iterations": 0}, config={"recursion_limit": 2 * max_dispatches + 4})
