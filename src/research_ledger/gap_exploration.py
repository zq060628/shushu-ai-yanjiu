"""Evidence-bound gap clues, human-selected branches and one bounded revision.

The existing discovery queue owns prior-art checks. A parent reserves an exclusive
child allowance before enqueue, and deducts actual/unsettled child costs before
each later call. New scientific claims always get new candidate records.
"""
import json
import re
import unicodedata
from datetime import date
from typing import Literal
from uuid import UUID

from fastapi import APIRouter, Depends
from pydantic import Field, model_validator
from sqlalchemy import select

from . import assistant, budget, exploration as ex, exploration_agent as base, request_fences
from .db import AssistantTurn, Candidate, Comparison, DiscoveryJob, Document, LedgerEvent, Project, digest, now, uid
from .discovery import enqueue_discovery
from .discovery_schemas import DiscoveryInput
from .execution_lock import request_execution_lock
from .model_config import for_project, public_status
from .schemas import StrictModel
from .services import DomainError, require_member
from .gap_workflow import run_graph
from .gap_capabilities import capabilities

FEATURE = "knowledge_gap_exploration_v1"
MAX_CALLS = 16
BUSY = {"queued", "running", "waiting_check"}
IDLE = {"waiting_selection", "completed", "limited", "invalid"}


class GapInput(base.AgentInput):
    max_usd: float = Field(default=0.2, gt=0, le=1, allow_inf_nan=False)


class Condition(StrictModel):
    question: str = Field(min_length=5, max_length=250)
    blocking: bool
    status: Literal["verified", "unknown", "invalidates"]
    reason: str = Field(min_length=10, max_length=400)
    source_ids: list[str] = Field(max_length=6)


class Clue(StrictModel):
    key: Literal["C1", "C2", "C3"]
    title: str = Field(min_length=10, max_length=160)
    known: str = Field(min_length=10, max_length=550)
    unknown: str = Field(min_length=10, max_length=400)
    basis: Literal["explicit_limitation", "conflicting_results", "bounded_inference"]
    reasoning: str = Field(min_length=15, max_length=600)
    value: str = Field(min_length=10, max_length=400)
    source_ids: list[str] = Field(min_length=1, max_length=6)
    conditions: list[Condition] = Field(min_length=1, max_length=4)
    status: Literal["material_missing", "ready", "dismissed"]


class PaperFact(StrictModel):
    source_id: str
    dimension: Literal["conditions", "method", "finding", "limitation"]
    statement: str = Field(min_length=5, max_length=450)
    observation_indexes: list[int] = Field(min_length=1, max_length=4)


class Diagnosis(StrictModel):
    summary: str = Field(min_length=10, max_length=500)
    # Up to eight general observations plus 32 facts with four exact passages.
    # The provider still emits at most eight general observations.
    observations: list[ex.Observation] = Field(max_length=136)
    paper_facts: list[PaperFact] = Field(default_factory=list, max_length=32)
    clues: list[Clue] = Field(max_length=3)
    next_action: base.ToolPlan
    clue_key: Literal["C1", "C2", "C3"] | None = None
    condition_index: int | None = Field(default=None, ge=0, le=3)


class Idea(StrictModel):
    route: Literal["mechanism", "boundary", "disagreement"]
    derivation: str = Field(min_length=20, max_length=650)
    changed_assumption: str = Field(min_length=10, max_length=400)
    new_knowledge: str = Field(min_length=10, max_length=400)
    node: ex.QuestionNode


class Pair(StrictModel):
    left: int = Field(ge=0, le=2)
    right: int = Field(ge=0, le=2)
    relation: Literal["distinct", "overlapping", "same"]
    reason: str = Field(min_length=15, max_length=400)


class Branches(StrictModel):
    summary: str = Field(min_length=10, max_length=500)
    observations: list[ex.Observation] = Field(min_length=1, max_length=8)
    branches: list[Idea] = Field(min_length=1, max_length=3)
    comparisons: list[Pair] = Field(max_length=3)


class Review(StrictModel):
    assessment: Literal["retain", "uncertain", "revise", "reject"]
    reason: str = Field(min_length=20, max_length=650)
    resolved_part: str = Field(min_length=10, max_length=500)
    remaining_unknown: str = Field(min_length=10, max_length=500)
    comparison_ids: list[str] = Field(max_length=6)
    observations: list[ex.Observation] = Field(max_length=8)
    revision: Idea | None = None

    @model_validator(mode="after")
    def revision_matches(self):
        if (self.assessment == "revise") != (self.revision is not None):
            raise ValueError("revision_required_only_for_revise")
        return self


class Action(StrictModel):
    request_id: UUID
    action: Literal["refine", "generate", "save", "check", "discard", "merge", "supplement", "retry"]
    clue_key: Literal["C1", "C2", "C3"] | None = None
    diagnosis_number: int | None = Field(default=None, ge=1)
    branch_id: UUID | None = None
    version_id: UUID | None = None
    hypothesis_index: int = Field(default=0, ge=0, le=2)
    target_branch_id: UUID | None = None
    note: str = Field(default="", max_length=600)


COMMON = ex.INSTRUCTION + """
目标是发现有文献依据的科研知识空白候选。材料缺失与科学未知须分开；没读到正文不代表论文没研究。
所有 source_ids 必须使用 observations 中出现的 source_id 文献 UUID，不得使用观察序号或自造编号。
每条 quote 只复制一小段连续原文，保留原文单词、连字符和符号，不拼接句子、不翻译或补写。
只展示可检查的结论与简短依据。不得宣称全领域新颖性、给新颖性伪造百分数或伪装已做实验。
本流程采用预编号原文节选：observations 的实际输出字段仅为 passage_id 和 observation。
passage_id 从 supplied_sources.passages 选择，系统据此恢复 source_id 和 quote；不要自己输出或改写引文。
其他 source_ids 字段仍使用所选节选所属的文献 UUID（supplied_sources.id），不得填 passage_id。
"""
DIAGNOSE = COMMON + """
输出 Diagnosis。先整理已有结论和具体未知，最多三条线索，也可以零条。保持既有 C1/C2/C3 的含义。
同时填写 paper_facts：逐篇归纳 conditions（对象与条件）、method（方法）、finding（已有结论）、
limitation（作者明确局限）。每项只输出 dimension、statement、passage_ids，passage_ids 选择
supplied_sources 中同一篇材料的节选编号，不必在 observations 重复列出。
服务器恢复精确原文并计算文献归属与观察下标，不要自行计算下标。
只填原文支持的项；不得把科学推测、用户补充或另一篇的结论当作文献事实。
limitation 必须是作者明确表述的局限，不能把未读到的内容归为作者局限；缺少依据的字段留空。
每条线索至少一个需要核对的条件。条件 blocking 表示不查清就不能把该线索作为科研未知。
verified/invalidates 必须关联本次实际观察的原文，unknown 说明缺少什么。若仅因摘要或片段缺内容而怀疑
有空白，必须设 blocking=true/status=unknown，线索 status=material_missing。相关条件不齐的“冲突”不能当真矛盾。
bounded_inference 是限定材料下提出的科学推测，须说明推导依据和可被哪些已有工作推翻。
explicit_limitation 要有作者明确局限的引文；conflicting_results 要有不同工作的可比较结论和条件对照。
status=ready 仅表示可据此推导候选，不认证空白；invalidates 应使线索 dismissed。
待研究的因果机制、敏感性或边界本身不是 blocking 条件；不要求它们已被论文证实才允许提出候选。
区分“方法前提”和“新颖性待查”：是否已有初始化扫描、是否别人已研究同一问题、未见全局保证等，
属于后续已有工作核查，应记为 blocking=false/status=unknown，不能作为生成可检验问题的门槛。
blocking=true 仅限缺少就无法定义研究对象或验证方案的已有事实。例如算法更新式尚不清楚。
用户可主动限定固定模型阶数、导频配置等实验条件；这些是拟研究的控制条件，不冒充论文结论。
能在明确限定的条件下提出检验时，应收窄问题而不是要求先证明整个参数空间的可辨识性。
每项条件只判断一个命题，避免把“至少局部收敛”与“没有全局保证”合成一个已验证命题。
blocking 用于核实推导依赖的已知前提，例如算法、实验设置、观测口径或可比性。方法前提已核实，
且可从实际结论推导可证伪问题时，可用 bounded_inference/ready；未进行新颖性核查应另行说明。
围绕 blocking unknown 的具体条件选择下一工具；优先读取相关正文，不要用同类摘要泛搜替代方法条件核实。
工具选择填写 clue_key 和 condition_index，必须对应当前线索中的具体待查条件。
工具 query 用短英文关键词，document_id 只能来自 supplied_sources 或 library_catalog。
仅可使用 tools_allowed 开放的工具；不得重复 executed_actions。轮数用尽就 finish，保留未决条件。
remaining_tool_rounds 已扣除全部历史行动，不要再次减去 executed_actions 的数量；值为 1 表示还可执行一次工具。
获取全文后若本次片段未覆盖方法或结果，可用 read_document 定向检索正文相应章节；这与获取正文不是同一行动。
有人为指定 focus_clue 时优先补查它；无有意义的工具可用时说明原因再 finish。
"""
GENERATE = COMMON + """
输出 Branches。从 selected_clue 推导最多三个科研问题，分别可追问机制、边界或解释分歧。
每个分支必须交代线索→改变/检查的前提→科学问题→预期增加的知识。不能仅换数据集、术语或标题。
每个 node 提供竞争解释、不同的预测与区分性实验。source_ids 必须非空并在本次 observations 中出现。
comparisons 必须对所有分支的每一对各写一次（left<right），比较机制、研究条件和可观察预测。
相同或高度重合的方向诚实标 same/overlapping，并说明合并建议；不要强行生成三个方向。
"""
REVIEW = COMMON + """
输出 Review。依据旧校核流程的实际 comparisons、检索缺口和原文，判断选中候选的下一步。
retain=保留待核查候选，不是确认新颖；uncertain=证据仍不足；reject=已有工作覆盖了该问题，建议停止本探索分支；
revise=已有工作解决了一部分，但仍有科学上有意义、不同的剩余问题，提出 revision。
comparison_ids 只能引用 check_result 中实际出现的比较。没有比较、摘要条件未核实或调用失败时用 uncertain，
不能凭失败或无命中推断有空白。原文仅说明局部结论，不得拼接多篇论文伪装成一个完整先行工作。
reject 还要求原校核 suggested_novelty=contradicted；其余情况不要把部分重合升级为完全覆盖。
修订须改变机制、边界或可检验预测，说明原问题解决部分、剩余未知和改变的科学理由；只换标题无效。
每个分支只允许一次修订。revision_count>=1 时必须在 retain/uncertain/reject 中选择。
新版本不继承旧的校核结论；后续会重新校核。不要自行修改正式候选状态。
"""


def passages(sources):
    result=[]
    for i,source in enumerate(sources):
        number=0
        for window in source["windows"]:
            text=window["text"];start=0
            while start<len(text):
                end=min(len(text),start+600)
                if end<len(text):
                    boundaries=[m.end() for m in re.finditer(r"[.!?。！？]\s+|\n",text[start:end])]
                    if boundaries and boundaries[-1]>=200:end=start+boundaries[-1]
                quote=text[start:end].strip();start=end
                if len(quote)<10:continue
                number+=1
                result.append({"passage_id":f"S{i+1}.P{number}","source_id":source["id"],"quote":quote})
    return result


def merge_sources(previous, additions):
    merged={s["id"]:s for s in previous}
    for source in additions:
        old=merged.pop(source["id"],None)
        if old and old.get("text_hash")==source.get("text_hash"):
            windows={(w["start"],w["end"]):w for w in old["windows"]}
            for window in source["windows"]:
                key=(window["start"],window["end"])
                windows.pop(key,None);windows[key]=window
            selected=sorted(list(windows.values())[-4:],key=lambda w:w["start"])
            source={**source,"windows":selected,"text":"\n[未读取的段落]\n".join(w["text"] for w in selected)}
        merged[source["id"]]=source
    return list(merged.values())[-8:]


def inflate_observations(raw, model, sources):
    data=json.loads(raw);catalog={p["passage_id"]:p for p in passages(sources)}
    if not isinstance(data,dict):raise ValueError("response_not_object")
    restored=[]
    for item in data.get("observations",[]):
        if not isinstance(item,dict) or set(item)!={"passage_id","observation"} or item["passage_id"] not in catalog:
            raise ValueError("unknown_evidence_passage")
        passage=catalog[item["passage_id"]]
        restored.append({"source_id":passage["source_id"],"quote":passage["quote"],"observation":item["observation"]})
    if model is Diagnosis:
        indexes={item["passage_id"]:i for i,item in enumerate(data.get("observations",[]))}
        converted=[]
        for fact in data.get("paper_facts",[]):
            if isinstance(fact,dict) and "passage_ids" in fact:
                ids=fact["passage_ids"]
                if (set(fact)!={"dimension","statement","passage_ids"} or not isinstance(ids,list)
                    or not 1<=len(ids)<=4 or any(not isinstance(p,str) or p not in catalog for p in ids)
                    or len({catalog[p]["source_id"] for p in ids})!=1):
                    raise ValueError("paper_fact_evidence_mismatch")
                for pid in ids:
                    if pid not in indexes:
                        passage=catalog[pid];indexes[pid]=len(restored)
                        restored.append({"source_id":passage["source_id"],"quote":passage["quote"],"observation":"文献事实："+fact["statement"]})
                fact={"dimension":fact["dimension"],"statement":fact["statement"],
                      "source_id":catalog[ids[0]]["source_id"],"observation_indexes":[indexes[p] for p in ids]}
            converted.append(fact)
        data["paper_facts"]=converted
    data["observations"]=restored
    return validate_result(model.model_validate(data),sources)


def grounded_schema(model, sources):
    schema = model.model_json_schema()
    ids = [s["id"] for s in sources]
    for definition in schema.get("$defs", {}).values():
        props = definition.get("properties", {})
        if "source_id" in props:
            props["source_id"]["enum"] = ids
        if "source_ids" in props:
            props["source_ids"]["items"]["enum"] = ids
            if "source_ids" not in definition.get("required", []):
                definition.setdefault("required", []).append("source_ids")
    if "QuestionNode" in schema.get("$defs", {}):
        schema["$defs"]["QuestionNode"]["properties"]["source_ids"]["minItems"] = 1
    observation=schema["$defs"]["Observation"]
    observation["properties"]={"passage_id":{"type":"string","enum":[p["passage_id"] for p in passages(sources)]},
                               "observation":observation["properties"]["observation"]}
    observation["required"]=["passage_id","observation"]
    if model is Diagnosis:
        schema["properties"]["observations"]["maxItems"]=8
        fact=schema["$defs"]["PaperFact"]
        fact["properties"].pop("source_id")
        fact["properties"].pop("observation_indexes")
        fact["properties"]["passage_ids"]={"type":"array","minItems":1,"maxItems":4,
            "items":{"type":"string","enum":[p["passage_id"] for p in passages(sources)]}}
        fact["required"]=["dimension","statement","passage_ids"]
    return schema


def observed_ids(observations, sources):
    by_id = {s["id"]: s for s in sources}
    for o in observations:
        source=by_id.get(o.source_id)
        restored=None
        for window in source["windows"] if source else []:
            text=window["text"]
            if o.quote in text:
                restored=o.quote;break
            # PDFs split sentences over lines. Only whitespace may differ:
            # keep every non-whitespace character and restore the exact span.
            chars=[(m.start(),m.end()," " if m.group().isspace() else m.group()) for m in re.finditer(r"\s+|\S",text)]
            needle=re.sub(r"\s+"," ",o.quote).strip()
            pos="".join(c for _,_,c in chars).find(needle) if needle else -1
            if pos>=0:
                restored=text[chars[pos][0]:chars[pos+len(needle)-1][1]];break
        if restored is None:
            raise ValueError("unverified_quote")
        o.quote=restored
    return {o.source_id for o in observations}


def references(ids, observed, required=True):
    if (required and not ids) or not set(ids) <= observed:
        raise ValueError("unobserved_source")


def validate_result(result, sources):
    observed = observed_ids(result.observations, sources)
    if isinstance(result, Diagnosis):
        for fact in result.paper_facts:
            for index in fact.observation_indexes:
                if index < 0 or index >= len(result.observations) or result.observations[index].source_id != fact.source_id:
                    raise ValueError("paper_fact_evidence_mismatch")
        if len({c.key for c in result.clues}) != len(result.clues):
            raise ValueError("duplicate_clue_key")
        for clue in result.clues:
            references(clue.source_ids, observed)
            if clue.basis == "conflicting_results":
                titles = {s["title"].casefold().strip() for s in sources if s["id"] in clue.source_ids}
                if len(titles) < 2: raise ValueError("conflict_requires_two_works")
            for c in clue.conditions:
                references(c.source_ids, observed, c.status != "unknown")
            if any(c.status == "invalidates" for c in clue.conditions): clue.status = "dismissed"
            elif any(c.blocking and c.status == "unknown" for c in clue.conditions): clue.status = "material_missing"
        if result.next_action.action in base.TOOL_NAMES:
            clue = next((c for c in result.clues if c.key == result.clue_key), None)
            if not clue or result.condition_index is None or result.condition_index >= len(clue.conditions):
                raise ValueError("tool_requires_condition")
            condition = clue.conditions[result.condition_index]
            if condition.status != "unknown": raise ValueError("condition_already_resolved")
            result.next_action.target_gap = condition.question
    if isinstance(result, Branches):
        for idea in result.branches: references(idea.node.source_ids, observed)
        expected = {(i,j) for i in range(len(result.branches)) for j in range(i+1,len(result.branches))}
        if {(p.left,p.right) for p in result.comparisons} != expected or len(result.comparisons) != len(expected):
            raise ValueError("all_branch_pairs_required")
        for pair in result.comparisons:
            a,b = result.branches[pair.left].node, result.branches[pair.right].node
            if digest(a.model_dump()) == digest(b.model_dump()): pair.relation = "same"
    if isinstance(result, Review) and result.revision:
        references(result.revision.node.source_ids, observed)
    return result


def owned(session, project_id, actor_id, request_id):
    require_member(session,project_id,actor_id)
    row = assistant.owned(session, project_id, actor_id, request_id)
    if not row or row.context.get("feature") != FEATURE: raise DomainError("gap_run_not_found",404)
    return row


def child_jobs(session, row):
    return [session.get(DiscoveryJob, c["job_id"]) for c in row.response.get("checks", [])]


def child_usage(session, row):
    costs = calls = 0
    for intent,job in zip(row.response.get("checks", []), child_jobs(session,row)):
        costs += float(job.reserved_usd) if job else intent["request"]["max_usd"]
        calls += len(job.calls) if job else intent["request"]["max_model_calls"]
    return costs,calls


def view(session,row):
    response = json.loads(json.dumps(row.response))
    cost,calls = child_usage(session,row)
    for branch in response.get("branches",[]):
        branch["versions"] = [ex.view(ex.owned(session,row.project_id,row.actor_id,v)) for v in branch["version_ids"]]
    for item,job in zip(response.get("checks",[]),child_jobs(session,row)):
        item["status"] = job.status if job else "queued"
        item["cost"] = float(job.reserved_usd) if job else 0
        item["error"] = job.error if job else None
    result = {"request_id":row.request_id,"request":row.request,"status":row.status,"created_at":row.created_at,
            "error":row.error,"sources":row.context["sources"],"accounted_usd":float(row.reserved_usd)+cost,
            "model_calls":len(row.calls)+sum(len(j.calls) for j in child_jobs(session,row) if j),"max_calls":MAX_CALLS,"data":response}
    result["capabilities"] = capabilities(result)
    return result


def enqueue(session,settings,project_id,actor_id,data):
    require_member(session,project_id,actor_id,write=True)
    payload=data.model_dump(mode="json")
    with request_execution_lock(session.get_bind(),project_id,actor_id,data.request_id,wait_seconds=2) as acquired:
        previous=assistant.owned(session,project_id,actor_id,data.request_id)
        if previous:
            if previous.context.get("feature")!=FEATURE or previous.request_hash!=digest(payload): raise DomainError("gap_request_conflict",409)
            return view(session,previous)
        if not acquired: raise DomainError("assistant_request_in_progress",409)
        if data.parent_version_id:
            owned(session,project_id,actor_id,data.parent_version_id)
        budget.lock_project(session,project_id)
        request_fences.ensure_open(session,project_id,actor_id,"assistant/turns",str(data.request_id))
        project=session.get(Project,project_id)
        if not project.config.get("allow_model_egress"): raise DomainError("model_egress_disabled_for_project",403)
        if (data.allow_public_search or data.allow_full_text) and not project.config.get("allow_external_queries"):
            raise DomainError("external_queries_disabled_for_project",403)
        if not public_status(settings,project_id, session)["configured"]: raise DomainError("model_not_configured",422)
        candidate=session.get(Candidate,str(data.candidate_id)) if data.candidate_id else None
        if data.candidate_id and (not candidate or candidate.project_id!=project_id): raise DomainError("candidate_not_found",404)
        sources=[]
        for did in dict.fromkeys(map(str,data.document_ids)):
            doc=session.get(Document,did)
            if not doc or doc.project_id!=project_id: raise DomainError("document_not_found",404)
            if not base.scientific(doc): raise DomainError("exploration_scientific_source_required",422)
            sources.append(base.snapshot(doc,data.question,limit=12000 if doc.content.get("text_kind")=="full_text" else 3000))
        row=AssistantTurn(project_id=project_id,actor_id=actor_id,request_id=str(data.request_id),request_hash=digest(payload),request=payload,status="queued",
            context={"feature":FEATURE,"sources":sources,"candidate_snapshot":candidate.content if candidate else None,"cancel_requested":False},
            response=base.event({"phase":"diagnose","clues":[],"diagnoses":[],"branches":[],"pairs":[],"checks":[],"actions":[],"receipts":{},"rounds_used":0},"queued","开始诊断已有结论与具体未知。"))
        session.add(row);session.commit();return view(session,row)


def branch_at(row,branch_id,version_id=None):
    branch=next((b for b in row.response["branches"] if b["id"]==str(branch_id)),None)
    if not branch: raise DomainError("gap_branch_not_found",404)
    if version_id and branch["version_ids"][-1]!=str(version_id): raise DomainError("gap_version_changed",409)
    return branch


def save_branch(session,row,branch,index,receipt=None):
    result=ex.promote(session,row.project_id,row.actor_id,branch["version_ids"][-1],ex.PromoteInput(node_index=0,hypothesis_index=index))
    session.refresh(row)
    def change(r):
        items=json.loads(json.dumps(r.response["branches"])); b=next(b for b in items if b["id"]==branch["id"])
        b["candidate_id"]=result["candidate_id"];b["hypothesis_index"]=index
        r.response={**r.response,"branches":items}
        if receipt:r.response={**r.response,"receipts":{**r.response["receipts"],receipt[0]:receipt[1]}}
    base.update(session,row,change)
    return result["candidate_id"]


def queue_check(session,row,branch_id,automatic=False,receipt=None):
    def change(r):
        if r.context.get("cancel_requested"):raise DomainError("gap_run_busy_or_stopped",409)
        items=json.loads(json.dumps(r.response["branches"])); b=next(b for b in items if b["id"]==branch_id)
        prior=[c for c in r.response["checks"] if c["branch_id"]==branch_id]
        if len(prior)>=2: raise DomainError("gap_check_limit",409)
        if any(c["version_id"]==b["version_ids"][-1] for c in prior): raise DomainError("gap_version_already_checked",409)
        child_cost,child_calls=child_usage(session,r)
        remaining=float(r.request["max_usd"])-float(r.reserved_usd)-child_cost
        calls_left=MAX_CALLS-len(r.calls)-child_calls
        if remaining<=0.005 or calls_left<3: raise DomainError("gap_budget_insufficient",409)
        # Leave room to interpret the check and, on the first check, revise it.
        allocation=round(remaining*(0.70 if prior else 0.55),8)
        public=r.request["allow_public_search"]
        candidate=session.get(Candidate,b["candidate_id"])
        request=DiscoveryInput(question=candidate.content["title"],resources=r.request["constraints"] or "资源未明确",mode="discover",
            recheck_candidate_id=candidate.id,sources=["local","openalex","arxiv"] if public else ["local"],
            date_from=date(1900,1,1),counter_date_from=date(1900,1,1),max_results=3,max_requests=6,max_papers=6,max_candidates=1,
            max_model_calls=min(5,calls_left-1),max_usd=allocation,max_rounds=1,max_comparisons=2,
            read_full_text=bool(public and r.request["allow_full_text"]),inspect_repositories=False,
            scope_notes="核查此具体科学问题与所选解释是否已有工作覆盖；记录条件差异与正文阅读缺口。")
        intent={"job_id":uid(),"branch_id":branch_id,"version_id":b["version_ids"][-1],"candidate_id":candidate.id,
                "candidate_hash":digest(candidate.content),"candidate_version":candidate.version,"request":request.model_dump(mode="json"),"reviewed":False}
        b["state"]="checking";r.status="waiting_check"
        r.response=base.event({**r.response,"phase":"check","branches":items,"checks":[*r.response["checks"],intent],"active_branch":branch_id},"check_queued","已交给原有候选校核流程。" if not automatic else "修订候选已交回原流程复查。",job_id=intent["job_id"],branch_id=branch_id)
        if receipt:r.response={**r.response,"receipts":{**r.response["receipts"],receipt[0]:receipt[1]}}
    base.update(session,row,change)


def act(session,settings,project_id,actor_id,request_id,data):
    require_member(session,project_id,actor_id,write=True)
    with request_execution_lock(session.get_bind(),project_id,actor_id,request_id,wait_seconds=2) as acquired:
        if not acquired: raise DomainError("assistant_request_in_progress",409)
        row=owned(session,project_id,actor_id,request_id); payload=data.model_dump(mode="json"); key=str(data.request_id)
        prior=row.response["receipts"].get(key)
        if prior:
            if prior!=digest(payload): raise DomainError("gap_request_conflict",409)
            return view(session,row)
        if row.status not in IDLE or row.context.get("cancel_requested"): raise DomainError("gap_run_busy_or_stopped",409)
        if len(row.response["receipts"])>=60: raise DomainError("gap_action_limit",409)
        if data.action == "retry":
            if row.status!="invalid":raise DomainError("gap_retry_not_available",409)
            def change(r):
                r.status="queued"
                r.response=base.event({**r.response,"receipts":{**r.response["receipts"],key:digest(payload)}},
                    "retry_requested","用户确认重新分析一次；沿用原材料、阶段、费用与调用次数，不重置预算。")
            base.update(session,row,change)
        elif data.action == "supplement":
            if len(data.note.strip())<5:raise DomainError("gap_note_too_short",422)
            def change(r):
                if r.context.get("cancel_requested"):raise DomainError("gap_run_busy_or_stopped",409)
                r.context={**r.context,"notes":[*r.context.get("notes",[]),data.note.strip()]}
                r.status="queued"
                r.response=base.event({**r.response,"phase":"diagnose","receipts":{**r.response["receipts"],key:digest(payload)}},"supplement","已加入你的补充，沿用本次预算继续诊断。")
            base.update(session,row,change)
        elif data.action in {"refine","generate"}:
            if data.diagnosis_number!=len(row.response["diagnoses"]): raise DomainError("gap_version_changed",409)
            clue=next((c for c in row.response["clues"] if c["key"]==data.clue_key),None)
            if not clue or clue["status"]=="dismissed": raise DomainError("gap_clue_unavailable",409)
            if data.action=="generate" and clue["status"]!="ready": raise DomainError("gap_materials_still_missing",409)
            if data.action=="generate" and any(b["clue_key"]==clue["key"] for b in row.response["branches"]): raise DomainError("gap_clue_already_generated",409)
            if data.action=="refine" and row.response["rounds_used"]>=row.request["max_rounds"]: raise DomainError("gap_tool_limit",409)
            def change(r):
                if r.context.get("cancel_requested"):raise DomainError("gap_run_busy_or_stopped",409)
                r.status="queued";r.response=base.event({**r.response,"phase":"generate" if data.action=="generate" else "refine","focus_clue":clue["key"],"selected_clue":clue},"queued","准备沿选中线索推导科研候选。" if data.action=="generate" else "先读取选中线索的原文条件，再进行诊断。")
                r.response={**r.response,"receipts":{**r.response["receipts"],key:digest(payload)}}
            base.update(session,row,change)
        else:
            branch=branch_at(row,data.branch_id,data.version_id)
            if branch["state"] in {"discarded","merged","rejected"}: raise DomainError("gap_branch_unavailable",409)
            if data.action in {"save","check"}:
                checked=any(c["branch_id"]==branch["id"] and c["version_id"]==branch["version_ids"][-1] for c in row.response["checks"])
                if checked and data.hypothesis_index!=branch.get("hypothesis_index",0):raise DomainError("gap_checked_hypothesis_changed",409)
                if data.action=="check" and any(c["branch_id"]==branch["id"] and c["version_id"]==branch["version_ids"][-1] for c in row.response["checks"]): raise DomainError("gap_version_already_checked",409)
                save_branch(session,row,branch,data.hypothesis_index,receipt=(key,digest(payload)) if data.action=="save" else None)
                if data.action=="check": queue_check(session,row,branch["id"],receipt=(key,digest(payload)))
            else:
                target=branch_at(row,data.target_branch_id) if data.action=="merge" else None
                if target and (target["id"]==branch["id"] or target["state"] in {"discarded","merged","rejected"} or target["clue_key"]!=branch["clue_key"]): raise DomainError("gap_merge_target_invalid",409)
                def change(r):
                    items=json.loads(json.dumps(r.response["branches"])); b=next(b for b in items if b["id"]==branch["id"])
                    b["state"]="merged" if target else "discarded"; b["merged_into"]=target["id"] if target else None;b["user_reason"]=data.note
                    r.response=base.event({**r.response,"branches":items},"branch_decision","已记录合并建议，保留原分支及候选记录。" if target else "已停止此探索分支，保留历史和正式候选状态。",branch_id=b["id"],reason=data.note)
                    r.response={**r.response,"receipts":{**r.response["receipts"],key:digest(payload)}}
                base.update(session,row,change)
        return view(session,row)


def cancel(session,project_id,actor_id,request_id):
    require_member(session,project_id,actor_id,write=True);row=owned(session,project_id,actor_id,request_id)
    def change(r):
        r.context={**r.context,"cancel_requested":True}
        for job in child_jobs(session,r):
            if job and job.status in {"queued","running"}:
                job.cancel_requested=True
                if job.status=="queued":job.status="cancelled"
        if r.status!="running":r.status="cancelled"
        r.response=base.event(r.response,"stop_requested","已停止后续发现；在途请求完成后会保留结果和费用。")
    base.update(session,row,change);return view(session,row)


def reconcile_interrupted(factory):
    with factory() as session:
        rows=session.scalars(select(AssistantTurn).where(AssistantTurn.context["feature"].as_string()==FEATURE,AssistantTurn.status=="running")).all()
        for row in rows:
            row.status="interrupted";row.error="worker_interrupted"
            row.response=base.event(row.response,"interrupted","后台中断，已保留结果；未自动重放模型调用。")
        session.commit();return len(rows)


class GapRunner(base.AgentRunner):
    def tool(self,session,row,data,plan,available):
        if plan.action!="read_document":
            return super().tool(session,row,data,plan,available)
        require_member(session,row.project_id,row.actor_id,write=True)
        doc=next((d for d in available if d.id==plan.document_id),None)
        if not doc:
            return {"status":"unavailable","message":"指定材料不在当前课题中。","documents":[]},[]
        seen=set()
        snapshots=[*row.context["sources"],*[s for d in row.response["diagnoses"] for s in d["sources"]]]
        for source in snapshots:
            if source["id"]==doc.id and source.get("text_hash")==doc.text_hash:
                seen.update((w["start"],w["end"]) for w in source["windows"])
        terms=set(base.tokens(plan.query or plan.target_gap))
        windows=[{"start":i,"end":min(i+3000,len(doc.text)),"text":doc.text[i:i+3000]} for i in range(0,len(doc.text),3000)]
        unread=[w for w in windows if not any(a<=w["start"] and b>=w["end"] for a,b in seen)]
        if not unread:
            return {"status":"no_new_text","message":"这份材料的可读窗口已全部提供，未重复返回旧片段；仍需核对的问题保持未决。","documents":[]},[]
        # Named targets such as Algorithm 1 outrank generic term matches in
        # references. PDF ligatures must not hide "initialization"/"coefficient".
        query=unicodedata.normalize("NFKC",plan.query or plan.target_gap).casefold()
        anchors=re.findall(r"\b(?:algorithm|table|fig(?:ure)?|section)\s+[0-9ivx]+\b",query)
        ref=re.search(r"(?im)^\s*(?:references|bibliography|参考文献)\s*$",doc.text)
        def relevance(window):
            text=unicodedata.normalize("NFKC",window["text"]).casefold()
            score=len(terms&set(base.tokens(text)))+8*sum(a in text for a in anchors)
            return (-(score*.15 if ref and window["start"]>=ref.start() else score),window["start"])
        ranked=sorted(unread,key=relevance)
        selected=sorted(ranked[:2],key=lambda w:w["start"])
        source={**base.snapshot(doc,plan.query),"windows":selected,"text":"\n[未读取的段落]\n".join(w["text"] for w in selected)}
        return {"status":"succeeded","message":f"读取相关段落完成，新增 {len(selected)} 个此前未读的窗口。","query":plan.query,
                "documents":[{"id":doc.id,"title":source["title"],"text_kind":source["text_kind"],"windows":[[w["start"],w["end"]] for w in selected]}]},[source]

    def run_once(self):
        with self.factory() as session:
            rows=session.scalars(select(AssistantTurn).where(AssistantTurn.context["feature"].as_string()==FEATURE,AssistantTurn.status.in_(["queued","waiting_check"])).order_by(AssistantTurn.created_at)).all()
            for row in rows:
                if row.status=="waiting_check":
                    intent=next((c for c in row.response["checks"] if not c["reviewed"]),None)
                    job=session.get(DiscoveryJob,intent["job_id"]) if intent else None
                    if job and job.status in {"queued","running"}: continue
                with request_execution_lock(session.get_bind(),row.project_id,row.actor_id,row.request_id) as acquired:
                    if not acquired:continue
                    session.refresh(row)
                    if row.status not in {"queued","waiting_check"}:continue
                    try:
                        require_member(session,row.project_id,row.actor_id,write=True)
                        if self.stopped(session,row):return row.request_id
                        if row.status=="waiting_check":
                            intent=next(c for c in row.response["checks"] if not c["reviewed"])
                            job=session.get(DiscoveryJob,intent["job_id"])
                            if job is None:
                                enqueue_discovery(session,self.settings,row.project_id,row.actor_id,DiscoveryInput.model_validate(intent["request"]),resource_id=intent["job_id"])
                                session.refresh(row)
                                if row.context.get("cancel_requested"):
                                    cancel(session,row.project_id,row.actor_id,row.request_id)
                                return row.request_id
                            base.update(session,row,lambda r:(setattr(r,"status","running"),setattr(r,"response",{**r.response,"phase":"review","active_check":intent["job_id"]})))
                        else:base.update(session,row,lambda r:setattr(r,"status","running"))
                        run_graph(self,session,row)
                    except Exception as error:
                        session.rollback();session.refresh(row)
                        row.error=error.code if isinstance(error,DomainError) else "gap_workflow_failed";session.commit()
                        self.finish(session,row,"failed",row.error,"本阶段未完成，已有线索、分支和费用记录已保留。")
                    return row.request_id
        return None

    def model(self,session,row,model,instruction,extra):
        if self.stopped(session,row):return None
        require_member(session,row.project_id,row.actor_id,write=True)
        project=session.get(Project,row.project_id,populate_existing=True)
        if not project.config.get("allow_model_egress"):raise DomainError("model_egress_disabled_for_project",403)
        # Keep already read passages when a later targeted read visits another
        # part of the same immutable document, including after manual recovery.
        sources=[]
        for diagnosis in row.response["diagnoses"]:
            sources=merge_sources(sources,diagnosis["sources"])
        sources=merge_sources(sources,row.context["sources"])
        if sources!=row.context["sources"]:
            base.update(session,row,lambda r:setattr(r,"context",{**r.context,"sources":sources}))
        cost,calls=child_usage(session,row)
        remaining=float(row.request["max_usd"])-cost
        if remaining<=float(row.reserved_usd) or MAX_CALLS-calls<=len(row.calls):
            self.finish(session,row,"limited","gap_budget_insufficient","本次总预算或调用额度已用尽，保留已有结果。");return None
        data=base.AgentInput.model_validate({**row.request,"max_usd":remaining})
        library=self.library(session,row)
        sources=row.context["sources"];catalog=passages(sources)
        supplied=[{**{k:v for k,v in s.items() if k not in {"text","windows"}},"passages":[p for p in catalog if p["source_id"]==s["id"]]} for s in sources]
        content={"question":data.question,"constraints":data.constraints,"user_context":data.context,"user_notes":row.context.get("notes",[]),
                 "supplied_sources":supplied,"candidate":row.context.get("candidate_snapshot"),
                 "library_catalog":[{"id":d.id,"title":d.content.get("title"),"text_kind":d.content.get("text_kind")} for d in base.rank_documents(library,data.question)[:15]],
                 "tools_allowed":{"search_local":True,"read_document":True,"search_public":data.allow_public_search and bool(project.config.get("allow_external_queries")),"fetch_full_text":data.allow_full_text and bool(project.config.get("allow_external_queries"))},
                 "remaining_tool_rounds":data.max_rounds-row.response["rounds_used"],"executed_actions":row.response["actions"],**extra}
        def validator(raw):return inflate_observations(raw,model,sources)
        return self.call(session,row,for_project(self.settings,row.project_id, session),content,data,schema=grounded_schema(model,sources),instruction=instruction,validator=validator,max_calls=MAX_CALLS-calls,stage="knowledge_gap_"+row.response["phase"],max_tokens=8000 if model is Branches else 6000)

    def refine(self,session,row):
        """An explicit read request executes a real local read before inference."""
        data=base.AgentInput.model_validate(row.request)
        if row.response["rounds_used"]>=data.max_rounds:
            self.finish(session,row,"waiting_selection","tool_limit","本轮补查次数已用完。");return
        clue=row.response["selected_clue"]
        conditions=clue["conditions"]
        index=next((i for i,c in enumerate(conditions) if c["status"]=="unknown" and c["blocking"]),
                   next((i for i,c in enumerate(conditions) if c["status"]=="unknown"),0))
        condition=conditions[index]
        allowed=set(condition["source_ids"] or clue["source_ids"])
        library=self.library(session,row)
        docs=[d for d in library if d.id in allowed]
        if not docs:
            self.finish(session,row,"waiting_selection","material_unavailable","关联原文当前不可读取，请补充材料。");return
        doc=max(docs,key=lambda d:len(d.text))
        plan=base.ToolPlan(action="read_document",document_id=doc.id,query=condition["question"],
                          target_gap=condition["question"],reason="用户要求补查，先读取此条件关联的原文。")
        def start(r):
            r.response=base.event({**r.response,"rounds_used":r.response["rounds_used"]+1,"current_action":plan.model_dump(mode="json"),
                "actions":[*r.response["actions"],{"signature":plan.signature,"plan":plan.model_dump(mode="json"),
                    "clue_key":clue["key"],"condition_index":index,"status":"started"}]},"tool_started",
                "定向补读所选线索的原文",reason=plan.target_gap,query=plan.query)
        base.update(session,row,start)
        if self.stopped(session,row):return
        receipt,additions=self.tool(session,row,data,plan,library)
        def finish(r):
            r.context={**r.context,"sources":merge_sources(r.context["sources"],additions)}
            actions=json.loads(json.dumps(r.response["actions"]));actions[-1].update(status="finished",result=receipt)
            r.response=base.event({**r.response,"phase":"diagnose","actions":actions,"last_tool_result":receipt,"current_action":None},
                "tool_finished",receipt["message"],documents=receipt.get("documents",[]))
        base.update(session,row,finish)
        # LangGraph routes the completed read back to the diagnosis node.

    def diagnose(self,session,row):
        data=base.AgentInput.model_validate(row.request)
        result=self.model(session,row,Diagnosis,DIAGNOSE,{"previous_diagnosis":row.response["clues"],"focus_clue":row.response.get("focus_clue"),"last_tool_result":row.response.get("last_tool_result")})
        if result is None:return
        snapshot={"number":len(row.response["diagnoses"])+1,"at":now(),"result":result.model_dump(mode="json"),"sources":row.context["sources"]}
        def record(r):
            r.response=base.event({**r.response,"clues":[c.model_dump(mode="json") for c in result.clues],"diagnoses":[*r.response["diagnoses"],snapshot]},"diagnosis",result.summary)
        base.update(session,row,record)
        if self.stopped(session,row):return
        plan=result.next_action
        if plan.action not in base.TOOL_NAMES:
            message=plan.user_question if plan.action=="ask_user" else plan.reason
            self.finish(session,row,"waiting_selection","clues_ready",message);return
        if row.response["rounds_used"]>=data.max_rounds:
            self.finish(session,row,"waiting_selection","tool_limit","补查额度已用完；仍缺材料的线索保持待补查。");return
        signature=plan.signature
        if any(base.ToolPlan.model_validate(a["plan"]).signature==signature for a in row.response["actions"]):
            self.finish(session,row,"waiting_selection","duplicate_tool","同一条件没有新的补查行动，保留未决状态。");return
        def start(r):
            r.response=base.event({**r.response,"phase":"tool","rounds_used":r.response["rounds_used"]+1,"current_action":plan.model_dump(mode="json"),
                "actions":[*r.response["actions"],{"signature":signature,"plan":plan.model_dump(mode="json"),"clue_key":result.clue_key,"condition_index":result.condition_index,"status":"started"}]},"tool_started",base.TOOL_NAMES[plan.action],reason=plan.target_gap,query=plan.query)
        base.update(session,row,start)
        if self.stopped(session,row):return

    def execute_tool(self,session,row):
        if self.stopped(session,row):return
        data=base.AgentInput.model_validate(row.request)
        plan=base.ToolPlan.model_validate(row.response["current_action"])
        receipt,additions=self.tool(session,row,data,plan,self.library(session,row))
        def finish(r):
            r.context={**r.context,"sources":merge_sources(r.context["sources"],additions)}
            actions=json.loads(json.dumps(r.response["actions"]));actions[-1].update(status="finished",result=receipt)
            r.response=base.event({**r.response,"phase":"diagnose","actions":actions,"last_tool_result":receipt,"current_action":None},"tool_finished",receipt["message"],documents=receipt.get("documents",[]))
        base.update(session,row,finish)


    def version(self,session,row,idea,observations,branch_id,previous=None):
        vid=uid();payload={"candidate_id":row.request.get("candidate_id"),"question":idea.node.question,"constraints":row.request["constraints"],"context":row.request["context"],"mode":"start"}
        version=AssistantTurn(project_id=row.project_id,actor_id=row.actor_id,request_id=vid,request_hash=digest(payload),request=payload,status="answered",calls=[],reserved_usd=0,
            context={"feature":ex.FEATURE,"gap_run_id":row.request_id,"gap_branch_id":branch_id,"gap_clue":row.response.get("selected_clue"),"idea":idea.model_dump(mode="json"),
                     "root_request_id":row.request_id,"parent_request_id":previous,"parent_index":0 if previous else None,"depth":1 if previous else 0,
                     "candidate_snapshot":row.context.get("candidate_snapshot"),"sources":row.context["sources"]},
            response={"exploration":{"summary":idea.derivation,"observations":[o.model_dump() for o in observations],"nodes":[idea.node.model_dump(mode="json")]},"saved_candidates":{}})
        session.add(version);return vid

    def generate(self,session,row):
        result=self.model(session,row,Branches,GENERATE,{"selected_clue":row.response["selected_clue"]})
        if result is None:return
        def store(r):
            new=[]
            for idea in result.branches:
                bid=uid();vid=self.version(session,r,idea,result.observations,bid)
                new.append({"id":bid,"clue_key":r.response["selected_clue"]["key"],"clue_snapshot":r.response["selected_clue"],"idea":idea.model_dump(mode="json"),"version_ids":[vid],"revision_count":0,"state":"proposed","candidate_id":None,"reviews":[]})
            pairs=[{**p.model_dump(),"left_id":new[p.left]["id"],"right_id":new[p.right]["id"]} for p in result.comparisons]
            r.status="waiting_selection";r.response=base.event({**r.response,"phase":"branches","branches":[*r.response["branches"],*new],"pairs":[*r.response["pairs"],*pairs]},"branches",result.summary)
        base.update(session,row,store)
        self.stopped(session,row)

    def review(self,session,row):
        intent=next(c for c in row.response["checks"] if c["job_id"]==row.response["active_check"])
        job=session.get(DiscoveryJob,intent["job_id"]);branch=branch_at(row,intent["branch_id"])
        candidate=session.get(Candidate,intent["candidate_id"])
        changed = candidate.version != intent["candidate_version"]
        if candidate.lifecycle!="active" or digest(candidate.content)!=intent["candidate_hash"]:
            raise DomainError("gap_candidate_changed",409)
        item=next((o for o in job.result.get("opportunities",[]) if o["candidate_id"]==candidate.id),{})
        comparisons=[];new_sources=[]
        for cid in item.get("comparison_ids",[]):
            c=session.get(Comparison,cid)
            if not c or c.project_id!=row.project_id or c.candidate_id!=candidate.id:raise DomainError("gap_comparison_invalid",409)
            comparisons.append({"id":c.id,"document_id":c.document_id,"content":c.content})
            doc=session.get(Document,c.document_id)
            comparisons[-1]["title"]=doc.content.get("title","校核文献") if doc else "校核文献"
            if doc and base.scientific(doc):new_sources.append(base.snapshot(doc,candidate.content["title"]))
        def add(r):
            sources={s["id"]:s for s in r.context["sources"]}
            for source in new_sources:sources[source["id"]]=source
            r.context={**r.context,"sources":list(sources.values())[-8:]}
        base.update(session,row,add)
        check={"job_id":job.id,"status":job.status,"error":job.error,"comparisons":comparisons,"suggested_novelty":item.get("suggested_novelty"),"coverage":item.get("counter_obligations"),"limitations":job.result.get("limitations",[])}
        if changed:
            changes = []
            for event in session.scalars(select(LedgerEvent).where(
                    LedgerEvent.candidate_id == candidate.id).order_by(LedgerEvent.created_at)):
                if event.kind == "new_evidence_review_needed":
                    version = event.payload["after_version"]
                elif event.kind in {"human_comparison_recorded", "verification_background_reviewed"}:
                    version = event.payload["after"]["version"]
                else:
                    continue
                if version > intent["candidate_version"]:
                    changes.append({"event_id": event.id, "kind": event.kind, "version": version})
            check.update(snapshot_version=intent["candidate_version"], current_version=candidate.version,
                         version_events=changes)
            result=Review(assessment="uncertain",reason="候选版本已变化，保留原反查回执，等待核对当前版本。",
                          resolved_part="已有逐篇比较可回看，未在新版确认。",
                          remaining_unknown="需核对新增证据和独立复核的适用范围。",
                          comparison_ids=[c["id"] for c in comparisons],observations=[])
        elif not comparisons:
            result=Review(assessment="uncertain",reason="原校核流程尚未形成有效的逐篇比较，不能据此判断空白成立或淘汰候选。",resolved_part="尚无可据以确认已解决部分的比较。",remaining_unknown="需补足来源、阅读或调用条件后继续核对。",comparison_ids=[],observations=[])
        else:
            result=self.model(session,row,Review,REVIEW,{"selected_clue":branch["clue_snapshot"],"candidate":candidate.content,"branch":branch["idea"],"revision_count":branch["revision_count"],"check_result":check})
            if result is None:return
            allowed={c["id"] for c in comparisons}
            if not set(result.comparison_ids)<=allowed or not result.comparison_ids:raise DomainError("gap_review_comparison_required",409)
            if result.assessment=="reject" and not any(
                    c["claim_id"]=="P2" and c["direct"] and c["comparison_id"] in result.comparison_ids
                    for c in item.get("claim_comparisons",[])):
                result.assessment="uncertain"
                result.reason="原校核尚未确认已有工作完全覆盖该问题，保留为证据不足；不能据此淘汰候选。"
            if result.assessment=="revise":
                if branch["revision_count"]>=1:raise DomainError("gap_revision_limit",409)
                old=branch["idea"]["node"];new=result.revision.node.model_dump(mode="json")
                keys=("assumption","population","setting","hypotheses")
                if digest({k:old[k] for k in keys})==digest({k:new[k] for k in keys}):raise DomainError("gap_revision_no_substantive_change",409)
        def store(r):
            items=json.loads(json.dumps(r.response["branches"]));b=next(b for b in items if b["id"]==branch["id"])
            b["reviews"].append({**result.model_dump(mode="json"),"job_id":job.id,"version_id":intent["version_id"],"at":now(),"check_result":check})
            b["state"]={"retain":"retained","uncertain":"uncertain","reject":"rejected","revise":"revised"}[result.assessment]
            if result.revision:
                r.response={**r.response,"selected_clue":b["clue_snapshot"]}
                vid=self.version(session,r,result.revision,result.observations,b["id"],b["version_ids"][-1])
                b["version_ids"].append(vid);b["idea"]=result.revision.model_dump(mode="json");b["revision_count"]+=1;b["candidate_id"]=None
            checks=json.loads(json.dumps(r.response["checks"]));next(c for c in checks if c["job_id"]==job.id)["reviewed"]=True
            r.status="waiting_selection";r.response=base.event({**r.response,"phase":"branches","branches":items,"checks":checks},"review",result.reason,branch_id=b["id"],outcome=result.assessment)
        base.update(session,row,store)
        if self.stopped(session,row):return
        if result.revision:
            branch=branch_at(row,branch["id"])
            save_branch(session,row,branch,0)
            try:queue_check(session,row,branch["id"],automatic=True)
            except DomainError as error:
                if error.code!="gap_budget_insufficient":raise
                self.finish(session,row,"limited",error.code,"已保存修订候选，但剩余预算不足以复查；未继承旧结论。")


def routes(settings,db_session,actor):
    router=APIRouter(prefix="/api/projects/{project_id}/gap-explorations")
    @router.get("")
    def listing(project_id:str,user=Depends(actor),session=Depends(db_session)):
        require_member(session,project_id,user.id)
        rows=session.scalars(select(AssistantTurn).where(AssistantTurn.project_id==project_id,AssistantTurn.actor_id==user.id,AssistantTurn.context["feature"].as_string()==FEATURE).order_by(AssistantTurn.created_at.desc()).limit(30)).all()
        return [view(session,r) for r in rows]
    @router.post("")
    def create(project_id:str,data:GapInput,user=Depends(actor),session=Depends(db_session)):
        return enqueue(session,settings,project_id,user.id,data)
    @router.get("/{request_id}")
    def get(project_id:str,request_id:UUID,user=Depends(actor),session=Depends(db_session)):
        return view(session,owned(session,project_id,user.id,request_id))
    @router.post("/{request_id}/actions")
    def action(project_id:str,request_id:UUID,data:Action,user=Depends(actor),session=Depends(db_session)):
        return act(session,settings,project_id,user.id,request_id,data)
    @router.get("/{request_id}/actions/{action_id}")
    def receipt(project_id:str,request_id:UUID,action_id:UUID,user=Depends(actor),session=Depends(db_session)):
        row=owned(session,project_id,user.id,request_id)
        return {"accepted":str(action_id) in row.response["receipts"],"run":view(session,row)}
    @router.post("/{request_id}/stop")
    def stop(project_id:str,request_id:UUID,user=Depends(actor),session=Depends(db_session)):
        return cancel(session,project_id,user.id,request_id)
    return router
