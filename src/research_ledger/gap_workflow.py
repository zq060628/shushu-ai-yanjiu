"""LangGraph execution with SQL-owned durable business state.

Each invocation runs until a human decision, an external check, or a terminal
state. SQL remains the only durable authority: request receipts, tool intents,
model reservations and immutable results already live there. A crashed paid
call is not replayed by a second, independent checkpointer.
"""
from typing import TypedDict

from langgraph.graph import END, START, StateGraph

from . import exploration_agent as base
from .db import now
from .services import DomainError


class GapGraphState(TypedDict):
    request_id: str
    next_node: str


def run_graph(runner, session, row):
    names = {"diagnose": "诊断空白线索", "refine": "定向补查条件",
             "tool": "执行证据工具", "generate": "生成研究方向", "review": "解读已有工作核查"}

    def route():
        if runner.stopped(session, row) or row.status != "running":
            return "pause"
        phase = row.response["phase"]
        if phase not in names:
            raise DomainError("gap_phase_invalid", 409)
        return phase

    def record(node, state):
        def update(r):
            response = {**r.response, "workflow": {
                "engine": "langgraph", "version": 1, "node": node,
                "state": state, "phase": r.response["phase"], "at": now(),
            }}
            # Keep the actual result/failure as the last user-facing event.
            r.response = base.event(response, "graph_node", names[node], node=node, state=state) if state == "running" else response
        base.update(session, row, update)

    def execute(node):
        def action(state):
            if runner.stopped(session, row):
                return {"next_node": "pause"}
            record(node, "running")
            getattr(runner, "execute_tool" if node == "tool" else node)(session, row)
            record(node, "finished")
            return {"next_node": route()}
        return action

    def pause(state):
        # Durable status and receipts are the human-in-the-loop checkpoint.
        record("pause", row.status)
        return {"next_node": END}

    graph = StateGraph(GapGraphState)
    graph.add_node("resume", lambda state: {"next_node": route()})
    graph.add_node("pause", pause)
    destinations = {key: key for key in [*names, "pause"]}
    graph.add_edge(START, "resume")
    graph.add_conditional_edges("resume", lambda state: state["next_node"], destinations)
    for node in names:
        graph.add_node(node, execute(node))
        graph.add_conditional_edges(node, lambda state: state["next_node"], destinations)
    graph.add_edge("pause", END)
    return graph.compile().invoke({"request_id": row.request_id, "next_node": "resume"},
                                  config={"recursion_limit": 24})
