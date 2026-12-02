/**
 * 桌面端 CloudView 与云端 Web 共用的无框架耦合辅助函数与 React hooks（零 Electron / Zustand 依赖）。
 */

import { useEffect, useMemo, useRef } from 'react'
import { cloudAudioPlayer } from './cloudAudioPlayer'
import {
  CLOUD_ACTIVE_TASK_STATUSES,
  CLOUD_DEFAULT_ROLE_ID,
  type CloudChatRow,
  type CloudRoleSummaryRow,
  type CloudTaskRow,
} from './types'

/** 触发浏览器端 Markdown 文件下载并延迟回收临时 Blob URL */
export function downloadCloudMarkdown(filename: string, content: string): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return
  const safeName = filename.endsWith('.md')
    ? filename
    : `${filename.replace(/\.[^.]+$/, '') || 'document'}.md`
  const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = safeName
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

/**
 * 计算当前角色可安全清理的未读数：
 * 绝不把其他角色的未读计数误清掉，同时兼容全局事件带来的基线未读。
 */
export function computeCloudClearableUnread(
  roles: readonly Pick<CloudRoleSummaryRow, 'id' | 'unreadCount'>[],
  activeRoleId: string,
  totalUnreadCount: number,
  targetRoleId?: string
): { roleId: string; otherUnread: number; activeUnread: number; clearable: number } {
  const roleId = targetRoleId?.trim() || activeRoleId || CLOUD_DEFAULT_ROLE_ID
  let otherUnread = 0
  let activeUnread = 0
  for (const role of roles) {
    if (role.id === roleId) activeUnread = role.unreadCount
    else otherUnread += role.unreadCount
  }
  return {
    roleId,
    otherUnread,
    activeUnread,
    clearable: Math.max(activeUnread, totalUnreadCount - otherUnread),
  }
}

/** 将运行中/待回复工单稳定排在历史终态工单之前，保持桌面与 Web 排序一致 */
export function useCloudOrderedTasks<T extends Pick<CloudTaskRow, 'status'>>(
  tasks: readonly T[]
): T[] {
  return useMemo(() => {
    const active: T[] = []
    const rest: T[] = []
    for (const task of tasks) {
      if ((CLOUD_ACTIVE_TASK_STATUSES as readonly string[]).includes(task.status)) {
        active.push(task)
      } else {
        rest.push(task)
      }
    }
    return [...active, ...rest]
  }, [tasks])
}

/**
 * 角色级语音自动朗读（决策 #10）：
 * 仅对切换/首屏后新完成的一条助手消息触发自动朗读，绝不回放历史消息，浏览器自动播放策略拦截时静默降级。
 */
export function useCloudRoleAutoPlay(params: {
  roleId: string
  messages: readonly CloudChatRow[]
  globalVoiceEnabled: boolean
  roleVoiceEnabled: boolean
  roleAutoPlay: boolean
  onSynthesizeTts: (text: string) => Promise<string | null>
}): void {
  const { roleId, messages, globalVoiceEnabled, roleVoiceEnabled, roleAutoPlay, onSynthesizeTts } =
    params
  const lastAutoPlayedMsgIdRef = useRef<string | null>(null)

  useEffect(() => {
    lastAutoPlayedMsgIdRef.current = null
  }, [roleId])

  useEffect(() => {
    const tail = messages[messages.length - 1]
    if (!tail) return
    if (lastAutoPlayedMsgIdRef.current === null) {
      lastAutoPlayedMsgIdRef.current = tail.id
      return
    }
    if (tail.id === lastAutoPlayedMsgIdRef.current) return
    if (tail.role !== 'assistant' || tail.streaming || !tail.text.trim()) return
    lastAutoPlayedMsgIdRef.current = tail.id
    if (!globalVoiceEnabled || !roleVoiceEnabled || !roleAutoPlay) return
    const cacheKey = `tts:${roleId}:${tail.id}`
    void cloudAudioPlayer
      .togglePlay(
        `tts:${tail.id}`,
        async () => {
          const url = await onSynthesizeTts(tail.text)
          if (!url) throw new Error('TTS unavailable')
          return url
        },
        { cacheKey, forcePlay: true }
      )
      .catch(() => undefined)
  }, [messages, roleId, globalVoiceEnabled, roleVoiceEnabled, roleAutoPlay, onSynthesizeTts])
}
