"""Server-owned UI action availability, separate from browser selection state."""


def capabilities(run):
    status, data = run["status"], run["data"]
    busy = status in {"queued", "running", "waiting_check"}
    stopped = status in {"cancelled", "interrupted", "failed", "unknown"}
    exhausted = run["model_calls"] >= run["max_calls"] or run["accounted_usd"] >= run["request"]["max_usd"]
    rounds_used = data["rounds_used"] >= run["request"]["max_rounds"]
    idle = status in {"waiting_selection", "completed", "limited", "invalid"}
    can_model = idle and not exhausted and status != "invalid"
    clues = {}
    for clue in data["clues"]:
        missing = clue["status"] == "material_missing"
        available = can_model and clue["status"] != "dismissed"
        hint = ""
        if busy: hint = "本轮正在处理，完成后会自动更新。"
        elif stopped: hint = "本轮已停止或中断，已有结果已保留；可带回原材料开始新一轮。"
        elif exhausted: hint = "本轮预算或调用次数已达上限，已有结果仍可查看。"
        elif status == "invalid": hint = "本阶段输出未通过校验，请使用上方的重新分析入口。"
        elif clue["status"] == "dismissed": hint = "当前依据不支持这条线索，请选择其他线索。"
        elif missing: hint = "关键条件仍待核实。" + ("自动补查次数已用完，请补充已确认的研究条件。" if rounds_used else "请先补查，或补充你已确认的研究条件。")
        clues[clue["key"]] = {
            "generate": available and not missing,
            "refine": available and not rounds_used,
            "supplement": idle and not exhausted and missing,
            "restart": not busy and (stopped or exhausted or rounds_used),
            "hint": hint,
        }
    branches = {}
    for branch in data["branches"]:
        active = idle and branch["state"] not in {"discarded", "merged", "rejected"}
        checked = any(c["branch_id"] == branch["id"] and c["version_id"] == branch["version_ids"][-1] for c in data["checks"])
        branches[branch["id"]] = {"save": active, "check": active and not checked and not exhausted}
    return {"clues": clues, "branches": branches, "retry": status == "invalid" and not exhausted,
            "stop": busy or idle, "supplement": idle and not exhausted}
