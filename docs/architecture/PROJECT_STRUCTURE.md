# 项目结构

> **面向**：需要找文件、查 IPC 频道、了解进程模型与数据流的人
> **什么时候读**：新增模块 / 频道、接手陌生代码、写设计文档之前
> **什么时候要改**：目录、频道、进程模型或关键数据流变化时

**最后更新**: 2026-12-03

---

## 1. 技术栈

| 层级 | 技术 | 版本 |
|---|---|---|
| 桌面框架 | Electron | 44.9.1（Node 24） |
| 渲染进程 | React + TypeScript | 19 / 5.9 |
| 构建 | Vite | 5.4 |
| 状态管理 | Zustand | 5.1 |
| 编辑器 | Monaco Editor | 0.57 |
| 样式 | TailwindCSS | 3.4 |
| 多语言 | i18next / react-i18next | 27 / 18 |
| Agent SDK | @earendil-works/pi-coding-agent | 1.3 |
| 测试 | Vitest + Playwright (`_electron`) | 2.1 / 1.65 |

---

## 2. 目录结构

```
pi-workbench/
├── electron/                     # Electron 主进程
│   ├── main.ts                   # 启动、窗口与生命周期装配
│   ├── preload.cts               # contextBridge（由 scripts/build-preload.mjs 经 esbuild 打包为 CommonJS preload.cjs）
│   ├── app-paths.ts              # 严格两目录模型（安装目录 + <appData>/pi-workbench，便携版退回单目录）
│   ├── workspace-trust.ts        # 工作区信任与路径包含（lstat/readlink/realpath 防悬挂软链）
│   ├── path-safety.ts            # 纯 Node 路径安全工具（Worker 可复用，不引 electron）
│   ├── worker-runner.ts          # 轻量 worker_threads 执行器（文档解析 / 仓库地图卸载）
│   ├── ipc/                      # 按域注册 IPC + contract.ts（单一 IPC 契约）+ schemas.ts（高危入参 Zod 校验）
│   ├── documents/                # 文档解析（零依赖，documents-worker.ts 跑在 worker_threads）
│   │   ├── zip.ts                # node:zlib 手写 ZIP 中央目录（不引第三方）
│   │   ├── xml.ts                # 流式 XML 扇描（不建 DOM）
│   │   ├── ooxml.ts              # docx / xlsx / pptx / odt / epub 解析（同时出 Agent 文本与预览块）
│   │   ├── pdf.ts                # pdfjs legacy build 取文本（不依赖 canvas）
│   │   ├── detect.ts             # 按魔数判类型（不信扩展名）
│   │   ├── extract.ts            # Agent 侧文本抽取（截断 / 扫描页收集）
│   │   ├── agent-read.ts         # read 工具的文档分支（魔数分流 + 降级）
│   │   ├── preview.ts            # 只读预览模型（工作表 / 幻灯片 / 章节 / 块）
│   │   └── render-bridge.ts      # 扫描页渲染：主进程发字节，渲染进程回图片
│   ├── agent-registry.ts         # 按工作区登记 Agent 实例
│   ├── shutdown.ts               # 退出编排：分步超时清理 + 退出看门狗（强制 exit）
│   ├── child-registry.ts         # 子进程登记与进程树回收（taskkill /T）
│   ├── async-utils.ts            # 主进程超时工具（与 pi-bridge 同语义）
│   ├── approval-broker.ts        # 工具审批挂起 / 超时 / 取消
│   ├── notifications.ts          # 桌面通知路由（前台抑制）
│   ├── terminal-manager.ts       # PTY、输出缓冲与日志轮转
│   ├── plugin-manager.ts         # 工作区插件加载与钩子
│   ├── draft-store.ts            # 崩溃恢复草稿
│   ├── workspace-store.ts        # 最近工作区元数据（node:sqlite 单存储）
│   ├── watch-batcher.ts          # 文件监听事件批量合并
│   ├── watch-filter.ts           # 监听忽略规则
│   ├── atomic-json.ts            # 原子写 + .bak 恢复
│   ├── logger.ts                 # 主进程文件日志
│   ├── updater.ts                # 自动更新
│   ├── app-protocol.ts           # 自定义 scheme（pw-file:// 等）注册
│   ├── external-links.ts         # 外链协议白名单（https / http / mailto）
│   ├── scheme-privileges.ts      # 自定义 scheme 权限声明
│   ├── file-protocol.ts          # 文件预览协议（图片 / PDF / 媒体）
│   ├── aux-window.ts             # 辅助窗口（纯 DOM Portal，不继承 preload；原生 titleBarOverlay）
│   ├── boot-window.ts            # 主窗口启动管理器（即时目标尺寸打开，无形变动画）
│   ├── git-cache.ts              # Git 命令结果缓存
│   ├── git-worktrees.ts          # 会话工作树与 session-git.json
│   ├── worktree-coordinator.ts   # 工作树切换在轮次边界生效
│   ├── worktree-deps.ts          # 链接工作树依赖探测与安装（默认关闭自动安装）
│   ├── repo-map.ts               # 仓库地图：Git 跟踪文件 → 职责事实表（repo-map-worker.ts 卸载扫描）
│   ├── repo-map-canvas.ts        # 画布布局落盘（repo-map-canvas.json，读 + 清洗 + 原子写）
│   ├── repo-watcher.ts           # 仓库状态监听
│   ├── repo-sync.ts              # 分支拉取 / 同步
│   ├── repo-autofetch.ts         # 定时 fetch
│   ├── github-auth.ts            # GitHub 凭据读取
│   ├── github-oauth.ts           # OAuth 回调
│   ├── github-device-login.ts    # 设备码登录
│   ├── github-app.ts             # GitHub 设置装配
│   ├── secret-crypto.ts          # safeStorage 加解密封装
│   ├── mcp-store.ts              # 桌面全局 MCP 配置（safeStorage 加密）+ 项目级 MCP 发现与 SHA-256 信任钉住
│   ├── agent-config-key.ts       # 模型配置 key 解析
│   ├── legacy-paths.ts           # 旧版本路径回收
│   ├── shell-refresh.ts          # 安装后刷新 shell 缓存
│   ├── tsconfig.json             # 主进程构建（ESM）
│   └── tsconfig.preload.json     # preload 构建（CommonJS）
│
├── src/                          # React 渲染进程
│   ├── components/               # 按业务域分组（10 个子目录）
│   │   ├── chat/                 # AgentMarkdown / AgentTrace / ApprovalCard / Chat* / SessionTabs / ToolResultViewer
│   │   ├── cloud/                # CloudStatusIndicator / CloudTraceSection / CloudView / TaskResultSection
│   │   ├── editor/               # DiffViewer / EditorTabs / FileView / HtmlPreview / MarkdownReadingView / MediaView / MonacoEditor / OfficeDocumentView / PdfReadingView / TerminalPanel
│   │   ├── files/                # FileExplorer
│   │   ├── git/                  # CommitDetailView / GitView / WorktreeChip
│   │   ├── panels/               # PanelContextMenu / PanelDragHandle / PanelSlot / PanelWindowFrame
│   │   ├── repo-map/             # RepoMapCanvas / RepoMapMinimap / RepoMapNodeCard / WorkspacePanel
│   │   ├── settings/             # GithubSettings / McpSettings / ProviderAuthPanel / ProviderSettings / Settings / UpdateDialog / UpdateStatusIndicator / WebSearchSettings
│   │   ├── ui/                   # ui / patterns / BrandSeal / BootScreen / DialogHost / ErrorBoundary / SelectionQuoteButton / Toast / VirtualRows / WindowControls / StreamdownView / StreamingTranscript / IPCDebug
│   │   └── workspace/            # CommandPalette / WelcomeScreen / WorkspacePickerDialog / WorkspaceView
│   ├── store/                    # 每个功能域一个 store（16 个）
│   │   ├── approvalStore.ts      # 待审批请求
│   │   ├── chatStore.ts          # 消息、草稿、附件、排队、用量
│   │   ├── dialogStore.ts        # 确认 / 输入对话框
│   │   ├── diffStore.ts          # Diff 查看器（按工作区隔离）
│   │   ├── editorStore.ts        # 标签页、当前文件、脏标记、面板开关（按工作区隔离）
│   │   ├── gitStore.ts           # Git 视图状态（分支 / 提交 / 工作树）
│   │   ├── repoMapStore.ts       # 仓库地图扫描结果（按工作区缓存 / 按需补描述）
│   │   ├── panelStore.ts         # 可停靠 / 可拖出面板的布局状态
│   │   ├── i18nStore.ts          # 语言
│   │   ├── selectionStore.ts     # 编辑器选区片段
│   │   ├── sessionStore.ts       # 会话标签与运行状态（按工作区隔离）
│   │   ├── settingsStore.ts      # 自动保存、默认模式、通知、快捷键
│   │   ├── terminalStore.ts      # 终端开关、缓冲区与会话归属
│   │   ├── themeStore.ts         # Paper / Ink 主题
│   │   ├── toastStore.ts         # 全局 Toast（组件外也可调用）
│   │   ├── updaterStore.ts       # 更新状态
│   │   └── workspaceStore.ts     # 当前工作区 + 最近打开列表
│   ├── workspace/
│   │   ├── WorkspaceScope.tsx    # 让深层组件知道所属工作区
│   │   ├── MarkdownLinkScope.tsx # 链接作用域（外链 / 锚点 / 仓库文件分发）
│   │   ├── linkTarget.ts         # 链接目标判定与信任校验
│   │   ├── quoteSelection.ts     # 划词选区取值与长度上限
│   │   ├── chatAttachments.ts    # 附件 ↔ 上下文条目的唯一映射（发送 / 插话 / 重发）
│   │   ├── editorTabs.ts         # 编辑器标签落盘
│   │   └── repoMapCanvas.ts      # 底层画布布局的读取与防抖落盘（上浮链状态不落盘）
│   ├── theme/tokens.ts           # 从 CSS 变量读取颜色（Monaco / xterm）
│   ├── hooks/                     # chatScroll（聊天贴底）/ useVirtualRows / useChatSessions / useChatPanelState / useRevertEdits
│   ├── utils/                    # 文件路径/树、快捷键、符号、图片、Markdown、剪贴板、diff 回退
│   │                             # 仓库地图：repoMapText（文案）/ repoMapLayout（底层 + 上浮链 + 层级深度）
│   │                             # repoMapCanvasState（落盘形状与迁移）/ repoMapLod
│   ├── api/
│   │   ├── index.ts              # IPC 封装 + Web dev mock
│   │   ├── piAgentAPI.ts         # Agent 调用（Electron IPC / Web SSE 桥接）
│   │   ├── chatContext.ts        # 上下文块拼装
│   │   ├── documentRender.ts     # 扫描页渲染桥（渲染进程侧）
│   │   ├── rendererLog.ts        # 渲染进程日志上报
│   │   └── diff.ts               # 行级 Diff 算法
│   ├── types/
│   │   ├── electron.d.ts         # window.electronAPI 与 IPC 结果类型
│   │   ├── navigation.ts         # 顶层视图 AppView
│   │   └── index.ts              # 编辑器通用类型
│   └── i18n/                     # 中英文文案与错误本地化
│
├── tests/                        # Vitest 单元/组件测试（agent / cloud / electron / git / ui / utils）+ e2e/electron-smoke.mjs（Playwright 冒烟）
│
├── packages/
│   ├── ui/                       # 桌面端与云端 Web 共享 Paper & Ink 基础 UI（@pi-workbench/ui，零桌面 store / Electron 依赖）
│   │   └── src/                  # primitives / patterns / BrandSeal / StreamdownView / StreamingTranscript / chatScroll / shikiHighlighter
│   ├── i18n/                     # 类型安全 i18next 词条与错误目录（@pi-workbench/i18n，供桌面端渲染层、主进程与云端 Web 共用）
│   │   └── src/                  # resources / errors / index
│   └── cloud-ui/                 # 桌面端与云端 Web 共享云端业务 UI（@pi-workbench/cloud-ui，基于 @pi-workbench/ui & @pi-workbench/i18n）
│       └── src/                  # types / format / frameReducer / transport / hooks / cloudAudioPlayer / primitives（再导出）/ cards / CloudChatPane / CloudChatMessageRow / CloudProactivePanel / Cloud* 组件（含 CloudRoleSidebar / CloudRoleEditorModal / CloudRoleWizardPanel / CloudRoleAvatarIcon / CloudMcpManager / CloudSkillsManager / CloudWebSearchForm / CloudScheduleManager / CloudKnowledgeManager / CloudChatComposer / CloudApprovalCard / CloudSubtaskPanel / CloudSessionControls / CloudNotificationSettings / CloudEmbeddingSettings / CloudVoiceSettings / CloudMessageExtras）
│
├── apps/cloud/                   # 云端服务（npm workspace，不依赖 Electron）
│   ├── src/
│   │   ├── main.ts               # 装配：存储 / 多角色会话池 / 陪伴心跳与语音 / 本地向量 / 审批代理 / 后台 Sub-Agent / 推送通知 / 调度器 / 附件与知识库 / 派活器 / 两条 WS / 静态客户端
│   │   ├── config.ts             # 环境变量（PI_CLOUD_*），加密 key 与 cookie secret 必填
│   │   ├── utils/                # 共享工具（atomic-text.ts / text-normalize.ts / workspaces.ts）
│   │   ├── companion/            # 陪伴模式主动关心心跳（proactive-engine.ts，5 道硬护栏，锁屏脱敏推送）与语音 STT/TTS 服务（voice-service.ts，7 天/200 MiB LRU 清理）
│   │   ├── memory/               # 结构化记忆、陪伴空闲抽取、近期状态、角色日记、梦境整理与本地 ONNX 向量工作线程（embedding-service.ts / embedding-worker.ts；24K 上下文预算 + 3K 易变层保底）
│   │   ├── roles/                # 多角色能力编译与只读交集（role-policy.ts）、独立磁盘资产 role.json/SOUL.md/USER.md/EXAMPLES.md/sessions 原子读写与启动同步（role-files.ts）及对话式新建角色临时会话向导（role-wizard.ts）
│   │   ├── http/                 # Router、route-context.ts、按域拆分的 routes/{auth-device,memory-knowledge,tools-ops,roles-session}-routes.ts、Web 客户端与 PWA 静态托管
│   │   ├── mcp/                  # 云端 MCP 配置加密存储、脱敏、连接测试与输出脱敏
│   │   ├── skills/               # 云端 Skills 文件系统真值服务（skill-service.ts：内置/自定义/Agent 扫描、SKILL.md 与附属文件 CRUD、.zip 技能包安全导入与 Zip Bomb/软链/越界防护）
│   │   ├── notifications/        # 自有客户端主动通知与 Web Push 分发服务（@block65/webcrypto-web-push + 加密 ES256 VAPID + 免打扰与 404/410 清理）
│   │   ├── scheduler/            # croner 持久化定时任务与提醒调度器（宽限补跑 + 5 分钟下限护栏 + 连续失败自动暂停熔断并唤醒所属角色汇报 + main/subagent 模式 + 分角色路由）
│   │   ├── subagent/             # 后台轻量 Sub-Agent 运行器（SessionManager.inMemory 隔离、多角色专家点名、目标角色 Skill + skillsOnly read 继承与 caller ∩ target bash 交集、多轮 StallWatchdog、partialReport 降级、长报告自动入库、subagent-event 防抖聚合唤醒）
│   │   ├── knowledge/            # 多模态附件存储（图片/文档/音频转写，7 天自动清理与删角色级联清理）、文档分块、unpdf PDF 提取与 FTS5 知识库读写服务
│   │   ├── ws/                   # hub.ts（双通道、seq/ack/resume、outbox）+ unread-tracker.ts + client-handler.ts + device-handler.ts
│   │   ├── tasks/                # 工单状态机、授权强制点、派活器
│   │   ├── agent/                # 多角色会话池（session-pool.ts LRU 6）、cloud-session.ts（拆出 prompt-markers.ts / tool-result.ts / session-history.ts；18 个内置工具含 Pi SDK 原生 bash 按角色开关控制与沙盒 read-guard.ts + 陪伴模式连发合并/分气泡/主动关心隐藏轮次 + pi-web-access 联网只读工具 + 云端 MCP + CloudApprovalBroker 外部写审批 + 会话控制与导出）
│   │   ├── auth/                 # scrypt 口令、token 哈希、限速熔断、cookie
│   │   ├── secure/               # AES-256-GCM 配置加密
│   │   └── store/                # Node 24 node:sqlite (WAL Schema v15：拆出 types.ts / mappers.ts / migrations.ts / statements.ts + store.ts，含 tasks.work_unit_id/dispatched_at、attachments.role_id、schedules.consecutive_failures、tool_approval_policies.server_id 及热路径索引)
│   ├── web-src/                  # Web 控制台与 PWA 源码（React + Tailwind + @pi-workbench/cloud-ui + manifest.webmanifest/sw.js/icons，本地 Vite 构建到 web-dist/）
│   └── deploy/                   # systemd 单元（NODE_OPTIONS=--max-old-space-size=640）、Caddy 片段（含 /v1/attachments* 与 /v1/knowledge* 25MB 路由）、每日备份（排除 ./models 与 ./voice-cache）、按需拉取更新脚本
│
├── electron/cloud/               # 终端执行器（device agent），主进程协调 + 独立 utilityProcess 承载工单 Agent
│   ├── device-agent.ts           # /device/ws、心跳、重连、离线队列、G6 恢复
│   ├── task-runner.ts            # 单元 worktree + 工单会话调度（含桌面联网只读工具透传、崩溃 interrupted 结算与自愈）+ 里程碑/结果回流
│   ├── task-agent-protocol.ts    # 工单执行器 utilityProcess 通信协议（零 electron 依赖）
│   ├── task-agent-worker.ts      # 独立 utilityProcess 宿主（承载 Pi SDK AgentManager、task-guard、ask_cloud RPC 与 MCP 子进程隔离）
│   ├── task-agent-client.ts      # 主进程 utilityProcess 代理客户端（safeStorage 凭证 RPC、轨迹回传与退出崩溃回收）
│   ├── task-guard.ts             # 工具守卫（fail-closed：越界写、git push、curl|sh、越界 rm -rf、复合命令拆解与只读 MCP 白名单）
│   ├── client-link.ts            # 桌面端云端页的客户端通道（token 留在主进程）
│   ├── link-store.ts             # 配对凭据（safeStorage 加密）
│   └── inventory.ts              # 工作区上报清单（路径 / remote / 默认分支）
│
├── pi-bridge/                    # Agent 桥接层（主进程内运行；子路径导出：. / protocol / presets / images / atomic-json / mcp / web-search / documents）
│   ├── src/
│   │   ├── agent-manager.ts      # 会话协调入口（拆分出 agent-runtime-types / agent-session-events / agent-title-service / agent-catalog）
│   │   ├── session-controller.ts # 会话控制编排（轮次状态、工作树边界切换、扩展装配）
│   │   ├── session-repository.ts # 会话持久化仓库（头信息读取、打开标签态、列表与清理）
│   │   ├── session-view.ts       # 聊天消息唯一投影（deriveMessages / 持久化 entryId / 聚合 usage）
│   │   ├── protocol.ts           # 子路径入口 `pi-bridge/protocol`（云端协议帧与 Zod 契约）
│   │   ├── presets.ts            # 子路径入口 `pi-bridge/presets`（内置供应商预设）
│   │   ├── images.ts             # 子路径入口 `pi-bridge/images`（图片附件预处理）
│   │   ├── mcp.ts                # 子路径入口 `pi-bridge/mcp`（纯 MCP 类型与脱敏/规范化工具，浏览器安全）
│   │   ├── web-search.ts         # 子路径入口 `pi-bridge/web-search`（联网搜索供应商元数据、校验与配置共享纯逻辑）
│   │   ├── documents.ts          # 子路径入口 `pi-bridge/documents`（纯 Node OOXML/ODT/EPUB/文本抽取器，配可插拔 PDF 后端）
│   │   ├── mcp-host.ts           # 统一 MCP 客户端宿主（stdio / Streamable HTTP / SSE 传输、并行容错同步与测试）
│   │   ├── mcp-extension.ts      # MCP 工具注册到 Pi Agent 的扩展（含 readOnlyHint 与 128 KB 截断）
│   │   ├── environment.ts        # 环境租约（工作区级共享资源）
│   │   ├── model-config.ts       # models.json 读写与 key 插值
│   │   ├── approval-policy.ts    # 会话模式与审批策略
│   │   ├── tool-policy.ts        # 模式对应的工具集
│   │   ├── approval-extension.ts # 审批请求扩展
│   │   ├── plan.ts               # 结构化计划
│   │   ├── cloud-protocol.ts     # 云端协议契约（帧、状态机常量、事件载荷；桌面端/云端/Web 共用）
│   │   ├── plan-extension.ts     # 计划工具扩展
│   │   ├── worktree-extension.ts # 工作树切换工具扩展
│   │   ├── session-extras.ts     # 会话 sidecar（计划、权限）
│   │   ├── session-history.ts    # JSONL 历史解析
│   │   ├── session-branch.ts     # 对话分支（fork）切换
│   │   ├── session-export.ts     # Markdown / HTML / JSONL 导出
│   │   ├── session-title.ts      # 首轮后生成会话标题
│   │   ├── chat-images.ts        # 图片附件预处理
│   │   ├── read-with-documents.ts # 同名覆盖 read：PDF / Office 走文档解析
│   │   ├── tool-results.ts       # 按 toolCallId 读取工具结果
│   │   ├── stall-watchdog.ts     # 无响应看门狗
│   │   ├── async-utils.ts        # 超时与重试工具
│   │   ├── text-utils.ts         # 文本截断 / 上下文块拼装与解析
│   │   ├── atomic-json.ts        # 原子写
│   │   ├── types.ts              # 桥接层类型
│   │   └── index.ts              # 对外导出
│   └── dist/                     # 构建产物（不纳入版本库）
│
├── scripts/                      # 构建与打包脚本（build-preload.mjs / build-cloud-bundle.mjs / build-win-portable.mjs / vite 插件）
├── docs/                         # 项目文档
├── vite.config.ts                # Vite + 仅开发环境的 dev 中间件
├── vitest.config.ts              # Vitest 配置（将 pi-bridge 及子路径直接 alias 到 pi-bridge/src/*.ts）
├── eslint.config.js              # ESLint 严格门禁（--max-warnings 0 / no-explicit-any / no-floating-promises / 边界与色值护栏）
└── package.json                  # scripts / workspaces / electron-builder 配置
```

---

## 3. 进程模型

```
┌────────────────────────── Renderer (no Node) ──────────────────────────┐
│ React + Zustand + Monaco                                                │
│   window.electronAPI  ← contextBridge ← preload.cjs                     │
└───────────────────────────────┬─────────────────────────────────────────┘
                                │ IPC (ipcRenderer.invoke / webContents.send)
┌───────────────────────────────▼─────────────────────────────────────────┐
│ Main Process (Node 24)                                                  │
│   fs / dialog / safeStorage / 文件监听                                    │
│   AgentManager (pi-coding-agent) ── HTTP ──> LLM Provider               │
│   read/write/edit/bash 工具直接作用于工作区                              │
└─────────────────────────────────────────────────────────────────────────┘
```

**安全边界**：渲染进程禁用 `nodeIntegration`、启用 `contextIsolation` 与 `sandbox`；
所有能力经 preload 显式暴露。Agent 只在主进程运行。

**Web 开发模式**（`npm run web:dev`）：没有 Electron 主进程，`vite.config.ts` 中仅 `serve`
生效的中间件提供 `/__pi/agent/{init,chat,chat-stream,abort,dispose}` 与会话列表/标签端点（校验 `Host`/`Origin`、`Content-Type: application/json` 与随机 `X-Pi-Dev-Token`），在 Vite 的 Node 进程中运行同一套 AgentManager；该桥仅用于开发调试，生产不启用。

---

## 4. 关键数据流

### 打开工作区

```
App.openWorkspace
  → api.openDirectoryDialog()
  → api.initWorkspace(path)        # 创建 .pi-workbench/ 与 plugins/
  → api.watchWorkspace(path)
  → api.addRecentWorkspace(path)   # data/workspaces.db
  → WorkspaceView 常驻挂载（每个已打开工作区一份）
  → ChatPanel 读取 providers.json（active provider + 模型）→ agent:initialize
  → agent:sessions:open → 恢复会话消息
```

切换工作区 / 返回首页只切换 `WorkspaceView` 的可见性，不卸载、不重置运行期状态；
关闭工作区标签才释放 Agent、监听与终端，并把标签与草稿留在磁盘供下次恢复。

### 一次对话

```
ChatPanel.handleSubmit
  → piAgentAPI.chat(message) → IPC agent:chat
  → AgentManager.chat → session.prompt()
  → 捕获 write/edit 工具前后的文件内容（FileEdit[]）
  → 返回 { response, edits }
  → ChatPanel: 追加消息；消息内显示变更卡，可逐文件打开 Diff / 还原
```

### 配置与存储

落盘位置、写入者与恢复语义见 [agent/paths-and-storage §3](../agent/paths-and-storage.md)。

---

## 5. IPC 通道（摘要）

| 通道 | 方向 | 用途 |
|---|---|---|
| `dialog:openDirectory` | invoke | 选择工作区 |
| `attachment:pick` | invoke | 选择聊天附件（任意路径 / 任意格式，只回传路径与元信息；图片额外回传 base64） |
| `documents:preview` | invoke | 取 Office / EPUB 的只读预览模型（经 `resolveAllowedFileTarget` 校验） |
| `documents:render-request` | main → renderer | 请求把扫描页字节画成图片（字节随事件下发，渲染层没有路径读能力） |
| `documents:render-result` | invoke | 渲染进程回传图片或失败原因 |
| `fs:readFile` / `writeFile` / `createFile` / `listDirectory` / `exists` / `stat` | invoke | 文件操作（`createFile` 原子独占新建 `flag: 'wx'`） |
| `fs:delete` / `fs:rename` | invoke | 删除 / 重命名 |
| `fs:watch` / `fs:unwatch` | invoke | 工作区递归监听 |
| `fs:changed` | main → renderer | 文件变化事件（300ms 批量） |
| `app:getSettings` / `saveSettings` | invoke | 应用设置 |
| `app:openDataDir` | invoke | 在系统文件管理器中打开数据目录 |
| `app:getRecentWorkspaces` / `addRecentWorkspace` | invoke | 最近工作区（只返回仍然存在的目录） |
| `app:hasActiveWork` | invoke | 更新安装前的忙碌检查 |
| `workspace:init` / `dispose` / `searchFiles` / `editorTabs:*` | invoke | 工作区生命周期与标签 |
| `repo-map:scan` / `repo-map:describe` | invoke | 仓库地图扫描 / 降级模式下补齐描述（只读，缓存写在工作区 `.pi-workbench/`） |
| `repo-map:canvas:get` / `repo-map:canvas:set` | invoke | 画布布局读写（`.pi-workbench/repo-map-canvas.json`，写前清洗坐标与路径键） |
| `providers:list` / `setActive` / `setOverrides` / `refresh` | invoke | 供应商列表、切换、容量下调、目录刷新 |
| `providers:setApiKey` / `forget` / `login` / `authAnswer` / `cancelLogin` | invoke | 凭证录入、移除、OAuth 登录与交互 |
| `providers:auth-event` | event | 登录过程中的提示 / 授权链接 / 设备码 / 需要输入 / 结果 |
| `agent:initialize` / `chat` / `abort` / `dispose` / `steer` | invoke | Agent 生命周期与运行控制 |
| `agent:sessions:*` / `agent:plan:*` / `agent:tool-result:*` | invoke | 会话、计划、工具结果 |
| `agent:stream` / `agent:session-title` | main → renderer | 流式事件与会话标题 |
| `agent:approval-request` / `approval-resolved` | main → renderer | 审批请求与解除 |
| `terminal:create` / `write` / `resize` / `close` / `flush` | invoke | 终端 PTY |
| `plugins:list` / `invoke` / `reload` / `setEnabled` | invoke | 工作台插件 |
| `draft:save` / `delete` / `list` / `clear` | invoke | 崩溃恢复草稿 |
| `log:renderer` | invoke | 渲染进程日志 |
| `update:check` / `download` / `install` / `getState` / `openDownload` | invoke | 自动更新 |
| `update:status` | main → renderer | 更新进度事件 |
| `window:minimize` / `toggleMaximize` / `close` / `isMaximized` | invoke | 窗口控制（原生 `titleBarOverlay` 不可用时的回退） |
| `window:maximized-changed` | main → renderer | 最大化状态变化 |
| `git:*`（21 invoke + 2 推送） | invoke / main → renderer | 工作树、只读历史、分支 / 提交、工作树依赖安装；见 [git-and-worktrees §3](../agent/git-and-worktrees.md) |
| `github:*`（7 invoke + 1 推送） | invoke / main → renderer | GitHub OAuth（设备码 / 回调）、登录状态、账号配置 |
| `aux:*`（4 invoke + 1 推送） | invoke / main → renderer | 可停见面板的辅助窗口（拖动起点、拆出位置、窗口命令、状态、关闭事件）；handler 注册在 `electron/aux-window.ts` |
| `shell:openExternal` | invoke | 外部链接（https / http / mailto）交系统浏览器；白名单在 `electron/external-links.ts` |
| `clipboard:writeText` | invoke | 写系统剪贴板（`pw-app://` 下 `navigator.clipboard` 不可用） |
| `webSearch:get` / `save` | invoke | 联网搜索供应商与 Key（`safeStorage` 加密） |
| `mcp:list` / `saveGlobal` / `deleteGlobal` / `approveProject` / `test` / `statuses` | invoke | 桌面全局与项目级 MCP 服务器管理、信任审批、连接测试与运行状态 |
| `cloud:linkStatus` / `testConnection` / `pair` / `unlink` / `reconnect` / `refreshWorkspaces` / `listWorkspaces` | invoke | 云端配对前连通性测试、配对与终端执行器状态 |
| `cloud:getConfig` / `saveConfig` / `fetchModels` / `authorizations:revoke` | invoke | 云端模型配置（主进程代理，同供应商切模型免重填 Key）与撤销派活授权 |
| `cloud:mcp:list` / `save` / `delete` / `test` | invoke | 云端 MCP 服务器管理与测试（主进程代理，凭据不进渲染层） |
| `cloud:skills:list` / `get` / `save` / `readFile` / `saveFile` / `deleteFile` / `importZip` / `delete` · `cloud:runtime:restart` | invoke | 云端 Skills 与附属文件 CRUD、`.zip` 技能包导入及显式 Agent 运行时重启（主进程代理） |
| `cloud:webSearch:get` / `save` | invoke | 云端联网搜索配置读写（主进程代理，Key 不进渲染层） |
| `cloud:schedules:list` / `create` / `update` / `delete` / `runNow` / `runs` | invoke | 云端定时任务与提醒管理与运行日志查询 |
| `cloud:attachments:upload` / `delete` / `open` / `reveal` / `thumbnail` / `audioUrl` | invoke | 云端对话附件上传（含音频与 `roleId`）、取消清理、主进程鉴权下载至缓存打开（高危可执行/脚本默认拦截并支持交由活跃云端 Agent 初检、文件夹定位或显式放行）与图片/音频 DataURL 代理（HTTP/缓存逻辑拆至 `electron/ipc/cloud-http.ts`） |
| `cloud:knowledge:list` / `read` / `update` / `addNote` / `upload` / `delete` / `search` | invoke | 云端个人知识库条目管理、全文阅读与笔记编辑、文件入库与 FTS5 检索 |
| `cloud:approvals:list` / `respond` / `setPolicy` / `deletePolicy` | invoke | 云端外部写操作审批队列查询、多端确认与逐工具权限覆盖管理 |
| `cloud:subtasks:list` / `get` / `cancel` | invoke | 后台 Sub-Agent 任务列表、完整报告读取与运行中中止 |
| `cloud:session:status` / `history` / `compact` / `setThinking` / `export` | invoke | 云端多角色会话上下文/累计用量统计查询、历史分页检索、手动压缩、思考档位切换与 Markdown 导出（支持 `roleId`） |
| `cloud:notifications:get` / `save` / `deleteSub` / `test` | invoke | 云端主动通知偏好（含陪伴主动关心开关）、免打扰时段、推送设备管理与测试推送 |
| `cloud:roles:list` / `create` / `update` / `delete` / `wizard:turn` / `wizard:reset` | invoke | 云端多角色通讯录、创建/编辑（人设/模式与陪伴配置/语音覆写/两层 USER.md/示例/模型/能力/记忆策略/MCP 范围）、临时对话式新建角色向导、归档与硬删除（同步清理该角色附件，可选删私有记忆） |
| `cloud:roles:livingState:get` / `save` / `diary:list` / `diary:save` / `diary:delete` / `proactiveLogs` / `proactiveCheck` / `reactions:list` / `reactions:toggle` | invoke | 陪伴角色近期状态、角色日记、主动关心审计日志与手动立即检查、消息轻反应管理 |
| `cloud:embedding:get` / `save` / `warmup` / `unload` | invoke | 云端语义记忆向量设置（本地量化 ONNX / 远端 OpenAI 兼容 / 关闭）、预热与释放 |
| `cloud:voice:get` / `save` / `transcribe` / `tts` | invoke | 云端语音 STT/TTS 服务配置、录音转写与按需朗读合成 |
| `cloud:clientOpen` / `clientSend` / `clientClose` / `clientState` | invoke | 云端页的客户端通道（token 留在主进程） |
| `cloud:state` / `cloud:client-frame` / `cloud:client-state` | main → renderer | 执行器状态、云端帧与通道状态 |

---

## 6. 扩展方式

### 新增 IPC

在 `electron/ipc/contract.ts` 登记频道契约（高危入参补 `electron/ipc/schemas.ts` Zod 校验），用 `handleIpc()` 在 `electron/ipc/<域>.ts` 注册（来源校验），再走 `electron/preload.cts` → `src/types/electron.d.ts` → `src/api/index.ts`。四步清单与示例见 [agent/ipc-and-trust §2](../agent/ipc-and-trust.md)。

### 新增组件 / Store

- 组件按业务域放入 `src/components/{chat,cloud,editor,files,git,panels,repo-map,settings,ui,workspace}/`，Tailwind 语义 token 写样式
- 测试按域放入 `tests/{agent,cloud,electron,git,ui,utils}/`
- Store 放 `src/store/`，每个功能域一个；状态更新必须不可变（创建新对象/数组）
- 工作区级状态用 `xxxStoreFor(workspacePath)` 工厂（铁律见 [AGENTS.md §4](../../AGENTS.md)）

### 关闭工作区

`App.closeWorkspace` 会确认未保存文件与运行中任务，然后释放该工作区的 Agent、监听与终端；
`editor-tabs.json`、`chat-tabs.json` 与草稿保留在磁盘，重新打开时恢复。
切换工作区只改变可见性，不重置 store。

---

## 7. 构建产物

| 路径 | 内容 | 是否入库 |
|---|---|---|
| `dist/` | 渲染进程 | 否 |
| `dist-electron/` | 主进程 + esbuild 打包后的 `preload.cjs` | 否 |
| `packages/i18n/dist/` | `@pi-workbench/i18n` 编译产物 | 否（`predev`/`build` 自动生成） |
| `pi-bridge/dist/` | AgentManager 与子路径编译产物 | 否（`predev`/`build` 自动生成） |
| `apps/cloud/web-dist/` | 云端 Web 静态产物 | 否（`build:cloud-web` / `build:cloud` 生成） |
| `release/` | 安装包/解包目录 | 否 |
