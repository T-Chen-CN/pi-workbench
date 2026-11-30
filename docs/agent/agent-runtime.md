# Agent 运行时

> **面向**：要改 Agent 集成、权限审批、计划模式、会话生命周期的人
> **什么时候读**：动 `pi-bridge/`、`electron/approval-broker.ts`、`agent:*` 频道之前
> **什么时候要改**：权限策略矩阵、审批流程、工具白名单、会话持久字段变化时

> Pi Agent 的集成方式、权限与审批（安全边界）、计划模式、会话生命周期、标题与压缩、导出、联网扩展。
> 流式事件与轨迹数据模型见 [AGENT_TRACE](../architecture/AGENT_TRACE.md)；会话记录的真相源见 [ADR-003](../decisions/ADR-003-session-record-single-source.md)。

## 1. 运行位置与进程隔离（Phase E）

- **默认隔离运行（Electron `utilityProcess`）**：每个打开的工作区在独立的 Electron `utilityProcess` 中承载 `AgentRuntimeHost`（`electron/agent-host-worker.ts`，调用 `pi-bridge`），主进程持有实现 `RegisteredAgent` 契约的代理 `electron/agent-host-client.ts`，并将子进程 PID 登记进 `childRegistry`（`group: 'utility'`）以确保退出时整棵进程树可靠回收。
- **系统代理一致性**：主进程通过 `electron/system-proxy.ts`、Agent 与插件 `utilityProcess` 通过共享的 `electron/proxy-fetch.ts`（`installUtilitySystemProxy`，按需加载 Electron `utilityProcess` 原生 `net.fetch` 并默认 `credentials: 'omit'`）统一将非回环 `http(s)` 请求接入 Chromium NetworkService 系统代理；设置页切换 `useSystemProxy` 时主进程立即通过 `sync-state` / `sync-proxy` 热同步至全部活跃子进程，无需重启。
- **高频直连流式通道（`MessagePort`）**：主进程通过 `MessageChannelMain` 建链，将 `port1` 转交给 Agent `utilityProcess`、将 `port2` 经 `agent:stream-port` 直接转交给渲染层 `preload.cts`。流式 token / thinking / tool 轨迹事件由 Agent 进程直推渲染层，**零主进程逐 token 中转**；仅在单测或无头环境未绑定端口时回退 `parentPort` → `agent:stream`。
- **受控宿主 RPC（凭证不越界）**：供应商 API Key 与 OAuth 凭证始终留在主进程的 `safeStorage` 加密存储中，**永不写入环境变量、永不随初始化载荷下发、永不在 utilityProcess 落盘明文**。Agent 进程通过 `CredentialStore` 代理按需走 `host:req`（`credentials:get` / `set` / `delete` / `list` / `has` / `modify`）向主进程请求，并复用主进程的文件锁与 OAuth 刷新互斥锁；模型目录缓存（`modelsStore`）、文档读取（`readDocument`）、工具审批（`requestApproval`）与工作树切换（`onWorktreeSwitch`）同理走受控宿主 RPC。
- **崩溃自愈**：当 Agent `utilityProcess` 异常退出（非主动 `dispose`）时，`AgentHostClient` 立即拒绝在途 RPC、由主进程通过 `approvalBroker.cancelWorkspace` 解除挂起审批、从 `agentRegistry` 原子摘除失效条目并向全部窗口广播 `agent:host-crashed`（渲染层立即释放流式态）；下一次 `ensureWorkspaceAgent()` / `agent:initialize` / `agent:chat` 会自动拉起全新 `utilityProcess` 无缝恢复。
- **回退与调试**：仅当 Electron `utilityProcess` 不可用（纯 Node 单测）或显式设置 `PI_AGENT_IN_PROCESS=1` 时回退主进程内 `AgentManager`；Vite 里的 `devAgentBridge` 仍是仅在 `serve` 生效的调试替身，❌ 禁止用本地 HTTP 服务承载生产 Agent。
- `pi-coding-agent` 内置的 read / write / edit / bash 工具在 Agent `utilityProcess` 内直接操作文件系统，不经过渲染层 IPC —— 这是设计决定，不是漏洞。应用自身（文件树、编辑器、终端）的文件操作仍必须走 IPC。

### 1.1 聊天附件怎么到 Agent

- 用户在输入区附加的文件**不限位置与格式**（桌面 / 其他盘 / 网络盘 / 可移动盘；文本 / PDF / Office / 压缩包 / 音视频）—— 因为附件**不传内容，只传路径**：`buildContextPrompt()` 把绝对路径 + 元信息（大小 / MIME / mtime / 是否在工作区外）写进 `<pi-workbench-context>` 块，Agent 需要时自己用 `read` / `grep` / `bash` 去读。
- 好处：不受上下文窗口、文本解码与二进制探测限制；会话记录不堆整文件内容；Agent 能用自己熟悉的方式跳读、分页、局部检索。
- 例外：**图片**必须走视觉通道（路径对视觉无用），由主进程读 base64 后随请求发送；**选区 / 划词引用**没有可交给 Agent 的文件语义，仍然内联快照（≤40k 字符）。
- 上限：单条消息 **10 个附件**（文件 + 图片合计，`MAX_ATTACHMENTS` / `MAX_IMAGE_COUNT` / `MAX_CHAT_IMAGES` 三处一致）；图片还有单张 10MB、合计 48MB base64 的旧上限。
- 文件路径丢读不到时不会阻断发送：由 Agent 的 `read` 工具报错，错误原文进入工具结果并本地化展示。
- 渲染层始终没有“传任意路径读内容”的能力：`fs:readFile` 仍只服务工作区与 `{appDir}/cache/`（见 [ipc-and-trust §5.1](ipc-and-trust.md)）。

**发送后回显**：用户消息的气泡里会重新显示这些附件与引用（引用块可折叠 / 展开 / 复制，文件显示名 + 大小 + “工作区外”标记）。数据不在渲染层另存一份：上下文块已经在会话记录里，`parseContextBlock()` 从记录把 `quotes` / `files` 解析回 `Message.context`（见 [AGENT_TRACE §5.6.1](../architecture/AGENT_TRACE.md)）。因此刷新 / 重开会话 / 切分支 / 导出都不会掉引用；`rewindToLastUser()` 也会把 `context` 一起交回，编辑重发与重新生成不会丢引用。

插话（steer）、排队重放与普通发送共用同一套映射（`src/workspace/chatAttachments.ts`）：`snippet` 一律当内联引用，文件一律只给路径。历史上插话曾把引用当文件发（正文丢失、生成空路径行），属于已修复缺陷。

### 1.2 PDF / Office 文档的阅读（R-22）

附件只交路径，但**文档类**文件光有路径对模型没用（二进制、PDF 流），所以对内置 `read` 做了一层**同名覆盖**，没有新增第二个工具：

- 实现：`pi-bridge/src/read-with-documents.ts` 以 `read` 这个**同一个名字**注册，参数在原 `path` / `offset` / `limit` 之外补 `pages`（PDF 页码范围）、`sheet`（工作表名）、`slide`（幻灯片范围）。SDK 的同名工具会覆盖内置项，工具表里仍然只有一个 `read`，`READ_ONLY_TOOLS` 不受影响。
- 分流依据是 `electron/documents/detect.ts` 的**魔数**而不是扩展名：`.pdf` 里其实是文本 → 交回内置 read；`.docx` 里其实是 OLE → 给旧格式指引。
- 解析链在 `electron/documents/`（零依赖）：`zip.ts`（`node:zlib` 手写中央目录）→ `xml.ts`（流式扫描，不建 DOM）→ `ooxml.ts`（docx / xlsx / pptx / odt / epub）与 `pdf.ts`（`pdfjs-dist` legacy build 取文本）。
- 扫描件（无文本层）→ 渲染成图片走视觉通道：主进程 `electron/documents/render-bridge.ts` 把字节发给渲染进程（`documents:render-request`），渲染进程用现成的 pdf.js 画成 PNG/JPEG 后回传（`documents:render-result`）。主进程没有 canvas，不在主进程引入原生 canvas 依赖。**不做 OCR**。
- 失败一律降级不阻断轮次：无窗口 / 超时 60s / 文件 > 64MB / 单页渲染失败 → 工具结果里带一句中文说明，正文照常返回。
- 旧格式（`.doc` `.xls` `.ppt` `.wps` …）不解析：OLE 魔数 → 中文提示让用户另存为 `.docx/.xlsx/.pptx`（`legacyOfficeMessage()`）。
- 截断沿用内置约定：`DEFAULT_MAX_LINES = 2000` / 50KB，超出时提示用 `pages="1-20"` 之类继续读。
- 被否方案（别再引入）：`officeparser`（+69MB，重复 pdfjs）· `superdoc` / OnlyOffice（AGPL）· `Univer`（付费 file IO）· SheetJS（CVE-2023-30533）· `tesseract.js`（不做 OCR）· `@napi-rs/canvas`（38MB 原生 canvas）· `mammoth` · `docx-preview`（自带字体与白纸背景，与主题打架）· LibreOffice（禁子进程 / 未安装）。

## 2. 权限模型（安全边界，改这里等于改安全策略）

两级概念，**会话是权限的唯一权威**，全局只提供新会话的默认档（`DEFAULT_PERMISSION_LEVEL = 'ask'`）：

| 概念 | 取值 | 说明 |
| --- | --- | --- |
| `PermissionLevel` | `readonly` / `ask` / `auto` | 新会话默认档 |
| `SessionMode` | `readonly` / `plan` / `ask` / `auto` | 会话内可切换；`plan` 是工作方式，**不是更高的权限** |

工具按类别授权（`read` / `write` / `command` / `other`），矩阵在 `pi-bridge/src/approval-policy.ts`：

| 模式 | read | write | command | other |
| --- | --- | --- | --- | --- |
| `readonly` | allow | **deny** | **deny** | **deny** |
| `plan` | allow | **deny** | **deny** | **deny** |
| `ask` | allow | ask | ask | ask |
| `auto` | allow | allow | allow | allow |

- 只读用 `deny` 而不是 `ask`：让模型立刻收到明确拒绝，而不是挂在一个没人响应的审批上。
- `allow-always` 只把**该类别**加入当前会话的 `grants`，不跨会话；只在 `ask` 模式下产生授权。
- 会话权限（`mode` + `grants`）随会话落盘在 `data/agent/session-extras/<id>.json` 的 `permission` 字段：`null` 表示尚未固化，首次打开时从全局默认档（`DEFAULT_PERMISSION_LEVEL`）生成；之后以文件里的值为准，不再读全局默认。

## 3. 审批流程（fail-closed）

```
Pi tool_call 钩子 → AgentManager 归类 + 生成摘要 → ApprovalBroker（主进程持有 pending）
   → 渲染层 ApprovalCard（approvalStore）
   → agent:approval:respond → allow-once | allow-always | deny(reason ≤ 500 字)
```

硬规则：

- 超时 120 秒（`APPROVAL_TIMEOUT_MS`；broker 侧 clamp 在 1 秒 – 10 分钟之间），**超时即 deny**。
- 通道缺失、非法决策值（`sanitizeApprovalDecision` 返回 null）同样按 deny 处理。
- 拒绝理由回给模型：`The user denied this tool call: <reason>`；无理由时用固定文案。
- 请求结束（超时 / 取消 / 中止）由主进程通知渲染层移除卡片，避免留下僵尸审批卡。
- 审批只覆盖 **tool_call**；Agent 的文本、思考不受影响。

## 4. 计划模式

- 白名单（`pi-bridge/src/tool-policy.ts`）：`READ_ONLY_TOOLS = read, grep, find, ls, web_search, fetch_content, get_search_content, source_check`；`PLAN_ONLY_TOOLS = submit_plan`；`PLAN_MODE_TOOLS = 两者之和`。
- `ask` / `auto` 模式必须**排除** `submit_plan`；`resolveModeTools(mode, registered, platform)` 是唯一入口，结果只取决于模式、注册表和平台。
- 计划以结构化数据存在会话 extras 的 `plan` 字段（`submit_plan` 只允许调用一次），渲染层读 `agent:plan:get`。
- 平台约束：`powershell` 只在 win32 可用（`tool-policy.ts` 的 `WINDOWS_ONLY_TOOLS`）；Windows 上 `bash` 依赖 Git for Windows，PATH 由 `pi-bridge/src/environment.ts` 探测 `bash.exe` 后补入（`AgentManager` 只是调用方）。

## 5. 会话生命周期

- 同工作区可并行多个会话：每个会话独立 `AgentSession`，共享 `ModelRuntime` 与环境租约。
- 会话级持久状态在 `data/agent/session-extras/<id>.json`：`permission`（权限模式 + 授权类别）、`plan`（结构化计划）、`branchLeaves`（分支选中叶子，切回时恢复后续）、`title`、`thinkingDurations`。
- 频道（`agent` 域共 36 个，这里只列常用的；完整摘要见 [PROJECT_STRUCTURE §5](../architecture/PROJECT_STRUCTURE.md)）：
  - 生命周期：`agent:initialize` · `agent:dispose` · `agent:abort` · `agent:rewind`
  - 会话：`agent:sessions:list` · `agent:sessions:open` · `agent:sessions:create` · `agent:sessions:close` · `agent:sessions:rename` · `agent:sessions:delete` · `agent:sessions:getTabs` · `agent:sessions:setTabs` · `agent:sessions:meta:get` · `agent:sessions:meta:set` · `agent:session:settings` · `agent:session:stats` · `agent:session:setModel` · `agent:session:setPermission` · `agent:session:setThinking` · `agent:export-session`
  - 运行：`agent:chat` · `agent:steer` · `agent:stream`（推送）· `agent:session-title`（推送）· `agent:session-root-changed`（推送）· `agent:context:usage` · `agent:context:compact`
  - 计划与审批：`agent:plan:get` · `agent:plan:approve` · `agent:plan:reject` · `agent:approval:respond` · `agent:approval-request`（推送）· `agent:approval-resolved`（推送）
  - 分支与工具：`agent:branches:list` · `agent:branches:switch` · `agent:tool-result:meta` · `agent:tool-result:chunk` · `agent:tool-result:image` · `agent:tool-result:open` · `agent:models:capabilities` · `agent:prompt-resources`
  - 流式事件带 `workspaceDir + sessionId + requestId`。
- 会话标签与激活项落盘在 `{workspace}/.pi-workbench/chat-tabs.json`（见 [paths-and-storage](paths-and-storage.md)）。

**标题**（规则细节都踩过坑，改之前先读）：

- 首轮回复后由模型生成**一次**；记录里已有 `name` 或用户手动重命名后**不再自动改写**（`settledTitles` + `persistSessionTitle` 统一拦截）。
- sidecar `data/agent/session-extras/<id>.json` 的 `title` 只做备份与防重生成；记录里丢了会补写回 JSONL。
- 命名输入取「首条用户消息 + **最后一条**文本回复」，不用压缩后的 `session.messages`（首条 assistant 常只有 thinking / toolCall）；送模型前剔除「工作目录 / 已加载的规矩 / 工作树状态」这类环境段落。
- 要求模型只回 JSON `{"title": …}`，最多 512 token（推理型模型会把预算花在 reasoning 上）；空内容或复述用户原话判为不可用，最多重试 3 次。
- 结果不依赖运行时存活：关标签 / 切换工作树后在途结果直接写进会话文件。

**上下文压缩**：`compaction` 条目在时间线上是一个 `AgentTracePart`（`type: 'compaction'`），落在发生它的那一轮消息里，实时与重载后位置一致；文案只有「上下文已压缩 · 压缩前 N tokens」与「上下文已压缩」两档，不区分手动 / 自动。`agent:context:compact` 触发手动压缩，`agent:context:usage` 取用量。

**历史与导出**：唯一真相源是 JSONL entry 沿 `parentId` 的分支（`sessionManager.getBranch()`），由 `pi-bridge/src/session-entries.ts` 的 `activeTimeline()` 重建 —— 聊天面板历史、md / html 导出、会话摘要都走它，压缩前历史不丢失。`context_edit` 按最后一次替换生效（`replacement === null` 表示该条被省略，Pi 的溢出恢复就是这样隐藏失败尝试）。JSONL 导出是原文件直接拷贝。

## 6. 模型配置

- 模型能力与上限的唯一真值是 **Pi catalog**（内置快照 + pi.dev 增量）；`{appDir}/data/agent/models.json` 由应用每次 `initialize()` 整体覆盖生成，只含 8 家白名单 provider 的 `modelOverrides`，不含 baseUrl / 协议 / 密钥（见 `pi-bridge/src/model-config.ts`、`provider-presets.ts`）。
- 密钥只存 `config/credentials.json`（`enc:` + safeStorage），**不写 `process.env`**（D3）：bash 工具与子进程都拿不到。旧方案里的 `$PI_WORKBENCH_API_KEY` 环境变量插值已删除。
- 容量可向下调：`config/providers.json` 的 `overrides[modelId] = { contextWindow?, maxTokens? }`，生效值 `resolveLimits(catalog, overrides)` —— `maxTokens` 同时受 catalog 与该模型生效的上下文窗口约束，只缩不放大，否则请求会被供应商拒绝（D9 / D10）。
- 改容量走 `providers:setOverrides`：会改变 `providerConfigKey`（`electron/agent-config-key.ts`），需要重建 Agent 才生效；正在跑的会话在**轮次边界**换新上限（返回 `pending: true`，不打断当前轮次，D23）。
- 换模型时思考档位自动降级：`thinkingLevelMap` 中值为 `null` 的档位不支持，取最高可用档，全不支持则 `off`（D11）。
- 打开会话时若记录的模型不属于当前 `activeProvider`（上游下架 / 切过供应商），静默回落到目录首个模型并同步 chat store 的 `sessionSettings.modelId`（D22）；头部本来就显示 modelId，不额外弹提示。
- 生效值还会被 SDK 的 `clampMaxTokensToContext`（`contextWindow - estimateContextTokens - 4096`）按上下文余量再压一次；`getModelCapabilities()` 透出 `maxTokensSource`（`catalog` / `user` / `clamped`）供前端提示。
- 输出撞上限（`stopReason === 'length'`）一律 `success: false`：返回 `errorCode`（`output-truncated` / `empty-response`）与 `outputLimit`，用量字段带 `reasoning`，渲染层据此提示「思考 X + 正文 Y / 上限 Z」；空正文不写入 `messageHistory`（否则下一轮请求 400）。旧行为是把空正文替换成 `Agent completed but returned no text response.` 并当作成功——已于 0.7.7 后修正。
- active provider / 模型 / 容量覆盖是**应用级全局配置**（`config/providers.json`），所有工作区共用；❌ 禁止放进工作区配置（`.pi-workbench/config.json`）。

## 7. 内置联网能力

- `pi-web-access` 以固定版本随包分发（`package.json` 锁定，见 `THIRD_PARTY_NOTICES.md`），由 `AgentManager` 通过 `additionalExtensionPaths` 在**每次创建会话时无条件加载**。
- ❌ 不写入 `data/agent/settings.json` 的 `packages`、不经过 Pi 的 npm 包管理器、不进入 `.pi-workbench/plugins`、不提供启用 / 禁用开关。
- 配置链路：`config/web-search.json`（Key 用 safeStorage，`enc:`）→ 下发 `{appDir}/data/agent/web-search.json` 只写变量名 `$PI_WORKBENCH_WEB_SEARCH_KEY_<PROVIDER>` → 按 provider 注入环境变量。同一时刻只启用一家 provider，切换时保留已保存的 Key。
- 变量取值：`toolActivation: "eager"` / `toolExposure: "direct"`（工具常驻声明，激活集由会话模式白名单决定）。
- 敏感前缀 `PI_WORKBENCH_WEB_SEARCH_KEY` 必须**同时**出现在 `electron/terminal-manager.ts` 的 `SENSITIVE_ENV_PREFIXES` 与 `main.ts` 的 `envSanitizer` 里（否则会泄漏进终端子进程或日志）。
- 扩展按 cwd 缓存工厂；联网配置变化后 `AgentManager` 会再 `reload()` 一次以读到新配置。
- 联网工具归 `read` 类，只读与计划模式都可用。

## 7.5 统一 MCP 服务器接入（Phase F）

- **共享客户端宿主（`pi-bridge` + `pi-bridge/mcp`）**：基于 `@modelcontextprotocol/sdk` 实现 `McpClientHost`，同时支持 `stdio`（环境变量经 `sanitizeAgentShellEnv` 清洗，子进程 PID 登记进 `childRegistry`）、Streamable HTTP（自动回退 SSE）与 SSE；多服务器并行连接且单台故障隔离；工具名统一归一化为碰撞安全的 `mcp__<server>__<tool>`（≤ 64 字符）；工具结果支持超时/中止、128 KB UTF-8 安全截断与密钥脱敏。
- **权限与工具策略集成**：MCP 工具的只读判定依据服务器声明的 `annotations.readOnlyHint`——仅 `readOnlyHint === true` 时归为 `read` 类（允许在 `readonly` / `plan` 模式直接调用），其余归 `other` 类（`readonly` / `plan` 拒绝，`ask` 模式经 `ApprovalBroker` 审批，`auto` 模式放行）。当会话传入 `toolAllowlist` 且 `allowMcpTools: true` 时（如云端总控 Agent 与工单执行器），放行通过模式检查的 MCP 工具而不放开未在白名单内的内置工具。
- **桌面端两层配置与 fail-closed 信任（`electron/mcp-store.ts`）**：
  - **全局配置**：落盘于 `{appDir}/config/mcp.json`（原子写 + `.bak`），所有非空 `env` / `headers` 值经 `safeStorage`（`enc:`）静置加密，对本机全部工作区及云端派活工单生效。
  - **项目级配置**：只读发现工作区根目录 `.pi-workbench/mcp.json` 与 `.mcp.json`（前者同名优先），**绝不信任**仓库文件内的启用字段；批准状态与规范化 SHA-256 指纹强制钉住于 `{appDir}/config/mcp-trust.json`，未批准或仓库配置文件任意改动导致指纹漂移时一律 fail-closed 关闭并要求重新确认。
- **IPC 与进程隔离**：`electron/ipc/mcp.ts` 注册 6 条强类型通道（`mcp:list` / `mcp:saveGlobal` / `mcp:deleteGlobal` / `mcp:setGlobalEnabled` / `mcp:setProjectTrust` / `mcp:test`），面向渲染层仅返回掩码（`envMasked` / `headersMasked`）。Agent `utilityProcess` 通过受控宿主 RPC 拉取有效 MCP 配置并热刷新；云端派活工单（`CloudTaskRunner`）自动合并全局与已批准项目级 MCP 服务器并绑定工单独立 worktree `cwd`。云端总控 Agent 的 MCP 能力见 [cloud-agent §3.7](cloud-agent.md#37-云端-mcp-服务器phase-fgetputdelete-v1mcp-与-post-v1mcptest)。

## 8. 工作台插件（与 Agent 扩展无关）

- 插件只扩展 Pi Workbench 本身：`PluginApi = { workspaceDir, pluginDir, pluginId, registerCommand, on, log }`，事件为 `workspace:opened` / `file:saved` / `chat:message`。
- 加载位置：`{workspaceDir}/.pi-workbench/plugins/`，CommonJS 入口 `plugin.json.main`；启用白名单与全目录 SHA-256 哈希钉住存储在应用自有目录 `config/workspace-plugins.json`（fail-closed，绝不信任仓库内 `.pi-workbench/config.json`）。
- **进程隔离（Phase E）**：主进程完成白名单、符号链接与全目录 SHA-256 校验后，仅将校验通过的插件下发到按工作区隔离的 Electron `utilityProcess`（`electron/plugin-host-worker.ts`，环境变量经 `sanitizeChildEnv` 脱敏，PID 登记到 `childRegistry` `utility` 组）。未启用或哈希不匹配的插件甚至不会启动 worker；插件进程异常崩溃不会拖垮主进程或 Agent，并会在下次 `invoke` / `loadWorkspace` 时重新校验哈希后自动拉起。
- ⚠️ 插件拥有独立进程内的 Node API 能力（非强安全沙箱），❌ 不接受 Pi SDK extensions / custom tools，也不从网络下载插件。
- 示例：`examples/plugins/git-tools`。
