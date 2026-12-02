/**
 * 控制面 REST 路由组装入口（F-01 ~ F-12 / F-53 ~ F-54）。
 *
 * 按业务域拆分至 `./routes/`：
 * - `auth-device-routes.ts`：账号鉴权、设备配对、模型配置、工作单元与授权；
 * - `memory-knowledge-routes.ts`：记忆、文档、梦境、附件、知识库与向量配置；
 * - `tools-ops-routes.ts`：MCP、联网搜索、定时任务、通知、审批、Sub-Agent、语音与 Skills；
 * - `roles-session-routes.ts`：多角色管理、向导、陪伴状态/日记/关怀、消息反应与会话控制。
 */

import { verifyToken } from '../auth/credentials.js'
import { Router, sendJson } from './router.js'
import { createRouteContext, type RouteDeps } from './route-context.js'
import { registerAuthAndDeviceRoutes } from './routes/auth-device-routes.js'
import { registerMemoryAndKnowledgeRoutes } from './routes/memory-knowledge-routes.js'
import { registerToolsAndOpsRoutes } from './routes/tools-ops-routes.js'
import { registerRolesAndSessionRoutes } from './routes/roles-session-routes.js'

export type { RouteDeps }

export function buildRouter(deps: RouteDeps): Router {
  const router = new Router()
  const rctx = createRouteContext(router, deps)

  registerAuthAndDeviceRoutes(rctx)
  registerMemoryAndKnowledgeRoutes(rctx)
  registerToolsAndOpsRoutes(rctx)
  registerRolesAndSessionRoutes(rctx)

  return router
}

/** 设备 token 直通（桌面端 / Web 的 Bearer 场景由 WS 层校验，这里只导出给测试） */
export { verifyToken, sendJson }
