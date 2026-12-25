# 鼠鼠爱研究

在「新对话」里描述研究问题，沿同一条对话检索论文、比较证据、提出假设，再核查已有先例。查看[五个智能体的分工、开源模块和证据要求](./多智能体科研空白发现方案.md)。

## Windows 本机

在源码目录或本机发布包中，安装 uv 后双击 `打开工作台.cmd`。首次运行会按锁文件安装缺失的依赖和计划任务。默认地址为 [127.0.0.1:8765](http://127.0.0.1:8765/)。关闭浏览器后，本机服务仍会运行。

- 在左下角「设置」中管理模型与 API Key、检索服务、课题权限和 Yila MCP 连接。联网检索与向模型发送材料分别授权，密钥只在设置里填写。
- 点击输入框的「＋」上传 PDF 或 UTF-8 文本文件（TXT、MD、CSV、TSV、JSON），每条消息最多附加 6 份材料。上传后文件保存在当前课题，点击附件上的「×」只会从待发消息中移除它。
- 在原对话里提出「找论文」「建立文献池」「精读」等要求。需要选定论文版本或核心假设时，使用回复中的选项。点引文查看原文。
- 输入「当前进度」「查看候选方向」「查看实验方案」「查看课题文件」或「查看调用费用」可直接读取记录。模型与检索服务按实际使用计费，页面显示估算金额，最终以服务商账单为准。用量未确认的请求不会自动重放。

### 用一个问题走完整个流程

| 步骤 | 可以在对话里这样说 | 需要核对的结果 |
| --- | --- | --- |
| 找文献 | 仅查课题库，找机器人分拣中定位误差的研究 | 检索范围、命中记录、材料版本 |
| 精读 | 精读选中的论文，建立证据矩阵 | 任务、方法、数据、指标和原文位置 |
| 提出假设 | 从这些论文里发现共同变量，提出可以证伪的假设 | 可比较的条件、竞争解释和最小实验 |
| 反查 | 先只读初核这份草稿，不保存 | 已有先例、四维重合情况和缺失证据 |
| 正式综述 | 只用已复核的材料写正式综述，不新增检索 | 逐句引文、实验边界和仍待验证的内容 |

正式反查前需选定核心假设并确认保存。正式缺口综述还需独立成员复核核心主张。只读初核不会代替这两步。

### 服务管理

以下命令在项目根目录执行。已有环境更新依赖时使用 `uv sync --frozen --no-dev`。新机器手动部署时先安装任务。

```powershell
uv sync --frozen --no-dev
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/service-task.ps1 -Action Install
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/service-task.ps1 -Action Start
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/service-task.ps1 -Action Status
Invoke-RestMethod http://127.0.0.1:8765/health/ready
```

计划任务绑定本机项目路径，依赖 `.venv/` 和 `.runtime/`。数据库、论文原文和私有配置保存在 `data/`。自定义实例使用本机 `.env` 或私有设置文件。启动、停止与查询状态时须使用一致的 `-RuntimeDirectory` 和 `-SettingsFile`。

- **计划任务托管**时用 `scripts/service-task.ps1 -Action Stop` 停止。只有原托管进程已退出、确认剩余进程属于该实例且没有进行中任务时，才使用 `-Action Recover`。
- **直接运行**时使用 `scripts/start.ps1 -SkipSync -Supervise -Observe -RequireNewInstance` 和 `scripts/stop.ps1`。先按锁文件安装依赖。两种管理方式不能同时接管一个实例，切换前先确认空闲并用原方式停止。
- **就绪检查**返回 `ready` 表示本机服务可用。计划任务是否在托管须另查 `-Action Status`。外部检索、模型响应和科研质量需要单独验证。

### 可选的本地语义模型

需要跨语言语义召回和精排时，运行 `.\.venv\Scripts\python.exe -m research_ledger.semantic_models` 下载并校验 BGE 权重。默认保存在 `data/semantic-models/`。未安装时仍可使用关键词检索。输入「只用关键词」可以跳过本地语义模型。

## 项目文件和清理范围

| 位置 | 用途和保留原则 |
| --- | --- |
| `src/research_ledger/` | 应用、智能体、工作台与配套资源。第三方复用说明见[许可清单](./src/research_ledger/RESEARCH_PLANNING_LICENSES.txt) |
| `scripts/`、`deploy/` | 本机运维、备份发布和团队部署 |
| `migrations/`、`alembic.ini` | 现有数据库升级及空库初始化均需完整迁移链 |
| `pyproject.toml`、`uv.lock`、`vendor/` | 锁定依赖和离线安装包，须一起更新 |
| `data/`、`.env`、`.runtime/` | 私有数据、凭据和运行状态。不得当作历史源码或缓存清理，不随源码发布 |
| `__pycache__/`、`.pytest_cache/`、`.ruff_cache/` | 工具可重新生成的缓存 |

## 科研组部署

首次部署使用空数据卷和固定的 Compose 项目名。运行 `python deploy/team/team_secrets.py --directory <新私有目录>` 生成 PostgreSQL、迁移和运行凭据。Linux rootful Docker 使用 `--container-file-owners`，并按实际容器账号指定 `--api-uid` 和 `--postgres-uid`。

在项目外的部署环境文件中设置 `LEDGER_TEAM_SECRET_DIR`、`LEDGER_TEAM_TLS_HOST`、`LEDGER_TEAM_TLS_CERT_FILE` 和 `LEDGER_TEAM_TLS_KEY_FILE`。证书域名须与访问域名一致。默认监听环回地址，共享部署时将 `LEDGER_TEAM_TLS_BIND_IP` 设为已授权的内网地址，并保证网关账号可读证书和私钥。

```sh
docker compose --env-file /private/shushu/deploy.env -p shushu-team \
  -f compose.team.yaml -f compose.team.tls.yaml up -d --build
```

部署后检查 `/health/ready`。任何能访问工作台的人都可以直接注册，密码至少 8 个字符。新账号不会自动加入已有课题。通过 HTTPS 登录后，每次重新打开工作台都会将有效期续至 400 天。共享设备请勿保存密码，离开前请退出登录。

已有成员可用管理员发放的有效令牌绑定原身份。管理员可在 API 容器内执行 `ledger --settings-file /run/secrets/runtime-settings.json create-actor "成员名" --valid-days 90 --token-file /app/data/member.token`，通过受控渠道交付令牌文件。团队模型请求须在同一设置文件的 `model_endpoint_allowlist` 中配置获准的 HTTPS 基地址。

## 备份与发布

- 升级前停止 API、worker 和其他写入者，用 `python scripts/backup_assets.py --help` 查看资产备份和恢复命令。容器部署使用 `--profile maintenance`。备份与恢复密钥分开保管。
- 恢复使用备份对应的版本与独立的新实例。团队部署通过 `deploy/team/restore_team.py` 完成角色交接，将 `compose.team.restored.yaml` 放在团队基础配置和 TLS 配置之间加载。启动 worker 前核对原成员访问、任务队列和未知调用。
- 本机 ZIP 包含启动脚本、两份说明文档、应用、迁移、阅读器与 OCR 资源。另存打包命令输出的 SHA-256，校验时使用原值。恢复目标必须是尚不存在的新目录。
- 使用 `python deploy/cloud/build_bundle.py --output ../shushu-cloud.tar.gz` 生成团队部署包及核验清单。团队部署包以 Docker 为入口。两种源码包都不包含课题数据或本机模型权重。

```powershell
$digest = (python scripts/release_bundle.py pack --output ../shushu.zip | ConvertFrom-Json).sha256
Write-Output $digest
python scripts/release_bundle.py verify --bundle ../shushu.zip --sha256 $digest
python scripts/release_bundle.py restore --bundle ../shushu.zip --sha256 $digest --target ../shushu-restored
```

`vendor/pypdf-7.1.1-py3-none-any.whl` 是锁定的离线依赖，BSD-3-Clause 许可证随 wheel 提供。SHA-256 为 `04c5680d4b4cfa04ab505b09393fc949860c34a4dad6565284d11a2f5c3ce8b1`。
