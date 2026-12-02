/**
 * 云端多角色管理、向导、近期状态/日记/主动关怀日志、消息反应与会话控制路由。
 */

import { randomBytes } from 'crypto'
import {
  CLOUD_DEFAULT_ROLE_ID,
  CLOUD_MAX_ACTIVE_ROLES,
  isCloudRoleAvatar,
  isCompanionModeConfig,
  isValidCloudRoleId,
  normalizeCloudRoleCapabilities,
  normalizeCloudRoleCompanionConfig,
  type CloudRoleAvatar,
  type CloudRoleMemoryPolicy,
  type CloudRoleSummary,
} from 'pi-bridge'
import { isEffectiveCatalogModel } from '../../agent/provider-models.js'
import { HttpError } from '../router.js'
import type { CloudSession } from '../../agent/cloud-session.js'
import type { CloudRoleRecord } from '../../store/store.js'
import {
  CLOUD_ROLE_TEMPLATES,
  allocateRoleId,
  sanitizeRoleSlug,
} from '../../roles/role-policy.js'
import {
  CLOUD_EXAMPLES_MAX_BYTES,
  deleteRoleFiles,
  readRoleExamplesFromDisk,
  readRoleSoulFromDisk,
  readRoleUserProfileFromDisk,
  saveRoleExamplesDoc,
  saveRoleUserProfileDoc,
  writeRoleFiles,
} from '../../roles/role-files.js'
import type { CloudRoleWizardDraft } from '../../roles/role-wizard.js'
import { CLOUD_DOC_MAX_BYTES } from '../../memory/memory-store.js'
import type { RouteRegistrationContext } from '../route-context.js'

export function registerRolesAndSessionRoutes(rctx: RouteRegistrationContext): void {
  const { router, deps, requireUser } = rctx

  // ------------------------------ 云端角色管理（Personal Agent Multi-Role） ------------------------------

  const ALLOWED_THINKING_LEVELS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

  const normalizeKnowledgeTags = (raw: unknown): string[] => {
    if (!Array.isArray(raw)) return []
    const seen = new Set<string>()
    const out: string[] = []
    for (const item of raw) {
      if (typeof item !== 'string') continue
      const clean = item.trim().slice(0, 32)
      if (!clean) continue
      const key = clean.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      out.push(clean)
      if (out.length >= 20) break
    }
    return out
  }

  const normalizeRoleMemoryPolicy = (raw: unknown, fallback: CloudRoleMemoryPolicy = 'global_plus_role'): CloudRoleMemoryPolicy =>
    raw === 'role_only' || raw === 'global_only' || raw === 'global_plus_role' ? raw : fallback

  const serializeRoleDetail = async (role: CloudRoleRecord, summary?: CloudRoleSummary) => {
    const [soulText, userProfileText, examplesText] = await Promise.all([
      readRoleSoulFromDisk(deps.config.dataDir, role.id, role.systemPrompt),
      readRoleUserProfileFromDisk(deps.config.dataDir, role.id),
      readRoleExamplesFromDisk(deps.config.dataDir, role.id),
    ])
    const useGlobalUserProfile = role.useGlobalUserProfile !== false
    return {
      ...(summary ?? {
        id: role.id,
        slug: role.slug,
        name: role.name,
        avatar: role.avatar,
        description: role.description,
        isDefault: role.isDefault,
        archived: role.archived,
        sortOrder: role.sortOrder,
        modelId: role.modelId,
        thinkingLevel: role.thinkingLevel,
        capabilities: role.capabilities,
        memoryPolicy: role.memoryPolicy,
        knowledgeTags: role.knowledgeTags,
        useGlobalUserProfile,
        ...(role.companionConfig ? { companionConfig: role.companionConfig } : {}),
        status: 'idle' as const,
        canStopReply: false,
        unreadCount: 0,
        createdAt: role.createdAt,
        updatedAt: role.updatedAt,
      }),
      useGlobalUserProfile,
      ...(role.companionConfig ? { companionConfig: role.companionConfig } : {}),
      systemPrompt: soulText,
      userProfile: userProfileText,
      examples: examplesText,
      sessionId: role.sessionId,
    }
  }

  const resolveRoleSession = (
    rawRoleId?: string | null,
    options?: { allowArchived?: boolean }
  ): CloudSession => {
    const roleId = typeof rawRoleId === 'string' && rawRoleId.trim() ? rawRoleId.trim() : CLOUD_DEFAULT_ROLE_ID
    if (!deps.sessionPool) return deps.session
    const role = deps.store.getRole(roleId)
    if (!role) throw new HttpError(404, `Role not found: ${roleId}`)
    if (role.archived && !options?.allowArchived) {
      throw new HttpError(409, `Role "${role.name}" is archived.`, 'role-archived')
    }
    return deps.sessionPool.getOrCreate(role.id)
  }

  router.get('/v1/roles', async (ctx) => {
    requireUser(ctx)
    const includeArchived = ctx.url.searchParams.get('includeArchived') === '1'
    const records = deps.store.listRoles({ includeArchived })
    const summaryMap = new Map(
      (deps.listRoleSummaries?.(includeArchived) ?? []).map((item) => [item.id, item])
    )
    const roles = await Promise.all(
      records.map((record) => serializeRoleDetail(record, summaryMap.get(record.id)))
    )
    return { roles, templates: CLOUD_ROLE_TEMPLATES }
  })

  router.post('/v1/roles', async (ctx) => {
    requireUser(ctx)
    const body = await ctx.json<{
      name?: unknown
      slug?: unknown
      avatar?: unknown
      description?: unknown
      systemPrompt?: unknown
      userProfile?: unknown
      examples?: unknown
      modelId?: unknown
      thinkingLevel?: unknown
      capabilities?: unknown
      memoryPolicy?: unknown
      knowledgeTags?: unknown
      useGlobalUserProfile?: unknown
      companionConfig?: unknown
      sortOrder?: unknown
    }>(CLOUD_DOC_MAX_BYTES * 2 + CLOUD_EXAMPLES_MAX_BYTES + 16 * 1024)

    const name = typeof body?.name === 'string' ? body.name.trim().slice(0, 80) : ''
    if (!name) throw new HttpError(400, 'Role name is required')
    if (deps.store.countActiveRoles() >= CLOUD_MAX_ACTIVE_ROLES) {
      throw new HttpError(400, `Maximum of ${CLOUD_MAX_ACTIVE_ROLES} active roles reached.`)
    }

    const existingAll = deps.store.listRoles({ includeArchived: true })
    // 将已占用 id 与 slug 一并传入分配器，确保诸如 "chief" 的 slug 碰撞也能分配到全局唯一 ID 与 slug
    const existingIdsAndSlugs = new Set<string>()
    for (const item of existingAll) {
      existingIdsAndSlugs.add(item.id.toLowerCase())
      existingIdsAndSlugs.add(item.slug.toLowerCase())
    }
    const rawSlug = typeof body?.slug === 'string' ? body.slug.trim() : ''
    const cleanSlug = rawSlug ? sanitizeRoleSlug(rawSlug) : sanitizeRoleSlug(name)
    const id = allocateRoleId(cleanSlug, existingIdsAndSlugs)
    let slug = cleanSlug || id
    if (deps.store.findRoleBySlug(slug)) {
      slug = id
    }

    const avatar: CloudRoleAvatar = isCloudRoleAvatar(body?.avatar) ? body.avatar : 'sparkles'
    const description =
      typeof body?.description === 'string' ? body.description.trim().slice(0, 400) : ''
    const systemPrompt =
      typeof body?.systemPrompt === 'string' ? body.systemPrompt.slice(0, 32_000) : ''
    const modelId =
      typeof body?.modelId === 'string' && body.modelId.trim() ? body.modelId.trim().slice(0, 256) : null
    if (modelId) {
      const activeConfig = deps.store.getCloudConfig()
      if (activeConfig && !(await isEffectiveCatalogModel(activeConfig.providerId, modelId, deps.modelsStore))) {
        throw new HttpError(
          400,
          `Model ${modelId} is not in the Pi catalog for ${activeConfig.providerId}`
        )
      }
    }
    const rawThinking =
      typeof body?.thinkingLevel === 'string' && body.thinkingLevel.trim()
        ? body.thinkingLevel.trim().toLowerCase()
        : null
    if (rawThinking && !ALLOWED_THINKING_LEVELS.has(rawThinking)) {
      throw new HttpError(400, 'Invalid thinkingLevel')
    }
    const maxSort = existingAll.reduce((acc, r) => Math.max(acc, r.sortOrder), 0)
    const sortOrder =
      typeof body?.sortOrder === 'number' && Number.isFinite(body.sortOrder)
        ? Math.floor(body.sortOrder)
        : maxSort + 10
    const now = Date.now()
    const companionConfig =
      body?.companionConfig !== undefined
        ? normalizeCloudRoleCompanionConfig(body.companionConfig)
        : undefined
    const record: CloudRoleRecord = {
      id,
      slug,
      name,
      avatar,
      description,
      systemPrompt,
      sessionId: null,
      modelId,
      thinkingLevel: rawThinking,
      capabilities: normalizeCloudRoleCapabilities(body?.capabilities, undefined, {
        companion: isCompanionModeConfig(companionConfig),
      }),
      memoryPolicy: normalizeRoleMemoryPolicy(body?.memoryPolicy),
      knowledgeTags: normalizeKnowledgeTags(body?.knowledgeTags),
      useGlobalUserProfile:
        typeof body?.useGlobalUserProfile === 'boolean' ? body.useGlobalUserProfile : true,
      ...(companionConfig ? { companionConfig } : {}),
      isDefault: false,
      archived: false,
      sortOrder,
      createdAt: now,
      updatedAt: now,
    }
    if (
      typeof body?.userProfile === 'string' &&
      Buffer.byteLength(body.userProfile, 'utf8') > CLOUD_DOC_MAX_BYTES
    ) {
      throw new HttpError(400, `Document exceeds the ${CLOUD_DOC_MAX_BYTES} byte limit`)
    }
    if (
      typeof body?.examples === 'string' &&
      Buffer.byteLength(body.examples, 'utf8') > CLOUD_EXAMPLES_MAX_BYTES
    ) {
      throw new HttpError(400, `Document exceeds the ${CLOUD_EXAMPLES_MAX_BYTES} byte limit`)
    }
    deps.store.upsertRole(record)
    await writeRoleFiles(deps.config.dataDir, deps.config.agentDir, record)
    if (typeof body?.userProfile === 'string' && body.userProfile.trim()) {
      await saveRoleUserProfileDoc(deps.config.dataDir, record.id, body.userProfile)
    }
    if (typeof body?.examples === 'string' && body.examples.trim()) {
      await saveRoleExamplesDoc(deps.config.dataDir, record.id, body.examples)
    }
    deps.logger.info(`[cloud] role created: ${record.id} (${record.name})`)
    deps.onRolesChanged?.()
    const summary = deps.listRoleSummaries?.(true).find((item) => item.id === record.id)
    return { role: await serializeRoleDetail(record, summary) }
  })

  router.put('/v1/roles/:id', async (ctx) => {
    requireUser(ctx)
    const id = (ctx.params.id ?? '').trim()
    if (!id || !isValidCloudRoleId(id)) throw new HttpError(400, 'Invalid role id')

    // 必须在读完请求体后再取最新 existing，否则并发 open() 写入的 sessionId 会被陈旧快照覆盖
    const body = await ctx.json<{
      name?: unknown
      slug?: unknown
      avatar?: unknown
      description?: unknown
      systemPrompt?: unknown
      userProfile?: unknown
      examples?: unknown
      modelId?: unknown
      thinkingLevel?: unknown
      capabilities?: unknown
      memoryPolicy?: unknown
      knowledgeTags?: unknown
      useGlobalUserProfile?: unknown
      companionConfig?: unknown
      archived?: unknown
      sortOrder?: unknown
    }>(CLOUD_DOC_MAX_BYTES * 2 + CLOUD_EXAMPLES_MAX_BYTES + 16 * 1024)

    const existing = deps.store.getRole(id)
    if (!existing) throw new HttpError(404, 'Role not found')

    const nextName =
      body?.name !== undefined
        ? typeof body.name === 'string'
          ? body.name.trim().slice(0, 80)
          : ''
        : existing.name
    if (!nextName) throw new HttpError(400, 'Role name cannot be empty')

    let nextSlug = existing.slug
    if (typeof body?.slug === 'string' && body.slug.trim()) {
      const cleaned = sanitizeRoleSlug(body.slug)
      if (!cleaned) throw new HttpError(400, 'Invalid role slug')
      const owner = deps.store.findRoleBySlug(cleaned)
      if (owner && owner.id !== existing.id) {
        throw new HttpError(409, `Role slug "${cleaned}" is already in use.`)
      }
      nextSlug = cleaned
    }

    const nextArchived =
      typeof body?.archived === 'boolean'
        ? existing.isDefault
          ? false
          : body.archived
        : existing.archived
    if (existing.isDefault && body?.archived === true) {
      throw new HttpError(400, 'The built-in chief role cannot be archived.')
    }
    if (existing.archived && !nextArchived && deps.store.countActiveRoles() >= CLOUD_MAX_ACTIVE_ROLES) {
      throw new HttpError(400, `Maximum of ${CLOUD_MAX_ACTIVE_ROLES} active roles reached.`)
    }

    const rawThinking =
      body?.thinkingLevel === undefined
        ? existing.thinkingLevel
        : typeof body.thinkingLevel === 'string' && body.thinkingLevel.trim()
          ? body.thinkingLevel.trim().toLowerCase()
          : null
    if (rawThinking && !ALLOWED_THINKING_LEVELS.has(rawThinking)) {
      throw new HttpError(400, 'Invalid thinkingLevel')
    }

    const nextModelId =
      body?.modelId === undefined
        ? existing.modelId
        : typeof body.modelId === 'string' && body.modelId.trim()
          ? body.modelId.trim().slice(0, 256)
          : null
    if (nextModelId && nextModelId !== existing.modelId) {
      const activeConfig = deps.store.getCloudConfig()
      if (
        activeConfig &&
        !(await isEffectiveCatalogModel(activeConfig.providerId, nextModelId, deps.modelsStore))
      ) {
        throw new HttpError(
          400,
          `Model ${nextModelId} is not in the Pi catalog for ${activeConfig.providerId}`
        )
      }
    }

    const nextCompanionConfig =
      body?.companionConfig !== undefined
        ? normalizeCloudRoleCompanionConfig(body.companionConfig, existing.companionConfig)
        : existing.companionConfig
    const updated: CloudRoleRecord = {
      ...existing,
      slug: nextSlug,
      name: nextName,
      avatar:
        body?.avatar !== undefined && isCloudRoleAvatar(body.avatar)
          ? body.avatar
          : existing.avatar,
      description:
        typeof body?.description === 'string'
          ? body.description.trim().slice(0, 400)
          : existing.description,
      systemPrompt:
        typeof body?.systemPrompt === 'string'
          ? body.systemPrompt.slice(0, 32_000)
          : existing.systemPrompt,
      modelId: nextModelId,
      thinkingLevel: rawThinking,
      capabilities:
        body?.capabilities !== undefined
          ? normalizeCloudRoleCapabilities(body.capabilities, existing.capabilities, {
              companion: isCompanionModeConfig(nextCompanionConfig),
            })
          : existing.capabilities,
      memoryPolicy:
        body?.memoryPolicy !== undefined
          ? normalizeRoleMemoryPolicy(body.memoryPolicy, existing.memoryPolicy)
          : existing.memoryPolicy,
      knowledgeTags:
        body?.knowledgeTags !== undefined
          ? normalizeKnowledgeTags(body.knowledgeTags)
          : existing.knowledgeTags,
      useGlobalUserProfile:
        typeof body?.useGlobalUserProfile === 'boolean'
          ? body.useGlobalUserProfile
          : existing.useGlobalUserProfile !== false,
      ...(nextCompanionConfig !== undefined ? { companionConfig: nextCompanionConfig } : {}),
      archived: nextArchived,
      sortOrder:
        typeof body?.sortOrder === 'number' && Number.isFinite(body.sortOrder)
          ? Math.floor(body.sortOrder)
          : existing.sortOrder,
      updatedAt: Date.now(),
    }

    if (
      typeof body?.userProfile === 'string' &&
      Buffer.byteLength(body.userProfile, 'utf8') > CLOUD_DOC_MAX_BYTES
    ) {
      throw new HttpError(400, `Document exceeds the ${CLOUD_DOC_MAX_BYTES} byte limit`)
    }
    if (
      typeof body?.examples === 'string' &&
      Buffer.byteLength(body.examples, 'utf8') > CLOUD_EXAMPLES_MAX_BYTES
    ) {
      throw new HttpError(400, `Document exceeds the ${CLOUD_EXAMPLES_MAX_BYTES} byte limit`)
    }
    deps.store.upsertRole(updated)
    const hasExplicitPrompt = typeof body?.systemPrompt === 'string'
    await writeRoleFiles(deps.config.dataDir, deps.config.agentDir, updated, {
      writeSoul: hasExplicitPrompt,
    })
    if (typeof body?.userProfile === 'string') {
      await saveRoleUserProfileDoc(deps.config.dataDir, updated.id, body.userProfile)
    }
    if (typeof body?.examples === 'string') {
      await saveRoleExamplesDoc(deps.config.dataDir, updated.id, body.examples)
    }
    if (!existing.archived && updated.archived) {
      // 归档角色时同步暂停定时任务、取消待审批、中止运行中子任务与撤销授权
      if (deps.onRoleArchived) {
        await deps.onRoleArchived(updated.id)
      } else {
        if (deps.scheduler) deps.scheduler.pauseByRole(updated.id)
        else deps.store.pauseSchedulesByRole(updated.id)
        deps.approvalBroker?.cancelByRole(updated.id, 'Role was archived.')
        deps.subagents?.cancelByRole(updated.id, 'Role was archived.')
      }
    }
    await deps.sessionPool?.applyRoleUpdate(updated.id)
    deps.logger.info(`[cloud] role updated: ${updated.id} (${updated.name})`)
    deps.onRolesChanged?.()
    const summary = deps.listRoleSummaries?.(true).find((item) => item.id === updated.id)
    return { role: await serializeRoleDetail(updated, summary) }
  })

  /** 对话式新建角色临时向导（纯内存隔离，不写库不污染任何角色） */
  router.post('/v1/roles/wizard/turn', async (ctx) => {
    requireUser(ctx)
    if (!deps.roleWizard) throw new HttpError(503, 'Role wizard is unavailable')
    const body = await ctx.json<{
      wizardId?: unknown
      message?: unknown
      currentDraft?: unknown
      language?: unknown
    }>(128 * 1024)
    const message = typeof body?.message === 'string' ? body.message.trim() : ''
    if (!message) throw new HttpError(400, 'Wizard message cannot be empty')
    const controller = new AbortController()
    const onAbort = () => {
      if (!ctx.res.writableEnded) controller.abort()
    }
    ctx.res.on('close', onAbort)
    try {
      const result = await deps.roleWizard.runTurn({
        wizardId: typeof body?.wizardId === 'string' ? body.wizardId : undefined,
        message,
        currentDraft:
          body?.currentDraft && typeof body.currentDraft === 'object' && !Array.isArray(body.currentDraft)
            ? (body.currentDraft as CloudRoleWizardDraft)
            : undefined,
        language: body?.language === 'en' ? 'en' : 'zh',
        signal: controller.signal,
      })
      return result
    } catch (error) {
      if (error instanceof HttpError) throw error
      throw new HttpError(502, error instanceof Error ? error.message : 'Role wizard failed')
    } finally {
      ctx.res.off('close', onAbort)
    }
  })

  router.delete('/v1/roles/wizard/:id', (ctx) => {
    requireUser(ctx)
    if (!deps.roleWizard) throw new HttpError(503, 'Role wizard is unavailable')
    const id = (ctx.params.id ?? '').trim()
    if (!id || id.length > 64) throw new HttpError(400, 'Invalid wizardId')
    deps.roleWizard.reset(id)
    return { ok: true }
  })

  router.get('/v1/roles/:id/user-profile', async (ctx) => {
    requireUser(ctx)
    const id = (ctx.params.id ?? '').trim()
    if (!id || !isValidCloudRoleId(id)) throw new HttpError(400, 'Invalid role id')
    if (!deps.store.getRole(id)) throw new HttpError(404, 'Role not found')
    const content = await readRoleUserProfileFromDisk(deps.config.dataDir, id)
    return { roleId: id, content }
  })

  router.put('/v1/roles/:id/user-profile', async (ctx) => {
    requireUser(ctx)
    const id = (ctx.params.id ?? '').trim()
    if (!id || !isValidCloudRoleId(id)) throw new HttpError(400, 'Invalid role id')
    if (!deps.store.getRole(id)) throw new HttpError(404, 'Role not found')
    const body = await ctx.json<{ content?: unknown }>(CLOUD_DOC_MAX_BYTES + 4 * 1024)
    if (typeof body?.content !== 'string') throw new HttpError(400, 'content must be a string')
    try {
      const saved = await saveRoleUserProfileDoc(deps.config.dataDir, id, body.content)
      return { roleId: id, content: saved.content }
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : 'Failed to write document')
    }
  })

  router.get('/v1/roles/:id/examples', async (ctx) => {
    requireUser(ctx)
    const id = (ctx.params.id ?? '').trim()
    if (!id || !isValidCloudRoleId(id)) throw new HttpError(400, 'Invalid role id')
    if (!deps.store.getRole(id)) throw new HttpError(404, 'Role not found')
    const content = await readRoleExamplesFromDisk(deps.config.dataDir, id)
    return { roleId: id, content }
  })

  router.put('/v1/roles/:id/examples', async (ctx) => {
    requireUser(ctx)
    const id = (ctx.params.id ?? '').trim()
    if (!id || !isValidCloudRoleId(id)) throw new HttpError(400, 'Invalid role id')
    if (!deps.store.getRole(id)) throw new HttpError(404, 'Role not found')
    const body = await ctx.json<{ content?: unknown }>(CLOUD_EXAMPLES_MAX_BYTES + 4 * 1024)
    if (typeof body?.content !== 'string') throw new HttpError(400, 'content must be a string')
    try {
      const saved = await saveRoleExamplesDoc(deps.config.dataDir, id, body.content)
      return { roleId: id, content: saved.content }
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : 'Failed to write document')
    }
  })

  router.get('/v1/roles/:id/living-state', (ctx) => {
    requireUser(ctx)
    const id = (ctx.params.id ?? '').trim()
    if (!id || !isValidCloudRoleId(id)) throw new HttpError(400, 'Invalid role id')
    if (!deps.store.getRole(id)) throw new HttpError(404, 'Role not found')
    return { livingState: deps.store.getRoleLivingState(id) }
  })

  router.put('/v1/roles/:id/living-state', async (ctx) => {
    requireUser(ctx)
    const id = (ctx.params.id ?? '').trim()
    if (!id || !isValidCloudRoleId(id)) throw new HttpError(400, 'Invalid role id')
    if (!deps.store.getRole(id)) throw new HttpError(404, 'Role not found')
    const body = await ctx.json<{
      summary?: unknown
      moodHint?: unknown
      openThreads?: unknown
    }>(16 * 1024)
    const existing = deps.store.getRoleLivingState(id)
    const now = Date.now()
    const openThreads = Array.isArray(body?.openThreads)
      ? body.openThreads
          .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
          .map((item) => ({
            id:
              typeof item.id === 'string' && item.id.trim()
                ? item.id.trim().slice(0, 64)
                : `th-${randomBytes(4).toString('hex')}`,
            topic: typeof item.topic === 'string' ? item.topic.trim().slice(0, 120) : '',
            ...(typeof item.dueAt === 'number' && Number.isFinite(item.dueAt)
              ? { dueAt: Math.floor(item.dueAt) }
              : {}),
            ...(typeof item.note === 'string' && item.note.trim()
              ? { note: item.note.trim().slice(0, 240) }
              : {}),
            createdAt:
              typeof item.createdAt === 'number' && Number.isFinite(item.createdAt)
                ? item.createdAt
                : now,
            ...(typeof item.followedUpAt === 'number' && Number.isFinite(item.followedUpAt)
              ? { followedUpAt: item.followedUpAt }
              : {}),
          }))
          .filter((item) => item.topic.length > 0)
          .slice(0, 8)
      : (existing?.openThreads ?? [])
    const next = {
      roleId: id,
      summary:
        typeof body?.summary === 'string'
          ? body.summary.trim().slice(0, 600)
          : (existing?.summary ?? ''),
      moodHint:
        typeof body?.moodHint === 'string'
          ? body.moodHint.trim().slice(0, 80)
          : (existing?.moodHint ?? ''),
      openThreads,
      lastExtractedEntryId: existing?.lastExtractedEntryId ?? null,
      updatedAt: now,
    }
    deps.store.upsertRoleLivingState(next)
    return { livingState: next }
  })

  router.get('/v1/roles/:id/diary', (ctx) => {
    requireUser(ctx)
    const id = (ctx.params.id ?? '').trim()
    if (!id || !isValidCloudRoleId(id)) throw new HttpError(400, 'Invalid role id')
    if (!deps.store.getRole(id)) throw new HttpError(404, 'Role not found')
    const rawLimit = Number.parseInt(ctx.url.searchParams.get('limit') ?? '30', 10)
    const limit = Number.isFinite(rawLimit) ? rawLimit : 30
    return { entries: deps.store.listRoleDiaryEntries(id, limit) }
  })

  router.put('/v1/roles/:id/diary', async (ctx) => {
    requireUser(ctx)
    const id = (ctx.params.id ?? '').trim()
    if (!id || !isValidCloudRoleId(id)) throw new HttpError(400, 'Invalid role id')
    if (!deps.store.getRole(id)) throw new HttpError(404, 'Role not found')
    const body = await ctx.json<{ dateKey?: unknown; content?: unknown; mood?: unknown }>(16 * 1024)
    const dateKey =
      typeof body?.dateKey === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.dateKey.trim())
        ? body.dateKey.trim()
        : new Date().toISOString().slice(0, 10)
    const content = typeof body?.content === 'string' ? body.content.trim().slice(0, 4000) : ''
    if (!content) throw new HttpError(400, 'content is required')
    const existing = deps.store.getRoleDiaryByDate(id, dateKey)
    const now = Date.now()
    const saved = deps.store.upsertRoleDiaryEntry({
      id: existing?.id ?? `diary-${randomBytes(4).toString('hex')}`,
      roleId: id,
      dateKey,
      content,
      mood: typeof body?.mood === 'string' && body.mood.trim() ? body.mood.trim().slice(0, 80) : null,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    })
    return { entry: saved }
  })

  router.delete('/v1/roles/:id/diary/:entryId', (ctx) => {
    requireUser(ctx)
    const id = (ctx.params.id ?? '').trim()
    const entryId = (ctx.params.entryId ?? '').trim()
    if (!id || !isValidCloudRoleId(id) || !entryId) throw new HttpError(400, 'Invalid id')
    if (!deps.store.getRole(id)) throw new HttpError(404, 'Role not found')
    const ok = deps.store.deleteRoleDiaryEntry(entryId, id)
    if (!ok) throw new HttpError(404, 'Diary entry not found')
    return { ok: true }
  })

  router.delete('/v1/roles/:id', async (ctx) => {
    requireUser(ctx)
    const id = (ctx.params.id ?? '').trim()
    if (!id || !isValidCloudRoleId(id)) throw new HttpError(400, 'Invalid role id')
    if (id === CLOUD_DEFAULT_ROLE_ID) {
      throw new HttpError(400, 'The built-in chief role cannot be deleted.')
    }
    const existing = deps.store.getRole(id)
    if (!existing) throw new HttpError(404, 'Role not found')
    if (deps.sessionPool?.isRoleBusy(id)) {
      throw new HttpError(409, 'Role is currently replying; wait for it to finish or stop it first.')
    }
    // 先删库记录并停用关联定时任务，阻断并发 ensureOpen 重开或定时任务静默提权到 default
    const deleted = deps.store.deleteRole(id)
    if (!deleted) throw new HttpError(404, 'Role not found')
    if (deps.scheduler) {
      deps.scheduler.pauseByRole(id)
    } else {
      deps.store.pauseSchedulesByRole(id)
    }
    deps.approvalBroker?.cancelByRole(id, 'Role was deleted.')
    deps.subagents?.cancelByRole(id, 'Role was deleted.')
    await deps.sessionPool?.removeRole(id)
    await deps.onRoleDeleted?.(id)
    if (deps.memoryStore) {
      if (ctx.url.searchParams.get('deleteMemories') === '1') {
        await deps.memoryStore.deleteRoleMemories(id)
      } else {
        await deps.memoryStore.migrateRoleMemoriesToGlobal(id)
      }
    }
    if (deps.attachments) {
      await deps.attachments.deleteByRole(id).catch((err) => {
        deps.logger.warn(`[cloud] failed to remove attachments for role "${id}":`, err)
      })
    }
    await deleteRoleFiles(deps.config.dataDir, id).catch((err) => {
      deps.logger.warn(`[cloud] failed to remove role directory for "${id}":`, err)
    })
    deps.logger.info(`[cloud] role deleted: ${id}`)
    deps.onRolesChanged?.()
    return { ok: true }
  })

  // ------------------------------ 云端会话控制（按 roleId 路由：压缩 / 思考档位 / 导出 / 历史） ------------------------------

  router.get('/v1/session/status', async (ctx) => {
    requireUser(ctx)
    const targetSession = resolveRoleSession(ctx.url.searchParams.get('roleId'), {
      allowArchived: true,
    })
    return targetSession.getSessionStatus()
  })

  router.get('/v1/session/history', async (ctx) => {
    requireUser(ctx)
    const targetSession = resolveRoleSession(ctx.url.searchParams.get('roleId'), {
      allowArchived: true,
    })
    const rawBefore = ctx.url.searchParams.get('before')
    const rawLimit = ctx.url.searchParams.get('limit')
    const query = ctx.url.searchParams.get('q') ?? undefined
    const before =
      rawBefore !== null && rawBefore.trim() !== '' && Number.isFinite(Number(rawBefore))
        ? Number(rawBefore)
        : undefined
    const limit =
      rawLimit !== null && rawLimit.trim() !== '' && Number.isFinite(Number(rawLimit))
        ? Number(rawLimit)
        : undefined
    return targetSession.getHistoryPage({
      ...(before !== undefined ? { before } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(query !== undefined ? { query } : {}),
    })
  })

  router.post('/v1/session/compact', async (ctx) => {
    requireUser(ctx)
    const body = await ctx.json<{ roleId?: string }>(4 * 1024)
    const targetSession = resolveRoleSession(body?.roleId ?? ctx.url.searchParams.get('roleId'))
    const result = await targetSession.compactSession()
    if (!result.ok) {
      throw new HttpError(result.busy ? 409 : 400, result.error ?? 'Context compaction failed')
    }
    return {
      ok: true,
      tokensBefore: result.tokensBefore,
      estimatedTokensAfter: result.estimatedTokensAfter,
    }
  })

  router.put('/v1/session/thinking', async (ctx) => {
    requireUser(ctx)
    const body = await ctx.json<{ roleId?: string; level?: unknown }>(4 * 1024)
    const level = typeof body?.level === 'string' ? body.level.trim().toLowerCase() : ''
    if (!ALLOWED_THINKING_LEVELS.has(level)) {
      throw new HttpError(
        400,
        'level must be one of: off, minimal, low, medium, high, xhigh, max'
      )
    }
    const roleId = typeof body?.roleId === 'string' && body.roleId.trim() ? body.roleId.trim() : CLOUD_DEFAULT_ROLE_ID
    const targetSession = resolveRoleSession(roleId)
    const result = await targetSession.setThinkingLevel(level)
    if (!result.ok) {
      throw new HttpError(400, result.error ?? 'Failed to update thinking level')
    }
    // 同步持久化至角色配置与 role.json，重启后自动保留（绝不重写磁盘 SOUL.md）
    const role = deps.store.getRole(roleId)
    if (role) {
      const updatedRole: CloudRoleRecord = {
        ...role,
        thinkingLevel: result.thinkingLevel ?? level,
        updatedAt: Date.now(),
      }
      deps.store.upsertRole(updatedRole)
      await writeRoleFiles(deps.config.dataDir, deps.config.agentDir, updatedRole, {
        writeSoul: false,
      }).catch(() => undefined)
      deps.onRolesChanged?.()
    }
    return { ok: true, thinkingLevel: result.thinkingLevel ?? level }
  })

  router.get('/v1/session/export', async (ctx) => {
    requireUser(ctx)
    const targetSession = resolveRoleSession(ctx.url.searchParams.get('roleId'), {
      allowArchived: true,
    })
    const rawLang = ctx.url.searchParams.get('lang')
    const language: 'zh' | 'en' = rawLang === 'en' ? 'en' : 'zh'
    const exported = await targetSession.exportMarkdown(language)
    if (!exported.ok || typeof exported.content !== 'string') {
      throw new HttpError(400, exported.error ?? 'Failed to export cloud session')
    }
    if (ctx.url.searchParams.get('download') === '1') {
      const bytes = Buffer.from(exported.content, 'utf8')
      const encodedName = encodeURIComponent(exported.filename || 'pi-cloud-session.md')
      ctx.res.writeHead(200, {
        'Content-Type': 'text/markdown; charset=utf-8',
        'Content-Length': bytes.length,
        'Content-Disposition': `attachment; filename*=UTF-8''${encodedName}`,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      })
      ctx.res.end(bytes)
      return
    }
    return {
      ok: true,
      title: exported.title,
      filename: exported.filename,
      content: exported.content,
    }
  })


  // ------------------------------ 陪伴角色主动关怀审计日志与单次评估（Phase 3） ------------------------------

  router.get('/v1/roles/:id/proactive-logs', (ctx) => {
    requireUser(ctx)
    const id = ctx.params.id ?? ''
    if (!id || !deps.store.getRole(id)) throw new HttpError(404, 'Role not found')
    const limit = Number(ctx.url.searchParams.get('limit') ?? 30)
    return { logs: deps.store.listProactiveLogs(id, Number.isFinite(limit) ? limit : 30) }
  })

  router.post('/v1/roles/:id/proactive-check', async (ctx) => {
    requireUser(ctx)
    const id = ctx.params.id ?? ''
    if (!id || !deps.store.getRole(id)) throw new HttpError(404, 'Role not found')
    if (!deps.proactiveEngine) throw new HttpError(503, 'Proactive engine unavailable')
    const result = await deps.proactiveEngine.evaluateRole(id)
    return { ok: true, result }
  })


  const ALLOWED_REACTION_KEYS = new Set(['heart', 'thumbs-up', 'sparkles', 'smile', 'bookmark'])

  router.get('/v1/roles/:id/reactions', (ctx) => {
    requireUser(ctx)
    const id = ctx.params.id ?? ''
    if (!id || !deps.store.getRole(id)) throw new HttpError(404, 'Role not found')
    return { reactions: deps.store.listReactionsByRole(id) }
  })

  router.post('/v1/roles/:id/reactions', async (ctx) => {
    requireUser(ctx)
    const id = ctx.params.id ?? ''
    if (!id || !deps.store.getRole(id)) throw new HttpError(404, 'Role not found')
    const body = await ctx.json<{
      messageId?: unknown
      reactionKey?: unknown
      action?: unknown
    }>(4 * 1024)
    const messageId = typeof body?.messageId === 'string' ? body.messageId.trim().slice(0, 128) : ''
    const reactionKey =
      typeof body?.reactionKey === 'string' ? body.reactionKey.trim().toLowerCase() : ''
    if (!messageId) throw new HttpError(400, 'messageId is required')
    if (!ALLOWED_REACTION_KEYS.has(reactionKey)) {
      throw new HttpError(400, 'Unsupported reactionKey')
    }
    const existing = deps.store.listReactionsForMessage(id, messageId)
    const action = body?.action === 'add' || body?.action === 'remove' ? body.action : 'toggle'
    const shouldRemove =
      action === 'remove' || (action === 'toggle' && existing.includes(reactionKey))
    const reactions = shouldRemove
      ? deps.store.removeMessageReaction(id, messageId, reactionKey)
      : deps.store.addMessageReaction(id, messageId, reactionKey)
    deps.onReactionUpdated?.(id, messageId, reactions)
    return { ok: true, messageId, reactions }
  })

  router.delete('/v1/roles/:id/reactions', (ctx) => {
    requireUser(ctx)
    const id = ctx.params.id ?? ''
    if (!id || !deps.store.getRole(id)) throw new HttpError(404, 'Role not found')
    const messageId = ctx.url.searchParams.get('messageId')?.trim() ?? ''
    const reactionKey = ctx.url.searchParams.get('reactionKey')?.trim().toLowerCase() ?? ''
    if (!messageId || !reactionKey) {
      throw new HttpError(400, 'messageId and reactionKey are required')
    }
    const reactions = deps.store.removeMessageReaction(id, messageId, reactionKey)
    deps.onReactionUpdated?.(id, messageId, reactions)
    return { ok: true, messageId, reactions }
  })

}
