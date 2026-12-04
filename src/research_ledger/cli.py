import argparse
import getpass
import json
import sys
from pathlib import Path

from alembic import command
from alembic.config import Config
from alembic.script import ScriptDirectory
from sqlalchemy import select

from . import credentials
from .config import Settings
from .db import Actor, CredentialEvent, Membership, Project, create_actor, make_engine, sessions
from .discovery import DiscoveryRunner
from .exploration_agent import AgentRunner, reconcile_interrupted as reconcile_explorations
from .gap_exploration import GapRunner, reconcile_interrupted as reconcile_gaps
from .idea_workspace import ConversationRunner, reconcile_interrupted as reconcile_conversations
from .local_worker import reconcile_interrupted_discoveries, reconcile_interrupted_runs
from .operations import SCHEMA_REVISION, Heartbeat
from .scheduler import FairScheduler
from .schemas import CandidateInput, DocumentInput, ProjectInput, Protocol
from .services import (
    candidate_card,
    create_candidate,
    create_project,
    export_markdown,
    import_document,
    queue_run,
)
from .worker_runtime import worker_runtime
from .worker_shutdown import WorkerShutdown
from .workflow import Runner, recover_run


def migrate(settings):
    # Installed wheels carry their own migration chain; editable releases use
    # the chain next to src. Never execute an unrelated working directory's env.py.
    package = Path(__file__).resolve().parent
    bundled = package.parent / "shushu_ledger_migrations"
    migrations = bundled if bundled.is_dir() else package.parents[1] / "migrations"
    ini = bundled / "alembic.ini" if bundled.is_dir() else migrations.parent / "alembic.ini"
    if not ini.is_file() or not (migrations / "env.py").is_file():
        raise RuntimeError("migration_assets_unavailable")
    config = Config(str(ini))
    config.set_main_option("script_location", str(migrations).replace("%", "%%"))
    config.set_main_option("prepend_sys_path", str(package.parent).replace("%", "%%"))
    if ScriptDirectory.from_config(config).get_heads() != [SCHEMA_REVISION]:
        raise RuntimeError("migration_head_mismatch")
    config.attributes["database_url"] = settings.database_url
    command.upgrade(config, "head")


def write_token(path, token):
    credentials.write_private_token(path, token)


def seed_demo(session_factory, settings):
    """Synthetic fixture exercises the product, not a scientific benchmark or research result."""
    with session_factory() as session:
        if session.scalar(select(Project).where(Project.name == "演示 · 合成证据验证")):
            print("Demo already exists; open the ledger. Existing data and credentials preserved.")
            return
        for path in (Path("data/demo-owner.token"), Path("data/demo-reviewer.token")):
            if path.exists():
                raise ValueError(f"Credential file already exists: {path}; choose another data directory")
        owner, owner_token = create_actor(session, "演示研究员")
        reviewer, reviewer_token = create_actor(session, "演示复核员")
        write_token(Path("data/demo-owner.token"), owner_token)
        write_token(Path("data/demo-reviewer.token"), reviewer_token)
        project = create_project(
            session,
            owner.id,
            ProjectInput(
                name="演示 · 合成证据验证",
                description="合成数据，仅用于验证工作流；不是论文、专家标注或黄金评测。",
            ),
        )
        session.add(Membership(project_id=project.id, actor_id=reviewer.id, role="reviewer"))
        candidate = create_candidate(
            session,
            project.id,
            owner.id,
            CandidateInput(
                title="【合成演示】低资源离线检索是否缺少已有验证",
                gap_type="unacceptable_cost",
                claim="演示假设：在单台 CPU、离线合成语料条件下，尚缺少低成本检索质量验证。该主张不是科研结论。",
                facets={
                    "task": "合成语料检索",
                    "population_data": "演示文档集合",
                    "setting": "离线环境",
                    "core_mechanism": "关键词检索",
                    "constraints": "单台 CPU",
                    "target_outcome": "检索质量验证",
                },
                hypothesis="在固定合成数据上比较关键词检索与随机排序的命中率。",
                minimum_experiment="固定 20 条合成查询，人工检查命中；结果仅用于演示。",
                overturning_evidence="存在同一任务、数据、环境、方法、资源约束及目标下的已有验证记录。",
            ),
        )
        doc = import_document(
            session,
            project.id,
            DocumentInput(
                title="合成文档：离线检索实验记录",
                url="https://example.org/synthetic/offline-retrieval",
                external_id="synthetic:offline-retrieval",
                version="1",
                published_on="2025-01-01",
                kind="synthetic",
                text_kind="synthetic",
                license_note="项目自产合成测试文本；非真实科研证据。",
                text="【合成测试文本，不是真实论文】本记录验证了演示文档集合上的合成语料检索。"
                "实验在离线环境中使用关键词检索，设备为单台 CPU，目标为检索质量验证。",
            ),
        )
        session.commit()
        run = queue_run(
            session,
            project.id,
            candidate.id,
            Protocol(queries=["离线 检索"], date_from="2020-01-01", date_to="2026-09-20"),
        )
        run_id = run.id
        print(
            json.dumps(
                {
                    "project_id": project.id,
                    "candidate_id": candidate.id,
                    "document_id": doc.id,
                    "owner_token_file": "data/demo-owner.token",
                    "reviewer_token_file": "data/demo-reviewer.token",
                },
                ensure_ascii=False,
                indent=2,
            )
        )
    Runner(session_factory, settings).run_once(run_id)


def main():
    # Operator pipes and redirected logs have a UTF-8 protocol on every host.
    # Parent -X utf8 does not propagate to subprocesses; configure before argparse
    # so Unicode paths and usage errors remain readable without exposing tokens.
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if callable(reconfigure):
            reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description="鼠鼠爱研究 · Research opportunity ledger")
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("init", help="Apply database migrations")
    sub.add_parser("demo", help="Create isolated synthetic demo, actors, and an offline run")
    actor = sub.add_parser("create-actor")
    actor.add_argument("name")
    actor.add_argument("--token-file", required=True)
    actor.add_argument("--valid-days", type=int, default=90)
    sub.add_parser("list-actors", help="Local operator: show credential state without secrets")
    history = sub.add_parser("credential-history", help="Local operator: credential administration history")
    history.add_argument("actor_id")
    for action in ("rotate-actor", "revoke-actor"):
        credential = sub.add_parser(
            action, help="Local operator: change credential without changing identity"
        )
        credential.add_argument("actor_id")
        credential.add_argument("--expected-version", type=int, required=True)
        credential.add_argument("--reason", required=True)
        if action == "rotate-actor":
            credential.add_argument("--token-file", required=True)
            credential.add_argument("--valid-days", type=int, default=90)
    sub.add_parser("serve", help="Start HTTP API and UI; worker runs separately")
    sub.add_parser("verify-call-ledger", help="Read-only reconciliation; never rewrites charges or migrates")
    proposal = sub.add_parser(
        "plan-call-ledger-repair", help="Read-only, private deterministic repair proposal"
    )
    proposal.add_argument("--output", type=Path, required=True)
    restoration = sub.add_parser(
        "repair-call-ledger", help="Local maintenance: restore proven derived rows only"
    )
    restoration.add_argument("--plan", type=Path, required=True)
    restoration.add_argument("--backup", type=Path, required=True)
    restoration.add_argument("--key-file", type=Path, required=True)
    restoration.add_argument("--services-stopped", action="store_true", required=True)
    worker = sub.add_parser("worker")
    worker.add_argument("--once", action="store_true")
    recovery = sub.add_parser("recover")
    recovery.add_argument("run_id")
    recovery.add_argument("--worker-stopped", action="store_true", required=True)
    export = sub.add_parser("export")
    export.add_argument("project_id")
    export.add_argument("candidate_id")
    export.add_argument("--output", required=True)
    parser.add_argument(
        "--settings-file", type=Path, help="Use a private settings JSON, without loading .env"
    )
    parser.add_argument("--team-deployment", action="store_true", help="Enforce administrator model endpoints")
    args = parser.parse_args()
    settings = (
        Settings(_env_file=None, **json.loads(args.settings_file.read_text(encoding="utf-8")))
        if args.settings_file
        else Settings()
    )
    if args.team_deployment:
        settings = settings.model_copy(update={"team_deployment": True})
    if args.command == "init":
        migrate(settings)
        print("Database migrated to head.")
        return
    if args.command == "serve":
        import uvicorn

        from .api import create_app

        uvicorn.run(create_app(settings), host=settings.host, port=settings.port, access_log=False)
        return
    if args.command == "verify-call-ledger":
        from .call_accounts import verify_database

        try:
            result = verify_database(settings.database_url)
        except Exception:
            print("call_ledger_verification_unavailable", file=sys.stderr)
            raise SystemExit(1) from None
        print(json.dumps(result))
        if not result["consistent"]:
            raise SystemExit(1)
        return
    if args.command in {"plan-call-ledger-repair", "repair-call-ledger"}:
        from . import call_integrity
        from .backup import private_write
        from .call_accounts import read_database

        try:
            if args.command == "plan-call-ledger-repair":
                proposed = read_database(settings.database_url, call_integrity.plan)
                private_write(args.output, json.dumps(proposed, sort_keys=True).encode())
                result = dict(
                    schema_version=proposed["schema_version"],
                    plan_id=proposed["plan_id"],
                    repairable=len(proposed["repair_ids"]),
                    blocked=proposed["blocked"],
                )
            else:
                if args.plan.stat().st_size > 2 * 1024 * 1024:
                    raise ValueError("repair_plan_too_large")
                proposed = json.loads(args.plan.read_text("utf-8"))
                result = call_integrity.repair_database(
                    settings,
                    proposed,
                    services_stopped=args.services_stopped,
                    backup_folder=args.backup,
                    key_file=args.key_file,
                    operator=getpass.getuser(),
                )
        except Exception:
            print(
                "call_ledger_maintenance_unavailable; inspect private plan and backup, preserve unknown fees",
                file=sys.stderr,
            )
            raise SystemExit(1) from None
        print(json.dumps(result))
        return
    engine = make_engine(settings.database_url)
    session_factory = sessions(engine)
    try:
        if args.command == "demo":
            seed_demo(session_factory, settings)
        elif args.command == "create-actor":
            with session_factory() as session:
                actor, _ = credentials.issue(
                    session,
                    args.name,
                    valid_days=args.valid_days,
                    operator=getpass.getuser(),
                    token_file=args.token_file,
                )
                print(f"Actor ID: {actor.id}; credential written to {args.token_file}")
        elif args.command == "list-actors":
            with session_factory() as session:
                print(
                    json.dumps(
                        [credentials.public_actor(a) for a in session.scalars(select(Actor))],
                        ensure_ascii=False,
                    )
                )
        elif args.command == "credential-history":
            with session_factory() as session:
                rows = session.scalars(
                    select(CredentialEvent)
                    .where(CredentialEvent.actor_id == args.actor_id)
                    .order_by(CredentialEvent.version)
                )
                print(
                    json.dumps(
                        [
                            {
                                "version": e.version,
                                "action": e.action,
                                "operator": e.operator,
                                "reason": e.reason,
                                "created_at": e.created_at,
                            }
                            for e in rows
                        ],
                        ensure_ascii=False,
                    )
                )
        elif args.command in {"rotate-actor", "revoke-actor"}:
            with session_factory() as session:
                version = credentials.change(
                    session,
                    args.actor_id,
                    args.expected_version,
                    operator=getpass.getuser(),
                    reason=args.reason,
                    token_file=getattr(args, "token_file", None),
                    valid_days=getattr(args, "valid_days", 90),
                )
                print(f"Credential version: {version}; existing identity and research history preserved.")
        elif args.command == "worker":
            with WorkerShutdown() as stopping, worker_runtime(engine) as runtime:
                runtime.assert_owned()
                interrupted = reconcile_interrupted_discoveries(runtime.factory)
                legacy = reconcile_interrupted_runs(runtime.factory)
                reconcile_explorations(runtime.factory)
                reconcile_gaps(runtime.factory)
                reconcile_conversations(runtime.factory)
                print(
                    f"Interrupted discovery jobs preserved: {len(interrupted)}; legacy runs: {len(legacy)}",
                    flush=True,
                )

                def stop_requested():
                    return stopping.requested

                runner = Runner(runtime.factory, settings, stop_requested=stop_requested)
                discovery = DiscoveryRunner(runtime.factory, settings, stop_requested=stop_requested)
                exploration_runner = AgentRunner(runtime.factory, settings, stop_requested=stop_requested)
                gap_runner = GapRunner(runtime.factory, settings, stop_requested=stop_requested)
                conversation_runner = ConversationRunner(runtime.factory, settings, stop_requested=stop_requested)
                scheduler = FairScheduler(discovery, runner, exploration_runner, gap_runner, conversation_runner)
                with Heartbeat(settings.database_url, backend_pid=runtime.backend_pid) as heartbeat:
                    while not stopping.requested:
                        runtime.assert_owned()
                        heartbeat.assert_active()
                        heartbeat.phase = "busy"
                        try:
                            processed = scheduler.run_once()
                            if processed:
                                print(f"Processed run: {processed}", flush=True)
                        except Exception as error:
                            runtime.assert_owned()  # Lost ownership is fatal, never a retry loop.
                            print(
                                f"Run failed ({type(error).__name__}); inspect the ledger and recover explicitly.",
                                flush=True,
                            )
                            if args.once:
                                raise
                        heartbeat.phase = "idle"
                        if args.once:
                            break
                        stopping.wait(2)
        elif args.command == "recover":
            with worker_runtime(engine) as runtime, runtime.factory() as session:
                runtime.assert_owned()
                recover_run(session, args.run_id)
                print("Requeued. Restart the worker; committed nodes will be reused.")
        elif args.command == "export":
            with session_factory() as session:
                card = candidate_card(session, args.project_id, args.candidate_id)
                output = Path(args.output)
                output.write_text(
                    json.dumps(card, ensure_ascii=False, indent=2)
                    if output.suffix == ".json"
                    else export_markdown(card),
                    encoding="utf-8",
                )
                print(f"Exported to {output.resolve()}")
    except Exception as error:
        if args.command in {
            "create-actor",
            "rotate-actor",
            "revoke-actor",
            "list-actors",
            "credential-history",
        }:
            # Never include SQL parameter values or raw credentials in operator logs.
            detail = str(error) if isinstance(error, credentials.CredentialError) else type(error).__name__
            parser.exit(
                1,
                f"Credential operation failed ({detail}). Preserve any output file; verify state before retrying.\n",
            )
        raise
    finally:
        engine.dispose()


if __name__ == "__main__":
    main()
