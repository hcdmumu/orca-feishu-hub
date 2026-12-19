export const eventName = 'im.message.receive_v1'
export const callbackName = 'card.action.trigger'

export type ScopeGroup = {
  id: string
  title: string
  description: string
  required: boolean
  scopes: readonly string[]
}

export const scopeGroups: readonly ScopeGroup[] = [
  {
    id: 'core_messaging',
    title: '基础消息收发',
    description: '接收私聊与群 @、以机器人身份回复',
    required: true,
    scopes: [
      'im:message.p2p_msg:readonly',
      'im:message.group_at_msg:readonly',
      'im:message:send_as_bot'
    ]
  },
  {
    id: 'message_read',
    title: '读取消息与引用',
    description: '读取被引用消息与话题内容',
    required: true,
    scopes: ['im:message:readonly']
  },
  {
    id: 'group_directory',
    title: '群与成员列表',
    description: '拉取已加入群、配置允许的群和人员范围',
    required: false,
    scopes: [
      'im:chat:read',
      'im:chat:readonly',
      'im:chat.group_info:readonly',
      'im:chat.members:read'
    ]
  },
  {
    id: 'group_history',
    title: '读取群聊历史与群消息',
    description: '预拉取提问前几条群消息作为上下文；开启群消息监听（免@监听）与读取群内外部机器人也需要此权限',
    required: false,
    scopes: ['im:message.group_msg']
  },
  {
    id: 'group_bot_messages',
    title: '获取群组中用户和机器人消息',
    description: '通过长连接实时接收群内外部机器人消息（未开启时插件会自动启用轻量轮询兜底）',
    required: false,
    scopes: ['im:message.group_msg.include_bot:read']
  },
  {
    id: 'media_resources',
    title: '图片与文件附件',
    description: '读取飞书截图、文档、CSV 等',
    required: false,
    scopes: ['im:resource']
  },
  {
    id: 'streaming_card',
    title: '流式卡片更新',
    description: '在同一张卡片里实时刷新进度和回复',
    required: false,
    scopes: ['cardkit:card:write']
  },
  {
    id: 'emoji_reaction',
    title: '消息表情反馈',
    description: '收到消息后自动点状态表情',
    required: false,
    scopes: ['im:message.reactions:write_only']
  }
] as const

export const defaultScopeGroupIds: string[] = scopeGroups.map((g) => g.id)
export const requiredScopeGroupIds: string[] = scopeGroups.filter((g) => g.required).map((g) => g.id)

export function normalizeScopeGroups(selected?: string[]): string[] {
  const picked = new Set(selected ?? defaultScopeGroupIds)
  for (const id of requiredScopeGroupIds) picked.add(id)
  return scopeGroups.filter((g) => picked.has(g.id)).map((g) => g.id)
}

export function resolveTenantScopes(selected?: string[]): string[] {
  const active = new Set(normalizeScopeGroups(selected))
  const list: string[] = []
  for (const group of scopeGroups) {
    if (!active.has(group.id)) continue
    for (const scope of group.scopes) {
      if (!list.includes(scope)) list.push(scope)
    }
  }
  return list
}

export function buildScopeManifest(selected?: string[]) {
  return {
    scopes: {
      tenant: resolveTenantScopes(selected),
      user: [] as string[]
    }
  }
}

export function buildAddons(selected?: string[]) {
  return {
    preset: false,
    scopes: buildScopeManifest(selected).scopes,
    events: { items: { tenant: [eventName] } },
    callbacks: { items: [callbackName] }
  }
}
