/**
 * 云端记忆、留存文档、梦境整理、多模态附件、个人知识库与语义向量配置路由。
 */

import { createReadStream } from 'node:fs'
import { CLOUD_DEFAULT_ROLE_ID } from 'pi-bridge'
import { HttpError } from '../router.js'
import {
  CLOUD_DOC_MAX_BYTES,
  isWhitelistedDocName,
  type CloudMemoryStore,
} from '../../memory/memory-store.js'
import { MAX_CLOUD_DOCUMENT_BYTES } from '../../knowledge/attachments.js'
import {
  MAX_KNOWLEDGE_FILE_BYTES,
  type CloudKnowledgeService,
} from '../../knowledge/knowledge-service.js'
import type {
  CloudEmbeddingService,
  SaveCloudEmbeddingConfigInput,
} from '../../memory/embedding-service.js'
import {
  readRoleExamplesMetaFromDisk,
  readRoleSoulMetaFromDisk,
  readRoleUserProfileMetaFromDisk,
  saveRoleExamplesDoc,
  saveRoleSoulDoc,
  saveRoleUserProfileDoc,
} from '../../roles/role-files.js'
import type { RouteRegistrationContext } from '../route-context.js'

export function registerMemoryAndKnowledgeRoutes(rctx: RouteRegistrationContext): void {
  const { router, deps, requireUser, requireAttachments } = rctx

  // ------------------------------ 云端记忆、留存文档与梦境（F-39 / F-41 / C-03a） ------------------------------

  const requireMemoryStore = (): CloudMemoryStore => {
    if (!deps.memoryStore) throw new HttpError(503, 'Memory store not initialized')
    return deps.memoryStore
  }

  router.get('/v1/memories', (ctx) => {
    requireUser(ctx)
    const rawScope = ctx.url.searchParams.get('scope') ?? 'all'
    const scope: 'all' | 'global' | 'role' | 'global_plus_role' =
      rawScope === 'global' || rawScope === 'role' || rawScope === 'global_plus_role'
        ? rawScope
        : 'all'
    const roleId = ctx.url.searchParams.get('roleId')?.trim() || undefined
    return { memories: requireMemoryStore().listMemories({ scope, roleId }) }
  })

  router.post('/v1/memories', async (ctx) => {
    requireUser(ctx)
    const body = await ctx.json<{
      kind?: string
      content?: string
      tags?: string[]
      pinned?: boolean
      roleId?: string | null
      eventAt?: number | string | null
      expiresAt?: number | string | null
      salience?: number
    }>()
    const content = String(body.content ?? '').trim()
    if (!content) throw new HttpError(400, 'content is required')
    const roleId =
      typeof body.roleId === 'string' && body.roleId.trim() ? body.roleId.trim() : null
    if (roleId && !deps.store.getRole(roleId)) {
      throw new HttpError(400, `Unknown role: ${roleId}`)
    }
    const item = await requireMemoryStore().addMemory({
      kind: body.kind,
      content,
      tags: body.tags,
      pinned: body.pinned,
      roleId,
      eventAt: body.eventAt,
      expiresAt: body.expiresAt,
      salience: body.salience,
      source: 'manual',
    })
    void deps.embeddingService?.indexMissingMemories(8)
    return { memory: item }
  })

  router.patch('/v1/memories/:id', async (ctx) => {
    requireUser(ctx)
    const body = await ctx.json<{
      kind?: string
      content?: string
      tags?: string[]
      pinned?: boolean
      roleId?: string | null
      eventAt?: number | string | null
      expiresAt?: number | string | null
      salience?: number
    }>()
    if (typeof body.roleId === 'string' && body.roleId.trim() && !deps.store.getRole(body.roleId.trim())) {
      throw new HttpError(400, `Unknown role: ${body.roleId.trim()}`)
    }
    try {
      const updated = await requireMemoryStore().updateMemory(ctx.params.id, body)
      if (!updated) throw new HttpError(404, 'Memory not found')
      void deps.embeddingService?.indexMissingMemories(8)
      return { memory: updated }
    } catch (error) {
      if (error instanceof HttpError) throw error
      throw new HttpError(400, error instanceof Error ? error.message : 'Invalid memory update')
    }
  })

  router.delete('/v1/memories/:id', async (ctx) => {
    requireUser(ctx)
    const removed = await requireMemoryStore().deleteMemory(ctx.params.id)
    if (!removed) throw new HttpError(404, 'Memory not found')
    return { ok: true }
  })

  const isSupportedCloudDocRouteName = (name: string): boolean =>
    isWhitelistedDocName(name) || name === 'ROLE_USER.md' || name === 'EXAMPLES.md'

  router.get('/v1/cloud-docs', async (ctx) => {
    requireUser(ctx)
    const baseDocs = await requireMemoryStore().listDocs()
    const rawRoleId = ctx.url.searchParams.get('roleId')?.trim()
    const effectiveRoleId = rawRoleId || CLOUD_DEFAULT_ROLE_ID
    const role = deps.store.getRole(effectiveRoleId)
    const mappedDocs: Array<{
      name: string
      content: string
      exists: boolean
      updatedAt: number | null
    }> = baseDocs.map((doc) => ({ ...doc }))

    if (role) {
      const legacySoul =
        role.id === CLOUD_DEFAULT_ROLE_ID
          ? mappedDocs.find((doc) => doc.name === 'SOUL.md')
          : undefined
      const fallbackSoul =
        role.id === CLOUD_DEFAULT_ROLE_ID
          ? (role.systemPrompt || legacySoul?.content || '')
          : role.systemPrompt
      const [soulMeta, roleUserMeta, examplesMeta] = await Promise.all([
        readRoleSoulMetaFromDisk(deps.config.dataDir, role.id, fallbackSoul, role.updatedAt),
        readRoleUserProfileMetaFromDisk(deps.config.dataDir, role.id),
        readRoleExamplesMetaFromDisk(deps.config.dataDir, role.id),
      ])
      const soulIdx = mappedDocs.findIndex((doc) => doc.name === 'SOUL.md')
      if (soulIdx >= 0) {
        mappedDocs[soulIdx] = {
          name: 'SOUL.md',
          content: soulMeta.content,
          exists: soulMeta.exists,
          updatedAt: soulMeta.updatedAt,
        }
      }
      mappedDocs.push(
        {
          name: 'ROLE_USER.md',
          content: roleUserMeta.content,
          exists: roleUserMeta.exists,
          updatedAt: roleUserMeta.updatedAt,
        },
        {
          name: 'EXAMPLES.md',
          content: examplesMeta.content,
          exists: examplesMeta.exists,
          updatedAt: examplesMeta.updatedAt,
        }
      )
    }
    return { docs: mappedDocs }
  })

  router.get('/v1/cloud-docs/:name', async (ctx) => {
    requireUser(ctx)
    const name = ctx.params.name ?? ''
    if (!isSupportedCloudDocRouteName(name)) {
      throw new HttpError(400, 'Unsupported cloud document name')
    }
    const rawRoleId = ctx.url.searchParams.get('roleId')?.trim()
    const effectiveRoleId = rawRoleId || CLOUD_DEFAULT_ROLE_ID
    if (name === 'ROLE_USER.md') {
      const role = deps.store.getRole(effectiveRoleId)
      if (!role) throw new HttpError(404, `Role not found: ${effectiveRoleId}`)
      const meta = await readRoleUserProfileMetaFromDisk(deps.config.dataDir, role.id)
      return { doc: { name: 'ROLE_USER.md', ...meta } }
    }
    if (name === 'EXAMPLES.md') {
      const role = deps.store.getRole(effectiveRoleId)
      if (!role) throw new HttpError(404, `Role not found: ${effectiveRoleId}`)
      const meta = await readRoleExamplesMetaFromDisk(deps.config.dataDir, role.id)
      return { doc: { name: 'EXAMPLES.md', ...meta } }
    }
    if (name === 'SOUL.md') {
      const role = deps.store.getRole(effectiveRoleId)
      if (!role) throw new HttpError(404, `Role not found: ${effectiveRoleId}`)
      let fallbackSoul = role.systemPrompt
      if (role.id === CLOUD_DEFAULT_ROLE_ID && !fallbackSoul) {
        const legacy = await requireMemoryStore().readDoc('SOUL.md')
        if (legacy.exists && legacy.content) fallbackSoul = legacy.content
      }
      const meta = await readRoleSoulMetaFromDisk(
        deps.config.dataDir,
        role.id,
        fallbackSoul,
        role.updatedAt
      )
      return { doc: { name: 'SOUL.md', ...meta } }
    }
    return { doc: await requireMemoryStore().readDoc(name as 'AGENTS.md' | 'USER.md') }
  })

  router.put('/v1/cloud-docs/:name', async (ctx) => {
    requireUser(ctx)
    const name = ctx.params.name ?? ''
    if (!isSupportedCloudDocRouteName(name)) {
      throw new HttpError(400, 'Unsupported cloud document name')
    }
    const body = await ctx.json<{ content?: string; roleId?: string }>(CLOUD_DOC_MAX_BYTES + 4096)
    if (typeof body.content !== 'string') throw new HttpError(400, 'content must be a string')
    const rawRoleId =
      typeof body.roleId === 'string' && body.roleId.trim()
        ? body.roleId.trim()
        : ctx.url.searchParams.get('roleId')?.trim() || undefined
    const effectiveRoleId = rawRoleId || CLOUD_DEFAULT_ROLE_ID
    try {
      if (name === 'ROLE_USER.md') {
        const role = deps.store.getRole(effectiveRoleId)
        if (!role) throw new HttpError(404, `Role not found: ${effectiveRoleId}`)
        const saved = await saveRoleUserProfileDoc(deps.config.dataDir, role.id, body.content)
        return { doc: { name: 'ROLE_USER.md', ...saved } }
      }
      if (name === 'EXAMPLES.md') {
        const role = deps.store.getRole(effectiveRoleId)
        if (!role) throw new HttpError(404, `Role not found: ${effectiveRoleId}`)
        const saved = await saveRoleExamplesDoc(deps.config.dataDir, role.id, body.content)
        return { doc: { name: 'EXAMPLES.md', ...saved } }
      }
      if (name === 'SOUL.md') {
        const role = deps.store.getRole(effectiveRoleId)
        if (!role) throw new HttpError(404, `Role not found: ${effectiveRoleId}`)
        const saved = await saveRoleSoulDoc(
          {
            dataDir: deps.config.dataDir,
            agentDir: deps.config.agentDir,
            store: deps.store,
            onRolesChanged: deps.onRolesChanged,
          },
          role,
          body.content
        )
        return {
          doc: {
            name: 'SOUL.md',
            content: saved.content,
            exists: saved.exists,
            updatedAt: saved.updatedAt,
          },
        }
      }
      const doc = await requireMemoryStore().writeDoc(
        name as 'AGENTS.md' | 'USER.md',
        body.content
      )
      return { doc }
    } catch (error) {
      if (error instanceof HttpError) throw error
      throw new HttpError(400, error instanceof Error ? error.message : 'Failed to write document')
    }
  })

  router.get('/v1/dreams', (ctx) => {
    requireUser(ctx)
    return { dreams: requireMemoryStore().listDreams() }
  })

  router.post('/v1/dreams/run', async (ctx) => {
    requireUser(ctx)
    if (!deps.onRunDream) throw new HttpError(503, 'Dream runner unavailable')
    const body = await ctx.json<{ roleId?: string | null }>(4 * 1024)
    const roleId =
      body.roleId === undefined
        ? undefined
        : typeof body.roleId === 'string' && body.roleId.trim()
          ? body.roleId.trim()
          : null
    const dream = await deps.onRunDream(roleId)
    return { ok: true, dream }
  })


  // ------------------------------ 多模态附件与个人知识库（Personal Agent M3） ------------------------------

  const requireKnowledge = (): CloudKnowledgeService => {
    if (!deps.knowledge) throw new HttpError(503, 'Knowledge service not initialized')
    return deps.knowledge
  }

  const decodeHeaderValue = (raw: string | string[] | undefined): string => {
    const single = Array.isArray(raw) ? raw[0] : raw
    if (!single) return ''
    try {
      return decodeURIComponent(single.trim())
    } catch {
      return single.trim()
    }
  }

  const SAFE_HTTP_MIME_RE = /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/i

  router.post('/v1/attachments', async (ctx) => {
    requireUser(ctx)
    const rawContentType = String(ctx.req.headers['content-type'] ?? '').toLowerCase()
    const contentType = rawContentType.split(';')[0]?.trim() ?? ''
    const headerFilename = decodeHeaderValue(ctx.req.headers['x-filename'])
    const headerRoleId = decodeHeaderValue(ctx.req.headers['x-role-id']) || ctx.url.searchParams.get('roleId')?.trim() || undefined
    const hasBinaryFilename = Boolean(headerFilename)
    try {
      // 携带 x-filename 表示二进制文件上传（兼容 .json 附件不被误路由进 JSON Base64 分支）
      if (contentType === 'application/json' && !hasBinaryFilename) {
        const body = await ctx.json<{
          filename?: string
          mimeType?: string
          contentBase64?: string
          roleId?: string
        }>(Math.ceil((MAX_CLOUD_DOCUMENT_BYTES * 4) / 3) + 64 * 1024)
        const b64 = String(body.contentBase64 ?? '').trim()
        if (!b64) throw new HttpError(400, 'contentBase64 is required')
        const bytes = Buffer.from(b64, 'base64')
        const roleId =
          typeof body.roleId === 'string' && body.roleId.trim()
            ? body.roleId.trim()
            : headerRoleId
        return await requireAttachments().saveUpload({
          bytes,
          filename: String(body.filename ?? 'attachment'),
          mimeType: typeof body.mimeType === 'string' ? body.mimeType : undefined,
          roleId,
        })
      }
      const bytes = await ctx.raw(MAX_CLOUD_DOCUMENT_BYTES + 1024)
      const filename =
        headerFilename ||
        ctx.url.searchParams.get('filename') ||
        'attachment'
      const headerMime = decodeHeaderValue(ctx.req.headers['x-mime-type'])
        .toLowerCase()
        .split(';')[0]
        ?.trim()
      return await requireAttachments().saveUpload({
        bytes,
        filename,
        mimeType:
          headerMime ||
          (contentType && contentType !== 'application/octet-stream' ? contentType : undefined),
        roleId: headerRoleId,
      })
    } catch (error) {
      if (error instanceof HttpError) throw error
      throw new HttpError(400, error instanceof Error ? error.message : 'Attachment upload failed')
    }
  })

  router.get('/v1/attachments/:id', async (ctx) => {
    requireUser(ctx)
    const id = ctx.params.id ?? ''
    if (!id) throw new HttpError(400, 'Attachment id is required')
    const resolved = await requireAttachments().resolveFilePath(id)
    if (!resolved) throw new HttpError(404, 'Attachment not found')
    const { record, filePath, sizeBytes } = resolved
    const safeMime = SAFE_HTTP_MIME_RE.test(record.mimeType)
      ? record.mimeType
      : 'application/octet-stream'
    const disposition =
      (record.kind === 'image' && safeMime.toLowerCase() !== 'image/svg+xml') ||
      record.kind === 'audio'
        ? 'inline'
        : 'attachment'
    const encodedName = encodeURIComponent(record.filename)
    const baseHeaders: Record<string, string | number> = {
      'Content-Type': safeMime,
      'Content-Disposition': `${disposition}; filename*=UTF-8''${encodedName}`,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "default-src 'none'; sandbox",
    }

    const rawRange = ctx.req.headers.range
    let start = 0
    let end = sizeBytes > 0 ? sizeBytes - 1 : 0
    let statusCode = 200
    if (typeof rawRange === 'string' && rawRange.trim()) {
      const match = /^bytes=(\d*)-(\d*)$/i.exec(rawRange.trim())
      if (!match || (match[1] === '' && match[2] === '') || sizeBytes === 0) {
        ctx.res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${sizeBytes}` })
        ctx.res.end()
        return
      }
      if (match[1] === '') {
        const suffixLen = Number.parseInt(match[2]!, 10)
        if (!Number.isFinite(suffixLen) || suffixLen <= 0) {
          ctx.res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${sizeBytes}` })
          ctx.res.end()
          return
        }
        start = Math.max(0, sizeBytes - suffixLen)
        end = sizeBytes - 1
      } else {
        start = Number.parseInt(match[1]!, 10)
        end = match[2] ? Math.min(sizeBytes - 1, Number.parseInt(match[2]!, 10)) : sizeBytes - 1
        if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= sizeBytes || start > end) {
          ctx.res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${sizeBytes}` })
          ctx.res.end()
          return
        }
      }
      statusCode = 206
      baseHeaders['Content-Range'] = `bytes ${start}-${end}/${sizeBytes}`
    }

    const contentLength = sizeBytes === 0 ? 0 : end - start + 1
    ctx.res.writeHead(statusCode, { ...baseHeaders, 'Content-Length': contentLength })
    if (sizeBytes === 0) {
      ctx.res.end()
      return
    }
    await new Promise<void>((resolve) => {
      const stream = createReadStream(filePath, { start, end })
      const cleanup = () => {
        stream.destroy()
        resolve()
      }
      stream.once('error', () => {
        if (!ctx.res.writableEnded) ctx.res.destroy()
        resolve()
      })
      ctx.res.once('close', cleanup)
      ctx.res.once('finish', () => {
        ctx.res.off('close', cleanup)
        resolve()
      })
      stream.pipe(ctx.res)
    })
  })

  router.delete('/v1/attachments/:id', async (ctx) => {
    requireUser(ctx)
    const id = ctx.params.id ?? ''
    if (!id) throw new HttpError(400, 'Attachment id is required')
    const deleted = await requireAttachments().delete(id)
    if (!deleted) throw new HttpError(404, 'Attachment not found')
    return { ok: true }
  })

  router.get('/v1/knowledge', (ctx) => {
    requireUser(ctx)
    return { docs: requireKnowledge().list() }
  })

  router.get('/v1/knowledge/search', (ctx) => {
    requireUser(ctx)
    const q = ctx.url.searchParams.get('q') ?? ''
    const tag = ctx.url.searchParams.get('tag') ?? undefined
    const limit = Number(ctx.url.searchParams.get('limit') ?? 10)
    return {
      hits: requireKnowledge().search(q, {
        ...(tag ? { tag } : {}),
        limit: Number.isFinite(limit) ? limit : 10,
      }),
    }
  })

  router.post('/v1/knowledge', async (ctx) => {
    requireUser(ctx)
    const rawContentType = String(ctx.req.headers['content-type'] ?? '').toLowerCase()
    const contentType = rawContentType.split(';')[0]?.trim() ?? ''
    const headerFilename = decodeHeaderValue(ctx.req.headers['x-filename'])
    const hasBinaryFilename = Boolean(headerFilename)
    try {
      if (contentType === 'application/json' && !hasBinaryFilename) {
        const body = await ctx.json<{
          mode?: 'note' | 'upload'
          title?: string
          content?: string
          filename?: string
          mimeType?: string
          contentBase64?: string
          tags?: string[]
        }>(Math.ceil((MAX_KNOWLEDGE_FILE_BYTES * 4) / 3) + 64 * 1024)
        if (typeof body.contentBase64 === 'string' && body.contentBase64.trim()) {
          const bytes = Buffer.from(body.contentBase64.trim(), 'base64')
          return await requireKnowledge().addFromBuffer({
            bytes,
            filename: String(body.filename ?? 'document.txt'),
            mimeType: body.mimeType,
            title: body.title,
            tags: body.tags,
          })
        }
        return requireKnowledge().addNote({
          title: String(body.title ?? ''),
          content: String(body.content ?? ''),
          tags: body.tags,
        })
      }

      const bytes = await ctx.raw(MAX_KNOWLEDGE_FILE_BYTES + 1024)
      const filename =
        headerFilename ||
        ctx.url.searchParams.get('filename') ||
        'document.txt'
      const headerMime = decodeHeaderValue(ctx.req.headers['x-mime-type'])
        .toLowerCase()
        .split(';')[0]
        ?.trim()
      const title = decodeHeaderValue(ctx.req.headers['x-title']) || undefined
      const rawTags = decodeHeaderValue(ctx.req.headers['x-tags'])
      const tags = rawTags
        ? rawTags
            .split(/[,，]/)
            .map((t) => t.trim())
            .filter(Boolean)
        : []
      return await requireKnowledge().addFromBuffer({
        bytes,
        filename,
        mimeType:
          headerMime ||
          (contentType && contentType !== 'application/octet-stream' ? contentType : undefined),
        title,
        tags,
      })
    } catch (error) {
      if (error instanceof HttpError) throw error
      throw new HttpError(400, error instanceof Error ? error.message : 'Failed to save knowledge document')
    }
  })

  router.get('/v1/knowledge/:id', (ctx) => {
    requireUser(ctx)
    const id = ctx.params.id ?? ''
    if (!id) throw new HttpError(400, 'Knowledge document id is required')
    const full = requireKnowledge().readFullDocument(id)
    if (!full) throw new HttpError(404, 'Knowledge document not found')
    return full
  })

  router.put('/v1/knowledge/:id', async (ctx) => {
    requireUser(ctx)
    const id = ctx.params.id ?? ''
    if (!id) throw new HttpError(400, 'Knowledge document id is required')
    const body = await ctx.json<{
      title?: string
      tags?: string[]
      content?: string
    }>(1200 * 1024)
    try {
      const updated = requireKnowledge().updateDocument(id, body ?? {})
      if (!updated) throw new HttpError(404, 'Knowledge document not found')
      return updated
    } catch (error) {
      if (error instanceof HttpError) throw error
      throw new HttpError(400, error instanceof Error ? error.message : 'Failed to update knowledge document')
    }
  })

  router.delete('/v1/knowledge/:id', (ctx) => {
    requireUser(ctx)
    const id = ctx.params.id ?? ''
    if (!id) throw new HttpError(400, 'Knowledge document id is required')
    const deleted = requireKnowledge().delete(id)
    if (!deleted) throw new HttpError(404, 'Knowledge document not found')
    return { ok: true }
  })


  // ------------------------------ 语义向量检索配置（Phase 2.3） ------------------------------

  const requireEmbedding = (): CloudEmbeddingService => {
    if (!deps.embeddingService) throw new HttpError(503, 'Embedding service unavailable')
    return deps.embeddingService
  }

  router.get('/v1/embedding-config', (ctx) => {
    requireUser(ctx)
    return { ok: true, config: requireEmbedding().getStatus() }
  })

  router.put('/v1/embedding-config', async (ctx) => {
    requireUser(ctx)
    const body = await ctx.json<SaveCloudEmbeddingConfigInput>(16 * 1024)
    const config = await requireEmbedding().saveConfig(body ?? {})
    return { ok: true, config }
  })

  router.post('/v1/embedding/warmup', async (ctx) => {
    requireUser(ctx)
    return requireEmbedding().warmup()
  })

  router.post('/v1/embedding/unload', async (ctx) => {
    requireUser(ctx)
    const svc = requireEmbedding()
    await svc.unload()
    return { ok: true, config: svc.getStatus() }
  })

}
