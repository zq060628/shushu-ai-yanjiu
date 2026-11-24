# 鼠鼠爱研究

## Windows 本机

在项目根目录安装锁定依赖，并用现有计划任务启动和查询服务。新机器先执行一次 `-Action Install`。

```powershell
uv sync --frozen --no-dev
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/service-task.ps1 -Action Start
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/service-task.ps1 -Action Status
```

工作台默认地址为 `http://127.0.0.1:8765/`。任务绑定项目路径并依赖本机 `.venv/` 和 `.runtime/`，正式数据库、论文原文与私有配置保存在 `data/`。实例配置使用本机 `.env` 或私有 `-SettingsFile`。同一任务的各项操作须使用一致的 `-RuntimeDirectory` 和 `-SettingsFile`。

## 科研组部署

首次部署使用空数据卷和固定的 Compose 项目名。运行 `python deploy/team/team_secrets.py --directory <新私有目录>` 生成 PostgreSQL、迁移和运行凭据。Linux rootful Docker 使用 `--container-file-owners`，并按实际容器账号指定 `--api-uid` 和 `--postgres-uid`。

在项目外的部署环境文件中设置 `LEDGER_TEAM_SECRET_DIR`、`LEDGER_TEAM_TLS_HOST`、`LEDGER_TEAM_TLS_CERT_FILE` 和 `LEDGER_TEAM_TLS_KEY_FILE`。证书域名须与访问域名一致。默认监听环回地址，共享部署时将 `LEDGER_TEAM_TLS_BIND_IP` 设为已授权的内网地址，并保证网关账号可读证书和私钥。

```sh
docker compose --env-file /private/shushu/deploy.env -p shushu-team \
  -f compose.team.yaml -f compose.team.tls.yaml up -d --build
```

部署后检查 `/health/ready`。团队成员通过 HTTPS 登录，使用管理员发放的有效令牌绑定原身份。管理员可在 API 容器内执行 `ledger --settings-file /run/secrets/runtime-settings.json create-actor "成员名" --valid-days 90 --token-file /app/data/member.token`，通过受控渠道交付令牌文件。团队自主注册由私有运行设置的 `allow_self_registration` 控制，默认关闭。团队模型请求须在同一设置文件的 `model_endpoint_allowlist` 中配置获准的 HTTPS 基地址。

## 备份与发布

- 升级前停止 API、worker 和其他写入者，用 `python scripts/backup_assets.py --help` 查看资产备份和恢复命令。容器部署使用 `--profile maintenance`。备份与恢复密钥分开保管。
- 恢复使用备份对应的版本与独立的新实例。团队部署通过 `deploy/team/restore_team.py` 完成角色交接，将 `compose.team.restored.yaml` 放在团队基础配置和 TLS 配置之间加载。启动 worker 前核对原成员访问、任务队列和未知调用。
- 使用 `python scripts/release_bundle.py pack --output <项目外的新ZIP路径>` 保存本机版本。使用 `python deploy/cloud/build_bundle.py --output ../shushu-cloud.tar.gz` 生成团队部署包，同目录输出 SHA-256 核验清单。

`vendor/pypdf-7.1.1-py3-none-any.whl` 是锁定的离线依赖，BSD-3-Clause 许可证随 wheel 提供。SHA-256 为 `04c5680d4b4cfa04ab505b09393fc949860c34a4dad6565284d11a2f5c3ce8b1`。
