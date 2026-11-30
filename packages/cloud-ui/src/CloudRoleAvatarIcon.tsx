import React from 'react'
import {
  BookOpen,
  Briefcase,
  Calendar,
  Code2,
  Compass,
  Cpu,
  Globe,
  Heart,
  Layers,
  PenTool,
  Shield,
  Sparkles,
} from 'lucide-react'
import type { CloudRoleAvatarName } from './types'

export interface CloudRoleAvatarIconProps {
  avatar: CloudRoleAvatarName
  size?: number
  className?: string
}

/** 将角色白名单图标键渲染为统一的 Lucide 单色线稿图标（严禁 Emoji） */
export const CloudRoleAvatarIcon: React.FC<CloudRoleAvatarIconProps> = ({
  avatar,
  size = 15,
  className = '',
}) => {
  const props = { size, className, 'aria-hidden': true as const }
  switch (avatar) {
    case 'code':
      return <Code2 {...props} />
    case 'book-open':
      return <BookOpen {...props} />
    case 'calendar':
      return <Calendar {...props} />
    case 'pen-tool':
      return <PenTool {...props} />
    case 'compass':
      return <Compass {...props} />
    case 'briefcase':
      return <Briefcase {...props} />
    case 'heart':
      return <Heart {...props} />
    case 'cpu':
      return <Cpu {...props} />
    case 'shield':
      return <Shield {...props} />
    case 'globe':
      return <Globe {...props} />
    case 'layers':
      return <Layers {...props} />
    case 'sparkles':
    default:
      return <Sparkles {...props} />
  }
}
