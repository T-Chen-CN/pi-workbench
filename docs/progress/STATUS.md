# 项目状态

> **面向**：想知道「现在做到哪一步」的人与 agent
> **什么时候读**：每次开工前
> **任务与待办**：[BACKLOG](./BACKLOG.md)（唯一任务表）
> **本文件不含条目列表，也不记历史**：历史看 `git log` 与 [Release 页](https://github.com/T-Chen-CN/pi-workbench/releases)

## 当前

| 项 | 值 |
| --- | --- |
| 版本 | **0.13.0**（2026-12-14） |
| 阶段 | 本地 Agent 工作台与云端 Agent 完成 Phase A–F 全面升级：安全边界与云端 SQLite 关系化、性能/体积瘦身与后台休眠、6 大手写底层替换、Zustand 5 / `@pi-workbench/{ui,i18n,cloud-ui}` / 单源 Typed IPC / 上帝文件拆解 / 严格门禁与 Playwright E2E、`utilityProcess` 进程隔离与原生多 `BrowserWindow` 拆窗，以及全栈统一 MCP 服务器接入（桌面全局/项目级 SHA-256 信任 + 云端远程/本地 stdio 与双端共享管理 UI） |
| 技术栈 | Electron 44 + React 19 + TypeScript 5.9 + Vite 5 + Zustand 5 + Tailwind 3 + Monaco 0.57 + Zod 4 + i18next + Playwright (`_electron`) |
| Agent SDK | `@earendil-works/pi-coding-agent` 1.3.0（独立 Electron `utilityProcess` + 直连 `MessagePort` 流式；重 CPU 非 Agent 解析走 `worker_threads`） |
| 质量门槛 | 全仓 7 份 `type-check` · `eslint . --max-warnings 0`（含 `no-explicit-any` / `no-floating-promises` / `jsx-a11y` / 跨包边界 / AST 色值）· `npm test` · `design-system`（AST）· `build` · Playwright `_electron` 冒烟全绿 |
| 云端 Agent | **已彻底移除（2026-12-14）**：项目所有者决定回归本地优先开发工作台，另开独立项目（**副手 · Aide**）按 Instinct 模式演进；未来 Pi Workbench 通过 MCP 暴露本地开发能力供任意 Agent 调用 |

## 正在做 / 下一步

- **供应商预设的真实凭证手工验收**（[BACKLOG](./BACKLOG.md) P-03）：0.11.0 发布时未执行，需补 8 家 API Key、4 条 OAuth、容量下调在轮次边界生效、会话模型静默回落各一次。
- **架构待单独讨论项**（[BACKLOG](./BACKLOG.md) `D-02`）：托管工作树存放位置（当前保持仓库内 `.pi-workbench/worktrees/`）。
- **平台手动验收** V-01（macOS dmg）/ V-02（Linux AppImage）。

## 已交付（一行一项，细节在 git）

- **彻底移除内置云端 Agent（2026-12-14）**：移除 `apps/cloud`、`packages/cloud-ui`、`electron/cloud`、`src/components/cloud`、`pi-bridge/src/cloud-protocol.ts`、全部 `cloud:*` IPC 与 `.github/workflows/cloud-release.yml`，回归纯净本地开发工作台（独立个人助理项目迁移至 **副手 · Aide**）。

- **Cloud Agent P0–P3 全面优化与深度加固（2026-12-03）**：8 阶段全栈收口——① 彻底移除定制受控 `bash-tool.ts`，主会话与 Sub-Agent 统一改用 Pi SDK 原生 `bash`（按角色 `capabilities.bash` 开关与 `caller ∩ target` 交集控制，`sanitizeAgentShellEnv` 清洗敏感环境）；② SQLite 升级至 Schema v15（`tasks.work_unit_id/dispatched_at`、`attachments.role_id`、`schedules.consecutive_failures`、`tool_approval_policies.server_id` 及热路径索引）、`pi-cloud.service` V8 堆帽收紧至 `640M`、`backup.sh` 排除 `./models` 与 `./voice-cache`、已用附件 7 天自动清理 + 删角色级联清附件、`voice-cache/` 7 天/200 MiB LRU 清理；③ 上下文总预算抬升至 24K tokens（3K 易变层保底）、定时任务连续失败默认 5 次自动暂停熔断并唤醒创建角色主动汇报、主动关怀锁屏推送脱敏通用化、桌面端受信任源音频录制放行与高危附件拦截交由活跃云端 Agent 初检；④ 终端 `task-guard` fail-closed 强化、派发/心跳/收口修复与 `CloudTaskRunner` 迁入独立 Electron `utilityProcess`（`task-agent-worker.ts` / `task-agent-client.ts`，安全凭证 RPC + 崩溃自动 `interrupted` 与自愈）；⑤ 前端/音频/PWA 修复与补齐 UI（角色级语音覆写、主动关怀审计与手动检查面板、音频手动重转写、API Key 清空按钮、第 5 反应 `bookmark`、Web Toast 与乐观气泡、有界 Audio LRU 缓存）；⑥ 双端共享 `CloudChatPane`/`CloudChatMessageRow` 去重 ~1,000 行，以及 `store.ts`/`routes.ts`/`main.ts`/`cloud-session.ts`/`electron/ipc/cloud.ts` 模块化拆解；主动关怀 `skip` 冷却与跨角色错峰登记至 `BACKLOG`（`C-08`）。

- **Cloud Agent Skills 全生命周期管理与受控云端 Bash（2026-12-02）**：零新增 npm 依赖、零新增 SQLite 表——① 文件系统唯一真相源的 `CloudSkillService`（支持只读 `bundled`/`agent` 与可读写 `${dataDir}/skills`，在线创建/编辑 `SKILL.md` 及附属文本/脚本文件，复用 `pi-bridge/documents` `ZipArchive` 支持 ≤1 MiB `.zip` 技能包导入与越界/软链/Zip Bomb 防护）；② 显式运行时重启机制：技能变更仅递增 `skillsRevision` 标脏，双端共享 `CloudSkillsManager` 展示警告条与「重启 Agent 运行时」按钮（`POST /v1/runtime/restart` + `cloud:runtime:restart` IPC），忙时返回 `409 Conflict`、空闲时平滑重建并广播通知；③ 按角色剔除清单 `disabledSkillIds`（默认全选、取消勾选剔除、下一轮免重启生效）与陪伴模式一等技能支持（`before_agent_start` 实时过滤并向陪伴 `staticPrompt` 注入 `<available_skills>`，`read-guard` 放开附属脚本扩展名）；④ 受控脱敏云端 `bash` 工具（白名单清洗剥离 `PI_CLOUD_*` 与密钥、固定 `${dataDir}/workspace`、超时与进程树清理、64 KiB 截断与脱敏；助理角色默认开启、陪伴角色默认关闭可手开）；⑤ 后台 Sub-Agent 自动继承目标角色 Skills（配 `skillsOnly` 沙盒 `read`）与 `caller ∩ target` 交集 `bash` 能力。

- **Cloud Agent 极简化架构与可靠性收口（2026-12-02）**：① 恢复前缀 Prompt Cache：拆分字节稳定的静态配置层（`staticPrompt`）与每轮经 `context` 钩子临时前置的易变层（`volatileContext`），并在 `custom` 唤醒轮次同步提取召回查询；② 工具面瘦身（25 → 17）：以沙盒版标准 `read` / `edit` / `write` 替代定制文档工具，并聚合为 `manage_task` / `manage_schedule` / `manage_subtask`；③ 持久化与运行态加固：SQLite 记忆增量落盘与作用域裁剪、`proactive_logs` 按 `sent`/非 `sent` 分桶防退避失真、`roles/<id>/SOUL.md` 单一真相源与 UTF-8 安全切片、`packages/cloud-ui` 协议单源复导出、知识库按估算 Token 切分与跨语言自适应辅助提示、陪伴连发聚合 `stopReply()` 回滚与角色日记新互动门控/同日保护/近 7 天轻量回注闭环。

- **Cloud Agent P0–P1 全面加固与双端齐平（2026-12-01）**：SQLite 升级至 Schema v11（`authorizations.role_id` + `roles.last_message_preview`/`last_message_at`）——① 多角色全栈隔离与归档清理：派活授权/工单工具按角色强校验、取消静默回落 `default`、`memoryReadWrite`/`knowledgeWrite`/`subagents` 能力闸门强制生效、`search_knowledge` 加随机 nonce 围栏、角色归档同步清理审批/子任务/授权/日程、未读分桶严格按角色隔离且持久化冷预览；② 附件/回放/运维闭环：历史回放剥离 XML 围栏并恢复附件芯片、重发/编辑保留图片与附件、新增无副作用磁盘只读历史/导出（支持归档角色）、WS 重连携带 `bootId` 防服务重启错位、同供应商切模型免重填 Key、Web 设置新增 `POST /v1/account/password` 修改管理员密码与 `SOUL.md` 按活跃角色编辑；③ 桌面端与 Web UI 齐平：新增 5 条云端 IPC（连通性测试/撤销授权/附件删除/鉴权打开/缩略图代理）、按角色隔离草稿与附件、系统通知含角色前缀与子任务直达、MCP 测后保留策略下拉、非聊天页待审批提醒条与窄屏适配。

- **Cloud Personal Agent · Multi-Role 多角色与后台专家协同（2026-12-01）**：零新增 npm 依赖，SQLite 升级至 Schema v9（`roles` / `role_read_state` + `memories`/`schedules`/`tasks`/`subagent_runs` 角色归属列，现网数据 100% 无损升级）与 WS v1 `multi-role` 能力——① 独立角色对话与独立落盘资产：内置 `default` 主管家（原地承接 `agent/sessions/` 与 `memory/SOUL.md`）+ 最多 50 个活跃自定义角色（4 个一键启动模板），每角色拥有独立目录 `roles/<id>/{role.json,SOUL.md,sessions/}`、独立会话历史、独立模型/思考档位覆写、独立能力白名单（含 MCP `all`/`selected`/`none`）、独立未读角标与 `/?role=<id>` 推送深链，服务端 `CloudSessionPool` 懒加载并按 LRU 6 淘汰空闲控制器保护 VPS 内存；② 后台专家委派：支持 `list_roles` 与 `spawn_subtask({ role })` 点名任意启用 `allowAsSubagent` 的专家角色，继承其人设/模型/知识库标签并强制取「角色能力 ∩ 严格只读边界」交集（Depth=1）；③ 分层共享记忆（`global_plus_role` / `role_only` / `global_only` 与按作用域隔离的梦境整理），以及桌面端（`cloud:roles:*` IPC + `CloudView`）与 Web/PWA 共享的 `CloudRoleSidebar` / `CloudRoleMobileBar` / `CloudRoleEditorModal`。

- **Cloud Personal Agent Phase 1 & 2 · 自有客户端主动通知、可安装 PWA 与知识库/会话控制升级（2026-11-30）**：① 专注自有客户端（零第三方外部推送）：新增可安装 PWA（`manifest.webmanifest`、仅处理推送的 `sw.js` + `Service-Worker-Allowed: /` + 图标）、基于 `@block65/webcrypto-web-push` 的 RFC 8291/8292 Web Push 引擎（加密 ES256 VAPID、Node 24 原生 `fetch()` 代理兼容、SQLite Schema v8 `push_subscriptions` 表预留 `apns`/`fcm`、4 类事件开关、跨午夜免打扰与审批穿透、404/410 自动清理、120 字锁屏安全摘要）、桌面端 `NotificationRouter` 云端系统通知与点击直达云端页，以及双端共享 `CloudNotificationSettings`；② 新增知识库全文阅读器（`StreamdownView` + `.md` 导出）、笔记编辑重索引（`GET/PUT /v1/knowledge/:id`）与主会话专属 `save_knowledge_note` 工具、云端单会话控制栏 `CloudSessionControls`（`/v1/session/{status,history,compact,thinking,export}` 含累计 Token/费用统计、超 200 条历史向前翻页与全量关键词检索）、`sweeper` 每 6 小时孤儿附件清理，以及 `CloudSession` 并行子任务完成 2.5 秒防抖聚合。

- **Cloud Personal Agent P0 · 分级审批闸门与后台轻量 Sub-Agent（2026-11-30）**：零新增 npm 依赖，SQLite 升级至 Schema v6（`tool_approval_policies` / `subagent_runs` / `schedules.execution_mode`），WS v1 新增 `tool-approval` 与 `subagents` 能力——① 基于 `pi-bridge` MCP 注解（`readOnlyHint` + `destructiveHint`）与 `CloudApprovalBroker` 实现非只读外部 MCP 工具确认卡（5 分钟超时 fail-closed、多端同步消卡、精确到单工具持久化信任与 MCP 设置页逐工具覆盖、非交互定时/后台轮次零阻塞拒绝、`/v1/approvals*` REST 与共享 `CloudApprovalCard`）；② 基于 Pi SDK `SessionManager.inMemory()` 在 `AgentManager.runEphemeralPrompt` 与 `CloudSubagentRunner` 落地同进程纯内存隔离后台 Sub-Agent（纯只读 + Depth=1 防递归 + 3 并发上限 + 20 步/5 分钟护栏 + 长报告自动归档 FTS5 知识库 + `subagent-event` 异步唤醒主会话 + 定时任务 `executionMode: 'subagent'` 模式 + `/v1/subtasks*` REST 与共享 `CloudSubtaskStrip`/`CloudSubtaskManager`）。

- **Cloud Personal Agent 全面进化（2026-11-30）**：在既有云端调度与 MCP 基础上补齐 4 项个人助理核心能力——① 抽离 `pi-bridge/web-search`，在云端（VPS 加固 + URL 纵深守卫 + `/v1/web-search` + `CloudWebSearchForm`）与桌面端派活工单（Option B 复用本地配置）复用 `pi-web-access` 只读联网搜索；② 为云端 Agent 暴露 `remember`/`search_memories`/`forget_memory` 主动记忆工具（保护手工记忆）；③ 引入 `croner` 与 SQLite Schema v4（`schedules`/`schedule_runs`）落地持久化定时任务与提醒唤醒引擎（5 分钟频率下限、50 条启用上限、15 分钟重启宽限补跑、`/v1/schedules*` 与 `/v1/reminders`、4 个调度工具与 `CloudScheduleManager`）；④ 落地云端对话 `retry`/`edit_resend` 分支回退（`BoundedLog.invalidateHistory` + 全客户端快照同步）、多模态附件上传（`/v1/attachments*`、魔数核验与不可信文档 XML 隔离）及基于 `pi-bridge/documents`（`fflate`/`saxes` + 云端 `unpdf`）与 SQLite Schema v5 FTS5 `trigram`（含短词 `LIKE` 回退）的个人知识库（`/v1/knowledge*`、`search_knowledge`/`read_knowledge_doc`、`CloudKnowledgeManager`、`CloudChatComposer`）。

- **Phase F · 统一 MCP 接入（2026-11-28）**：基于 `@modelcontextprotocol/sdk` 落地 `pi-bridge` `McpClientHost` 与浏览器安全 `pi-bridge/mcp` 子路径（`stdio` / Streamable HTTP / SSE、`readOnlyHint` 权限分类、`allowMcpTools` 策略、128 KB 截断与脱敏）；桌面端落地 `safeStorage` 加密全局配置、只读项目配置发现与 SHA-256 指纹 fail-closed 信任，贯通 `utilityProcess`、云端派活工单与设置页 `McpSettings`；云端落地 SQLite v3 `mcp_servers` 加密表、`/v1/mcp*` REST、远程 HTTP/SSE + 云主机本地 `stdio`（`pi-cloud.service` 兼容 `/opt/pi-cloud/mcp`）、轮次边界热重载及 `@pi-workbench/cloud-ui` `CloudMcpManager`（Web 与桌面 `CloudView` 共享管理）；远端工单 OS/Docker 沙箱按所有者决定不实施并归档至 BACKLOG §4。

- **Phase A–E 整体架构升级与 59 项纯 Bug 修复（2026-11-28）**：
  - **59 项纯代码 Bug 修复**（`8fd5ec1`..`cdd1a28`）：补齐 5 套回归测试，修复 `pi-bridge`、`electron/`、云端栈与渲染层全部确定性缺陷。
  - **Phase A · 安全、SQLite 正规化、运维与自动清理**（`51f7c99`..`33da37f`）：插件全量 SHA-256 与拒软链、`fs:openExternally` 白名单、HTTP CSP/权限 fail-closed、环境变量全量清洗、启动纯自动缓存与日志轮转、远端读工具守卫与脱敏、云端首启口令/IPv6 `/64` 限流/PHC scrypt/Cookie CSRF/WS 背压/SQLite `user_version` 迁移与记忆入库、锁传递依赖不可变发布与热备。
  - **Phase B · 性能瘦身、后台休眠、排版与宽度持久化**（`1e390ae`..`e832c4b`）：Cloud Web 去除 10.3 MB CJK 字体（`web-dist` 18.49 → 8.11 MiB）+ br/gzip + 移动端适配；非活跃工作区 `display: none` 休眠 DOM/PDF/FS 而不中断后台 Agent 与 PTY；消除级联重渲染、懒加载 KaTeX/Terminal、移除 `quickjs-eval.wasm`、热路径 O(1)；面板宽度持久化、错误 Toast 8s 悬停/聚焦暂停、Paper & Ink 功能文字底线抬至 `≥ 12px`。
  - **Phase C · 6 大手写底层替换**（`7c4d4fe`..`5c54329`）：`fflate`（ZIP64/CRC32）+ `saxes`（XML）、`https/socks-proxy-agent`（HTTP/HTTPS/SOCKS4/5）、`chokidar` v4、Monaco `createDiffEditor` + `fast-diff`、`web-tree-sitter` WASM AST（9 种语言按需分发）、`@base-ui/react` + `@floating-ui/react` + `cmdk`。
  - **Phase D · 底座统一、上帝文件拆解与门禁升级**（`75388d9`..`771ff47`）：Zustand v5 + `<WorkspaceStoresProvider>`、抽离 `@pi-workbench/ui` 与 `@pi-workbench/i18n`（`i18next` 覆盖三端，Cloud Web 支持中英切换）、去重 `CloudView` 与 Cloud Web、`pi-bridge` NodeNext + 子路径 + 统一 `atomic-json`、单源 Typed IPC 契约（`electron/ipc/contract.ts` + esbuild `preload.cjs`）、拆解 `AgentManager`（`SessionController`/`SessionRepository`）与 `ChatPanel`/`useChatPanelState`（`chatTurnController` + 5 子组件）、`eslint . --max-warnings 0`（`no-explicit-any` + `no-floating-promises`）+ AST 设计系统测试 + Playwright `_electron` 冒烟 E2E。
  - **Phase E · `utilityProcess` 进程隔离与原生多 `BrowserWindow` 拆窗**（`fa3dd73`..`788e379`）：Agent 与工作区插件迁入独立 `utilityProcess`（受控凭证 RPC、直连 `MessagePort` 流式、崩溃自愈与 `childRegistry` 集成）；面板拆窗彻底告别 `about:blank` Portal，改为原生子 `BrowserWindow` + `panel:detach`/`panel:dock`/`sync:broadcast` 跨窗桥（主窗收托盘拆窗保留、关窗回位、重启回位仅保留宽度，修订 ADR-001）。

- **全局代码与文档清理（2026-11-28）**：移除无引用遗留模块（`electron/window-morph.ts`、`electron/text-sanitize.ts`）、孤立 IPC（`git:listAllWorktrees`）、8 个死 i18n 文案键与 3 份早期云端可行性/PoC 报告，修复 27 处文档断链并同步全仓 `README` / 架构 / 运维文档。
- **D-01 两目录模型与便携 zip（2026-11-27）**：统一「程序安装目录 + `<appData>/pi-workbench` 唯一数据目录」（含更新缓存收口与旧安装目录无损迁移）、瘦身 `build/installer.nsh` 并移除 `installer-manifest` 脚本、设置页新增「打开数据目录」，Windows 发布同时产出 Setup `.exe` 与免安装 Portable `.zip`。
- **Phase 0–2 深度整改（2026-11-27）**：完成 12 项 P0 安全漏洞与数据防丢止血；完成前端瘦身、`packages/cloud-ui` 共享包抽离与云端 `node:sqlite` 持久化；完成 `worker_threads` 文档/地图卸载、`AgentManager` 拆分与 `deriveMessages` 单一聊天渲染投影、Zod IPC/云端协议校验与能力协商、原生 `titleBarOverlay` + 取消启动形变 + A11y / `RepoMapCanvas` / 虚拟化优化、ESLint `jsx-a11y` + 边界/AST 规则、全仓 `src/components/` 与 `tests/` 按域目录重组及 `DESIGN_SYSTEM.md` 瘦身。

- **v0.1 ~ v0.7.9**：本地 Agent 工作台——编辑器 / 会话与分支 / 终端 / Git 与工作树 / 阅读视图 / 面板拆窗 / 托盘常驻 / 自动更新与三平台发布。
- **v0.8.0 ~ v0.9.1**：云端 Agent 的 Hermes 实现（配对、会话与 SSE、审批闭环、内嵌控制台、任务与媒体、云端工作区派活 H3），**已整体移除**（代码与文档都不在仓库里，需要考古看 `git log`）。
- **0.13.0**：回归纯净本地优先 Agent 开发工作台——彻底移除内置云端 Agent 全栈代码（`apps/cloud`、`packages/cloud-ui`、`electron/cloud`、云端 IPC/视图/词条与 `cloud-release.yml`），恢复严格 fail-closed 媒体权限，新增 `cloud-agent-v2-removed` 升级一次性磁盘清理迁移（安全清理旧配对凭据、工单目录与云附件缓存），同步精简依赖（移除 `croner` / `ws`）与全仓文档。
- **0.12.5**：云端 Agent 深度迭代与桌面端全面对齐发版——新增持续陪伴 AI 模式（本地 ONNX 语义记忆、主动关怀与锁屏脱敏、活态状态/角色日记、STT/TTS 语音消息与角色级覆写、轻量表情/书签反应、`<<SPLIT>>` 多气泡连发聚合）、全局/按角色 `USER.md` 用户档案与对话式角色创建向导、云端 Skills 全生命周期在线管理（`SKILL.md`/附属文件编辑、`.zip` 导入、按角色启停与显式运行时重启）、Pi SDK 原生 `bash`（按角色 `capabilities.bash` 开关与 Sub-Agent 交集继承）、24K 上下文预算与 3K 易变层保底、定时任务连续失败自动暂停并唤醒创建角色主动汇报、7 天附件/语音缓存自动清理、桌面端语音录制放行与高危附件经活跃云端 Agent 初检放行、终端派活 `CloudTaskRunner` 迁入独立 Electron `utilityProcess` 进程隔离，以及双端共享 `CloudChatPane` 与服务端/IPC 模块化重构。
- **0.12.4**：云端个人助理全能力与双端全面对齐发版——集成云端联网搜索、主动记忆工具、持久化定时调度与提醒、多模态附件与 FTS5 个人知识库（含全文阅读与笔记编辑）、MCP 外部写操作分级审批闸门、隔离后台 Sub-Agent、自有客户端主动通知/PWA Web Push/桌面原生云端通知、多角色独立对话与后台专家委派，以及 Schema v11 多角色隔离加固、`bootId` 重连保护、同供应商切模型免重填 Key、在线改密与 5 条新桌面云端 IPC（连通性测试/撤销授权/附件管理与缩略图代理）。
- **0.12.3**：修复 Agent 与插件独立 `utilityProcess` 未遵循系统代理导致代理环境下模型对话 / 联网搜索 / 远程 MCP 报 `fetch failed` 的问题（抽取零静态 Electron 依赖的 `electron/proxy-fetch.ts`，在子进程按需加载 `electron.net.fetch` 并默认 `credentials: 'omit'` 隔离 Cookie、保留回环直连，并经 `sync-state` / `sync-proxy` 在设置页保存后即时热切换）。
- **0.12.2**：修复 Windows 历史 `/allusers`（`HKLM`）安装升级时 NSIS `$APPDATA` 误落 `C:\ProgramData\pi-workbench` 的问题（`build/installer.nsh` 全钩子显式切 `SetShellVarContext current` 并按 `$installMode` 恢复，顺手回收旧残留）；在 `customUnInstall` 升级分支补齐二次数据抢救纵深防御，并调整 `migrateLegacyInstallDirSync` 合并优先级（更新的 `installDir` 优先于暂存目录）。
- **0.12.1**：紧急修复打包版启动缺失 `app.asar/node_modules/@pi-workbench/i18n` 问题；在 Windows NSIS 安装器 `customInit` 与 `migrateLegacyInstallDirSync` 中增加 `.pending-legacy-migration` 旧数据抢救逻辑（确保直接覆盖损坏的 `0.12.0` 零数据丢失）；将打包 E2E 隔离至仓库外 `os.tmpdir()` 执行，彻底杜绝父目录 `node_modules` 穿透。
- **0.12.0**：严格两目录模型 + Windows 免安装便携 `.zip`（含 ≤0.11.2 旧数据无损迁移）；59 项全栈 Bug 修复；Phase A–E 架构升级（安全边界与自动缓存维护、云端 SQLite v3 关系化与记忆入库、Cloud Web 瘦身至 8.11 MiB + 中英切换、后台工作区休眠不中断 Agent、面板宽度持久化与错误 Toast 悬停暂停、6 大手写底层替换、Zustand 5 / `@pi-workbench/{ui,i18n,cloud-ui}` / 单源 Typed IPC / `eslint --max-warnings 0` / Playwright `_electron` 冒烟、Agent `utilityProcess` 进程隔离与原生多 `BrowserWindow` 拆窗）；Phase F 统一 MCP 接入（桌面全局加密 + 项目级 SHA-256 信任 + 派活工单继承 + 云端远程/本地 `stdio` MCP 与双端共享管理 UI）。
- **0.11.2**：云端 Agent 全面进阶（P0 真派活闭环 + P1 全部落地：脱敏 diff 按需审查、多端已读同步与托盘角标、持久记忆压缩前抽取 / 梦境整理 / `AGENTS.md` 与 `SOUL.md` 双端可视化编辑、运行中工单直发追加指令、停滞看门狗与全站并发上限 8、改动清单 `attention` 分组与密钥位置告警、工单 worktree 独立 `pre-push` 守卫、离线期汇报汇总）；供应商设置接入独立 `models.dev` 富数据与目录自动刷新 / `PI_OFFLINE` 开关，修复 Google / xAI 无效 Key 400 误判；补齐压缩进行中状态与压缩期排队、上下文覆写同步已有会话与高并发派单竞态修复。
- **0.11.1**：新增「使用系统代理」热生效开关（主进程 `globalThis.fetch` 按开关走 Electron `net.fetch`）；修复远端模型目录缓存未加载与 D12/D26 下架过滤、配置校验放行远端新增模型，修正 Google（`x-goog-api-key`）与 Anthropic（`/v1/models`）Key 探测；合入 0.11.0 后 17 项安全边界、拆窗/终端流、pi-bridge 运行时与云端会话登出加固。
- **0.11.0**：模型配置改为固定供应商预设——8 家内置 provider（OpenAI / Anthropic / Google / xAI / DeepSeek / 小米 MiMo / 小米 Token 套餐 / OpenAI Codex），模型能力与协议来自 Pi catalog（内置快照 + pi.dev 增量），凭证改为 `config/credentials.json`（safeStorage）并支持 OAuth 登录（浏览器回调 / 设备码 / 粘贴回调地址），容量可按模型向下调且轮次边界生效；删除自定义端点链路（`apiConfig:*` IPC、dev 代理、`model-capabilities`），旧 `api-config.json` 首启迁移并归档 `.legacy`。
- **0.10.0**：移除云端 Agent 的桌面层 / 派活 / 网关插件 / 相关文档与文案，主线只保留本地 Agent 能力；`electron/approval-broker.ts` 与 pi-bridge 的审批 / 计划扩展保留，供下一代云端服务复用；升级首启清掉旧版留下的凭据类残留（`electron/legacy-cleanup.ts`，幂等 + 失败可重试）。

---

**维护者**: Pi Workbench Team
**最后更新**: 2026-12-14（0.13.0 发版）
