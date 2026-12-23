# 鼠鼠爱研究

在「新对话」里描述研究问题。中央智能体会按课题权限检索论文、比对已有工作，提出可以验证的假设和实验方案。设计与证据要求见源码目录中的[多智能体科研空白发现方案](./多智能体科研空白发现方案.md)。

## Windows 本机

安装 uv 后，双击[打开工作台.cmd](./打开工作台.cmd)。首次运行会按锁文件安装缺失的依赖和计划任务。默认地址为 [127.0.0.1:8765](http://127.0.0.1:8765/)。关闭浏览器后，本机服务仍会运行。

- 在输入框下方配置模型和 API Key。可通过「＋」管理检索服务与课题权限。联网检索与向模型发送材料分别授权，密钥只在设置里填写。
- 在原对话里提出「找论文」「建立文献池」「精读」等要求。需要选定论文版本或核心假设时，使用回复中的选项。点引文查看原文。
- 输入「当前进度」「查看候选方向」「查看实验方案」「查看课题文件」或「查看调用费用」可直接读取记录。模型与检索服务按实际使用计费，页面显示估算金额，最终以服务商账单为准。用量未确认的请求不会自动重放。

手动管理服务时，在项目根目录执行以下命令。新机器先用 `-Action Install` 安装任务。

```powershell
uv sync --frozen --no-dev
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/service-task.ps1 -Action Start
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/service-task.ps1 -Action Status
```

计划任务绑定本机项目路径，依赖 `.venv/` 和 `.runtime/`。数据库、论文原文和私有配置保存在 `data/`。自定义实例使用本机 `.env` 或私有设置文件。启动、停止与查询状态时须使用一致的 `-RuntimeDirectory` 和 `-SettingsFile`。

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
