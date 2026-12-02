import React, { useState } from 'react'
import { ChevronDown, Plus, Settings2 } from 'lucide-react'
import {
  translate,
  type Language,
  type TranslationKey,
  type TranslationParams,
} from '@pi-workbench/i18n'
import { Button, Caption, IconButton, Modal } from '@pi-workbench/ui'
import { CloudRoleAvatarIcon } from './CloudRoleAvatarIcon'
import {
  isCompanionRoleRow,
  stripCompanionSplitMarkers,
  type CloudRoleSummaryRow,
} from './types'

export interface CloudRoleSidebarProps {
  roles: CloudRoleSummaryRow[]
  archivedRoles?: CloudRoleSummaryRow[]
  activeRoleId: string
  language?: Language
  onSelectRole: (roleId: string) => void
  onCreateRole: () => void
  onEditRole: (roleId: string) => void
  className?: string
}

interface RoleItemRowProps {
  role: CloudRoleSummaryRow
  active: boolean
  language: Language
  onSelect: () => void
  onEdit: () => void
}

const RoleItemRow: React.FC<RoleItemRowProps> = ({
  role,
  active,
  language,
  onSelect,
  onEdit,
}) => {
  const t = (key: TranslationKey, params?: TranslationParams) => translate(language, key, params)
  const isBusy = role.status === 'thinking' || role.status === 'replying'
  const isCompanion = isCompanionRoleRow(role)
  const cleanPreview = role.lastMessagePreview
    ? stripCompanionSplitMarkers(role.lastMessagePreview).replace(/\s+/g, ' ').trim()
    : ''
  const subtitle =
    isCompanion && isBusy ? t('cloudRolesCompanionTyping') : cleanPreview || role.description

  return (
    <div
      className={`group relative flex items-center gap-1 rounded-sm transition-colors ${
        active
          ? 'bg-active text-ink'
          : 'text-ink-muted hover:bg-hover hover:text-ink'
      }`}
    >
      <button
        type="button"
        onClick={onSelect}
        aria-current={active ? 'page' : undefined}
        className="flex min-w-0 flex-1 items-start gap-2.5 px-2.5 py-2 text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent"
      >
        <span
          className={`mt-0.5 flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-sm border ${
            active
              ? 'border-accent bg-accent text-accent-fg'
              : 'border-rule-hairline bg-sunken text-ink-muted'
          }`}
        >
          <CloudRoleAvatarIcon avatar={role.avatar} size={13} />
        </span>

        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-1.5">
            <span className="type-label truncate text-ink">{role.name}</span>
            {role.isDefault && role.name !== t('cloudRolesDefaultBadge') && (
              <span className="type-caption flex-shrink-0 rounded-sm border border-rule-hairline bg-sunken px-1 text-ink-muted">
                {t('cloudRolesDefaultBadge')}
              </span>
            )}
            {isCompanion && !role.archived && (
              <span className="type-caption flex-shrink-0 rounded-sm border border-accent bg-sunken px-1 text-accent">
                {t('cloudRolesCompanionBadge')}
              </span>
            )}
            {role.archived && (
              <span className="type-caption flex-shrink-0 rounded-sm border border-rule-hairline bg-sunken px-1 text-ink-subtle">
                {t('cloudRolesArchivedBadge')}
              </span>
            )}
            {isBusy && (
              <span
                className="h-1.5 w-1.5 flex-shrink-0 rounded-full bg-accent animate-pulse"
                aria-hidden="true"
              />
            )}
          </span>
          {subtitle && (
            <span className="type-caption mt-0.5 block truncate text-ink-subtle">
              {subtitle}
            </span>
          )}
        </span>

        {role.unreadCount > 0 && !active && (
          <span className="type-caption mt-0.5 flex-shrink-0 rounded-full bg-accent px-1.5 py-0.5 text-accent-fg tabular-nums">
            {role.unreadCount > 99 ? '99+' : role.unreadCount}
          </span>
        )}
      </button>

      <IconButton
        size="sm"
        icon={Settings2}
        label={`${t('cloudRolesEdit')} ${role.name}`}
        onClick={onEdit}
        className="mr-1 flex-shrink-0 opacity-70 transition-opacity hover:opacity-100 md:opacity-0 md:group-hover:opacity-100 md:focus-visible:opacity-100"
      />
    </div>
  )
}

/**
 * 桌面端与 PC Web 共用的左侧角色通讯录栏（Paper & Ink 极简线稿风格）。
 */
export const CloudRoleSidebar: React.FC<CloudRoleSidebarProps> = ({
  roles,
  archivedRoles = [],
  activeRoleId,
  language = 'zh',
  onSelectRole,
  onCreateRole,
  onEditRole,
  className = '',
}) => {
  const t = (key: TranslationKey, params?: TranslationParams) => translate(language, key, params)
  const [showArchived, setShowArchived] = useState(false)
  const activeRoles = roles.filter((r) => !r.archived)
  const archivedList = archivedRoles.length > 0 ? archivedRoles : roles.filter((r) => r.archived)

  return (
    <nav
      aria-label={t('cloudRolesTitle')}
      className={`flex w-56 flex-shrink-0 flex-col border-r border-rule-divide bg-panel ${className}`}
    >
      <div className="flex items-center justify-between gap-2 border-b border-rule-hairline px-3 py-2.5">
        <span className="type-label text-ink">{t('cloudRolesTitle')}</span>
        <IconButton size="sm" icon={Plus} label={t('cloudRolesNew')} onClick={onCreateRole} />
      </div>

      <div className="flex-1 space-y-1 overflow-y-auto p-2">
        {activeRoles.map((role) => (
          <RoleItemRow
            key={role.id}
            role={role}
            active={role.id === activeRoleId}
            language={language}
            onSelect={() => onSelectRole(role.id)}
            onEdit={() => onEditRole(role.id)}
          />
        ))}

        {archivedList.length > 0 && (
          <div className="pt-2">
            <button
              type="button"
              onClick={() => setShowArchived((prev) => !prev)}
              className="type-caption w-full px-2 py-1 text-left text-ink-subtle hover:text-ink"
            >
              {showArchived
                ? t('cloudRolesHideArchived')
                : t('cloudRolesShowArchived', { count: archivedList.length })}
            </button>
            {showArchived && (
              <div className="mt-1 space-y-1">
                {archivedList.map((role) => (
                  <RoleItemRow
                    key={role.id}
                    role={role}
                    active={role.id === activeRoleId}
                    language={language}
                    onSelect={() => onEditRole(role.id)}
                    onEdit={() => onEditRole(role.id)}
                  />
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      <div className="border-t border-rule-hairline p-2">
        <Button
          variant="secondary"
          size="sm"
          onClick={onCreateRole}
          className="w-full justify-center gap-1.5"
        >
          <Plus size={13} aria-hidden="true" />
          <span>{t('cloudRolesNew')}</span>
        </Button>
      </div>
    </nav>
  )
}

export interface CloudRoleMobileBarProps {
  roles: CloudRoleSummaryRow[]
  archivedRoles?: CloudRoleSummaryRow[]
  activeRoleId: string
  language?: Language
  onSelectRole: (roleId: string) => void
  onCreateRole: () => void
  onEditRole: (roleId: string) => void
  /** 为 true 时在宽屏下也保持展示（例如桌面端折叠了左侧角色栏时） */
  alwaysVisible?: boolean
  className?: string
}

/**
 * 窄屏（手机 PWA）角色切换紧凑顶栏：点击当前角色胶囊打开角色抽屉弹窗，保证对话区占满横向宽度。
 */
export const CloudRoleMobileBar: React.FC<CloudRoleMobileBarProps> = ({
  roles,
  archivedRoles = [],
  activeRoleId,
  language = 'zh',
  onSelectRole,
  onCreateRole,
  onEditRole,
  alwaysVisible = false,
  className = '',
}) => {
  const t = (key: TranslationKey, params?: TranslationParams) => translate(language, key, params)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const activeRoles = roles.filter((r) => !r.archived)
  const current =
    activeRoles.find((r) => r.id === activeRoleId) ?? activeRoles[0] ?? roles[0] ?? null
  const otherUnread = activeRoles
    .filter((r) => r.id !== activeRoleId)
    .reduce((sum, r) => sum + r.unreadCount, 0)

  if (!current) return null

  return (
    <>
      <div
        className={`flex items-center justify-between gap-2 border-b border-rule-hairline bg-panel px-3 py-1.5 ${
          alwaysVisible ? '' : 'md:hidden'
        } ${className}`}
      >
        <button
          type="button"
          onClick={() => setDrawerOpen(true)}
          aria-label={t('cloudRolesSwitchAria')}
          className="flex min-w-0 items-center gap-2 rounded-sm px-1.5 py-1 text-left hover:bg-hover"
        >
          <span className="flex h-5 w-5 flex-shrink-0 items-center justify-center rounded-sm bg-accent text-accent-fg">
            <CloudRoleAvatarIcon avatar={current.avatar} size={12} />
          </span>
          <span className="type-label truncate text-ink">{current.name}</span>
          {otherUnread > 0 && (
            <span className="type-caption rounded-full bg-accent px-1.5 text-accent-fg tabular-nums">
              +{otherUnread}
            </span>
          )}
          <ChevronDown size={13} className="flex-shrink-0 text-ink-muted" aria-hidden="true" />
        </button>

        <div className="flex items-center gap-1">
          <IconButton
            size="sm"
            icon={Settings2}
            label={`${t('cloudRolesEdit')} ${current.name}`}
            onClick={() => onEditRole(current.id)}
          />
          <IconButton size="sm" icon={Plus} label={t('cloudRolesNew')} onClick={onCreateRole} />
        </div>
      </div>

      <Modal
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        title={t('cloudRolesTitle')}
        size="sm"
        closeLabel={t('close')}
      >
        <div className="space-y-1.5 px-4 py-3">
          {activeRoles.map((role) => (
            <RoleItemRow
              key={role.id}
              role={role}
              active={role.id === activeRoleId}
              language={language}
              onSelect={() => {
                onSelectRole(role.id)
                setDrawerOpen(false)
              }}
              onEdit={() => {
                setDrawerOpen(false)
                onEditRole(role.id)
              }}
            />
          ))}

          {archivedRoles.length > 0 && (
            <div className="border-t border-rule-hairline pt-2">
              <Caption className="px-2 text-ink-subtle">{t('cloudRolesArchivedBadge')}</Caption>
              <div className="mt-1 space-y-1">
                {archivedRoles.map((role) => (
                  <RoleItemRow
                    key={role.id}
                    role={role}
                    active={false}
                    language={language}
                    onSelect={() => {
                      setDrawerOpen(false)
                      onEditRole(role.id)
                    }}
                    onEdit={() => {
                      setDrawerOpen(false)
                      onEditRole(role.id)
                    }}
                  />
                ))}
              </div>
            </div>
          )}

          <div className="pt-2">
            <Button
              variant="secondary"
              size="sm"
              className="w-full justify-center gap-1.5"
              onClick={() => {
                setDrawerOpen(false)
                onCreateRole()
              }}
            >
              <Plus size={13} aria-hidden="true" />
              <span>{t('cloudRolesNew')}</span>
            </Button>
          </div>
        </div>
      </Modal>
    </>
  )
}
