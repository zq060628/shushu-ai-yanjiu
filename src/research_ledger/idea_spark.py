"""Idea-Spark pattern catalog and selection checks. See RESEARCH_PLANNING_LICENSES.txt.

Parent IDs and operational signatures come from ideation-patterns/overview.md.
Cluster membership comes from ideation-sub-patterns/overview.md, checked against
each C00–C30 card. Chinese labels summarize the cards' applicability.
"""

from typing import Literal

from pydantic import Field, model_validator

from .schemas import StrictModel


PATTERNS = {
    "assumption_audit_and_pivot": {
        "name": "检验并调整关键假设",
        "signature": "identify the implicit assumption a result or defense rests on → relax it (weaker condition) or violate it (counterexample/exploit) → re-derive the guarantee or demonstrate the new behavior",
        "tactics": {
            "C01": "检验可靠性或来源判别依赖的假设",
            "C05": "放宽潜在结构的可识别性条件",
            "C11": "在固定预算下重审样本或查询选择准则",
            "C19": "重新核对概率保证成立的前提",
            "C28": "检验分布式优化的协作条件",
            "C29": "核对迭代更新的收敛或遗憾界前提",
        },
    },
    "architectural_operator_substitution": {
        "name": "替换算子或表示",
        "signature": "identify an expensive operator or representation → substitute a cheaper surrogate → prove it preserves the essential property (expressivity, sensitivity, curvature)",
        "tactics": {
            "C09": "替换高维逐项计算以降低评估成本",
            "C12": "重排网络连接或参数位置",
            "C14": "用低成本算子替代稠密两两交互",
            "C30": "用近似结构降低二阶计算代价",
        },
    },
    "generative_process_redesign": {
        "name": "重设生成过程",
        "signature": "identify a conventionally-fixed component of an iterative/staged procedure → treat it as a free design variable → redesign it to gain quality or efficiency",
        "tactics": {
            "C15": "改变生成路径的几何性质",
            "C23": "调整采样或迭代细化过程",
            "C24": "改变生成条件的注入方式或表示空间",
        },
    },
    "controlled_diagnostic_design": {
        "name": "隔离混杂因素",
        "signature": "identify a confound inflating a measurement → construct controlled instances that isolate it → measure the true property versus the artifact",
        "tactics": {
            "C02": "构造配对对照，分离测量捷径与真实能力",
        },
    },
    "unify_into_shared_representation": {
        "name": "统一异构表示",
        "signature": "identify heterogeneous inputs/tasks → map them into one shared representation/vocabulary/objective → process them with a single uniform model",
        "tactics": {
            "C18": "为新模态构造可复用的表示单元",
        },
    },
    "reframe_as_solvable_object": {
        "name": "转化为已有可解问题",
        "signature": "identify an intractable problem → recast it as a well-studied object (subset selection, game, constraint, supervised relabeling) → solve with that object's existing machinery",
        "tactics": {
            "C00": "用可解的优化问题分析模型归因或置信度",
            "C21": "把缺少反馈的序列决策改写成有监督问题",
            "C27": "改写成多个决策者的博弈",
        },
    },
    "self_supervised_signal_engineering": {
        "name": "构造监督信号",
        "signature": "identify missing ground-truth supervision → derive a signal from the model's own outputs/uncertainty/generated samples → train or adapt on that manufactured signal",
        "tactics": {
            "C07": "用模型输出或不确定性适应无标签漂移",
            "C08": "利用生成样本补足数据覆盖或标签缺口",
            "C26": "把偏好或相对质量转成训练信号",
        },
    },
    "structural_prior_encoding": {
        "name": "将结构先验写入模型",
        "signature": "identify a known invariant/structure of the problem → encode it directly into the operator or representation → guarantee it is satisfied by construction",
        "tactics": {
            "C13": "编码关系拓扑和连接约束",
            "C16": "用群对称性保证不变性或等变性",
            "C20": "将已知的退化或生成过程写进模型",
        },
    },
    "algebraic_equivalence_unification": {
        "name": "证明不同方法的等价关系",
        "signature": "identify distinct procedures/objectives → prove an algebraic equivalence between them → collapse the stages or unify them into one principled form",
        "tactics": {
            "C06": "统一不同概率目标的数学表达",
        },
    },
    "heterogeneous_decomposition": {
        "name": "按差异分组处理",
        "signature": "identify a resource with heterogeneous components → partition it by a discriminating property → apply a tailored operation to each partition",
        "tactics": {
            "C04": "按组件实际贡献分配资源",
        },
    },
    "decompose_and_delegate": {
        "name": "拆分任务并分派求解",
        "signature": "identify a monolithic task → decompose it into sub-problems → route each to the best-suited (learned or symbolic/external) solver via structured intermediate artifacts",
        "tactics": {
            "C25": "将可判定子任务交给可核验的求解器",
        },
    },
    "relax_discrete_search_to_continuous": {
        "name": "连续松弛离散搜索",
        "signature": "identify a discrete structural search → relax it to a differentiable or amortized form → jointly optimize structure with the task objective",
        "tactics": {
            "C22": "将手工离散设计转成可优化变量",
        },
    },
    "adapt_via_conditioning": {
        "name": "以条件输入适配新任务",
        "signature": "identify a new task → express it as conditioning (examples, retrieval, goals, unified format) → solve it at inference without parameter updates",
        "tactics": {
            "C03": "把任务和样例转成统一条件输入",
        },
    },
    "characterize_limit_then_surpass": {
        "name": "刻画并突破能力边界",
        "signature": "identify a method class's exact distinguishability/expressivity limit → formalize it as a separation criterion → construct an augmented operator that provably exceeds it",
        "tactics": {
            "C10": "刻画局部迭代的可区分性再引入增强算子",
        },
    },
    "targeted_self_supervised_objective": {
        "name": "围绕目标性质设计自监督任务",
        "signature": "identify a target structural property → design a label-free objective that only that property minimizes → train the representation to encode it",
        "tactics": {
            "C17": "用几何或相对关系设计预训练目标",
        },
    },
}
SUBPATTERNS = {cid: parent for parent, card in PATTERNS.items() for cid in card["tactics"]}


class Adjacent(StrictModel):
    passage_id: str
    resolved: str = Field(min_length=5, max_length=260)
    residue: str = Field(min_length=5, max_length=260)


class Bottleneck(StrictModel):
    statement: str = Field(min_length=10, max_length=380)
    contribution_type: Literal["method", "theory", "empirical_reveal"]
    if_removed: str = Field(min_length=8, max_length=280)
    closest_adjacent: list[Adjacent] = Field(min_length=1, max_length=3)


class Dependency(StrictModel):
    object: str = Field(min_length=2, max_length=160)
    producer: str = Field(min_length=2, max_length=160)
    consumer: str = Field(min_length=2, max_length=160)
    removal_effect: str = Field(min_length=5, max_length=220)
    usage: Literal["training", "inference", "proof", "empirical_contribution", "evaluation_only"]


class Innovation(StrictModel):
    main_pattern: str | None
    sub_pattern: str | None
    fit: str = Field(min_length=8, max_length=300)
    move: str = Field(min_length=8, max_length=350)
    simple_baseline: str = Field(min_length=5, max_length=260)
    added_value: str = Field(min_length=8, max_length=300)
    companion_pattern: str | None
    companion_dependency: Dependency | None

    @model_validator(mode="after")
    def check_selection(self):
        # Idea-Spark subpattern_citation_consistency, with display names derived locally.
        main, sub = self.main_pattern, self.sub_pattern
        if main is not None and main not in PATTERNS:
            raise ValueError("unknown_idea_pattern")
        if sub is not None and (sub not in SUBPATTERNS or SUBPATTERNS[sub] != main):
            raise ValueError("subpattern_parent_mismatch")
        if self.simple_baseline == self.move or self.added_value == self.move:
            raise ValueError("missing_contribution_delta")
        if (self.companion_pattern is None) != (self.companion_dependency is None):
            raise ValueError("component_dependency")
        if self.companion_pattern is not None and (
            not main or self.companion_pattern not in PATTERNS or self.companion_pattern == main
        ):
            raise ValueError("invalid_companion_pattern")
        return self

    def check_contribution(self, contribution):
        # quality_contract.selection_findings: evaluation alone cannot be a method component.
        if contribution == "method" and (
            "controlled_diagnostic_design" in (self.main_pattern, self.companion_pattern)
            or self.companion_dependency and self.companion_dependency.usage == "evaluation_only"
        ):
            raise ValueError("measurement_component")

    def labels(self):
        main = PATTERNS.get(self.main_pattern, {})
        return {
            "main": main.get("name", "未匹配现有模式"),
            "sub": main.get("tactics", {}).get(self.sub_pattern),
            "companion": PATTERNS[self.companion_pattern]["name"] if self.companion_pattern else None,
        }


def pattern_enums(schema):
    patterns = schema["properties"]
    for key in ("main_pattern", "companion_pattern"):
        patterns[key]["enum"] = [*PATTERNS, None]
    patterns["sub_pattern"]["enum"] = [*SUBPATTERNS, None]
    return schema


def assess(raw, bottleneck):
    match = Innovation.model_validate_json(raw)
    if bottleneck:
        match.check_contribution(bottleneck["contribution_type"])
    return match


def adjacent_passages(fields):
    return {pid: f["document_id"] for f in fields if f["field"] in {"method", "finding", "limitation"}
            for pid in f["passage_ids"]}


def bind_bottleneck(analysis, clue, fields, groups, docs):
    # Resolve the paper from the validated matrix, never from a model-authored title.
    by_passage = adjacent_passages(fields)
    rows, works = [], set()
    for entry in analysis.closest_adjacent:
        did = by_passage.get(entry.passage_id)
        if did not in clue.source_ids:
            raise ValueError("bottleneck_passage_out_of_scope")
        if groups[did] in works:
            raise ValueError("bottleneck_duplicate_work")
        works.add(groups[did])
        if entry.resolved == entry.residue:
            raise ValueError("bottleneck_repeats_known_result")
        doc = docs[did]
        rows.append({**entry.model_dump(), "source_id": did, "title": doc.content["title"],
                     "version": doc.version, "text_kind": doc.content["text_kind"]})
    return {**analysis.model_dump(), "closest_adjacent": rows, "work_count": len(works)}


# NoviScl/AI-Researcher, ai_researcher/src/dedup_ideas.py (MIT).
def jaccard_similarity(set1, set2):
    intersection = len(set1.intersection(set2))
    union = len(set1.union(set2))
    return intersection / union if union != 0 else 0
