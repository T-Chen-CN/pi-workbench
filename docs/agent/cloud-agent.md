# 云端 Agent（apps/cloud）—— 实现与运维

> 需求与验收在 [CLOUD_AGENT_PI](../requirements/CLOUD_AGENT_PI.md)（v3.3，唯一需求源）。
> 本文只讲**怎么实现的、怎么部署、坏了怎么查**。设计与取舍去读需求文档的 D-01~D-34。

---

## 1. 组成

| 位置 | 角色 | 有没有 fs / bash |
| --- | --- | --- |
| `apps/cloud`（`@pi-workbench/cloud`） | 云端控制面 + 数据面 + **多角色会话池（`CloudSessionPool`，默认 `default` 主管家 + 自定义专家角色，热会话 LRU 6）** + 定时调度器 + 附件/知识库服务 + **技能管理（`CloudSkillService`）** | **Pi SDK 原生 `bash` + 沙盒 `read`/`edit`/`write`**（18 个内置工具按角色能力编译：助理默认开启 `bash: true`，陪伴模式默认关闭 `bash: false` 可手开，Sub-Agent 继承 `caller ∩ target` 交集；`sanitizeAgentShellEnv` 清洗敏感环境；文件写入仅限配置文档且强制单次 Diff 确认） |
| `packages/cloud-ui`（`@pi-workbench/cloud-ui`） | 桌面端与 Web 共享类型、WS 帧归并器、Paper & Ink 零桌面 store 原语与共享卡片/弹窗 | — |
| `pi-bridge/src/cloud-protocol.ts` | 协议契约（Zod v4 帧校验、能力协商 `capabilities`、状态机常量、事件载荷） | — |
| `electron/cloud/*` | 桌面端内置的终端执行器（device agent） | 有（工单在自己的 worktree 里跑） |
| `apps/cloud/web-src/*` | Web 客户端（React + Tailwind + `@pi-workbench/cloud-ui`，本地 Vite 构建到 `web-dist/`） | — |
| `src/components/cloud/CloudView.tsx` | 桌面端云端页（独立视图，复用 `@pi-workbench/cloud-ui`） | — |

三端共用**一套 Zod 帧契约、帧归并器（`packages/cloud-ui`）与流式渲染原语**（`StreamdownView` + `CloudTraceSection` + `StreamingTranscript` + `TaskResultSection`），桌面端云端页完全解耦于本地 `chatStore` / `workspaceStore` / `diffStore`。

## 2. 进程与目录

```
浏览器 / 桌面端 ──WSS /client/ws──┐
                                  ├── Caddy :443 ──> 127.0.0.1:8787 (apps/cloud)
终端 device agent ─WSS /device/ws─┘
```

云端数据目录（`PI_CLOUD_DATA_DIR`，默认 `/var/lib/pi-cloud`）：

| 文件 / 目录 | 内容 |
| --- | --- |
| `cloud.db`（WAL） | Node 24 原生 `node:sqlite` 统一存储（`PRAGMA user_version` 版本化迁移 **v15** + 预编译语句缓存 + 嵌套 `SAVEPOINT` 事务，拆分为 `store/{types,mappers,migrations,statements,store}.ts`）：管理员账号（PHC `scrypt` `N=131072,r=8,p=1` + `POST /v1/account/password` 在线改密轮换 `sessionVersion`）、设备与分权 token 哈希（`pk_<kid>.<secret>` 经 `token_kid` / `client_token_kid` O(1) 索引定位）、6 位配对码（SQL `WHERE used_at IS NULL` 原子 CAS 作废，最多保留 5 个并发活跃码）、云端模型与联网搜索配置（AES-256-GCM 密文）、云端 MCP 服务器表 `mcp_servers`（完整配置经 AES-256-GCM 加密存 `config_cipher`，永不明文落盘）、工单与持久化单调 `task_seq`（含 `role_id` / `work_unit_id` / `dispatched_at` 索引化列，Schema v10+v15）、独立 `task_diffs` 表、工作单元（已关闭保留最近 500 条）、授权台账（含 `role_id` 角色归属索引，Schema v11；过期/撤销保留最近 500 条）、多端与分角色已读游标（`role_read_state`）、多角色目录表（`roles`，Schema v9+v11+v12+v14，含 `last_message_preview`/`last_message_at` 持久化冷预览、角色级 `use_global_user_profile` 开关与 `companion_config_json` 陪伴模式开关，内置 `default` 主管家，活跃上限 50）、结构化记忆与梦境表（`memories` 支持 9 类记忆含 `episode`/`milestone`/`boundary`/`relationship` 及 `event_at`/`expires_at`/`salience`/`embedding` 列，含可选 `role_id` 实现全局共享 + 角色私有分层 / `dreams`）、陪伴模式状态与表（`role_living_state` 近期状态与开放话题、`role_diary_entries` 角色日记、`proactive_logs` 主动关心审计日志、Schema v12；`message_reactions` 轻反应表、Schema v13+v15 索引优化）、定时任务与执行日志表（`schedules` 含 `execution_mode`、`role_id` 与连续失败熔断计数 `consecutive_failures` / `schedule_runs`，Schema v4+v6+v9+v15）、多模态附件与 FTS5 知识库表（`attachments` 支持图片/文档/≤5 MiB 音频转写与 `role_id` 归属列、`knowledge_docs` 含 `raw_content` 无损原文列 / `knowledge_chunks` / `knowledge_chunks_fts` `trigram`，Schema v5+v10+v15）、逐工具审批策略与后台子任务表（`tool_approval_policies` 含 `server_id` 级联清理列 / `subagent_runs` 含 `turns_count`/`steps_json`/`caller_role_id`/`target_role_id`，Schema v6+v7+v9+v15），以及自有客户端推送订阅表（`push_subscriptions` 支持 `web_push` / `apns` / `fcm` + `kv_state` 加密 ES256 VAPID 私钥、通知偏好含 `companionCheckin`、本地/远端向量与语音 STT/TTS 加密配置，Schema v8） |
| `roles/<roleId>/` | 多角色独立落盘资产目录（`apps/cloud/src/roles/role-files.ts`）：每个角色拥有独立 `role.json`（原子 JSON，永不存明文密钥）、`SOUL.md`、`USER.md`（该角色眼中的用户设定，与全局 `memory/USER.md` 叠加且冲突时优先）、`EXAMPLES.md`（陪伴模式对话示例，每轮实时读取，支持磁盘手改即时生效）与专属历史目录 `sessions/*.jsonl`；内置 `default` 主管家同步维护 `roles/default/{role.json,SOUL.md}` 与 `memory/SOUL.md`，并原地继承 `agent/sessions/` 保障现网 100% 无损迁移；启动时 `syncRoleFilesOnStartup` 自动同步或从备份恢复角色 |
| `attachments/` | 对话上传附件落盘目录（图片 ≤5 MiB、音频 ≤5 MiB、文档 ≤15 MiB，通过 `/v1/attachments` 管理与魔数/防伪装校验；已用附件超过 7 天自动清理，删除角色时按 `role_id` 同步清理关联附件） |
| `models/` | 本地量化 ONNX 语义向量模型缓存目录（`@huggingface/transformers` 在独立 `worker_threads` 中懒加载 `Xenova/bge-small-zh-v1.5` INT8，空闲 15 分钟自动释放内存；`backup.sh` 自动排除） |
| `voice-cache/` | TTS 语音合成磁盘缓存目录（按 `roleId+voice+speed+text` SHA-256 缓存 `.mp3`；7 天 TTL + 200 MiB LRU 自动清理，`backup.sh` 自动排除） |
| `memory/` | 全局留存文档目录（每日 `backup.sh` 自动备份）：`USER.md`（全局用户档案，所有启用 `useGlobalUserProfile` 的助理/陪伴角色均读取）、`AGENTS.md`（助理模式全局工作规则）与 `SOUL.md`（与 `roles/default/SOUL.md` 双向同步），Web 与桌面端透明可查可编辑（结构化记忆与梦境记录已迁入 `cloud.db`） |
| `skills/` | 用户自定义云端技能目录（`CloudSkillService` 唯一写入口）：每个技能为 `skills/<skillId>/SKILL.md` 及附属参考/脚本文档（`references/`、`scripts/`、`assets/`），与只读内置 `bundledSkillsDir`、`agent/skills/` 统一发现；磁盘变更后仅标记 `skillsDirty`，由用户显式触发 `POST /v1/runtime/restart` 生效 |
| `workspace/` | 云端 Agent 默认工作目录（Pi SDK 原生 `bash` 运行目录） |
| `agent/` | 默认角色会话（Pi SDK 的 agentDir）：`sessions/*.jsonl` 为 `default` 角色的历史真相源（自定义角色各自存于 `roles/<roleId>/sessions/*.jsonl`）；联网搜索配置写入 `agent/web-search.json`（只保存环境变量占位符，密文仍在 `cloud.db`） |

桌面端只落两处：`{appDir}/config/cloud-link.json`（token，`safeStorage` 加密）与
`{appDir}/data/cloud/`（工单台账 `units.json` / `tasks.json`、工单会话独立 `agent/`）。

## 3. 关键实现点

### 3.1 云端会话（单会话）

- `initialize()` 之后用 `openSession()` 续**最近一个**会话 → 重启不丢上下文；从不 `createSession()`。
- 用户消息：空闲时 `chat()` 开轮；忙时 `steer()` 插话（单会话串行）。
- 工单事件：`sendCustomMessage({ customType: 'task-event', triggerTurn: true, deliverAs: 'followUp' })`，
  2 秒合并一次（`CloudSession.wake`）。**不冒充用户授权**：事件消息带 `details`，模型看到的是事件。
- `subscribeTrace` 是**常驻订阅**（PR1 的内核改造）：`sendCustomMessage` 起的轮次不经过 `chat()`，
  一次性 `onTrace` 收不到它的轨迹。
- 压缩前自动记忆抽取与动态注入（`apps/cloud/src/memory/`，C-03a / F-38 ~ F-41 / A-25）：通过 SDK 原生扩展同时注册 `session_before_compact`（压缩前抽取结构化记忆）与 `before_agent_start`（每轮在 6000 字符预算内注入 `SOUL.md` + `AGENTS.md` + 置顶/高相关记忆），并在空闲 ≥30 分钟且无活跃工单时运行梦境整理；`source === 'manual'` 的手工记忆永不被自动抽取或梦境覆盖。
- 多端已读同步与托盘角标（C-03c / F-52 / F-32）：客户端上报 `mark_read` 或 `POST /v1/read` 后，服务端广播 `read_state`；Web 顶栏与标题、桌面端底部状态栏及系统托盘 Tooltip / `setBadgeCount` / Windows `setOverlayIcon` 同步反映执行中工单数与未读数。
- 自有客户端主动通知与可安装 PWA（Phase 1）：零第三方外部推送通道——Web 控制台提供 `manifest.webmanifest`、仅处理推送的 `sw.js`（`Service-Worker-Allowed: /` + 严格 CSP `worker-src 'self'; manifest-src 'self'`）与图标，后端基于 `@block65/webcrypto-web-push`（W3C Web Crypto RFC 8291/8292 + Node 24 原生 `fetch()` 继承代理）向 Web PWA 推送审批确认、后台调研完成、定时提醒与工单状态（支持免打扰时段、审批穿透、120 字锁屏安全摘要与 404/410 自动清理，同时在 `push_subscriptions` 表预留 `apns`/`fcm` 原生端结构）；桌面端复用了 `NotificationRouter`，当应用在后台/托盘时自动对云端事件弹出系统原生通知，点击直达云端页。
- 会话控制、知识库读写与历史回看（Phase 2）：暴露 `/v1/session/{status,history,compact,thinking,export}` 与共享 `CloudSessionControls` 工具条（上下文占用、累计 Token/费用统计、思考档位、空闲压缩、全量历史搜索、超 200 条历史向前翻页与 Markdown 导出）；暴露 `GET/PUT /v1/knowledge/:id`、知识库阅读器/编辑器/导出及主会话专属 `save_knowledge_note` 写笔记工具（后台只读子任务不开放、拒绝覆盖上传原件）；`CloudSession.triggerSubagentEvent` 对并行子任务完成做 2.5 秒防抖合并并提示剩余运行子任务数，避免中间刷屏；`sweeper` 每 6 小时定期调用 `attachments.pruneUnused()` 回收孤儿附件。
- 脱敏 diff 按需审查（C-03b）：终端 `collectTaskDiff` 采集已提交与工作树改动并排除 `.env*`/锁文件/二进制、对疑似密钥行脱敏后按字节上限裁剪上报；服务端剥离后独立存于 `cloud.db` 的 `task_diffs` 表，不推给 UI、也不自动塞入 `done` 唤醒事件，云端 Agent 仅在需要复核代码时调 `get_task({ taskId, includeDiff: true })` 按需拉取。
- 角色级持久化陪伴模式（`companionConfig.mode: 'assistant' | 'companion'`，Schema v12–v14）：多角色模式下任意角色可独立开启陪伴模式并持久化落盘（`cloud.db` 与 `roles/<id>/role.json`），直到手动改回；同时支持全局 `memory/USER.md` + 角色专属 `roles/<id>/USER.md` 两层用户档案与 `useGlobalUserProfile` 开关，并在新建角色弹窗提供纯内存零污染的对话式临时向导（`/v1/roles/wizard/*`、`CloudRoleWizardPanel`）。开启陪伴模式后替换为纯净陪伴系统提示词并注入 `EXAMPLES.md` 与当前本地时间/跨日感、连发防抖合并（`burstCoalesceMs`）、`<<SPLIT>>` 气泡拆分、9 类长期记忆与空闲状态抽取（`role_living_state`）、梦境过期清理与每日角色日记（`role_diary_entries`）、本地量化 ONNX 语义向量混合召回（`worker_threads` 懒加载 `Xenova/bge-small-zh-v1.5` INT8，15 分钟空闲卸载并支持回退）、5 道硬护栏主动关心心跳（`CloudProactiveEngine` + `proactive_logs` + `companionCheckin` 推送，严守免打扰时段），以及微信式语音条（MediaRecorder 录音上传、OpenAI 兼容 STT/TTS 与磁盘缓存）、Lucide 轻反应（`message_reactions`）和回复引用条。

**配置轮换（F-13 / A-16）**：不在 `agent_settled` 里重建，而是放在**写/对话入口的 `ensureAgent()` 里**判定
（`say` / `flushEvents` 等会应用待生效配置；只读 `buildSnapshot()` 传 `{ applyPendingConfig: false }`，绝不在拉快照时拆建运行时）：

1. 比 `runningConfigStamp` 与磁盘配置的 `updatedAt`；相同就直接返回（最常见路径零成本）。
2. 本轮在跑（`session.isBusy()`）就**不动**，等下一轮开始前再生效 —— 绝不打断进行中的轮次。
3. 换配是“**保存前先探测、轮次边界再拆建 + 失败回滚**”：
   - 写入阶段：`PUT /v1/cloud-config` 落盘前先调 `probeProviderKey()` 打一次供应商 `/models`（纯 HTTP，不碰运行时），拦截非法字符、401/403 与 400 客户端错误，同时对 404/405/501、429/5xx 或网络抖动按可用放行并记告警；
   - 轮次边界重建阶段：落盘通过后，在下一轮入口 `applyConfig()` 执行 `dispose()` + `startAgent()`；若新配置仍建不起来（结构性失败）→ 用内存里的 `lastGoodConfig`（经 `rollbackConfigOverride` 覆盖内存凭证）重建并推回退 notice，同时 `failedConfigStamp` 记下坏配置避免反复拆建。
   - **首次建运行时（`ensureAgent` 冷启）不探测**：拉历史要经过这里，不能依赖供应商可达。
   为什么不“先起临时实例验证再切”：`initialize()` 会写进程级 Provider Key，校验失败释放会把环境
   还原成**进程原值**而不是旧 Key，反而毒掉旧实例（§3.1 的引用计数）。
4. 同一份坏配置只试一次（`failedConfigStamp`），不会每个入口都拆一次运行时。

`cloud-session` 因此多了一个 `ready` 屏障：重建窗口里运行时与 `sessionId` 都不可用，
用户消息与事件唤醒必须先 `await` 它，否则会撞到已 dispose 的会话。

### 3.2 工单

- 状态机：`queued → assigned → running → waiting_human ⇄ running → done | failed | cancelled`；
  终态先落者胜，后到的终态只作 `ignored` 附注。
- 单设备并发 1、全站活跃工单并发上限 8（`CLOUD_MAX_CONCURRENT_SESSIONS`，A-21 / D-15）：超出上限保持 `queued`（`dispatchedAt: null`，不计 ACK 超时）并推送可读排队提示；任意工单进终态后按 FIFO 补投同设备与全站队首。`queued` 60 秒未接单、`waiting_human` 2 小时未回答 → 超时收敛；
  **设备离线 → 未完成工单直接 `cancelled(device-offline)`，不续跑**（F-21）。
- **停滞看门狗（C-02）**：终端跟踪 `tool_start` / `tool_update` / `tool_end`，同一工具连续 10 分钟无输出增量上报 `task_stalled`（同一停滞只报一次），工单运行期每 60 s 发 `task_heartbeat`（只刷新设备在线时间，不重置静默计时）；云端 `sweepTimeouts()` 对 20 分钟无进度事件的 `running` 工单主动唤醒一轮 `get_task` 检查（同一静默只报一次）。
- 幂等：`idempotencyKey`（`workUnitId` + 内容摘要），重复派活返回同一张工单。
- 派活强制校验（G9）：`authorizationId` × 设备 × 仓库（路径归一化后比较）× 额度 × 有效期。
  同一工作单元追加的工单不扣额度（O-06）。已结束 / 正在回收的单元拒绝新工单（`unit-closed`）。
- **改动清单**（`task_result.changedFiles`）= 工具轨迹 ∪ `git status --porcelain` ∪ `git diff --name-status <base>...HEAD`。
  第三个不能省：模型常用 bash（`printf > f && git commit`）改文件，工具轨迹里没有它、提交后 status 又是空的，
  少了它就会在云端显示「没有检测到文件改动」而分支上明明有提交。工具报的路径必须归一化到工作树相对路径，
  树外的（含 Windows 跨盘符，`path.relative` 会原样返回绝对路径）一律丢弃。

### 3.2.1 工作树回收（F-19a / A-43 / A-46）

**干净就自动回收，脏才手动**。判定放在云端，因为只有它知道该单元还有没有后续工单：

| 工单进终态时 | 动作 |
| --- | --- |
| `result.worktreeClean === true` 且该 `unitId` **无非终态工单** | 空闲延迟 10 分钟（默认 `PI_CLOUD_WORKTREE_RECLAIM_DELAY_MS`）后自动下发 `close_unit`（为 2s 节流唤醒后的 `sameUnit` 跟单留足窗口；期间有新工单进入同一单元则自动取消回收定时器） |
| 干净但同单元还有排队/待派工单 | **不动**（此时删树会让下一张从 base 重开、丢掉上一张的 commit） |
| 脏树 / 没上报 `worktreeClean` | 保留，等用户手动“结束工作单元” |

终端侧两个前提（都是踩过的坑）：

- **收到工单先回 `assigned`**，再建工作树 / 建会话。准备阶段失败（未配 API Key 最常见）时云端只有
  `queued → failed` 这一条路，不回 `assigned` 会让工单永远挂在“执行中”并堵住 FIFO。
- 准备阶段失败也要带 `worktreeClean`：工作树已经建好却不上报脏标记，云端就不会发 `close_unit`，
  那棵树会一直躺在磁盘上直到桌面端重启（启动 sweep 才补报 `unit_state`）。

配对握手：请求时只写 `closeRequestedAt`，**收到 `unit_closed` 回执才写 `closedAt`**；`dirty` 时
`closedAt` 保持 null 并写 `dirtyAt`（= 待清理，清理后可再结束一次）；回执带 `error`（删树失败）时
只清 `closeRequestedAt`、什么都不写——单元仍是未结束状态，可以重试。

回收的三种结果由 `coordinator.release('cloud:<unitId>')` 自身决定：脏树保留 / 干净且无新提交
删工作树与分支 / 有提交只删目录并保留 `pi/*` 分支（commit 存活）。

**人工入口**（同一个 `requestUnitClose`）：`POST /v1/units/:id/close`（Web）· 客户端帧 `close_unit`
（桌面端云端页“工作单元”分区）· Git 视图里 `cloud:*` 工作树的「云端 / 结束并回收」（同一个帧，只是换了入口，
因为用户在 Git 面板里才看得到这棵树）。单元里还有非终态工单时返回 `task-running`，提示先停工单——
不去 auto-abort，否则 abort 那一刻还没落盘的文件会被当成脏树留下。

**兜底**：设备启动 / 重连时 `sweepUnits()` 对本地台账里每个单元跑一次 `git status --porcelain`，
发 `unit_state`；干净且已收敛的单元会被云端自动回收。覆盖“离线被取消 / 进程被杀”漏掉的那些。

### 3.3 终端执行器（`electron/cloud`）

- **一个工作单元一个 worktree**：`coordinator.bind('cloud:<unitId>', 'new', base)`，一条合成绑定；
  工单会话用 `createSession(worktreePath)` 建在工作树里，**自己不 bind**（G12）。
- **独立 `utilityProcess` 隔离运行（`task-agent-worker.ts` / `task-agent-client.ts`）**：真实 Electron 运行时将工单 `AgentManager`、`createTaskGuardExtension`、`ask_cloud` 工具与 MCP 子进程全部隔离至独立操作系统进程；明文供应商凭证永不下发或落盘于 Worker，按需通过 `host:req` 向主进程 `safeStorage` 读取；Worker 异常退出时自动清杀孤儿 MCP 子进程、立即将活跃工单结算为 `interrupted`（附带 `worktreeClean`）并在下张工单自动拉起新 Worker 自愈（`PI_AGENT_IN_PROCESS=1` 或纯 Node 测试环境回退进程内执行）。
- 工单会话的 AgentManager 用**独立 agentDir**（`data/cloud/agent`），不进用户会话列表（D-24），
  `apiConfig` 复用用户当前配置。
- **压缩参数写在 `data/cloud/agent/settings.json`**（`compaction.reserveTokens 8192` / `keepRecentTokens 12000`）：
  `models.json` 的 `contextWindow` 只有四档，写别的值会被静默回落成 128k，想让工单更早压缩只能改这里。
  只覆盖这三个键，其它字段原样保留；模型配置同步只写 `models.json`，不会覆盖它。
- 装配：`builtinExtensions: { plan: false, worktree: false }` +
  `toolAllowlist: ['read','ls','grep','find','edit','write','bash','web_search','fetch_content','get_search_content']`（自动复用桌面端已配置的联网搜索 `pi-web-access` 只读能力）+ 权限 `mode: 'auto'`（G3）。
- 守卫（G8 / D-32，`task-guard.ts`）：`write` / `edit` 的绝对路径必须落在工作树内；
  `bash` / `powershell` 拦 `git push`、`curl … | sh`、工作树外的 `rm -rf`。
  **handler 自己 catch**：`tool_call` 分发循环没有 try/catch，抛错会掀掉整轮。守卫是
  **挡误伤与注入的主流路径，不是安全边界**（D-20：路径限制可被 bash 绕过，所以不做路径级硬限制）。
- `ask_cloud`：上报问题后**结束本轮**，回答到达再起一轮（不做阻塞等待）。
- 崩溃恢复（G6）：启动时把台账里残留的 `running` 工单改判 `interrupted` 并上报；
  退出前把在跑的工单标 `interrupted` 并尽量把队列冲出去。
- 工单结束会当场判一次工作树是否干净（`git status --porcelain`，ignored 文件不算脏 → 装了依赖也算干净），
  写进 `task_result.worktreeClean`；停止 / 失败 / 退出也带上，服务端据此自动回收。
- `closeUnit(unitId)`：走 `coordinator.release('cloud:<unitId>')`，成功后删 `units.json` 台账；
  脏树保留台账，方便清理后再结束一次；
  脏树那次回执已把绑定删掉，所以再次结束会先 `bind()` 重挂（否则 `release()` 只会空转并错报“已回收”）。
  **不手写 `git worktree remove`**：`release()` 内部有串行队列并会终止依赖安装。

### 3.4 通道与恢复

- 心跳 25 秒；服务端 60 秒收不到 → 判离线；客户端/设备都是 `seq` 递增 + `lastAckSeq` 续传，
  增量溢出（2000 条 / 24 小时）→ 回整份快照。
- **解绑（F-08 / A-15）**：服务端在 WS **升级阶段**回 `HTTP/1.1 401`，拿不到 WS 关闭码，
  所以两个客户端都监听 `unexpected-response` 并按 401/403 判「已被云端移除」：
  `durableStop` + 状态 `error` + `revoked: true`，**不再重连**；`open()` / `start()` 才会重新武装。
  云端页据此显示横幅并给「解除配对」入口（否则桌面端只能重装才能重新配对）。
- **重连对账（F-21 / A-13 / A-41）**：`hello` 带 `runningTasks`（终端**认为**在跑的工单）。
  服务端只纠正不该继续跑的：已落终态的（离线判定 / 用户停止 / 超时）回 `task_cancel`
  并带原 `terminalReason`；服务端没有记录的孤儿回 `reason: unknown-task`（它已无法汇报，
  留着只会堵住单设备 FIFO）。还在跑的工单不会被这条机制打扰。
- 设备离线期间的帧进有界队列（1000 条），重连后补发；终态工单会清掉它的待投递项。
  `close_unit` 也走这条队列：设备离线时回收请求不会丢，重连后补发。
- 单元相关帧：`close_unit`（服务端→设备，`reason: converged | user-close | sweep`）、
  `unit_closed`（设备→服务端，回收回执）、`unit_state`（设备→服务端，启动/重连的工作树状态）。
- 协议版本保持 `v: 1` 向后兼容：`pi-bridge/src/cloud-protocol.ts` 在 `JSON.parse` 前强制校验单帧字节上限 `MAX_CLOUD_FRAME_BYTES`（512 KiB），双向（`client↔server` 与 `device↔server`）全部提供 Zod v4 discriminated-union 校验与显式字段长度/数组上界（`task_result.result` 不再允许 `.loose()` 任意 blob 透传），并在设备 `hello` 与快照 `snapshot.capabilities` 中声明协商能力（`CLOUD_PROTOCOL_CAPABILITIES` + `negotiateProtocolCapabilities`）。服务端置 `fatal` 的错误帧，桌面端客户端通道同样进终止态
  （`fatal: true`，停掉退避定时器 + 云端页常驻横幅），否则旧客户端会无限重连而提示只活在空对话里（F-47 / A-27）。
- WS 背压与连接防护（`apps/cloud/src/ws/hub.ts`）：`/client/ws` 限制并发连接上限（默认 `MAX_CLIENT_CONNECTIONS = 32`，超限升级阶段回 503 / 1013 关闭）；每次 `send` 前校验 `readyState === OPEN` 与 `bufferedAmount <= MAX_WS_BUFFERED_BYTES`（4 MiB，慢消费者直接终止连接防 OOM）；单 socket 高开销帧（`resume` / `say` / `confirm_plan`）走令牌桶限流。
- Web 控制台的登录态是 30 天固定期限的签名 cookie，**不续期**。过期后 WS 升级被 401 拒、浏览器只给 1006，
  所以握手失败时先回查 `/v1/me`：未登录即回登录页并提示「登录已过期」，不得停在「正在重连…」（REST 401 同路径）。

### 3.5 安全

- **双 Token 分权**（配对一次签发两枚独立凭证，云端均只存加盐哈希）：
  - `token`（设备执行凭证）：仅限 `/device/ws`、`PUT /v1/workspaces` 与自解绑，**无法访问控制面 REST 与 `/client/ws`**。
  - `clientToken`（桌面控制面凭证）：访问 `/client/ws`、跨设备授权、模型配置、记忆与文档管理。
- 授权入口两端都有：Web 的「确认方案并授权」弹层 + 桌面端云端页同一个共享弹层
  （`@pi-workbench/cloud-ui` `AuthorizeDialog` → 帧 `confirm_plan`）。这个动作本身不派活，只落「设备 × 仓库 + 额度」凭据。
- 配对码 6 位一次性（最多 5 个并发活跃码）；来源 IP 归一化（仅可信本机反代取 `X-Forwarded-For` 末跳、绝不读 `X-Real-IP`；IPv6 折叠至 `/64` 前缀，`::ffff:a.b.c.d` 还原为 IPv4）；`/v1/pair` 按来源 5 次 / 5 分钟 + 全局滥用上限 200 次 / 5 分钟，并与管理员登录解耦。
- 首次初始化与口令安全：生产环境（`NODE_ENV === 'production'`）尚无管理员账号且未配置 `PI_CLOUD_SETUP_TOKEN` 时，启动时自动在内存生成一次性 32 字符随机口令并打印一次日志（`[cloud] one-time setup token: ...`），建号后立即销毁；`GET /v1/me` 返回 `requiresSetupToken` 引导 Web 首次初始化页展示口令输入框（且遇 403 `invalid-setup-token` 自动展开兜底）；生产环境 `/v1/health` 仅返回最小 `{ ok, version, ready }` 不暴露 `hasAccount` / `hasConfig`。`/v1/setup` 与 `/v1/login` 共享 `MAX_PASSWORD_BYTES = 128` 字节上限与并发 scrypt 槽位保护，登录成功时自动将旧版 `N=16384` 密码哈希升级为 PHC `$scrypt$N=131072,r=8,p=1$...`。
- 账号类操作（建账号、登录、生成配对码、移除设备）只认 cookie 会话；所有非 GET/HEAD Cookie 路由（含空请求体 `POST`/`DELETE`）强制校验 `Sec-Fetch-Site`（仅 `same-origin`/`none`）与匹配 `Origin`（或 `Sec-Fetch-Site: same-origin`），WS 升级强制校验精确非空 `Origin`。
- 提示注入隔离：用户手写文档（`SOUL.md` / `AGENTS.md`）与自动抽取/梦境记忆及终端事件完全分离；不可信自动记忆与终端上报事件均转义 XML 标签并用每轮随机 nonce 边界与不可信数据声明包裹，不原始拼入系统规则。
- Web 客户端零 XSS：源码禁用 `innerHTML` / `dangerouslySetInnerHTML` / `eval`，Markdown 经 `StreamdownView`（`rehype-sanitize`）净化，静态文件走白名单与严格单段 `/assets/` 校验（`src/http/static.ts`）+ 无 `eval`/WASM CSP。
- 云端 API Key 加密落盘、接口只回末四位；Web / 桌面端写的是同一份配置。

### 3.5.1 对话气泡归谁画

**用户消息也由服务端广播**（`say()` → `message_start(role:user)` + `message_end(text)`，
`messageId = u-<clientMessageId>`）：多端必须看到同一份对话，只靠发起端本地乐观追加的话，
换台设备（或 Web 页）就只看得到 Agent 说的话。发起的端按 id 去重，不会画两遍。

客户端两条约定：收到 `message_start` 先占位（用户行 `streaming:false`），`message_end` **按 id** 收尾，
按 id 找不到才回退到「最后一条 streaming 的 assistant」——启动时加载的历史消息用的是 `h-<序号>` 这类 id。

桌面端 `cloudStore.init()` 必须在已配对时**重新打开客户端通道**：快照（含历史）只在开通道后下发，
不开就是「重启后历史全没了」，而服务端其实一直有。

**游标只有一处定义**：`pi-bridge/src/cloud-protocol.ts` 的 `normalizeResumeCursor()` —— 只有正整数才算
「我收到哪了」，`0` / 负数 / `NaN` / 空串一律归为「没有游标」，此时必须回整份快照；照 0 去重放日志
只会把旧事件播一遍，快照里的消息一条都到不了客户端。三处都用它：服务端 upgrade 解析、
`Hub.sendInitial/resumeClient`（会话层再兜一次）。拼参数用 `clientCursorQuery(lastSeq, bootId)`，游标为空时
返回空串（不能拼出 `?lastAckSeq=0`），重连时同时附带服务端启动实例 `bootId` 以识别服务重启。Web 客户端在 `apps/cloud/web-src/cloudWebClient.ts` 的 `buildWebClientCursorQuery()` 保持同样口径，改规则时两边一起改。

**`resume(0)` 就是「给我一份快照」**（`buildSnapshotRequest()`）：桌面端 `CloudClientBridge.open()`
在连接已活着时（渲染层重载、云端页重新挂载）主动发这一帧——主进程的 socket 和游标还在，但渲染层
store 已经清空，不复用又不补快照就一直白屏。

服务端同理：`buildSnapshot()` 里先 `ensureAgent({ applyPendingConfig: false })` 再取历史（只读加载，不触发待生效配置拆建）。云端会话是懒初始化的（只在 say / 派活时起），
进程刚重启、还没人说话时 `sessionId` 还是 null，历史就会被投影成空——历史明明躺在 `agentDir/sessions/` 里。
`listen()` 成功后会立刻 `void ensureAgent()` 预热，所以这一句在正常路径上只是兜底，不会把首屏卡在
SDK 初始化上；配置解密失败时才每次快照都往 hub 推一条 `missing-cloud-config` 提示。

### 3.6 云端供应商目录与配置（`GET /v1/cloud-config/catalog` / `PUT /v1/cloud-config`）

云端与桌面端对齐同一套 8 家供应商预设与 Pi 内置目录（不再支持自定义 Base URL 或旧 `POST /v1/cloud-config/models` 端点）：

- `GET /v1/cloud-config/catalog` 合并 `models-store.json` 远端刷新缓存与 Pi 内置快照（按 `isRemoteCatalogEffective` 过滤上游下架模型），返回白名单 8 家供应商的模型能力摘要、`source`（`remote` / `bundled`）与 `apiKeySupported`；纯 OAuth 供应商（`openai-codex`）在云端开放 OAuth（P-02）前于配置下拉中禁用标注并在接口层显式拒绝 API Key 写入。
- `PUT /v1/cloud-config` 校验 `providerId` 支持 API Key 且 `model` 在生效目录白名单内：填新 Key 或切换供应商时执行一次轻量 `/models` 探测（非法字符、401/403 与 400 客户端错误拒绝；404/405/501、429/5xx 与网络抖动放行并记告警）；**同一供应商下仅更换默认模型时允许 `apiKey` 留空**（自动沿用已保存密文并返回 `reusedCredential: true`），跨供应商切换时若存在角色级模型覆写不在新目录内则附带非阻塞 `warning` 提示；凭证经 `AES-256-GCM` 加密落盘，响应仅返回脱敏掩码。
- `POST /v1/account/password` 支持 Web 管理员在设置页校验原密码后在线修改密码（并发 scrypt 限流 + `loginLimiter`），成功后递增 `sessionVersion` 立即吊销其他已登录会话并签发新 Cookie；`GET/PUT /v1/cloud-docs?roleId=` 支持按活跃角色编辑对应 `SOUL.md`（不误覆写 `default`）。
- 两边界面（Web 控制台与桌面端云端页）共用 `@pi-workbench/cloud-ui` 配置表单与同一套服务端配置。

### 3.7 云端 MCP 服务器（Phase F：`GET/PUT/DELETE /v1/mcp*` 与 `POST /v1/mcp/test`）

云端总控 Agent 支持同时挂载**远程 Streamable HTTP / SSE** 与**部署在自托管云主机本地的 `stdio`** 两类 MCP 服务器：

- **加密落盘（`cloud.db` schema v3 `mcp_servers` 表）**：完整配置（含 `env`、`headers`、`command`/`args`/`cwd`、`url`）经 `AES-256-GCM` 加密后存入 `config_cipher`，数据库不保存明文密钥；所有管理接口仅回脱敏掩码（`••••••••`），更新时自动保留未改动的既有密钥。
- **分级审批与安全边界**：云端内置工具（联网/记忆/定时/知识库/派活控制/后台子任务）与声明 `readOnlyHint: true` 的 MCP 只读工具自动放行；未声明只读的 MCP 外部写工具默认由 `CloudApprovalBroker` 拦截并推送多端确认卡（支持逐工具持久化 `allow`/`ask`/`deny` 覆盖，绝不跨大类连带放行；本地 `fs`/`bash`/`git` 仍严格禁止）；工具输出经 128 KB 截断与密钥脱敏。
- **热重载与轮次边界隔离**：新增/编辑/启停/删除 MCP 服务器后，空闲时立即平滑重建云端 Agent 运行时以刷新工具注册表与实时连接状态；若当前正执行轮次则**绝不打断**，延迟至下一轮次边界 `ensureAgent()` 生效；服务关闭时 `agent.dispose()` 统一关闭全部 MCP 传输与 stdio 子进程。
- **接口与双端共享管理 UI**：控制面提供 `GET /v1/mcp`、`PUT /v1/mcp/:id`、`DELETE /v1/mcp/:id`、`POST /v1/mcp/test`（复用 `requireUser`：Cookie 写操作强制同源 CSRF 校验，桌面端经 `cloud:mcp:{list,save,delete,test}` IPC 持 `clientToken` 代理）；Web 控制台「设置」页与桌面端 `CloudView` 设置弹窗共用 `@pi-workbench/cloud-ui` 的 `CloudMcpManager`（支持中英文）。
- **云主机本地 `stdio` 部署位置**：`apps/cloud/deploy/pi-cloud.service` 在保留 `ProtectSystem=strict` 等全部加固项的前提下新增可选 `ReadOnlyPaths=-/opt/pi-cloud/mcp`（目录不存在时自动忽略）；自托管 VPS 可将只读 stdio MCP 可执行脚本/包部署于 `/opt/pi-cloud/mcp`，需写状态的放 `/var/lib/pi-cloud/mcp`。

### 3.8 个人助理能力（联网搜索 / 主动记忆 / 定时提醒 / 对话回退 / 附件与 FTS5 知识库）

- **联网搜索与网页阅读（`apps/cloud/src/agent/web-search.ts` + `pi-bridge/web-search`）**：复用 `pi-web-access` 提供 `web_search`、`fetch_content`、`get_search_content` 只读工具（共享 6 家搜索供应商纯逻辑）；配置以 AES-256-GCM 存 `kv_state`，运行时仅将 `$PI_WORKBENCH_WEB_SEARCH_KEY_*` 占位符写入 `agent/web-search.json` 并强制 VPS 加固（禁用浏览器/Cookie/GitHub Clone/YouTube/视频/斜杠命令）与纵深防御 URL 拦截（拒绝非 `http(s)`、内网/回环/元数据地址与非法端口）；接口 `GET/PUT /v1/web-search`（桌面端经 `cloud:webSearch:{get,save}` IPC），双端共享 `CloudWebSearchForm`，更新后于下一轮次边界热重载。
- **主动记忆工具与双层 Prompt Cache 注入（`apps/cloud/src/agent/tools.ts` + `apps/cloud/src/memory/memory-engine.ts`）**：向云端 Agent 暴露 `remember`（支持全 9 类记忆及 `eventAt`/`expiresAt`/`salience`）、`search_memories`（混合关键词 + 语义向量召回）、`forget_memory`（保护 `source === 'manual'` 手工记忆）；上下文注入采用 **24,000 Token 总预算 + 3,000 Token 易变层保底**，拆为字节稳定的静态层（`staticPrompt`，写入 `systemPrompt` 保前缀 Prompt Cache）与本轮冻结的易变层（`volatileContext`，经 `context` 钩子临时前置至当前轮消息，不落 JSONL），支持增量 SQLite 写入与按作用域容量裁剪。
- **定时任务与提醒引擎（`apps/cloud/src/scheduler/scheduler.ts`，Schema v4+v15）**：基于 `croner` 持久化驱动 `schedules` 与 `schedule_runs`（支持 `once` / `cron` / `interval`；约束最小 cron 间隔 ≥5 分钟、启用上限 50 条、服务重启 15 分钟内单次任务宽限补跑）；到期通过 SDK `sendCustomMessage({ customType: 'schedule-event', triggerTurn: true, deliverAs: 'followUp' })` 唤醒所属角色会话；**连续失败自动暂停熔断**：同一任务连续失败达到阈值（默认 5 次）自动置 `enabled: false` 并主动唤醒创建/所属角色会话向用户说明失败原因与排查建议；提供聚合工具 `manage_schedule`（`list` / `create` / `update` / `delete`）、REST `/v1/schedules*` 与面向未来移动端的 `/v1/reminders`、桌面 IPC `cloud:schedules:*` 及共享 `CloudScheduleManager`。
- **对话重试与编辑重发（WS v1 能力 `session-rewind`）**：新增客户端帧 `retry` 与 `edit_resend`，由 `CloudSession` 调用 `agent.rewindToLastUser()` 定位并切回上一轮分支，并按角色广播 `role_rewound` 对齐客户端，避免旧分支事件残影。
- **多模态附件与 SQLite FTS5 个人知识库（`apps/cloud/src/knowledge/` + `pi-bridge/documents`，Schema v5）**：
  - `POST/GET/DELETE /v1/attachments` 支持二进制/base64 上传并落盘 `${dataDir}/attachments/`（图片经魔数核验 ≤5 MiB，文档 ≤15 MiB；Caddy 单独对 `/v1/attachments*` 与 `/v1/knowledge*` 放宽 `request_body max_size 25MB`，其余路由维持 `1MB`）；`say.attachmentIds` 将图片直传模型 `images`、将文档经 `pi-bridge/documents`（`fflate` + `saxes` + 云端 `unpdf`）抽取后以每轮随机 nonce 边界的不可信 XML 包裹注入。
  - 知识库由 `knowledge_docs` / `knowledge_chunks` / `knowledge_chunks_fts`（`fts5` + `trigram` 分词，不足 3 字符查询自动回退转义 `LIKE`）提供毫秒级中英文检索，按估算 Token 预算切分中英文文档（`chunker.ts`）；提供 Agent 工具 `search_knowledge`（省略 `query` 时列举最近/标签文档）/ `read_knowledge_doc` / `save_knowledge_note`、REST `/v1/knowledge*`、桌面 IPC `cloud:knowledge:*` 及双端共享 `CloudKnowledgeManager`。
- **沙盒配置文档读写与分级审批闸门（`apps/cloud/src/agent/{read-guard,doc-tools,approval-broker}.ts`，Schema v6 / WS v1 `tool-approval`）**：
  - 全角色放行路径白名单沙盒版标准 `read`（拒绝软链/目录/数据库/会话 JSONL；助理角色可读白名单 Markdown 与权限范围内 `role.json`，陪伴模式仅可读 Markdown 与已授权技能、禁止 `role.json`）；助理角色开放沙盒版标准 `edit` / `write`（主管家可改全局 `AGENTS.md`/`USER.md` 与任意活跃角色的 `{role.json,SOUL.md,USER.md,EXAMPLES.md}`，其他助理角色仅限自身目录，陪伴模式禁用），每次修改经 `CloudApprovalBroker` 单次 Diff 确认（`onceOnly: true` + 落盘前内容哈希 TOCTOU 防覆盖）；修改 `role.json` 在弹审批卡前执行全量 Schema 与业务校验（锁定 `id`/`schemaVersion`/`isDefault`/`sessionId`/`sessionDirHint`/`createdAt` 等系统元数据，校验 `modelId`/思考档位/`slug`/能力与陪伴配置），审批通过后同步写 SQLite + `role.json`（不覆盖 `SOUL.md`）、调用 `sessionPool.applyRoleUpdate()` 热生效（忙碌轮次延后至本轮结束）并广播刷新前端；`roles/<id>/SOUL.md`（含 `roles/default/SOUL.md`）为唯一磁盘真相源。
  - 同步拦截未声明 `readOnlyHint: true` 的 `mcp__*` 写工具并读取 `destructiveHint` 标识高危操作；支持 5 分钟超时 fail-closed、中止即刻解锁、多端 `approval_request`/`approval_resolved` 同步消卡、单工具粒度 `allow-tool` 持久化（`tool_approval_policies`）与 REST `/v1/approvals*` + 共享 `CloudApprovalCard`；无人值守的定时/后台轮次命中需确认工具时绝不挂起阻塞，直接 fail-closed 拒绝并提示汇报用户。
- **后台轻量 Sub-Agent、多角色专家委派与定时任务联动（`apps/cloud/src/subagent/runner.ts` + `apps/cloud/src/roles/` + `AgentManager.runEphemeralPrompt`，Schema v7+v9 / WS v1 `subagents` & `multi-role`）**：同进程复用 `ModelRuntime`/`McpClientHost` 与 Pi SDK `SessionManager.inMemory()` 跑纯内存隔离只读子会话（不落盘主会话 JSONL、不污染主上下文）；严格只读 + Depth=1 防递归 + 最多 3 并发 + 主会话两级并行分治与单轮并行工具调用；可委派专家名录随静态上下文内联，通过 `spawn_subtask({ role })` 点名任意启用 `allowAsSubagent` 的活跃专家角色，继承其 `SOUL.md` / 模型 / 思考档位 / 知识库标签偏好，并强制取「目标角色能力 ∩ 严格只读边界」交集（`compileRoleSubagentPolicy`）；以 `maxTurns`（默认 12 轮，保 Prompt Cache 不改工具列表）+ `StallWatchdog`（120s 无进展看门狗）+ 10 分钟墙钟上限分级控预算，持久化独立步骤轨迹（`turns_count` / `steps_json` / `caller_role_id` / `target_role_id`），超时/卡死时提取 `partialReport` 优雅降级并按需归档 FTS5 知识库，完成后以 `subagent-event` 异步唤醒调用方角色会话汇报；提供 `spawn_subtask` + 聚合工具 `manage_subtask`（`list` / `get` / `cancel`）与 `manage_task`（`get` / `message` / `cancel`）、定时任务 `executionMode: 'subagent'` 与归属 `roleId` 路由、REST `/v1/roles*` & `/v1/subtasks*`、桌面 IPC `cloud:roles:*` & `cloud:subtasks:*` 及共享 `CloudRoleSidebar`/`CloudRoleMobileBar`/`CloudRoleEditorModal`/`CloudSubtaskStrip`/`CloudSubtaskManager`。
- **多角色独立对话、陪伴模式与分层共享记忆（`apps/cloud/src/agent/session-pool.ts` + `apps/cloud/src/roles/` + `apps/cloud/src/companion/`，Schema v9–v14 / WS v1 `multi-role`）**：
  - 统一角色目录（内置 `default` 主管家 + 最多 50 个活跃自定义角色，归档不占额度；支持模板快速创建与共创向导 `role-wizard.ts`）。
  - `CloudSessionPool` 按需懒加载各角色会话（并发去重 + LRU 6 仅淘汰空闲控制器，磁盘 JSONL 完整保留），每角色独立目录 `roles/<id>/{role.json,SOUL.md,USER.md,EXAMPLES.md,sessions/}` 与独立能力白名单（18 个内置工具按角色能力确定性编译 + MCP `all`/`selected`/`none` + `disabledSkillIds` 技能剔除清单）、独立模型与思考档位覆写（同供应商目录内选择，切供应商不可用时静默回落全局默认），以及独立未读计数与 `/?role=<id>` 推送深链直达。
  - **云端 Skills 全生命周期管理与按角色控制的 Pi SDK 原生 `bash`（`apps/cloud/src/skills/skill-service.ts`）**：
    - 文件系统作为唯一真相源（零新增 SQLite 表、零新增依赖）：统一发现只读内置 `bundledSkillsDir`、用户可读写 `${dataDir}/skills` 与只读 `agentDir/skills`；支持 `GET/PUT/DELETE /v1/skills*` 在线管理 `SKILL.md` 及附属参考/脚本文件（`.md/.txt/.json/.yaml/.yml/.py/.sh/.js/.ts/.mjs/.cjs`），并复用 `pi-bridge/documents` `ZipArchive` 支持 ≤1 MiB `.zip` 技能包导入（剥离单顶层目录、防路径穿越/软链/隐藏文件/二进制/Zip Bomb、原子切换）。
    - **显式运行时重启**：技能磁盘改动仅递增 `skillsRevision` 标脏（`skillsDirty: true`），绝不静默中断在途会话；双端共享 `CloudSkillsManager`（桌面 `CloudView` 设置弹窗「技能」标签与 Cloud Web 设置页）展示脏状态警告与「重启 Agent 运行时」按钮（`POST /v1/runtime/restart` + 桌面 `cloud:runtime:restart` IPC），有角色回复或后台子任务在途时返回 `409 Conflict`，空闲时平滑重建 Agent 运行时。
    - **按角色技能剔除与陪伴模式一等支持**：所有角色（含助理与陪伴）默认启用全部技能，通过在 `CloudRoleEditorModal` 取消勾选写入 `capabilities.disabledSkillIds` 实现逐角色剔除，下一轮对话经 `before_agent_start` 与 `read-guard` 即刻生效、无需重启；陪伴模式在 `staticPrompt` 中经 Pi SDK `formatSkillsForPrompt` 注入已授权技能清单（保持 Prompt Cache 前缀稳定）。
    - **Pi SDK 原生 `bash` 与按角色开关控制**：不再叠加定制云端 `bash-tool.ts` 包装层，主会话与 Sub-Agent 均直接使用 Pi SDK 自带原生 `bash` 工具（保留进程启动时的 `sanitizeAgentShellEnv` 环境变量清洗）；按角色 `capabilities.bash` 开关精确控制可用性——助理角色默认开启（`bash: true`）、陪伴角色默认关闭（`bash: false`，可手动勾选开启）；后台 Sub-Agent 自动继承目标角色（无目标则调用方）的授权 Skills（配 `skillsOnly: true` 沙盒 `read`，严禁越界读 `SOUL.md`/`USER.md`/`AGENTS.md`）与 `caller ∩ target` 交集 `bash` 能力。
  - 分层共享记忆与陪伴闭环：`memories.role_id IS NULL` 为全局共享档案，非空为角色私有记忆；按角色 `memoryPolicy`（`global_plus_role` / `role_only` / `global_only`）严格控制上下文注入、检索删除与梦境整理；陪伴模式维护 `role_living_state`（近期工作态与待跟进 `openThreads`）、主动关怀 5 道硬护栏（`proactive_logs` 按 `sent`/非 `sent` 分桶保留）以及受控 `role_diary_entries`（仅近 36h 有新互动生成、绝不静默覆盖当日既有/手改日记，并在陪伴 `volatileContext` 轻量回注近 7 天最多 2 篇随笔）。

**Web 客户端的两条铁律**：

1. **草稿与配置态留在父级状态，不因标签切换或 WS 帧丢失**：聊天草稿（`draft`）、配置草稿（`configDraft`）、目录缓存（`configModels`）与文档草稿（`docDrafts`）全部由 `CloudWebApp` 持有，拉取模型目录通过函数式状态更新只补默认模型，绝不覆盖用户已输入的 API Key；保存成功后才清 `configDraft`。
2. **折叠右栏与 WS 增量更新绝不重建聊天区与编辑器 DOM**：消息行按 `React.memo` 隔离，右栏折叠只切换侧栏节点，会话输入框与记忆页 `AGENTS.md` 文本框在收到流式 / `task` / `read_state` 帧时始终保持 DOM 实例与焦点。
`tests/cloud/cloud-web-config-form.test.tsx` 与 `tests/cloud/cloud-web-app.test.tsx` 通过 Testing Library + jsdom 覆盖上述行为及流式思考块与 Streamdown 安全渲染回归。

## 4. 本机运行

```bash
npm install                      # 根 workspaces 含 apps/cloud
npm run build:bridge && npm run build:cloud

PI_CLOUD_ENC_KEY=$(node -e "console.log(require('crypto').randomBytes(32).toString('base64'))") \
PI_CLOUD_COOKIE_SECRET=dev-secret PI_CLOUD_DATA_DIR=./cache/pi-cloud-dev \
PI_CLOUD_PORT=8787 npm run cloud:start
```

打开 `http://127.0.0.1:8787/` → 建管理员账号 → 生成 6 位配对码 → 桌面端「云端 → 连接云端」填入。
`NODE_ENV !== 'production'` 时 cookie 不带 `Secure`（本机 http 调试）；生产口径不变。

## 5. 部署与主动更新 SOP（`/opt/pi-cloud`）

### 5.0 标准发布方式（方式 B：GitHub Actions 自动备包 + 按需主动上线）

> **设计原则**：`git push` 后由 GitHub Actions 自动打好预构建包备着，**服务器不跑定时自动重启**（避免在对话或工单执行中途意外打断）；等开发验收完毕需要上线时，由人或编码代理主动执行一次 `/opt/pi-cloud/update.sh` 拉包切换。

1. **推送触发备包**（仓库 [.github/workflows/cloud-release.yml](../../.github/workflows/cloud-release.yml)）：
   - `push` 到 `main` 触及 `apps/cloud/**`、`pi-bridge/**` 或云端共用前端组件（或手动 `gh workflow run cloud-release.yml`）时，GitHub Linux Runner 自动运行 `node scripts/build-cloud-bundle.mjs`；
   - 产出 `pi-cloud-bundle.tar.gz` 与 `pi-cloud-manifest.json`（含 `releaseId` / `commit` / `sha256`）并发布到滚动预发布 `cloud-latest`（`--prerelease --latest=false`，**绝不覆盖桌面端 `v*` 的 `/releases/latest`**）。
   - 查看最近一次备包状态：`gh run list --workflow cloud-release.yml --limit 3`（确认最新 commit 已 `completed / success`）。
2. **主动触发服务器拉包上线**（服务器仅装 `/opt/pi-cloud/update.sh`，零构建、零源码、不把 SSH 私钥放 GitHub）：
   ```bash
   # 先确认有新版可拉（只查 manifest，不下包）
   ssh -i <本机SSH私钥路径> ubuntu@<cloud-host> 'sudo /opt/pi-cloud/update.sh --dry-run'

   # 确认上线：下载 -> 校验 SHA-256 -> 解压 -> 原子切 current 软链 -> 重启 pi-cloud -> 20s /v1/health 校验（失败自动回滚）-> 保留最近 5 版
   ssh -i <本机SSH私钥路径> ubuntu@<cloud-host> 'sudo /opt/pi-cloud/update.sh'
   ```
   - 常用参数：`--dry-run`（仅检查）、`--force`（强制重装同 SHA 版本）。若改过 `apps/cloud/deploy/update.sh` 本身，上线后顺手执行 `sudo install -m 755 /opt/pi-cloud/current/deploy/update.sh /opt/pi-cloud/update.sh` 同步脚本。
   - **本机部署配置与 SSH 私钥注意**：公钥已配在服务器 `ubuntu` 账号；本机可在已被 `.gitignore` / ESLint / 打包清单忽略的 `.tmp/cloud-deploy.local.json` 保存连接元信息（`{ "host", "user", "keyPath", "domain?" }`，**仅存私钥路径、严禁放私钥明文，严禁提交到仓库**）。执行前优先读取该本机文件；若不存在再向用户索取。在 Windows 下若私钥文件继承了目录宽权限被 OpenSSH 拒载，不要修改原盘文件权限，可在 `%TEMP%` 建临时副本用 `icacls <tmp> /inheritance:r /grant:r "$env:USERNAME:(F)"` 收紧为仅当前用户权限后执行，并在 `finally` 中立即删除。
3. **上线后验收**：
   - 检查 `https://<cloud-host>/v1/health` 返回 `{"ok":true,"version":"<当前主版本>","ready":true}`（生产模式出于安全刻意隐藏 `hasAccount` / `hasConfig`；`update.sh` 升级时直接只读查本机 `cloud.db` 判定已配置模型则强制等待 `ready: true`，失败自动回滚）；
   - 检查 `https://<cloud-host>/` 返回 `200` 及新 `/assets/index-*.js`。

### 5.0.1 手工本地打包上传（GitHub 不可用时的兜底）

```bash
# 0) 本机打包（self-contained：dist + web + node_modules + deploy）
node scripts/build-cloud-bundle.mjs

# 1) 传上去
ssh -i <key> ubuntu@<host> 'sudo mkdir -p /opt/pi-cloud/releases && sudo chown $USER /opt/pi-cloud/releases'
STAMP=$(date +%Y%m%d%H%M%S)
tar czf - -C cache/cloud-bundle . | ssh -i <key> ubuntu@<host> "tar xzf - -C /opt/pi-cloud/releases/$STAMP"

# 2) 账号与目录（一次性）
sudo useradd --system --home /var/lib/pi-cloud --shell /usr/sbin/nologin pi-cloud
sudo install -d -o pi-cloud -g pi-cloud /var/lib/pi-cloud /var/backups/pi-cloud
sudo install -m 600 deploy/env.example /etc/pi-cloud/env   # 填 PI_CLOUD_ENC_KEY / COOKIE_SECRET

# 3) 单元、Caddy、备份
sudo install -m 644 deploy/pi-cloud.service /etc/systemd/system/
sudo install -m 755 deploy/backup.sh /opt/pi-cloud/backup.sh
sudo install -m 644 deploy/pi-cloud-backup.service deploy/pi-cloud-backup.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now pi-cloud pi-cloud-backup.timer
# Caddyfile.snippet 贴进站点块后：sudo caddy validate --config /etc/caddy/Caddyfile && sudo systemctl reload caddy
```

本机打包脚本产出的是**自包含**运行包（`dist` + `web` + `node_modules` + `deploy`），服务器不跑 `npm install`：
根 `package.json` 的 workspaces 带着桌面端的原生依赖（`node-pty`），即使 `--omit=dev` 也会被算进来。

**已踩过的三个坑（照抄会省一轮）**：

1. **node 路径**：单元里写 `ExecStart=/usr/bin/env node …`。apt 装在 `/usr/bin/node`，nodejs.org tarball 在
   `/usr/local/bin/node`；systemd 服务的 `PATH` 含 `/usr/local/bin`，写死绝对路径在两种装法里必砸一个。
2. **Caddy 日志目录**：站点块带 `log` 时，`/var/log/caddy` 必须存在且属主是运行 Caddy 的用户，否则 reload 直接 400。
3. **`sudo caddy validate` 会以 root 创建那个日志文件**（0600 root:root），之后 caddy 用户再也打不开 →
   reload 一直失败。validate 之后把该文件删掉（`sudo rm -f /var/log/caddy/*.log`）再 reload。

切换版本（`current` 软链 + 健康检查 + 自动回滚）：

```bash
sudo ln -sfn /opt/pi-cloud/releases/$STAMP /opt/pi-cloud/current
sudo systemctl restart pi-cloud
for i in $(seq 1 15); do
  curl -fsS http://127.0.0.1:8787/v1/health && break || sleep 1
done || { sudo ln -sfn /opt/pi-cloud/releases/$PREV /opt/pi-cloud/current && sudo systemctl restart pi-cloud; }
```

回滚就是把 `current` 指回上一条 release 再 `restart`；更新只替换 `releases/`，不碰数据目录。

### 5.1 验收脚本

`apps/cloud/scripts/acceptance.mjs` 跑一遍**不依赖真实模型**的 F / A 项（账号、配对、双通道、快照、
Key 掩码、协议拒绝、授权台账），32 条断言：

```bash
node apps/cloud/scripts/acceptance.mjs https://<域名>
```

前提：目标实例**还没建过账号**（脚本第一步会建临时账号）。跑完想恢复出厂：
`systemctl stop pi-cloud` → 清空 `PI_CLOUD_DATA_DIR` → `start`。

需要真实模型才能验的部分（真派活、里程碑、`ask_cloud` 追问、结果回流）在桌面端配对后手动走
[AGENT-TESTING](../guides/AGENT-TESTING.md) 的云端段。

### 5.2 现网记录

| 项 | 值 |
| --- | --- |
| 域名 / 反代 | `<cloud-host>` → Caddy → `127.0.0.1:8787` |
| 代码 | `/opt/pi-cloud/releases/<ts>` + `current` 软链（`update.sh` 滚动保留最近 5 版） |
| 数据 | `/var/lib/pi-cloud`（属主 `pi-cloud`） |
| 配置 / 密钥 | `/etc/pi-cloud/env`（`0600 root:root`）；可选 `PI_CLOUD_VAPID_SUBJECT`（RFC 8292 `mailto:` 或 `https:`，建议填管理员联系邮箱，避免部分推送服务拒绝默认 `mailto:ops@pi-cloud.local`）；出口代理启用 `NODE_USE_ENV_PROXY=1` + `HTTPS_PROXY=http://127.0.0.1:8118`（`NO_PROXY` 排除本机与国内供应商） |
| 单元 | `pi-cloud.service`（`Restart=always`、`ProtectSystem=strict`、`LimitNOFILE=65536`、`MemoryHigh=1200M`、`MemoryMax=1500M`、`NODE_OPTIONS=--max-old-space-size=640`）· `pi-warp-proxy.service`（`wireproxy` 用户态 WARP 出口，仅监听 `127.0.0.1:8118`，不改路由表）· `pi-cloud-backup.timer`（每日 03:20 UTC）；更新脚本 `/opt/pi-cloud/update.sh` 仅按需手动触发（不设自动定时重启），其 SQLite 探测与预更新快照一律经 `runuser -u "$SERVICE_USER"` 执行杜绝生成 `root` 属主 `-wal/-shm`，健康检查强制 `--noproxy 127.0.0.1,localhost` 并滚动清理旧 `pre-update-*.db` |
| 日志 | `journalctl -u pi-cloud` · `journalctl -u pi-warp-proxy` · `/var/log/caddy/pi-cloud.log`（20MiB × 5，`format filter` 脱敏敏感查询参数与鉴权头） |
| 备份 | `/var/backups/pi-cloud/pi-cloud-<ts>.tar.gz`，留 7 天（暂存目录位于 `BACKUP_DIR` 下不占 `/tmp`，排除 `./.cache`/`./.npm`/`./.local`/`./models`/`./voice-cache`，活写期 `tar` 退出码 `1` 记告警不中断，失败自动清理 `.part`） |

## 6. 排障

| 现象 | 先看 |
| --- | --- |
| 配对一直失败 | `journalctl -u pi-cloud`；确认 `PI_CLOUD_ENC_KEY` 没换过（换了要重新推模型配置） |
| 保存云端模型配置报 401/403 或探测失败 | 核对 API Key 是否有效、以及出口代理 / `NO_PROXY` 是否放通目标供应商 |
| 设备显示在线但收不到工单 | 检查 `cloud.db` 的 `devices` 表中该设备 `workspaces` 是否为仓库根、`isGit` 是否为 true |
| 工单卡在 `queued` | 终端日志 `[Cloud Task]`；60 秒后会被判超时 |
| 工单失败「not a git repository」 | 非 git 目录不接受派活（G10），先 `git init` |
| 显示「设备离线，工单已取消」 | 正常语义：离线即刻取消，不排队等回来 |
| Web 打不开 / 401 | Caddy 反代与 cookie 的 `Secure` 口径；`/v1/health` 是否能从服务器本机访问 |
| 备份里没有会话记录 | `backup.sh` 排除了 `workspace` / `cache`，但包含 `agent/`；检查 `PI_CLOUD_DATA_DIR` |
