/**
 * 云端 MCP、联网搜索、定时任务与提醒、推送通知、工具审批、后台 Sub-Agent、语音服务与 Skills 管理路由。
 */

import {
  cloudToolApprovalPolicySchema,
  isMcpToolName,
  type CloudSkillRuntimeStatus,
} from 'pi-bridge'
import { mcpServerIdSchema } from 'pi-bridge/mcp'
import { toWebSearchConfigView } from 'pi-bridge/web-search'
import { HttpError } from '../router.js'
import { encryptSecret } from '../../secure/config-crypto.js'
import {
  buildMaskedCloudMcpStatus,
  canReuseExistingMcpSecrets,
  decryptCloudMcpRecord,
  listCloudMcpStatuses,
  normalizeCloudMcpSaveInput,
  resolveCloudMcpTestTarget,
  testCloudMcpServer,
} from '../../mcp/cloud-mcp.js'
import {
  loadCloudWebSearchConfig,
  saveCloudWebSearchConfig,
  type SaveCloudWebSearchInput,
} from '../../agent/web-search.js'
import type {
  CloudScheduler,
  CreateScheduleInput,
  UpdateScheduleInput,
} from '../../scheduler/scheduler.js'
import {
  normalizeCloudApprovalDecision,
  type CloudApprovalBroker,
} from '../../agent/approval-broker.js'
import type { CloudSubagentRunner } from '../../subagent/runner.js'
import type {
  CloudVoiceService,
  SaveCloudVoiceConfigInput,
} from '../../companion/voice-service.js'
import type {
  CloudPushService,
  RegisterPushSubscriptionInput,
  SaveNotificationPrefsInput,
} from '../../notifications/push-service.js'
import {
  CLOUD_SKILL_MAX_FILE_BYTES,
  CLOUD_SKILL_MAX_ZIP_BYTES,
  type CloudSkillService,
} from '../../skills/skill-service.js'
import type { RouteRegistrationContext } from '../route-context.js'

export function registerToolsAndOpsRoutes(rctx: RouteRegistrationContext): void {
  const { router, deps, requireUser, requireAttachments } = rctx

  // ------------------------------ 云端 MCP 服务器（Phase F · Step F3） ------------------------------

  const mcpLogger = {
    info: (...args: unknown[]) => deps.logger.info(...args),
    warn: (...args: unknown[]) => deps.logger.warn(...args),
    error: (...args: unknown[]) => (deps.logger.error ?? deps.logger.warn)(...args),
    debug: (...args: unknown[]) => (deps.logger.debug ?? (() => undefined))(...args),
  }

  router.get('/v1/mcp', (ctx) => {
    requireUser(ctx)
    const liveStatuses = deps.getMcpStatuses ? deps.getMcpStatuses() : []
    return {
      servers: listCloudMcpStatuses(
        deps.store,
        deps.config.encryptionKey,
        liveStatuses,
        deps.logger
      ),
    }
  })

  router.put('/v1/mcp/:id', async (ctx) => {
    requireUser(ctx)
    const rawId = ctx.params.id ?? ''
    const idCheck = mcpServerIdSchema.safeParse(rawId)
    if (!idCheck.success) {
      throw new HttpError(400, idCheck.error.issues[0]?.message ?? 'Invalid MCP server id')
    }
    const body = await ctx.json<unknown>(64 * 1024)
    const existingRow = deps.store.getMcpServerRecord(idCheck.data)
    const existingConfig = existingRow
      ? decryptCloudMcpRecord(existingRow, deps.config.encryptionKey, deps.logger)
      : null

    const normalized = normalizeCloudMcpSaveInput(idCheck.data, body, existingConfig)
    if (!normalized.ok) {
      throw new HttpError(400, normalized.error)
    }

    const configCipher = encryptSecret(
      JSON.stringify(normalized.config),
      deps.config.encryptionKey
    )
    deps.store.upsertMcpServerRecord({
      id: normalized.config.id,
      name: normalized.config.name,
      transport: normalized.config.transport,
      enabled: normalized.config.enabled,
      configCipher,
      updatedAt: Date.now(),
    })
    if (existingConfig && !canReuseExistingMcpSecrets(normalized.config, existingConfig)) {
      // 目标地址/命令/传输方式变更后，旧服务器名下的工具审批白名单必须清空以防越权复用
      deps.store.deleteToolApprovalPoliciesByServer(normalized.config.id)
    }
    deps.logger.info(
      `[cloud] MCP server saved: ${normalized.config.id} (${normalized.config.transport}, enabled=${normalized.config.enabled})`
    )
    deps.onMcpChanged?.()

    const liveStatuses = deps.getMcpStatuses ? deps.getMcpStatuses() : []
    const live = liveStatuses.find((item) => item.id === normalized.config.id)
    return {
      ok: true,
      server: buildMaskedCloudMcpStatus(normalized.config, live),
    }
  })

  router.delete('/v1/mcp/:id', (ctx) => {
    requireUser(ctx)
    const rawId = ctx.params.id ?? ''
    const idCheck = mcpServerIdSchema.safeParse(rawId)
    if (!idCheck.success) {
      throw new HttpError(400, idCheck.error.issues[0]?.message ?? 'Invalid MCP server id')
    }
    const deleted = deps.store.deleteMcpServerRecord(idCheck.data)
    if (!deleted) {
      throw new HttpError(404, 'MCP server not found')
    }
    deps.store.deleteToolApprovalPoliciesByServer(idCheck.data)
    deps.logger.info(`[cloud] MCP server deleted: ${idCheck.data}`)
    deps.onMcpChanged?.()
    return { ok: true }
  })

  router.post('/v1/mcp/test', async (ctx) => {
    requireUser(ctx)
    const body = await ctx.json<{ id?: unknown; config?: unknown }>(64 * 1024)
    const target = resolveCloudMcpTestTarget(
      body ?? {},
      deps.store,
      deps.config.encryptionKey,
      deps.logger
    )
    if (!target.ok) {
      throw new HttpError(target.status, target.error)
    }
    const result = deps.testMcpServer
      ? await deps.testMcpServer(target.config)
      : await testCloudMcpServer(target.config, {
          defaultCwd: deps.config.workspaceDir,
          logger: mcpLogger,
        })
    return {
      ok: result.ok,
      tools: result.tools,
      latencyMs: result.latencyMs,
      ...(result.error !== undefined ? { error: result.error } : {}),
    }
  })

  // ------------------------------ 云端联网搜索配置（Personal Agent M1） ------------------------------

  router.get('/v1/web-search', (ctx) => {
    requireUser(ctx)
    const loaded = loadCloudWebSearchConfig(deps.store, deps.config.encryptionKey, deps.logger)
    return { config: toWebSearchConfigView(loaded) }
  })

  router.put('/v1/web-search', async (ctx) => {
    requireUser(ctx)
    const body = await ctx.json<SaveCloudWebSearchInput>(32 * 1024)
    const saved = await saveCloudWebSearchConfig(
      deps.store,
      deps.config.encryptionKey,
      body ?? {},
      deps.logger
    )
    if (!saved.ok) {
      throw new HttpError(400, saved.error)
    }
    deps.logger.info(
      `[cloud] web search config updated: provider=${saved.view.provider ?? 'auto'} endpoint=${saved.view.endpoint}`
    )
    await deps.onWebSearchChanged?.()
    return { ok: true, config: saved.view }
  })

  // ------------------------------ 云端定时任务与提醒（Personal Agent M2a） ------------------------------

  const requireScheduler = (): CloudScheduler => {
    if (!deps.scheduler) throw new HttpError(503, 'Scheduler not initialized')
    return deps.scheduler
  }

  router.get('/v1/schedules', (ctx) => {
    requireUser(ctx)
    return { schedules: requireScheduler().list() }
  })

  router.post('/v1/schedules', async (ctx) => {
    requireUser(ctx)
    const body = await ctx.json<CreateScheduleInput>(32 * 1024)
    const created = requireScheduler().create({
      ...body,
      createdBy: 'user',
    })
    if (!created.ok) throw new HttpError(400, created.error)
    return { schedule: created.schedule }
  })

  router.patch('/v1/schedules/:id', async (ctx) => {
    requireUser(ctx)
    const id = ctx.params.id ?? ''
    if (!id) throw new HttpError(400, 'Schedule id is required')
    const body = await ctx.json<UpdateScheduleInput>(32 * 1024)
    const updated = requireScheduler().update(id, body ?? {})
    if (!updated.ok) {
      throw new HttpError(updated.error.startsWith('Schedule not found') ? 404 : 400, updated.error)
    }
    return { schedule: updated.schedule }
  })

  router.delete('/v1/schedules/:id', (ctx) => {
    requireUser(ctx)
    const id = ctx.params.id ?? ''
    if (!id) throw new HttpError(400, 'Schedule id is required')
    const removed = requireScheduler().remove(id)
    if (!removed) throw new HttpError(404, 'Schedule not found')
    return { ok: true }
  })

  router.post('/v1/schedules/:id/run', async (ctx) => {
    requireUser(ctx)
    const id = ctx.params.id ?? ''
    if (!id) throw new HttpError(400, 'Schedule id is required')
    const outcome = await requireScheduler().runNow(id)
    if (!outcome.ok) {
      const status = outcome.error.startsWith('Schedule not found')
        ? 404
        : outcome.error.includes('already running')
          ? 409
          : 400
      throw new HttpError(status, outcome.error)
    }
    return { ok: true, run: outcome.run }
  })

  router.get('/v1/schedules/:id/runs', (ctx) => {
    requireUser(ctx)
    const id = ctx.params.id ?? ''
    if (!id) throw new HttpError(400, 'Schedule id is required')
    const limit = Number(ctx.url.searchParams.get('limit') ?? 30)
    return {
      runs: requireScheduler().listRuns(id, Number.isFinite(limit) ? limit : 30),
    }
  })

  /** 全局提醒执行流（按触发时间倒序，供桌面、Web 与未来手机 App 消费） */
  router.get('/v1/reminders', (ctx) => {
    requireUser(ctx)
    const limit = Number(ctx.url.searchParams.get('limit') ?? 50)
    return {
      runs: requireScheduler().listRuns(undefined, Number.isFinite(limit) ? limit : 50),
    }
  })


  // ------------------------------ 自有客户端主动通知与 Web Push（Phase 1） ------------------------------

  const requirePush = (): CloudPushService => {
    if (!deps.pushService) throw new HttpError(503, 'Push notification service not initialized')
    return deps.pushService
  }

  router.get('/v1/notifications/config', async (ctx) => {
    requireUser(ctx)
    return requirePush().getConfigView()
  })

  router.put('/v1/notifications/config', async (ctx) => {
    requireUser(ctx)
    const body = await ctx.json<SaveNotificationPrefsInput>(8 * 1024)
    const prefs = requirePush().savePrefs(body ?? {})
    return { ok: true, prefs }
  })

  router.post('/v1/notifications/subscriptions', async (ctx) => {
    requireUser(ctx)
    const body = await ctx.json<RegisterPushSubscriptionInput>(16 * 1024)
    const rawUa = ctx.req.headers['user-agent']
    const userAgent = Array.isArray(rawUa) ? rawUa[0] : rawUa
    try {
      const subscription = requirePush().registerSubscription({
        ...(body ?? {}),
        userAgent: body?.userAgent ?? userAgent,
      })
      return { ok: true, subscription }
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : 'Invalid push subscription')
    }
  })

  router.delete('/v1/notifications/subscriptions/:id', (ctx) => {
    requireUser(ctx)
    const id = ctx.params.id ?? ''
    if (!id) throw new HttpError(400, 'Subscription id is required')
    const deleted = requirePush().deleteSubscription(id)
    if (!deleted) throw new HttpError(404, 'Push subscription not found')
    return { ok: true }
  })

  router.post('/v1/notifications/unsubscribe', async (ctx) => {
    requireUser(ctx)
    const body = await ctx.json<{ endpoint?: unknown }>(8 * 1024)
    const endpoint = typeof body?.endpoint === 'string' ? body.endpoint.trim() : ''
    if (!endpoint) throw new HttpError(400, 'endpoint is required')
    const deleted = requirePush().deleteSubscriptionByEndpoint(endpoint)
    return { ok: true, deleted }
  })

  router.post('/v1/notifications/test', async (ctx) => {
    requireUser(ctx)
    const body = await ctx.json<{ subscriptionId?: unknown }>(4 * 1024)
    const subscriptionId =
      typeof body?.subscriptionId === 'string' && body.subscriptionId.trim()
        ? body.subscriptionId.trim()
        : undefined
    const result = await requirePush().sendTest(subscriptionId)
    return { ok: true, result }
  })

  // ------------------------------ 云端分级审批闸门（Personal Agent P0-1） ------------------------------

  const requireApprovals = (): CloudApprovalBroker => {
    if (!deps.approvalBroker) throw new HttpError(503, 'Approval broker not initialized')
    return deps.approvalBroker
  }

  router.get('/v1/approvals', (ctx) => {
    requireUser(ctx)
    const broker = requireApprovals()
    return {
      pending: broker.listPending(),
      policies: broker.listPolicies(),
    }
  })

  router.post('/v1/approvals/:id/respond', async (ctx) => {
    requireUser(ctx)
    const id = ctx.params.id ?? ''
    if (!id) throw new HttpError(400, 'Approval request id is required')
    const body = await ctx.json<unknown>(8 * 1024)
    const decision = normalizeCloudApprovalDecision(body)
    if (!decision) throw new HttpError(400, 'Invalid approval decision')
    const handled = requireApprovals().respond(id, decision)
    if (!handled) throw new HttpError(404, 'Approval request not found or already resolved')
    return { ok: true }
  })

  router.put('/v1/approvals/policies', async (ctx) => {
    requireUser(ctx)
    const body = await ctx.json<{ toolName?: unknown; policy?: unknown }>(8 * 1024)
    const toolName = typeof body?.toolName === 'string' ? body.toolName.trim() : ''
    if (!toolName || toolName.length > 256 || !isMcpToolName(toolName)) {
      throw new HttpError(400, 'A valid MCP tool name (mcp__...) is required')
    }
    const parsedPolicy = cloudToolApprovalPolicySchema.safeParse(body?.policy)
    if (!parsedPolicy.success) {
      throw new HttpError(400, 'policy must be "allow", "ask", or "deny"')
    }
    const record = requireApprovals().setPolicy(toolName, parsedPolicy.data)
    return { policy: record }
  })

  router.delete('/v1/approvals/policies/:toolName', (ctx) => {
    requireUser(ctx)
    // router.match() 已对路由参数做过一次 decodeURIComponent，绝不再二次解码避免 %25xx 被误还原
    const toolName = (ctx.params.toolName ?? '').trim()
    if (!toolName) throw new HttpError(400, 'toolName is required')
    const deleted = requireApprovals().deletePolicy(toolName)
    if (!deleted) throw new HttpError(404, 'Approval policy not found')
    return { ok: true }
  })

  // ------------------------------ 后台 Sub-Agent 任务管理（Personal Agent P0-2） ------------------------------

  const requireSubagents = (): CloudSubagentRunner => {
    if (!deps.subagents) throw new HttpError(503, 'Subagent runner not initialized')
    return deps.subagents
  }

  router.get('/v1/subtasks', (ctx) => {
    requireUser(ctx)
    const limit = Number(ctx.url.searchParams.get('limit') ?? 30)
    return { runs: requireSubagents().list(Number.isFinite(limit) ? limit : 30) }
  })

  router.get('/v1/subtasks/:id', (ctx) => {
    requireUser(ctx)
    const id = ctx.params.id ?? ''
    if (!id) throw new HttpError(400, 'Subtask id is required')
    const run = requireSubagents().get(id)
    if (!run) throw new HttpError(404, 'Subtask not found')
    return { run }
  })

  router.post('/v1/subtasks/:id/cancel', (ctx) => {
    requireUser(ctx)
    const id = ctx.params.id ?? ''
    if (!id) throw new HttpError(400, 'Subtask id is required')
    const cancelled = requireSubagents().cancel(id)
    if (!cancelled) throw new HttpError(409, 'Subtask is not currently running')
    return { ok: true }
  })


  // ------------------------------ 语音消息配置 / STT / TTS 与轻量反应（Phase 4） ------------------------------

  const requireVoice = (): CloudVoiceService => {
    if (!deps.voiceService) throw new HttpError(503, 'Voice service unavailable')
    return deps.voiceService
  }

  router.get('/v1/voice-config', (ctx) => {
    requireUser(ctx)
    return { ok: true, config: requireVoice().getConfigView() }
  })

  router.put('/v1/voice-config', async (ctx) => {
    requireUser(ctx)
    const body = await ctx.json<SaveCloudVoiceConfigInput>(16 * 1024)
    const config = requireVoice().saveConfig(body ?? {})
    return { ok: true, config }
  })

  router.post('/v1/voice/transcribe', async (ctx) => {
    requireUser(ctx)
    const body = await ctx.json<{ attachmentId?: unknown; force?: unknown }>(8 * 1024)
    const attachmentId = typeof body?.attachmentId === 'string' ? body.attachmentId.trim() : ''
    if (!attachmentId) throw new HttpError(400, 'attachmentId is required')
    const force = body?.force === true
    const loaded = await requireAttachments().readBinary(attachmentId)
    if (!loaded || loaded.record.kind !== 'audio') {
      throw new HttpError(404, 'Audio attachment not found')
    }
    if (!force && loaded.record.extractedText && loaded.record.extractedText.trim()) {
      return {
        ok: true,
        attachmentId,
        transcript: loaded.record.extractedText.trim(),
        cached: true,
      }
    }
    try {
      const transcript = await requireVoice().transcribeAudio({
        bytes: loaded.bytes,
        filename: loaded.record.filename,
        mimeType: loaded.record.mimeType,
      })
      requireAttachments().setTranscript(attachmentId, transcript)
      return { ok: true, attachmentId, transcript, cached: false }
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : 'Transcription failed')
    }
  })

  router.post('/v1/voice/tts', async (ctx) => {
    requireUser(ctx)
    const body = await ctx.json<{
      text?: unknown
      roleId?: unknown
      voiceId?: unknown
      speed?: unknown
    }>(32 * 1024)
    const text = typeof body?.text === 'string' ? body.text.trim() : ''
    if (!text) throw new HttpError(400, 'text is required')
    const roleId = typeof body?.roleId === 'string' && body.roleId.trim() ? body.roleId.trim() : null
    const roleVoice = roleId ? deps.store.getRole(roleId)?.companionConfig?.voice : undefined
    const voiceId =
      typeof body?.voiceId === 'string' && body.voiceId.trim()
        ? body.voiceId.trim()
        : roleVoice?.voiceId
    const speed =
      typeof body?.speed === 'number' && Number.isFinite(body.speed)
        ? body.speed
        : roleVoice?.speed
    try {
      const synthesized = await requireVoice().synthesizeSpeech({ text, voiceId, speed })
      return {
        ok: true,
        audioBase64: synthesized.bytes.toString('base64'),
        mimeType: synthesized.mimeType,
        cached: synthesized.cached,
      }
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : 'Speech synthesis failed')
    }
  })


  // ------------------------------ 云端 Agent Skills 管理与显性重启运行时 ------------------------------

  const requireSkillService = (): CloudSkillService => {
    if (!deps.skillService) throw new HttpError(503, 'Skill service not initialized')
    return deps.skillService
  }

  const readRuntimeStatus = (): CloudSkillRuntimeStatus =>
    deps.getSkillRuntimeStatus?.() ?? {
      agentReady: Boolean(deps.isAgentReady?.()),
      busy: false,
      activeSubagents: 0,
      skillsDirty: false,
      skillsRevision: 0,
      appliedSkillsRevision: 0,
    }

  const toSkillHttpError = (err: { code: string; error: string }): HttpError => {
    const status =
      err.code === 'not_found'
        ? 404
        : err.code === 'conflict'
          ? 409
          : err.code === 'readonly'
            ? 403
            : err.code === 'too_large'
              ? 413
              : 400
    return new HttpError(status, err.error)
  }

  router.get('/v1/skills', async (ctx) => {
    requireUser(ctx)
    const skills = await requireSkillService().listSkills()
    return { skills, runtime: readRuntimeStatus() }
  })

  router.post('/v1/skills/import', async (ctx) => {
    requireUser(ctx)
    const svc = requireSkillService()
    const contentType = String(ctx.req.headers['content-type'] ?? '').toLowerCase()
    let zipBuffer: Buffer
    let skillId: string | undefined
    let overwrite = false

    if (contentType.includes('application/json')) {
      const body = await ctx.json<{
        base64?: unknown
        skillId?: unknown
        overwrite?: unknown
      }>(Math.ceil(CLOUD_SKILL_MAX_ZIP_BYTES * 1.45) + 16 * 1024)
      if (typeof body?.base64 !== 'string' || !body.base64.trim()) {
        throw new HttpError(400, 'base64 ZIP payload is required')
      }
      const cleaned = body.base64.trim().replace(/^data:[^;]+;base64,/i, '')
      zipBuffer = Buffer.from(cleaned, 'base64')
      skillId = typeof body.skillId === 'string' && body.skillId.trim() ? body.skillId.trim() : undefined
      overwrite = body.overwrite === true
    } else {
      zipBuffer = await ctx.raw(CLOUD_SKILL_MAX_ZIP_BYTES + 1024)
      skillId = ctx.url.searchParams.get('skillId')?.trim() || undefined
      const rawOverwrite = ctx.url.searchParams.get('overwrite')?.trim().toLowerCase()
      overwrite = rawOverwrite === '1' || rawOverwrite === 'true'
    }

    const res = await svc.importUserSkillZip(zipBuffer, {
      ...(skillId ? { skillId } : {}),
      overwrite,
    })
    if (!res.ok) throw toSkillHttpError(res)
    deps.onSkillsChanged?.()
    deps.logger.info(
      `[cloud] skill imported: ${res.skill.id} (${res.importedFiles.length} files, skipped=${res.skippedFiles.length})`
    )
    return {
      ok: true,
      skill: res.skill,
      importedFiles: res.importedFiles,
      skippedFiles: res.skippedFiles,
      overwritten: res.overwritten,
      runtime: readRuntimeStatus(),
    }
  })

  router.get('/v1/skills/:id', async (ctx) => {
    requireUser(ctx)
    const id = (ctx.params.id ?? '').trim()
    const skill = await requireSkillService().getSkill(id)
    if (!skill) throw new HttpError(404, 'Skill not found')
    return { skill, runtime: readRuntimeStatus() }
  })

  router.put('/v1/skills/:id', async (ctx) => {
    requireUser(ctx)
    const id = (ctx.params.id ?? '').trim()
    const body = await ctx.json<{ content?: unknown }>(CLOUD_SKILL_MAX_FILE_BYTES + 8 * 1024)
    if (typeof body?.content !== 'string') {
      throw new HttpError(400, 'content (string) is required')
    }
    const res = await requireSkillService().saveUserSkill(id, body.content)
    if (!res.ok) throw toSkillHttpError(res)
    deps.onSkillsChanged?.()
    deps.logger.info(`[cloud] skill saved: ${res.skill.id}`)
    return { ok: true, skill: res.skill, runtime: readRuntimeStatus() }
  })

  router.delete('/v1/skills/:id', async (ctx) => {
    requireUser(ctx)
    const id = (ctx.params.id ?? '').trim()
    const res = await requireSkillService().deleteUserSkill(id)
    if (!res.ok) throw toSkillHttpError(res)
    deps.onSkillsChanged?.()
    deps.logger.info(`[cloud] skill deleted: ${id}`)
    return { ok: true, runtime: readRuntimeStatus() }
  })

  router.get('/v1/skills/:id/file', async (ctx) => {
    requireUser(ctx)
    const id = (ctx.params.id ?? '').trim()
    const relPath = ctx.url.searchParams.get('path')?.trim() ?? ''
    if (!relPath) throw new HttpError(400, 'path query parameter is required')
    const res = await requireSkillService().readSkillFile(id, relPath)
    if (!res.ok) throw toSkillHttpError(res)
    return { path: res.path, content: res.content, editable: res.editable }
  })

  router.put('/v1/skills/:id/file', async (ctx) => {
    requireUser(ctx)
    const id = (ctx.params.id ?? '').trim()
    const body = await ctx.json<{ path?: unknown; content?: unknown }>(
      CLOUD_SKILL_MAX_FILE_BYTES + 8 * 1024
    )
    const relPath =
      (typeof body?.path === 'string' && body.path.trim()) ||
      ctx.url.searchParams.get('path')?.trim() ||
      ''
    if (!relPath) throw new HttpError(400, 'path is required')
    if (typeof body?.content !== 'string') {
      throw new HttpError(400, 'content (string) is required')
    }
    const res = await requireSkillService().saveUserSkillFile(id, relPath, body.content)
    if (!res.ok) throw toSkillHttpError(res)
    deps.onSkillsChanged?.()
    deps.logger.info(`[cloud] skill file saved: ${res.skill.id}/${res.path}`)
    return { ok: true, skill: res.skill, path: res.path, runtime: readRuntimeStatus() }
  })

  router.delete('/v1/skills/:id/file', async (ctx) => {
    requireUser(ctx)
    const id = (ctx.params.id ?? '').trim()
    const relPath = ctx.url.searchParams.get('path')?.trim() ?? ''
    if (!relPath) throw new HttpError(400, 'path query parameter is required')
    const res = await requireSkillService().deleteUserSkillFile(id, relPath)
    if (!res.ok) throw toSkillHttpError(res)
    deps.onSkillsChanged?.()
    deps.logger.info(`[cloud] skill file deleted: ${res.skill.id}/${relPath}`)
    return { ok: true, skill: res.skill, runtime: readRuntimeStatus() }
  })

  router.post('/v1/runtime/restart', async (ctx) => {
    requireUser(ctx)
    if (!deps.onRestartRuntime) {
      throw new HttpError(503, 'Runtime restart handler not initialized')
    }
    const res = await deps.onRestartRuntime()
    if (!res.ok) {
      throw new HttpError(res.busy ? 409 : 500, res.error)
    }
    return res
  })

}
