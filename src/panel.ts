import type {
  AutoWatchRule,
  DmSessionMode,
  Feature,
  GroupConfirmMode,
  GroupPolicy,
  GroupReplyMode,
  MemberAccessMode,
  Policy,
  Rules,
  Named
} from './model'
import {
  scopeGroups,
  defaultScopeGroupIds,
  requiredScopeGroupIds,
  normalizeScopeGroups,
  buildScopeManifest
} from './permissions'
import QR from 'qrcode'

const $ = <T extends HTMLElement = HTMLElement>(q: string) => document.querySelector<T>(q)!
const app = $('#app')
const escape = (v: any) =>
  String(v ?? '').replace(
    /[<>&"']/g,
    (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' })[c]!
  )
const e = escape

const SAFE_AVATAR_RE = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/

const REPLY_MODES = [
  {
    id: '简洁文本',
    label: '简洁文本（推荐）',
    desc: '处理完成后在原话题发送支持 Markdown 排版的轻量气泡消息，无卡片外壳，适合快问快答。'
  },
  {
    id: '流式卡片',
    label: '流式卡片',
    desc: '在同一张飞书卡片内实时流式刷新进度与回复正文，体验最连贯。'
  },
  {
    id: '分步折叠',
    label: '分步折叠',
    desc: '卡片顶部展示最终回复，并将耗时与参考资料收纳在可折叠面板中。'
  }
] as const

const resolveReplyMode = (f: Pick<Feature, 'mode'> | { mode?: unknown }): Feature['mode'] =>
  REPLY_MODES.some((m) => m.id === f.mode) ? (f.mode as Feature['mode']) : '简洁文本'

const DM_REPLY_MODES: readonly {
  id: DmSessionMode
  label: string
}[] = [
  { id: 'reuse', label: '直接引用回复' },
  { id: 'topic', label: '独立话题回复' }
] as const

const resolveDmSessionMode = (f: Feature): DmSessionMode =>
  f.dmSessionMode === 'topic' ? 'topic' : 'reuse'

const GROUP_REPLY_MODES: readonly {
  id: GroupReplyMode
  label: string
}[] = [
  { id: 'thread', label: '独立话题回复' },
  { id: 'quote', label: '直接引用回复' }
] as const

const REPLY_SHORT: Record<GroupReplyMode, string> = {
  quote: '直接引用',
  thread: '独立话题'
}

const resolveGroupReplyMode = (f: Feature): GroupReplyMode =>
  f.groupReplyMode === 'quote' ? 'quote' : 'thread'

const toFixedPolicy = (p: Policy | GroupPolicy | undefined): GroupPolicy =>
  p?.kind === 'bind' ? { kind: 'bind', chat: p.chat, consent: true } : { kind: 'new' }

const resolveDmPolicy = (f: Feature): GroupPolicy =>
  f.dmPolicy !== undefined ? f.dmPolicy : toFixedPolicy(f.policy)

const applyGroupDefaultPolicy = (f: Feature, next: GroupPolicy) => {
  if (f.dmPolicy === undefined) {
    f.dmPolicy = toFixedPolicy(f.policy)
  }
  f.policy = next
}

const customizedGroupIdsOf = (f: Feature | undefined): string[] =>
  f
    ? [
        ...new Set([
          ...Object.keys(f.groupReplyModeOverrides || {}),
          ...Object.keys(f.groupPolicyOverrides || {})
        ])
      ]
    : []

const clipLabel = (raw: string, max = 16) => {
  const chars = Array.from(raw)
  return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : raw
}

const MEMBER_ACCESS_MODES: readonly {
  id: MemberAccessMode
  label: string
  short: string
  desc: string
}[] = [
  {
    id: 'owner_and_group_members',
    label: '本人及允许群内所有成员',
    short: '本人及群内全员',
    desc: '已配对主人可私聊；允许群内的所有成员均可在群内 @ 机器人提问'
  },
  {
    id: 'owner_only',
    label: '仅本人',
    short: '仅本人',
    desc: '私聊与群内均仅响应已配对主人（适合私人总管类 Bot）'
  },
  {
    id: 'selected',
    label: '仅限指定人员',
    short: '仅限指定人员',
    desc: '已配对主人始终包含在内；从下方群聊读取并勾选允许的成员'
  }
] as const

const GROUP_CONFIRM_MODES: readonly {
  id: GroupConfirmMode
  label: string
  short: string
  desc: string
}[] = [
  {
    id: 'group_owner_and_requester',
    label: '发在原群 · 仅主人与发起人可确认',
    short: '',
    desc: '群聊中产生待确认卡片时发在原群，仅已配对主人与发起人可点击确认'
  },
  {
    id: 'group_authorized',
    label: '发在原群 · 同群已授权成员均可确认',
    short: '同群可确认',
    desc: '群聊中产生待确认卡片时发在原群，同群有该 Bot 提问权限的成员均可协助确认'
  },
  {
    id: 'owner_dm',
    label: '仅私发给主人 · 不发到公开群',
    short: '私发主人确认',
    desc: '群聊中产生待确认卡片时不发到公开群，改为定向私发给已配对主人（附原群来源与跳转链接）'
  }
] as const

const namedAllIds = (p: Named): string[] => [
  ...new Set([p.id, p.openId, p.appId].filter((v): v is string => Boolean(v && v.trim())))
]

function unknownSenderLabel(sid: string): string {
  const suffix = sid.length > 6 ? sid.slice(-6) : sid
  return '历史发送者 · ' + suffix
}

function watchTargetSummary(rule: AutoWatchRule, people: readonly Named[]): string {
  if (!rule.senderIds.length) return '群内全部成员与外部机器人'
  const firstSid = rule.senderIds[0]
  const hit = people.find((p) => namedAllIds(p).includes(firstSid))
  const firstName = hit ? hit.name : unknownSenderLabel(firstSid)
  return rule.senderIds.length === 1
    ? firstName
    : `${firstName} 等 ${rule.senderIds.length} 个对象`
}

function watchHeadSummary(rule: AutoWatchRule, people: readonly Named[]): string {
  return [
    rule.chatIds.length ? `${rule.chatIds.length} 个群` : '未选群',
    watchTargetSummary(rule, people),
    `防抖 ${rule.debounceSec}s / 冷却 ${rule.cooldownMin}m`
  ].join(' · ')
}

function advancedSummary(rule: AutoWatchRule): string {
  const parts = [
    `防抖 ${rule.debounceSec}s`,
    `冷却 ${rule.cooldownMin}m`,
    `并发 ${rule.maxConcurrent}`,
    `${rule.maxPerHour}/时`
  ]
  if (rule.excludePatterns.length) parts.push(`排除 ${rule.excludePatterns.length} 项`)
  if (rule.escalatePatterns.length) parts.push(`破冷却 ${rule.escalatePatterns.length} 项`)
  return parts.join(' · ')
}

const resolveMemberMode = (f: Feature): MemberAccessMode => {
  if (
    f.memberAccessMode &&
    MEMBER_ACCESS_MODES.some((m) => m.id === f.memberAccessMode)
  ) {
    return f.memberAccessMode
  }
  return f.members.length ? 'selected' : 'owner_and_group_members'
}

const resolveConfirmMode = (f: Feature): GroupConfirmMode => {
  if (
    f.groupConfirmMode &&
    GROUP_CONFIRM_MODES.some((m) => m.id === f.groupConfirmMode)
  ) {
    return f.groupConfirmMode
  }
  if (f.needsYouToOwnerDm) return 'owner_dm'
  if (f.delegate) return 'group_authorized'
  return 'group_owner_and_requester'
}

const splitLines = (raw: string) =>
  String(raw || '')
    .split(/\r?\n/)
    .map((x) => x.trim())
    .filter(Boolean)

const date = (t: number) =>
  new Date(t).toLocaleString('zh-CN', {
    hour12: false,
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  })

const svg = (paths: string, size = 16) =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true">${paths}</svg>`

const ICONS = {
  plus: svg('<path d="M12 5v14M5 12h14"/>', 15),
  back: svg('<path d="m15 18-6-6 6-6"/>', 16),
  chevron: svg('<path d="m9 6 6 6-6 6"/>', 15),
  chevDown: svg('<path d="m6 9 6 6 6-6"/>', 15),
  refresh: svg('<path d="M21 12a9 9 0 1 1-2.64-6.36L21 8"/><path d="M21 3v5h-5"/>', 15),
  bot: svg(
    '<path d="M12 7V3H9M6 7h12a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2ZM9 12v2m6-2v2M2 12v3m20-3v3"/>',
    16
  ),
  shield: svg('<path d="M12 3 5 6v6c0 5 3.5 8 7 9 3.5-1 7-4 7-9V6l-7-3Z"/>', 16),
  key: svg('<circle cx="8" cy="15" r="4"/><path d="m11 12 8-8m-3 3 2 2m-5-1 2 2"/>', 16),
  message: svg('<path d="M21 15a2 2 0 0 1-2 2H8l-5 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2Z"/>', 16),
  at: svg('<circle cx="12" cy="12" r="4"/><path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8"/>', 16),
  users: svg(
    '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/>',
    16
  ),
  check: svg('<path d="M20 6 9 17l-5-5"/>', 15),
  clock: svg('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>', 16),
  spark: svg('<path d="M12 3v4m0 10v4M3 12h4m10 0h4m-2.5-6.5-2.8 2.8m-7.4 7.4-2.8 2.8m0-13 2.8 2.8m7.4 7.4 2.8 2.8"/>', 16),
  wrench: svg(
    '<path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L4 17l3 3 5.3-5.3a4 4 0 0 0 5.4-5.4l-2.3 2.3-2.5-.5-.5-2.5 2.3-2.3Z"/>',
    15
  ),
  copy: svg(
    '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
    14
  ),
  link: svg(
    '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
    16
  ),
  layers: svg('<path d="m12 2 9 5-9 5-9-5 9-5Zm0 10 9 5-9 5-9-5"/>', 24),
  eye: svg(
    '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>',
    16
  ),
  trash: svg(
    '<path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2m3 0v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6h14ZM10 11v6m4-6v6"/>',
    15
  )
}

const button = (a: string, title: string, cls = '', value = '', extra = '') =>
  `<button type="button" data-act="${a}" data-value="${e(value)}" class="${cls}" ${extra}>${title}</button>`

const switchEl = (checked: boolean, attr: string, sm = false, label = '') =>
  `<label class="switch${sm ? ' sm' : ''}"${label ? ` aria-label="${e(label)}"` : ''}><input class="switch-input" type="checkbox" ${attr} ${checked ? 'checked' : ''}><span class="switch-track"></span></label>`

const option = (id: string, name: string, v: string) =>
  `<option value="${e(id)}" ${v === id ? 'selected' : ''}>${e(name)}</option>`

type AppChoice = {
  online?: boolean
  paired?: boolean
  problem?: boolean
  key: string
  name: string
  avatar?: string
  connected: boolean
  status: string
}

type Pending = { draft: Rules; revision: number; selected: string }
const kept = new Map<string, Pending>()

let state: any
let draft: Rules
let bots: (Named & { paused?: boolean })[] = []
let selected = ''
let dirty = false
let saving = false
let revision = 0
let room = ''
let botGroupScopeMode: 'all' | 'selected' = 'all'
let chats: Named[] = []
let chatsBot = ''
let chatsLoading = false
let wizard = false
let setupTab: 'auth' | 'manual' = 'auth'
let back = ''
let rosterError = false
let loading = true
let qr: HTMLCanvasElement | undefined
let selectedPermGroups = new Set<string>(defaultScopeGroupIds)
let copiedTag = ''
let copiedTimer: ReturnType<typeof setTimeout> | undefined
type MemberFeedback = { tone: 'ok' | 'info' | 'err'; text: string }

let expandedWatchRule = ''
let watchSenderSearch: Record<string, string> = {}
let watchRoomByRule: Record<string, string> = {}
let memberLoading = false
let memberFeedback: MemberFeedback | null = null
let watchMemberLoadingRule = ''
let watchMemberFeedback: Record<string, MemberFeedback> = {}
let groupOverridesListOpen = false
let groupPickerOpen = false
let groupsLoading = false
let expandedGroupOverrideRows = new Set<string>()
let pendingOverrideGroups: string[] = []
let sessionSaveStatus: { tone: 'ok' | 'err' | 'saving' | 'pending'; text: string } | null = null
let sessionSaveTimer: ReturnType<typeof setTimeout> | undefined

function resetSessionUiState(f: Feature | undefined) {
  const customized = customizedGroupIdsOf(f)
  groupOverridesListOpen = customized.length > 0
  groupPickerOpen = false
  groupsLoading = false
  expandedGroupOverrideRows = new Set()
  pendingOverrideGroups = []
  clearTimeout(sessionSaveTimer)
  sessionSaveStatus = null
}

function flashSessionStatus(
  tone: 'ok' | 'err' | 'saving' | 'pending',
  text: string,
  autoHideMs = 0
) {
  clearTimeout(sessionSaveTimer)
  sessionSaveStatus = { tone, text }
  if (autoHideMs > 0) {
    sessionSaveTimer = setTimeout(() => {
      if (sessionSaveStatus?.text === text && sessionSaveStatus?.tone === tone) {
        sessionSaveStatus = null
        const el = document.getElementById('session-save-status')
        if (el) el.classList.remove('show')
      }
    }, autoHideMs)
  }
}

function restoreFeature(key: string, prev: Feature) {
  const idx = draft.features.findIndex((x) => x.key === key)
  if (idx >= 0) draft.features[idx] = prev
}

const current = () => draft?.features.find((f) => f.key === selected)
const apps = (): AppChoice[] => state?.apps || []
const appName = () => apps().find((a) => a.key === state?.scope)?.name || state?.app || ''
const appAvatar = () => apps().find((a) => a.key === state?.scope)?.avatar || state?.avatar || ''

const bridge = async (action: string, data: any = {}) => {
  const r: any = await window.orca.plugin
    .request('topics', JSON.parse(JSON.stringify({ action, data: { scope: state?.scope, ...data } })), {
      timeoutMs: 60000
    })
    .catch(() => {
      throw Error('请求未完成，请刷新后重试')
    })
  if (!r?.ok) throw Error(r?.error || '操作未完成，请重试')
  return r.data
}

let hide: ReturnType<typeof setTimeout>
function notice(text: string) {
  const n = $('#notice')
  n.hidden = false
  n.textContent = text
  clearTimeout(hide)
  hide = setTimeout(() => (n.hidden = true), 3600)
}

function flashCopied(tag: string) {
  copiedTag = tag
  clearTimeout(copiedTimer)
  render()
  copiedTimer = setTimeout(() => {
    if (copiedTag === tag) {
      copiedTag = ''
      render()
    }
  }, 2000)
}

function promptChoice(text: string, isDirty = false) {
  const d = $<HTMLDialogElement>('#confirm')
  d.querySelector('h2')!.textContent = isDirty ? '有未保存的修改' : '请确认'
  d.querySelector('p')!.textContent = text
  d.querySelector('.line')!.innerHTML =
    `<button type="button" value="cancel">取消</button>${isDirty ? '<button type="button" value="discard" class="danger">放弃修改</button>' : ''}<button type="button" class="primary" value="ok">${isDirty ? '保留草稿' : '确认'}</button>`
  d.returnValue = 'cancel'
  d.showModal()
  return new Promise<string>((resolve) => {
    d.onclose = () => resolve(d.returnValue)
    d.querySelectorAll('button').forEach((b) => (b.onclick = () => d.close(b.value)))
  })
}
const confirmAction = async (text: string) => (await promptChoice(text)) === 'ok'

function mark() {
  dirty = true
  const bar = $('#bar')
  if (bar) bar.hidden = false
  const hint = $('#dirty')
  if (hint) hint.textContent = '有未保存的修改（点击右侧保存后生效）'
}

function canAutoSaveCleanDraft(feat: Feature | undefined): boolean {
  if (!feat) return false
  if (!state?.rules?.features?.some((x: Feature) => x.key === feat.key)) return false
  if (revision !== state.revision) return false
  if (botGroupScopeMode === 'selected' && !feat.groups.length) return false
  for (const f of draft.features) {
    if (f.policy.kind === 'bind' && !f.policy.chat) return false
    if (f.dmPolicy?.kind === 'bind' && !f.dmPolicy.chat) return false
    for (const gp of Object.values(f.groupPolicyOverrides || {})) {
      if (gp.kind === 'bind' && !gp.chat) return false
    }
    for (const rule of f.autoWatch || []) {
      if (!rule.name.trim()) return false
      if (rule.enabled && !rule.chatIds.length) return false
    }
  }
  const botExpand = draft.features.some(
    (f) => !f.groups.length && state.rules.features.find((b: Feature) => b.key === f.key)?.groups.length
  )
  if (botExpand) return false
  return true
}

async function autoSaveSessionChange(
  wasDirty: boolean,
  feat: Feature | undefined,
  rollback: () => void,
  statusText: string,
  toastText: string,
  fromAct = false
) {
  if (wasDirty || (!fromAct && busy) || !canAutoSaveCleanDraft(feat)) {
    mark()
    flashSessionStatus('pending', '待点击底部「保存修改」生效')
    render()
    return
  }
  if (!fromAct) {
    busy = true
    app.inert = true
  }
  saving = true
  flashSessionStatus('saving', '正在保存…')
  render()
  try {
    for (const f of draft.features) {
      for (const rule of f.autoWatch || []) {
        rule.senderMode = rule.senderIds.length > 0 ? 'specific_senders' : 'any_sender'
      }
    }
    update(await bridge('save', { revision, rules: draft, expand: false }), true)
    const savedCustomized = new Set(customizedGroupIdsOf(current()))
    pendingOverrideGroups = pendingOverrideGroups.filter((gid) => !savedCustomized.has(gid))
    flashSessionStatus('ok', statusText, 2200)
    notice(toastText)
  } catch (err) {
    rollback()
    dirty = false
    const msg = err instanceof Error ? err.message : '自动保存失败，请重试'
    flashSessionStatus('err', '未保存：' + msg, 5000)
    notice(msg)
  } finally {
    saving = false
    if (!fromAct) {
      app.inert = false
      busy = false
    }
    render()
    if (!fromAct && again) {
      again = false
      void refresh()
    }
  }
}

function update(s: any, reset = false) {
  state = s
  if (reset || (!dirty && revision !== s.revision)) {
    draft = structuredClone(s.rules)
    dirty = false
    revision = s.revision
    const active = current()
    botGroupScopeMode = active?.groups.length ? 'selected' : 'all'
  }
  if (!s.auth) qr = undefined
}

function changeView(s: any) {
  update(s, true)
  const pending = kept.get(s.scope)
  kept.delete(s.scope)
  selected = pending?.selected || ''
  if (pending) {
    draft = pending.draft
    revision = pending.revision
    dirty = true
  }
  const active = current()
  botGroupScopeMode = active?.groups.length ? 'selected' : 'all'
  room = ''
  memberLoading = false
  memberFeedback = null
  watchMemberLoadingRule = ''
  watchMemberFeedback = {}
  resetSessionUiState(active)
  chats = []
  chatsBot = ''
  chatsLoading = false
  wizard = !s.app
  setupTab = 'auth'
  qr = undefined
}

async function leave() {
  if (!dirty) return true
  const choice = await promptChoice(
    '「' + appName() + '」的修改可保留到本面板关闭。保存时会一起提交这台机器人的修改。',
    true
  )
  if (choice === 'cancel') return false
  if (choice === 'discard') update(state, true)
  return true
}

async function switchTo(key?: string) {
  if (key && key === state.scope && !wizard) return
  if (!(await leave())) return
  if (state.auth && !(await confirmAction('离开将取消本次授权申请。继续吗？'))) return
  if (state.auth) await bridge('cancel')
  const s = key ? await bridge('selectApp', { scope: key }) : await bridge('addApp')
  if (!state.app && state.scope) await bridge('abandon')
  if (dirty && state.app) kept.set(state.scope, { draft, revision, selected })
  if (!key) back = state.scope
  changeView(s)
  if (key && selected) await loadBotChats(true).catch(() => {})
  render(true)
}

function display(list: Named[], ids: string[], unit: string) {
  if (!ids.length) return ''
  const known = ids.map((id) => list.find((x) => x.id === id)?.name).filter(Boolean)
  if (known.length < ids.length) known.push(ids.length - known.length + ' 个' + unit + '待读取')
  return known.join('、')
}

function avatarHtml(name: string, avatar: string | undefined, idx: number, lg = false) {
  const initial = e(Array.from(name || '机')[0] || '机')
  const valid = avatar && SAFE_AVATAR_RE.test(avatar)
  return `<span class="avatar tone${idx % 4}${lg ? ' lg' : ''}">${valid ? `<img src="${e(avatar)}" alt="" data-fallback="${initial}">` : initial}</span>`
}

function statusTone(s: string, problem?: boolean) {
  if (s === '在线') return 'ok'
  if (s === '连接失败' || s === '需要修复' || problem) return 'err'
  if (s === '待验证主人' || s === '连接中' || s === '重连中') return 'warn'
  return ''
}

function topBar() {
  const entries = apps()
  if (!entries.length) return ''
  const onlineCount = entries.filter((a) => a.online).length
  return `<header class="top-bar">
    <div class="top-head">
      <div class="top-title">
        <span>Feishu Hub</span>
        <small id="onlineCount">（${onlineCount} / ${entries.length} 在线）</small>
      </div>
      ${state.app ? button('addApp', ICONS.plus + '<span>添加机器人</span>', 'sm') : ''}
    </div>
    <div class="robot-strip">
      ${entries
        .map((a, idx) => {
          const active = a.key === state.scope && !wizard
          const tone = statusTone(a.status, a.problem)
          const draftTag = kept.has(a.key) ? ' · 草稿' : ''
          return `<div class="robot-tab${active ? ' active' : ''}" data-robot-card="${e(a.key)}">
            <button type="button" class="robot-tab-main" data-act="switch" data-value="${e(a.key)}" aria-pressed="${active}">
              ${avatarHtml(a.name, a.avatar, idx)}
              <span class="robot-tab-meta">
                <strong>${e(a.name)}</strong>
                <small class="${tone}"><i class="dot"></i>${e(a.status)}${draftTag}</small>
              </span>
            </button>
            ${switchEl(a.connected, `data-toggle-app="${e(a.key)}"`, true, '切换 ' + a.name + ' 连接状态')}
          </div>`
        })
        .join('')}
    </div>
  </header>`
}

function pairingBanner() {
  if (!state.app || state.paired) return ''
  const p = state.pairing
  const copyLabel = copiedTag === 'pair' ? ICONS.check + '已复制' : ICONS.copy + '复制配对码'
  if (state.connected && p?.code) {
    return `<section class="pair-card" id="pair-card">
      <div class="between">
        <div class="line">${ICONS.shield}<strong>验证本人身份</strong></div>
        <span class="status-pill warn"><i class="dot"></i>待验证主人</span>
      </div>
      <div class="pair-code-box">
        <code class="pair-code" id="pair-code">${e(p.code)}</code>
        <div class="line">
          ${button('copyPair', copyLabel, 'primary sm')}
          ${button('refreshPair', ICONS.refresh + '刷新配对码', 'ghost sm')}
        </div>
      </div>
      <p class="sub">打开飞书，私聊该机器人并发送上方配对码即可完成验证</p>
    </section>`
  }
  if (state.connected) {
    return `<section class="pair-card" id="pair-card">
      <div class="between">
        <div class="line">${ICONS.shield}<strong>验证本人身份</strong></div>
        <span class="status-pill warn"><i class="dot"></i>${e(state.status)}</span>
      </div>
      <p class="sub">正在建立飞书长连接，连接成功后将自动显示配对码。</p>
    </section>`
  }
  return `<section class="pair-card" id="pair-card">
    <div class="between">
      <div class="line">${ICONS.shield}<strong>验证本人身份</strong></div>
      ${button('open', '连接并获取配对码', 'primary sm')}
    </div>
    <p class="sub">建立飞书连接后，私聊该机器人发送配对码即可自动转为正式在线状态。</p>
  </section>`
}

function botSummary(f: Feature) {
  const memberMode = resolveMemberMode(f)
  const whoText =
    memberMode === 'owner_and_group_members'
      ? '本人及群内全员'
      : memberMode === 'selected'
        ? f.members.length
          ? `本人 + ${f.members.length} 人`
          : '仅限指定人员'
        : '仅本人'
  const confirmMode = resolveConfirmMode(f)
  const confirmShort = GROUP_CONFIRM_MODES.find((m) => m.id === confirmMode)?.short || ''
  const groupText = !f.groupAt
    ? '群聊关闭'
    : !f.groups.length
      ? '全部群'
      : `已选 ${f.groups.length} 群`
  const dmText = !f.dm ? '禁私聊' : resolveDmSessionMode(f) === 'topic' ? '私聊独立话题' : '私聊直接引用'
  const dmPolicy = resolveDmPolicy(f)
  const dmBind = dmPolicy.kind === 'bind'
  const groupDefaultBind = f.policy.kind === 'bind'
  const groupReplyMode = resolveGroupReplyMode(f)
  const groupReplyOverrideCount = Object.keys(f.groupReplyModeOverrides || {}).length
  const groupPolicyOverrides = f.groupPolicyOverrides || {}
  const groupBindCount = Object.values(groupPolicyOverrides).filter((p) => p.kind === 'bind').length
  const groupPolicyOverrideCount = Object.keys(groupPolicyOverrides).length
  const activeWatch = (f.autoWatch || []).filter((r) => r.enabled).length
  const parts: string[] = [resolveReplyMode(f)]
  if (dmBind) parts.push('私聊固定会话')
  if (groupDefaultBind) parts.push('群默认固定会话')
  if (groupBindCount > 0) parts.push(`按群固定会话 ${groupBindCount} 群`)
  parts.push(whoText)
  if (confirmShort) parts.push(confirmShort)
  parts.push(groupText)
  if (groupReplyMode === 'quote') parts.push('群直接引用')
  if (groupReplyOverrideCount > 0 || (groupPolicyOverrideCount > 0 && groupBindCount === 0)) {
    parts.push('含按群覆盖')
  }
  parts.push(dmText)
  if (activeWatch) parts.push(`免@监听 ${activeWatch} 条`)
  return parts.join(' · ')
}

function connectionCard() {
  const idx = Math.max(
    0,
    apps().findIndex((a) => a.key === state.scope)
  )
  const tone = statusTone(state.status, state.problem)
  const missing = state.diff?.missing
  const grantSummary =
    missing === null
      ? '可重新授权更新应用权限，或更新应用凭据'
      : missing.length
        ? `当前缺少 ${missing.length} 项可选或建议权限，可按需重新授权`
        : '已授予全部推荐应用权限'

  return `<section class="group">
    <div class="group-head"><span class="group-title">飞书连接</span></div>
    <div class="card">
      <div class="setting-row">
        <div class="setting-main">
          <div class="setting-lead">
            ${avatarHtml(appName(), appAvatar(), idx, true)}
            <div class="setting-copy">
              <div class="line">
                <strong>${e(appName())}</strong>
                <span class="status-pill ${tone}"><i class="dot"></i>${e(state.status)}</span>
              </div>
              <small>${state.paired ? (state.connected ? '长连接运行中，已在原话题监听消息' : '已验证本人，打开开关即可上线接收消息') : state.connected ? '已建立长连接，完成本人验证后将自动正式上线' : '尚未验证本人身份，打开开关以获取配对码'}</small>
            </div>
          </div>
          <div class="setting-ctrl">
            ${switchEl(state.connected, `data-toggle-app="${e(state.scope)}"`, false, '在线状态开关')}
          </div>
        </div>
      </div>
      <div class="setting-row">
        <div class="setting-main">
          <div class="setting-lead">
            <span class="row-ico">${ICONS.refresh}</span>
            <div class="setting-copy">
              <strong>同步机器人信息</strong>
              <small>从飞书同步最新的机器人头像与名称</small>
            </div>
          </div>
          <div class="setting-ctrl">
            ${button('refreshInfo', '刷新机器人信息', 'sm')}
          </div>
        </div>
      </div>
      <div class="setting-row">
        <div class="setting-main">
          <div class="setting-lead">
            <span class="row-ico">${ICONS.key}</span>
            <div class="setting-copy">
              <strong>授权与移除</strong>
              <small>${e(grantSummary)}</small>
            </div>
          </div>
          <div class="setting-ctrl">
            ${button('reauth', '重新授权', 'sm')}
            ${button('remove', '移除机器人', 'danger sm', '', state.connected ? 'disabled title="请先断开连接再移除"' : '')}
          </div>
        </div>
      </div>
    </div>
  </section>`
}

function botsCard() {
  const remaining = bots.filter((b) => !draft.features.some((f) => f.bot === b.id))
  const boundRows = draft.features.length
    ? draft.features
        .map((f) => {
          const b = bots.find((x) => x.id === f.bot)
          const available = b && !b.paused
          const statusBadge = !f.enabled
            ? '<span class="tag muted">已暂停</span>'
            : loading
              ? ''
              : rosterError
                ? '<span class="tag warn">状态未知</span>'
                : b?.paused
                  ? '<span class="tag warn">本机已暂停</span>'
                  : !available
                    ? '<span class="tag warn">本机不可用</span>'
                    : ''
          return `<div class="bot-row">
            <button type="button" class="bot-row-btn" data-act="edit" data-value="${e(f.key)}">
              <span class="bot-badge">${ICONS.bot}</span>
              <span class="bot-row-copy">
                <span class="bot-row-title">
                  <strong>${e(b?.name || f.name)}</strong>
                  <span class="alias-pill">/${e(f.alias)}</span>
                  ${draft.fallback === f.key ? '<span class="tag">默认</span>' : ''}
                  ${statusBadge}
                </span>
                <small>${e(botSummary(f))}</small>
              </span>
            </button>
            ${switchEl(f.enabled, `data-bot-enabled="${e(f.key)}"`, true, '启用 ' + f.name)}
            <button type="button" class="ghost sm icon-danger" data-act="unbind" data-value="${e(f.key)}" aria-label="移除 ${e(f.name)}" title="移除绑定">${ICONS.trash}</button>
            <button type="button" class="ghost sm" data-act="edit" data-value="${e(f.key)}" aria-label="编辑 ${e(f.name)}">${ICONS.chevron}</button>
          </div>`
        })
        .join('')
    : `<div class="empty-row">暂未绑定本机 Bot，从下方点击「绑定」即可开始使用。</div>`

  const unboundBlock = remaining.length
    ? `<div class="sub-divider">未绑定的本机 Bot</div>${remaining
        .map(
          (b) => `<div class="bot-row">
            <span class="bot-badge">${ICONS.bot}</span>
            <div class="bot-row-copy">
              <strong>${e(b.name)}</strong>
              <small>${b.paused ? '当前在本机已暂停' : '可一键绑定到此飞书机器人'}</small>
            </div>
            ${b.paused ? '<span class="tag muted">本机已暂停</span>' : button('add', ICONS.plus + '绑定', 'sm', b.id)}
          </div>`
        )
        .join('')}`
    : !bots.length
      ? `<div class="empty-row">${loading ? '正在读取本机 Bot…' : rosterError ? '未能读取本机列表，请点击右上角刷新。' : '请先在 Orca 中创建或启用 Bot。'}</div>`
      : ''

  return `<section class="group">
    <div class="group-head">
      <span class="group-title">绑定的 Orca Bot</span>
      ${button('bots', ICONS.refresh + '刷新列表', 'ghost sm')}
    </div>
    <div class="card">
      ${boundRows}
      ${unboundBlock}
    </div>
  </section>`
}

function routingCard() {
  const feats = draft.features.map((f) => ({
    id: f.key,
    name: f.name + ' /' + f.alias + (f.enabled ? '' : '（已暂停）')
  }))

  return `<section class="group">
    <div class="group-head">
      <span class="group-title">通用路由与上下文</span>
    </div>
    <div class="card">
      <div class="setting-row">
        <div class="setting-main">
          <div class="setting-lead">
            <span class="row-ico">${ICONS.spark}</span>
            <div class="setting-copy">
              <strong>默认 Orca Bot</strong>
              <small>未输入 /别名 时优先路由到此 Bot，留空则在多 Bot 可用时弹出选择卡</small>
            </div>
          </div>
          <div class="setting-ctrl">
            <select data-r="fallback" aria-label="默认 Orca Bot">
              ${option('', '未指定（弹出选择卡）', draft.fallback)}
              ${feats.map((x) => option(x.id, x.name, draft.fallback)).join('')}
            </select>
          </div>
        </div>
      </div>

      <div class="setting-row">
        <div class="setting-main">
          <div class="setting-lead">
            <span class="row-ico">${ICONS.clock}</span>
            <div class="setting-copy">
              <strong>群聊上下文预取</strong>
              <small>${draft.history ? `新话题首轮预拉取前 ${draft.history} 条群消息作为参考` : '已关闭群聊历史预取，仍可读取本轮引用与附件'}</small>
            </div>
          </div>
          <div class="setting-ctrl">
            <input type="range" min="0" max="50" step="1" value="${draft.history}" data-r="history" aria-label="群聊上下文预取条数">
            <small id="historyVal" style="min-width: 34px; text-align: right;">${draft.history} 条</small>
          </div>
        </div>
      </div>
    </div>
  </section>`
}

function troubleshootSection() {
  const logs: { time: number; note: string }[] = state.logs || []
  const copyLogsLabel = copiedTag === 'logs' ? ICONS.check + '已复制' : ICONS.copy + '复制日志'
  const ipc = state.ipc
  const ipcReady = Boolean(ipc?.ready)
  const ipcPath = ipc?.socketPath || '~/Library/Application Support/orca/feishu-hub/ipc.sock'
  return `<details class="troubleshoot" id="troubleshoot">
    <summary>
      <span class="line">${ICONS.wrench}<span>排障与日志</span></span>
      <span>${ICONS.chevron}</span>
    </summary>
    <div class="setting-row" id="ipc-bridge-status">
      <div class="setting-main">
        <div class="setting-copy">
          <strong>本地会话外发桥接：${ipcReady ? '已就绪（Unix Socket）' : '未启动'}</strong>
          <small>Socket 路径：<code class="ipc-path">${e(ipcPath)}</code>${!ipcReady && ipc?.error ? ' · ' + e(ipc.error) : ''}</small>
        </div>
        <div class="setting-ctrl">
          <span class="status-pill ${ipcReady ? 'ok' : ''}"><i class="dot"></i>${ipcReady ? '已就绪' : '未启动'}</span>
        </div>
      </div>
    </div>
    <div class="setting-row">
      <div class="between">
        <strong>最近错误日志</strong>
        ${button('copyLogs', copyLogsLabel, 'sm', '', logs.length ? '' : 'disabled')}
      </div>
      <div class="log-box" id="log-box">
        ${
          logs.length
            ? logs
                .slice(0, 20)
                .map(
                  (x) =>
                    `<div class="log-line"><time>${e(date(x.time))}</time><span>${e(x.note)}</span></div>`
                )
                .join('')
            : '<span class="sub">暂无错误日志</span>'
        }
      </div>
    </div>
    <div class="setting-row">
      <div class="setting-main">
        <div class="setting-copy">
          <strong>重置话题会话绑定</strong>
          <small>清空当前机器人的飞书话题与 Orca 会话映射（不影响已有历史聊天）</small>
        </div>
        <div class="setting-ctrl">
          ${button('resetTopics', '重置绑定', 'danger sm')}
        </div>
      </div>
    </div>
  </details>`
}

function replyPreview(mode: string, botLabel: string) {
  const name = botLabel || '数据分析师'
  if (mode === '流式卡片') {
    return `<div class="preview-wrap" id="reply-preview">
    <div class="preview-label"><span>飞书卡片效果预览</span><span>单卡实时流式刷新</span></div>
    <div class="feishu-msg">
      <span class="feishu-avatar">${e(Array.from(name)[0] || '助')}</span>
      <div class="feishu-card">
        <div class="feishu-card-head"><span>${e(name)} · 话题 1</span><span>实时生成中</span></div>
        <div class="feishu-card-body">
          <div>已完成本周指标对比，华东区环比增长 <strong>+12.4%</strong>，正在汇总分渠道明细…<span class="feishu-cursor"></span></div>
          <small>在同一张卡片内平滑刷新，无需多次刷屏</small>
        </div>
      </div>
    </div>
  </div>`
  }
  if (mode === '分步折叠') {
    return `<div class="preview-wrap" id="reply-preview">
      <div class="preview-label"><span>飞书卡片效果预览</span><span>结果置顶 · 过程折叠</span></div>
      <div class="feishu-msg">
        <span class="feishu-avatar">${e(Array.from(name)[0] || '助')}</span>
        <div class="feishu-card">
          <div class="feishu-card-head done"><span>${e(name)} · 话题 1 · 已完成</span><span>卡片</span></div>
          <div class="feishu-card-body">
            <div>本周核心指标已核对完成：总成交环比 +12.4%，华东区增速最高。</div>
            <div class="feishu-fold"><span>▸ 查看处理记录</span><span>耗时 4 秒 · 补充资料 3 条</span></div>
          </div>
        </div>
      </div>
    </div>`
  }
  return `<div class="preview-wrap" id="reply-preview">
      <div class="preview-label"><span>飞书消息效果预览</span><span>轻量 Markdown 气泡</span></div>
      <div class="feishu-msg">
        <span class="feishu-avatar">${e(Array.from(name)[0] || '助')}</span>
        <div class="feishu-bubble">
          <div class="line" style="margin-bottom: 3px;"><strong>${e(name)}</strong><small>14:32</small></div>
          <div>本周核心指标已核对完成：总成交环比 <strong>+12.4%</strong>，华东区增速最高，明细已整理完毕。</div>
        </div>
      </div>
    </div>`
}

function resolveChatLabel(chatId: string) {
  return chats.find((c) => c.id === chatId)?.name || (chatsLoading ? '加载中…' : '已选会话')
}

function dmSessionDescHtml(mode: DmSessionMode, boundChat: string) {
  if (boundChat) {
    const name = e(clipLabel(resolveChatLabel(boundChat), 20))
    return mode === 'topic'
      ? `每条新私聊拉起独立话题框，固定写入「<b>${name}</b>」；/new 不切换，仍支持 /solo 开独立会话`
      : `不开话题框，固定写入「<b>${name}</b>」；/new 不切换，仍支持 /solo 开独立会话`
  }
  return mode === 'topic'
    ? '每条新私聊拉起独立飞书话题并新开独立会话，话题内追问续在同一会话'
    : '不开话题框，自动连续复用 1 条私聊专属会话；发 /new 切换，发 /solo 开独立会话'
}

function groupDefaultDescHtml(mode: GroupReplyMode, boundChat: string) {
  if (boundChat) {
    const name = e(clipLabel(resolveChatLabel(boundChat), 20))
    return mode === 'quote'
      ? `主群直接引用回复，未单独覆盖的群均固定写入「<b>${name}</b>」；/new 不切换，仍支持 /solo 开独立会话`
      : `群内每次新 @ 机器人拉起独立话题框（话题内免 @），未单独覆盖的群均固定写入「<b>${name}</b>」；/new 不切换，仍支持 /solo 开独立会话`
  }
  return mode === 'quote'
    ? '主群直接引用回复，按群自动维护 1 条专属会话；发 /new 重置，发 /solo 开独立会话'
    : '群内每次新 @ 机器人拉起独立飞书话题并新开独立会话，话题内追问免 @'
}

function groupOverrideDescHtml(
  defaultReply: GroupReplyMode,
  defaultChat: string,
  ovReply: GroupReplyMode | '',
  gp: GroupPolicy | undefined
) {
  const effReply: GroupReplyMode = ovReply || defaultReply
  const effChat = gp?.kind === 'new' ? '' : gp?.kind === 'bind' ? gp.chat : defaultChat
  if (effChat) {
    const name = e(clipLabel(resolveChatLabel(effChat), 22))
    return effReply === 'quote'
      ? `主群直接引用回复，固定写入「<b>${name}</b>」；/new 不切换，仍支持 /solo 开独立会话`
      : `群内新 @ 拉起话题框（话题内免 @），固定写入「<b>${name}</b>」；/new 不切换，仍支持 /solo 开独立会话`
  }
  return effReply === 'quote'
    ? '主群直接引用回复，本群自动维护 1 条专属会话；发 /new 重置，发 /solo 开独立会话'
    : '群内每次新 @ 机器人拉起独立飞书话题并新开独立会话，话题内追问免 @'
}

function groupOverrideSummaryHtml(
  defaultReply: GroupReplyMode,
  defaultChat: string,
  ovReply: GroupReplyMode | '',
  gp: GroupPolicy | undefined
) {
  const rTxt = ovReply
    ? `<span class="accent-txt">${REPLY_SHORT[ovReply]}</span>`
    : `<span>${REPLY_SHORT[defaultReply]}</span>`
  let cTxt: string
  if (gp?.kind === 'new') {
    cTxt = `<span class="accent-txt">自动管理</span>`
  } else if (gp?.kind === 'bind') {
    cTxt = `<span class="accent-txt">固定「${e(clipLabel(resolveChatLabel(gp.chat), 13))}」</span>`
  } else if (defaultChat) {
    cTxt = `<span>共享「${e(clipLabel(resolveChatLabel(defaultChat), 11))}」</span>`
  } else {
    cTxt = `<span>自动管理</span>`
  }
  return `${rTxt}<span>·</span>${cTxt}`
}

function editorView(f: Feature) {
  const bot = bots.find((b) => b.id === f.bot)
  const replyMode = resolveReplyMode(f)
  const modeInfo = REPLY_MODES.find((m) => m.id === replyMode) || REPLY_MODES[0]
  const dmPolicy = resolveDmPolicy(f)
  const dmBoundChat = dmPolicy.kind === 'bind' ? dmPolicy.chat : ''
  const groupDefaultBoundChat = f.policy.kind === 'bind' ? f.policy.chat : ''

  const allGroups: Named[] = [
    ...state.groups,
    ...f.groups
      .filter((id) => !state.groups.some((g: Named) => g.id === id))
      .map((id, i) => ({ id, name: '已选群 · 名称待读取 ' + (i + 1) }))
  ]
  const humanPeople: Named[] = (state.people || []).filter((p: Named) => p.kind !== 'bot')
  const allPeople: Named[] = [
    ...humanPeople,
    ...f.members
      .filter((id) => !humanPeople.some((p: Named) => p.id === id))
      .map((id, i) => ({ id, name: '已选成员 · 名称待读取 ' + (i + 1) }))
  ]
  const memberMode = resolveMemberMode(f)
  const memberModeInfo =
    MEMBER_ACCESS_MODES.find((m) => m.id === memberMode) || MEMBER_ACCESS_MODES[0]
  const peopleDesc =
    memberMode === 'selected'
      ? f.members.length
        ? `已配对主人始终包含在内；当前已选 ${f.members.length} 位额外成员`
        : memberModeInfo.desc
      : memberModeInfo.desc
  const confirmMode = resolveConfirmMode(f)
  const confirmModeInfo =
    GROUP_CONFIRM_MODES.find((m) => m.id === confirmMode) || GROUP_CONFIRM_MODES[0]
  const selectedRoom = resolveMemberRoom(f)
  const dmSessionMode = resolveDmSessionMode(f)
  const groupReplyMode = resolveGroupReplyMode(f)
  const groupReplyOverrides = f.groupReplyModeOverrides || {}
  const groupPolicyOverrides = f.groupPolicyOverrides || {}
  const customizedGroupIds = customizedGroupIdsOf(f)
  const listedGroupIds = [
    ...new Set([...customizedGroupIds, ...pendingOverrideGroups])
  ]
  const remainingOverrideGroups: Named[] = (state.groups || []).filter(
    (g: Named) => !listedGroupIds.includes(g.id)
  )
  const resolveGroupName = (gid: string, idx: number) =>
    (state.groups || []).find((g: Named) => g.id === gid)?.name ||
    '已配置群 · 名称待读取 ' + (idx + 1)
  const bindChatUsage = new Map<string, number>()
  const bumpUsage = (id: string) => {
    if (id) bindChatUsage.set(id, (bindChatUsage.get(id) || 0) + 1)
  }
  bumpUsage(dmBoundChat)
  bumpUsage(groupDefaultBoundChat)
  for (const gp of Object.values(groupPolicyOverrides)) {
    if (gp.kind === 'bind' && gp.chat) bumpUsage(gp.chat)
  }
  const defaultChatFollowLabel = groupDefaultBoundChat
    ? `跟随默认（${clipLabel(resolveChatLabel(groupDefaultBoundChat), 12)}）`
    : '跟随默认（自动管理）'
  const isDmShared = Boolean(dmBoundChat && (bindChatUsage.get(dmBoundChat) || 0) >= 2)
  const dmDesc =
    memberMode === 'selected'
      ? '允许已配对主人及指定人员在飞书私聊直接提问'
      : '仅允许已配对主人在飞书私聊直接提问'
  const groupsDesc =
    botGroupScopeMode === 'all' && !f.groups.length
      ? '全部已加入群'
      : f.groups.length
        ? `已限定 ${f.groups.length} 个群 · ${display(state.groups, f.groups, '群')}`
        : '请选择至少一个允许的群'

  return `<div class="stack">
    <div class="between">
      ${button('back', ICONS.back + '<span>返回</span>', 'ghost sm')}
      <small>所属飞书机器人：${e(appName())}</small>
    </div>

    <section class="group">
      <div class="group-head"><span class="group-title">基础设置</span></div>
      <div class="card">
        <div class="setting-row">
          <div class="setting-main">
            <div class="setting-lead">
              <span class="bot-badge">${ICONS.bot}</span>
              <div class="setting-copy">
                <strong>${e(bot?.name || f.name)}</strong>
                <small>关闭开关将暂停此 Orca Bot 在飞书中的响应</small>
              </div>
            </div>
            <div class="setting-ctrl">
              ${switchEl(f.enabled, 'data-f="enabled"', false, '启用此 Bot')}
            </div>
          </div>
        </div>

        <div class="setting-row">
          <div class="fields">
            <label class="field">飞书展示名<input type="text" data-f="name" maxlength="24" value="${e(f.name)}"></label>
            <label class="field">别名（不含 /）<input type="text" data-f="alias" maxlength="24" value="${e(f.alias)}"></label>
          </div>
        </div>

        <div class="setting-row">
          <div class="setting-main">
            <div class="setting-copy">
              <strong>设为默认 Bot</strong>
              <small>未输入 /别名 时默认使用此 Bot 回复</small>
            </div>
            <div class="setting-ctrl">${switchEl(draft.fallback === selected, 'id="fallback"', false, '设为默认 Bot')}</div>
          </div>
        </div>

        <div class="setting-row">
          <div class="setting-main">
            <div class="setting-copy">
              <strong>在选择卡中显示</strong>
              <small>多个 Bot 可用且未指定默认 Bot 时，允许发起人点击卡片选择</small>
            </div>
            <div class="setting-ctrl">${switchEl(f.public, 'data-f="public"', false, '在选择卡中显示')}</div>
          </div>
        </div>
      </div>
    </section>

    <section class="group">
      <div class="group-head"><span class="group-title">回复样式</span></div>
      <div class="card">
        <div class="setting-row">
          <div class="segment" role="group" aria-label="回复样式">
            ${REPLY_MODES.map(
              (m) =>
                `<button type="button" data-act="setMode" data-value="${e(m.id)}" aria-pressed="${replyMode === m.id}">${e(m.label)}</button>`
            ).join('')}
          </div>
          <p class="sub" id="mode-desc">${e(modeInfo.desc)}</p>
          ${replyPreview(replyMode, f.name)}
        </div>
      </div>
    </section>

    <section class="group" id="session-reply-section">
      <div class="group-head">
        <span class="group-title">会话与回复方式</span>
        <div class="sr-head-tools">
          <span id="session-save-status" class="sr-save-status ${sessionSaveStatus ? 'show ' + sessionSaveStatus.tone : ''}" role="${sessionSaveStatus?.tone === 'err' ? 'alert' : 'status'}">
            ${sessionSaveStatus?.tone === 'ok' ? ICONS.check : ''}<span>${e(sessionSaveStatus?.text || '')}</span>
          </span>
          ${button('refreshChats', ICONS.refresh + (chatsLoading ? '读取中…' : '刷新会话'), 'ghost sm sr-refresh-btn', '', chatsLoading ? 'disabled' : '')}
        </div>
      </div>
      <div class="card sr-card">
        <div class="sr-row" id="sr-dm-row">
          <div class="sr-lead">
            <span class="row-ico">${ICONS.message}</span>
            <div class="sr-copy">
              <div class="sr-title-line">
                <strong>私聊</strong>
                ${isDmShared ? '<span class="sr-badge amber" data-shared-hint="dm">共享此会话</span>' : ''}
              </div>
              <div class="sr-desc" id="dm-reply-desc">${dmSessionDescHtml(dmSessionMode, dmBoundChat)}</div>
            </div>
          </div>
          <div class="sr-ctrl-grid">
            <div class="sr-ctrl-col">
              <span class="sr-mini-label">回复方式</span>
              <select id="dmSessionMode" aria-label="私聊回复方式">
                ${DM_REPLY_MODES.map((m) => option(m.id, m.label, dmSessionMode)).join('')}
              </select>
            </div>
            <div class="sr-ctrl-col">
              <span class="sr-mini-label">目标会话</span>
              <select id="dmPolicyChat" class="${dmBoundChat ? 'active-bind' : ''}" aria-label="私聊目标会话">
                ${option('', '自动管理（不绑定）', dmBoundChat)}
                ${dmBoundChat && !chats.some((c) => c.id === dmBoundChat) ? option(dmBoundChat, '固定：' + (chatsLoading ? '加载中…' : '已选会话（点击刷新核对）'), dmBoundChat) : ''}
                ${chats.map((c) => option(c.id, '固定：' + c.name, dmBoundChat)).join('')}
              </select>
            </div>
          </div>
        </div>

        <div class="sr-row" id="sr-group-default-row">
          <div class="sr-lead">
            <span class="row-ico">${ICONS.at}</span>
            <div class="sr-copy">
              <div class="sr-title-line">
                <strong>群聊默认</strong>
                ${groupDefaultBoundChat ? '<span class="sr-badge amber" data-shared-hint="group-default">未覆盖群共享此会话</span>' : ''}
              </div>
              <div class="sr-desc" id="group-reply-desc">${groupDefaultDescHtml(groupReplyMode, groupDefaultBoundChat)}</div>
            </div>
          </div>
          <div class="sr-ctrl-grid">
            <div class="sr-ctrl-col">
              <span class="sr-mini-label">默认回复方式</span>
              <select id="groupReplyMode" aria-label="群聊默认回复方式">
                ${GROUP_REPLY_MODES.map((m) => option(m.id, m.label, groupReplyMode)).join('')}
              </select>
            </div>
            <div class="sr-ctrl-col">
              <span class="sr-mini-label">默认目标会话</span>
              <select id="groupPolicyChat" class="${groupDefaultBoundChat ? 'active-bind' : ''}" aria-label="群聊默认目标会话">
                ${option('', '自动管理（不绑定）', groupDefaultBoundChat)}
                ${groupDefaultBoundChat && !chats.some((c) => c.id === groupDefaultBoundChat) ? option(groupDefaultBoundChat, '固定共享：' + (chatsLoading ? '加载中…' : '已选会话（点击刷新核对）'), groupDefaultBoundChat) : ''}
                ${chats.map((c) => option(c.id, '固定共享：' + c.name, groupDefaultBoundChat)).join('')}
              </select>
            </div>
          </div>
        </div>

        <div class="sr-row" id="group-overrides" data-open="${groupOverridesListOpen ? 'true' : 'false'}">
          <div class="sr-fold-head">
            <button type="button" class="sr-fold-trigger" data-act="toggleGroupOverridesList" aria-expanded="${groupOverridesListOpen}">
              <span class="row-ico">${ICONS.users}</span>
              <span class="sr-copy">
                <span class="sr-title-line">
                  <strong>按群单独覆盖</strong>
                  <span class="sr-badge ${listedGroupIds.length ? 'blue' : 'muted'}" id="group-overrides-count">${listedGroupIds.length ? `已设 ${listedGroupIds.length} 群` : '未设置'}</span>
                </span>
                <span class="sr-desc">为单个飞书群单独指定回复方式或固定会话，优先级高于上方群聊默认</span>
              </span>
            </button>
            <div class="sr-fold-actions">
              <button type="button" class="sm sr-link-blue" data-act="toggleGroupPicker" id="add-group-override-btn">${ICONS.plus}添加群</button>
              <button type="button" class="ghost sm sr-fold-chevron-btn" data-act="toggleGroupOverridesList" aria-label="收起或展开群列表" aria-expanded="${groupOverridesListOpen}">
                <span class="sr-chev-down${groupOverridesListOpen ? ' open' : ''}">${ICONS.chevDown}</span>
              </button>
            </div>
          </div>

          ${
            groupOverridesListOpen
              ? `<div class="sr-glist" id="group-overrides-list">
                  ${
                    listedGroupIds.length
                      ? listedGroupIds
                          .map((gid, idx) => {
                            const gName = resolveGroupName(gid, idx)
                            const ovReply: GroupReplyMode | '' = Object.hasOwn(groupReplyOverrides, gid)
                              ? groupReplyOverrides[gid]
                              : ''
                            const gp = Object.hasOwn(groupPolicyOverrides, gid)
                              ? groupPolicyOverrides[gid]
                              : undefined
                            const sessionVal =
                              gp?.kind === 'bind'
                                ? 'bind:' + gp.chat
                                : gp?.kind === 'new'
                                  ? '__new__'
                                  : ''
                            const boundGroupChat = gp?.kind === 'bind' ? gp.chat : ''
                            const isUnknownBoundChat = Boolean(
                              boundGroupChat && !chats.some((c) => c.id === boundGroupChat)
                            )
                            const effChat =
                              gp?.kind === 'new'
                                ? ''
                                : gp?.kind === 'bind'
                                  ? gp.chat
                                  : groupDefaultBoundChat
                            const isSharedChat = Boolean(
                              effChat && (bindChatUsage.get(effChat) || 0) >= 2
                            )
                            const isRowOpen = expandedGroupOverrideRows.has(gid)
                            return `<div class="sr-gitem" data-group-override-row="${e(gid)}" data-expanded="${isRowOpen ? 'true' : 'false'}">
                              <button type="button" class="sr-gitem-head" data-act="toggleGroupOverrideRow" data-value="${e(gid)}" aria-expanded="${isRowOpen}">
                                <span class="sr-gitem-left">
                                  <span class="sr-chev${isRowOpen ? ' open' : ''}">${ICONS.chevron}</span>
                                  <span class="sr-gitem-name">${e(gName)}</span>
                                  ${isSharedChat ? `<span class="sr-badge amber" data-shared-hint="${e(gid)}">共享</span>` : ''}
                                </span>
                                <span class="sr-gitem-summary">${groupOverrideSummaryHtml(groupReplyMode, groupDefaultBoundChat, ovReply, gp)}</span>
                              </button>
                              ${
                                isRowOpen
                                  ? `<div class="sr-gitem-body">
                                      <div class="sr-gitem-fields">
                                        <div class="sr-ctrl-col">
                                          <span class="sr-mini-label">回复方式</span>
                                          <select class="${ovReply ? 'active-bind' : ''}" data-group-reply-override="${e(gid)}" aria-label="${e(gName)} 回复方式">
                                            ${option('', `跟随默认（${REPLY_SHORT[groupReplyMode]}）`, ovReply)}
                                            ${option('thread', '独立话题回复', ovReply)}
                                            ${option('quote', '直接引用回复', ovReply)}
                                          </select>
                                        </div>
                                        <div class="sr-ctrl-col">
                                          <span class="sr-mini-label">目标会话</span>
                                          <select class="${gp ? 'active-bind' : ''}" data-group-session-override="${e(gid)}" aria-label="${e(gName)} 目标会话">
                                            ${option('', defaultChatFollowLabel, sessionVal)}
                                            ${groupDefaultBoundChat || gp?.kind === 'new' ? option('__new__', '自动管理（不绑定固定会话）', sessionVal) : ''}
                                            ${isUnknownBoundChat ? option('bind:' + boundGroupChat, '固定：' + (chatsLoading ? '加载中…' : '已选会话（点击刷新核对）'), sessionVal) : ''}
                                            ${chats.map((c) => option('bind:' + c.id, '固定：' + c.name, sessionVal)).join('')}
                                          </select>
                                        </div>
                                      </div>
                                      <div class="sr-gitem-foot">
                                        <span class="sr-eff-line" data-group-override-desc="${e(gid)}">${groupOverrideDescHtml(groupReplyMode, groupDefaultBoundChat, ovReply, gp)}</span>
                                        <button type="button" class="ghost sm" data-act="removeGroupOverride" data-value="${e(gid)}">恢复默认</button>
                                      </div>
                                    </div>`
                                  : ''
                              }
                            </div>`
                          })
                          .join('')
                      : `<div class="sr-empty-row">当前全部群均跟随「群聊默认」，点右上角「+ 添加群」按需覆盖。</div>`
                  }
                  ${
                    groupPickerOpen
                      ? `<div class="sr-add-bar" id="group-override-picker">
                          <div class="sr-add-picker">
                            <div class="sr-picker-head">
                              <span class="sr-mini-label">${groupsLoading ? '正在读取已加入群聊…' : remainingOverrideGroups.length ? `选择要单独覆盖的群（还有 ${remainingOverrideGroups.length} 个）：` : state.groups?.length ? '已读取的群均已添加' : '暂未读取到已加入群聊'}</span>
                              <div class="line">
                                ${button('refreshPickerGroups', ICONS.refresh + '刷新群聊', 'ghost sm', '', groupsLoading ? 'disabled' : '')}
                                ${button('closeGroupPicker', '取消', 'ghost sm')}
                              </div>
                            </div>
                            ${remainingOverrideGroups
                              .map(
                                (g) => `<button type="button" class="sr-pick-row" data-act="addGroupOverride" data-value="${e(g.id)}">
                                  <span>${e(g.name)}</span>
                                  <span class="sr-badge blue">+ 添加</span>
                                </button>`
                              )
                              .join('')}
                          </div>
                        </div>`
                      : ''
                  }
                </div>`
              : ''
          }
        </div>
      </div>
    </section>

    <section class="group">
      <div class="group-head">
        <span class="group-title">访问与安全</span>
        ${button('groups', ICONS.refresh + '读取群聊', 'ghost sm')}
      </div>
      <div class="card">
        <div class="setting-row">
          <div class="setting-main">
            <div class="setting-lead">
              <span class="row-ico">${ICONS.message}</span>
              <div class="setting-copy">
                <strong>允许私聊</strong>
                <small>${e(dmDesc)}</small>
              </div>
            </div>
            <div class="setting-ctrl">${switchEl(f.dm, 'data-f="dm"', false, '允许私聊')}</div>
          </div>
        </div>

        <div class="setting-row">
          <div class="setting-main">
            <div class="setting-lead">
              <span class="row-ico">${ICONS.at}</span>
              <div class="setting-copy">
                <strong>群内 @ 机器人</strong>
                <small>在允许的群中 @ 机器人发起对话（直接引用模式也需显式 @ 触发）</small>
              </div>
            </div>
            <div class="setting-ctrl">${switchEl(f.groupAt, 'data-f="groupAt"', false, '群内 @ 机器人')}</div>
          </div>
        </div>

        <div class="setting-row">
          <div class="setting-main">
            <div class="setting-lead">
              <span class="row-ico">${ICONS.users}</span>
              <div class="setting-copy">
                <strong>允许的群范围</strong>
                <small>${e(groupsDesc)}</small>
              </div>
            </div>
            <div class="setting-ctrl">
              <select id="botGroupScopeMode" aria-label="允许的群范围">
                ${option('all', '全部已加入群', botGroupScopeMode)}
                ${option('selected', '仅限指定群', botGroupScopeMode)}
              </select>
            </div>
          </div>
          ${
            botGroupScopeMode === 'selected'
              ? `<div class="setting-sub">
                  ${
                    allGroups.length
                      ? `<div class="check-grid">${allGroups
                          .map(
                            (g) =>
                              `<label class="check-item"><input type="checkbox" data-list="featureGroups" data-id="${e(g.id)}" ${f.groups.includes(g.id) ? 'checked' : ''}><span>${e(g.name)}</span></label>`
                          )
                          .join('')}</div>`
                      : `<small>尚未读取到已加入群，请点击上方「读取群聊」。</small>`
                  }
                </div>`
              : ''
          }
        </div>

        <div class="setting-row">
          <div class="setting-main">
            <div class="setting-lead">
              <span class="row-ico">${ICONS.shield}</span>
              <div class="setting-copy">
                <strong>允许人员范围</strong>
                <small>${e(peopleDesc)}</small>
              </div>
            </div>
            <div class="setting-ctrl">
              <select id="memberAccessMode" aria-label="允许人员范围">
                ${MEMBER_ACCESS_MODES.map((m) => option(m.id, m.label, memberMode)).join('')}
              </select>
            </div>
          </div>
          ${
            memberMode === 'selected'
              ? `<div class="setting-sub">
                  <div class="line nowrap">
                    <select id="room" class="grow" aria-label="选择群聊以读取成员" ${memberLoading ? 'disabled' : ''}>
                      ${
                        state.groups.length
                          ? state.groups.map((g: Named) => option(g.id, g.name, selectedRoom)).join('')
                          : option('', '请先点击上方「读取群聊」…', '')
                      }
                    </select>
                    ${button('members', memberLoading ? '读取中…' : '读取成员', 'sm', '', memberLoading || !selectedRoom ? 'disabled' : '')}
                  </div>
                  ${
                    memberLoading
                      ? `<div class="member-feedback loading" id="member-feedback" role="status">正在读取群成员…</div>`
                      : memberFeedback
                        ? `<div class="member-feedback ${memberFeedback.tone}" id="member-feedback" role="${memberFeedback.tone === 'err' ? 'alert' : 'status'}">${e(memberFeedback.text)}</div>`
                        : ''
                  }
                  ${
                    allPeople.length
                      ? `<div class="check-grid">${allPeople
                          .map(
                            (p) =>
                              `<label class="check-item"><input type="checkbox" data-list="members" data-id="${e(p.id)}" ${f.members.includes(p.id) ? 'checked' : ''}><span>${e(p.name)}</span></label>`
                          )
                          .join('')}</div>`
                      : !memberLoading && !memberFeedback
                        ? `<small class="setting-hint">已配对主人始终包含在内。选择群聊并点击「读取成员」后可勾选额外允许的成员。</small>`
                        : ''
                  }
                </div>`
              : ''
          }
        </div>

        <div class="setting-row">
          <div class="setting-main">
            <div class="setting-lead">
              <span class="row-ico">${ICONS.message}</span>
              <div class="setting-copy">
                <strong>群内待确认卡片</strong>
                <small>${e(confirmModeInfo.desc)}</small>
              </div>
            </div>
            <div class="setting-ctrl">
              <select id="groupConfirmMode" class="wide-select" aria-label="群内待确认卡片">
                ${GROUP_CONFIRM_MODES.map((m) => option(m.id, m.label, confirmMode)).join('')}
              </select>
            </div>
          </div>
        </div>
      </div>
    </section>

    ${autoWatchSection(f)}

    <section class="group">
      <div class="group-head"><span class="group-title">解除绑定</span></div>
      <div class="card">
        <div class="setting-row">
          <div class="setting-main">
            <div class="setting-copy">
              <strong>移除此 Orca Bot 绑定</strong>
              <small>将移除该 Bot 的飞书配置及对应话题映射（不影响 Orca 已有历史聊天），之后可随时重新绑定。</small>
            </div>
            <div class="setting-ctrl">
              ${button('unbind', '移除绑定', 'danger sm', f.key)}
            </div>
          </div>
        </div>
      </div>
    </section>
  </div>`
}

function resolveMemberRoom(f?: Feature): string {
  const groups: Named[] = state?.groups || []
  if (room && groups.some((g) => g.id === room)) return room
  const fromFeature = f?.groups.find((gid) => groups.some((g) => g.id === gid))
  if (fromFeature) return fromFeature
  return groups[0]?.id || ''
}

function resolveWatchRoom(rule: AutoWatchRule): string {
  const groups: Named[] = state.groups || []
  if (rule.chatIds.length === 1 && groups.some((g) => g.id === rule.chatIds[0])) {
    return rule.chatIds[0]
  }
  const picked = watchRoomByRule[rule.id]
  if (picked && groups.some((g) => g.id === picked)) {
    if (!rule.chatIds.length || rule.chatIds.includes(picked)) return picked
  }
  const fromRule = rule.chatIds.find((cid) => groups.some((g) => g.id === cid))
  if (fromRule) return fromRule
  return groups[0]?.id || ''
}

function autoWatchSection(f: Feature) {
  const watchRules: AutoWatchRule[] = f.autoWatch || []
  const groups: Named[] = state.groups || []
  const people: Named[] = state.people || []
  const sortedSenders: Named[] = [...people].sort((a, b) => {
    const ab = a.kind === 'bot' ? 0 : 1
    const bb = b.kind === 'bot' ? 0 : 1
    if (ab !== bb) return ab - bb
    return a.name.localeCompare(b.name, 'zh-CN')
  })
  const watchIntro =
    '<small class="setting-hint">无需 @ 机器人即可监听指定群消息；自动忽略本插件内已绑定的机器人回复，防止互相触发循环（不影响监听群内其他告警/通知机器人）。</small>'

  const ruleRows = watchRules.length
    ? watchRules
        .map((rule) => {
          const isOpen = expandedWatchRule === rule.id
          const summaryText = watchHeadSummary(rule, people)
          const unknownChatLabel = (cid: string) => {
            const suffix = cid.length > 6 ? cid.slice(-6) : cid
            return '历史群 · ' + suffix
          }
          const ruleGroups: Named[] = [
            ...groups,
            ...rule.chatIds
              .filter((cid) => !groups.some((g) => g.id === cid))
              .map((cid) => ({ id: cid, name: unknownChatLabel(cid) }))
          ]
          const singleCheckedChat =
            rule.chatIds.length === 1 ? groups.find((g) => g.id === rule.chatIds[0]) : undefined
          const checkedKnownGroups = groups.filter((g) => rule.chatIds.includes(g.id))
          const dropdownGroups =
            rule.chatIds.length > 1 && checkedKnownGroups.length ? checkedKnownGroups : groups
          const watchRoom = resolveWatchRoom(rule)
          const isRuleLoading = watchMemberLoadingRule === rule.id
          const ruleFeedback = watchMemberFeedback[rule.id]
          const senderQuery = watchSenderSearch[rule.id] || ''
          const senderNeedle = senderQuery.trim().toLowerCase()
          const filteredSenders = senderNeedle
            ? sortedSenders.filter((p) => p.name.toLowerCase().includes(senderNeedle))
            : sortedSenders
          const isSenderSelected = (p: Named) =>
            namedAllIds(p).some((id) => rule.senderIds.includes(id))
          return `<div class="watch-rule" data-watch-rule="${e(rule.id)}">
            <div class="watch-rule-head">
              <button type="button" class="watch-rule-toggle" data-act="toggleWatchExpand" data-value="${e(rule.id)}" aria-expanded="${isOpen}">
                <span class="row-ico">${ICONS.eye}</span>
                <span class="watch-rule-copy">
                  <span class="bot-row-title">
                    <strong>${e(rule.name)}</strong>
                    <span class="tag ${rule.enabled ? 'ok' : 'muted'}">${rule.enabled ? '已启用' : '已关闭'}</span>
                    ${rule.needsYouToOwnerDm ? '<span class="tag">私发主人确认</span>' : ''}
                  </span>
                  <small data-watch-head-summary="${e(rule.id)}">${e(summaryText)}</small>
                </span>
              </button>
              <div class="watch-rule-actions">
                <button type="button" class="ghost sm watch-expand-btn" data-act="toggleWatchExpand" data-value="${e(rule.id)}" aria-expanded="${isOpen}" title="${isOpen ? '收起规则详情' : '展开规则详情'}"><span>${isOpen ? '收起' : '展开'}</span><span class="watch-chevron${isOpen ? ' open' : ''}">${ICONS.chevron}</span></button>
                ${switchEl(rule.enabled, `data-watch-bool="enabled" data-rule="${e(rule.id)}"`, true, '启用规则 ' + rule.name)}
                <button type="button" class="ghost sm icon-danger" data-act="removeWatchRule" data-value="${e(rule.id)}" aria-label="删除规则 ${e(rule.name)}" title="删除规则">${ICONS.trash}</button>
              </div>
            </div>
            ${
              isOpen
                ? `<div class="watch-rule-body" data-watch-body="${e(rule.id)}">
                    <label class="field">规则名称
                      <input type="text" maxlength="40" data-watch-field="name" data-rule="${e(rule.id)}" value="${e(rule.name)}">
                    </label>

                    <div class="watch-picker" data-watch-chats-picker="${e(rule.id)}">
                      <div class="between">
                        <span class="picker-label">监听群聊</span>
                        ${button('groups', ICONS.refresh + '读取群聊', 'ghost sm')}
                      </div>
                      ${
                        ruleGroups.length
                          ? `<div class="check-grid">${ruleGroups
                              .map(
                                (g) =>
                                  `<label class="check-item"><input type="checkbox" data-watch-chat="${e(g.id)}" data-rule="${e(rule.id)}" ${rule.chatIds.includes(g.id) ? 'checked' : ''}><span>${e(g.name)}</span></label>`
                              )
                              .join('')}</div>`
                          : `<small class="setting-hint">尚未读取到已加入群，请点击右侧「读取群聊」后勾选。</small>`
                      }
                    </div>

                    <div class="watch-picker" data-watch-targets-picker="${e(rule.id)}">
                      ${
                        singleCheckedChat
                          ? `<div class="between watch-target-head" data-watch-single-room="${e(singleCheckedChat.id)}">
                               <span class="picker-label">选择监听对象（${e(singleCheckedChat.name)}）</span>
                               ${button('watchMembers', isRuleLoading ? '读取中…' : '读取成员与机器人', 'sm', rule.id, isRuleLoading ? 'disabled' : '')}
                             </div>`
                          : `<span class="picker-label">选择监听对象</span>
                             <div class="line nowrap">
                               <select class="grow" data-watch-room="${e(rule.id)}" aria-label="选择群聊以读取成员与机器人" ${isRuleLoading ? 'disabled' : ''}>
                                 ${
                                   dropdownGroups.length
                                     ? dropdownGroups
                                         .map((g) =>
                                           option(
                                             g.id,
                                             rule.chatIds.includes(g.id) && rule.chatIds.length <= 1
                                               ? g.name + '（已勾选）'
                                               : g.name,
                                             watchRoom
                                           )
                                         )
                                         .join('')
                                     : option('', '请先读取群聊…', '')
                                 }
                               </select>
                               ${button('watchMembers', isRuleLoading ? '读取中…' : '读取成员与机器人', 'sm', rule.id, isRuleLoading || !watchRoom ? 'disabled' : '')}
                             </div>`
                      }
                      <small class="setting-hint">勾选需要免 @ 监听的成员或外部机器人；未勾选时默认监听所选群内所有成员与外部机器人（始终自动排除本插件内已绑定机器人防回环）。</small>
                      ${
                        rule.senderIds.length
                          ? `<div class="chip-list">${rule.senderIds
                              .map((sid) => {
                                const hit = people.find((p) => namedAllIds(p).includes(sid))
                                const labelText = hit ? hit.name : unknownSenderLabel(sid)
                                const badge =
                                  hit?.kind === 'bot'
                                    ? '<span class="tag bot-tag">机器人</span>'
                                    : hit
                                      ? '<span class="tag muted">成员</span>'
                                      : '<span class="tag warn">未知</span>'
                                return `<span class="chip${hit ? '' : ' warn'}" title="${e(sid)}">${badge}<span>${e(labelText)}</span><button type="button" class="chip-x" data-act="removeWatchSender" data-rule="${e(rule.id)}" data-value="${e(sid)}" aria-label="移除 ${e(labelText)}">×</button></span>`
                              })
                              .join('')}</div>`
                          : ''
                      }
                      ${
                        isRuleLoading
                          ? `<div class="member-feedback loading" data-watch-feedback="${e(rule.id)}" role="status">正在读取群成员与外部机器人…</div>`
                          : ruleFeedback
                            ? `<div class="member-feedback ${ruleFeedback.tone}" data-watch-feedback="${e(rule.id)}" role="${ruleFeedback.tone === 'err' ? 'alert' : 'status'}">${e(ruleFeedback.text)}</div>`
                            : ''
                      }
                      ${state.botScanWarning ? `<small class="warn setting-hint">${e(state.botScanWarning)}</small>` : ''}
                      ${
                        sortedSenders.length
                          ? `<input type="search" class="picker-search" data-watch-sender-search="${e(rule.id)}" value="${e(senderQuery)}" placeholder="搜索成员或机器人名称…" aria-label="搜索成员或机器人">
                             <div class="check-grid">${
                               filteredSenders.length
                                 ? filteredSenders
                                     .map(
                                       (p) =>
                                         `<label class="check-item"><input type="checkbox" data-watch-sender="${e(p.id)}" data-rule="${e(rule.id)}" ${isSenderSelected(p) ? 'checked' : ''}><span class="check-item-name">${e(p.name)}</span><span class="tag ${p.kind === 'bot' ? 'bot-tag' : 'muted'}">${p.kind === 'bot' ? '机器人' : '成员'}</span></label>`
                                     )
                                     .join('')
                                 : '<small>未找到匹配的成员或机器人</small>'
                             }</div>`
                          : ''
                      }
                    </div>

                    <label class="field">包含关键词 / 正则（每行一条，留空不限）
                      <textarea rows="2" data-watch-lines="includePatterns" data-rule="${e(rule.id)}" placeholder="命中任意一条才触发，支持正则，每行一条">${e(rule.includePatterns.join('\n'))}</textarea>
                    </label>

                    <label class="field">场景附加提示词（可选，触发时注入给目标 Orca Bot）
                      <textarea rows="2" maxlength="2000" data-watch-field="instructionPrompt" data-rule="${e(rule.id)}" placeholder="描述此群监听场景的处理要求、排查口径或输出约束">${e(rule.instructionPrompt)}</textarea>
                    </label>

                    <details class="watch-advanced" id="watch-adv-${e(rule.id)}" data-watch-advanced="${e(rule.id)}">
                      <summary>
                        <span class="watch-advanced-title">防刷屏与高级过滤（高级）</span>
                        <span class="watch-advanced-meta">
                          <span class="watch-advanced-summary" data-watch-advanced-summary="${e(rule.id)}">${e(advancedSummary(rule))}</span>
                          <span class="watch-advanced-chevron">${ICONS.chevron}</span>
                        </span>
                      </summary>
                      <div class="watch-advanced-body">
                        <label class="field">排除关键词 / 正则（每行一条，命中丢弃）
                          <textarea rows="2" data-watch-lines="excludePatterns" data-rule="${e(rule.id)}" placeholder="例如恢复通知、已恢复">${e(rule.excludePatterns.join('\n'))}</textarea>
                        </label>

                        <div class="fields">
                          <label class="field">防抖合并窗口（秒，0–300，默认 30）
                            <input type="number" min="0" max="300" step="1" data-watch-num="debounceSec" data-rule="${e(rule.id)}" value="${rule.debounceSec}">
                          </label>
                          <label class="field">同指纹冷却时间（分钟，0–1440，默认 20）
                            <input type="number" min="0" max="1440" step="1" data-watch-num="cooldownMin" data-rule="${e(rule.id)}" value="${rule.cooldownMin}">
                          </label>
                          <label class="field">单群并发监听会话上限（1–20，默认 2）
                            <input type="number" min="1" max="20" step="1" data-watch-num="maxConcurrent" data-rule="${e(rule.id)}" value="${rule.maxConcurrent}">
                          </label>
                          <label class="field">单群每小时触发上限（1–200，默认 60）
                            <input type="number" min="1" max="200" step="1" data-watch-num="maxPerHour" data-rule="${e(rule.id)}" value="${rule.maxPerHour}">
                          </label>
                        </div>

                        <label class="field">冷却期升级破冷却词 / 正则（可选，每行一条）
                          <textarea rows="2" data-watch-lines="escalatePatterns" data-rule="${e(rule.id)}" placeholder="例如 CRITICAL、P0、严重（每行一条）">${e(rule.escalatePatterns.join('\n'))}</textarea>
                        </label>

                        <div class="watch-toggles">
                          <div class="setting-main">
                            <div class="setting-copy">
                              <strong>允许群内低扰表情协议</strong>
                              <small>当 Bot 回复纯表情标记时，仅对原消息贴表情并跳过发送长消息卡片</small>
                            </div>
                            <div class="setting-ctrl">
                              ${switchEl(rule.allowLowNoiseReaction, `data-watch-bool="allowLowNoiseReaction" data-rule="${e(rule.id)}"`, true, '允许群内低扰表情协议')}
                            </div>
                          </div>
                          <div class="setting-main">
                            <div class="setting-copy">
                              <strong>群内待确认卡片仅私发给主人</strong>
                              <small>该规则触发的群会话产生待确认卡片时，仅私发给已配对主人，不发到公开群</small>
                            </div>
                            <div class="setting-ctrl">
                              ${switchEl(rule.needsYouToOwnerDm, `data-watch-bool="needsYouToOwnerDm" data-rule="${e(rule.id)}"`, true, '群内待确认卡片仅私发给主人')}
                            </div>
                          </div>
                        </div>
                      </div>
                    </details>
                  </div>`
                : ''
            }
          </div>`
        })
        .join('')
    : `<div class="empty-row">暂未配置群消息监听规则（默认关闭）。点击右上角「添加规则」即可为指定群配置免@监听与防风暴策略。</div>`

  return `<section class="group" id="auto-watch-section">
    <div class="group-head">
      <span class="group-title">群消息监听（免@监听）</span>
      ${button('addWatchRule', ICONS.plus + '添加规则', 'ghost sm')}
    </div>
    <div class="card">
      <div class="setting-row">${watchIntro}</div>
      ${ruleRows}
    </div>
  </section>`
}

function setupView() {
  if (!state.scope) {
    return `<section class="welcome">
      <div class="welcome-mark">${ICONS.layers}</div>
      <h1>Feishu Hub</h1>
      <p class="sub">添加飞书机器人，自动建立长连接，在原话题内与本机 Orca Bot 对话。</p>
      ${button('addApp', ICONS.plus + '<span>添加飞书机器人</span>', 'primary')}
    </section>`
  }
  const isReauth = !!state.app
  const a = state.auth
  const required = scopeGroups.filter((g) => g.required)
  const optional = scopeGroups.filter((g) => !g.required)
  const copyScopeLabel =
    copiedTag === 'scope' ? ICONS.check + '已复制权限 JSON' : ICONS.copy + '复制权限 JSON'
  const copyLinkLabel = copiedTag === 'auth' ? ICONS.check + '已复制链接' : ICONS.copy + '复制链接'

  return `<div class="stack">
    <div class="between">
      ${button('exit', ICONS.back + (apps().length ? '<span>返回机器人</span>' : '<span>返回</span>'), 'ghost sm')}
      <h1>${isReauth ? '重新授权 · ' + e(appName()) : '添加飞书机器人'}</h1>
      <span style="width: 60px;"></span>
    </div>

    <div class="segment" role="tablist" aria-label="添加方式">
      <button type="button" data-act="setupTab" data-value="auth" aria-pressed="${setupTab === 'auth'}">${isReauth ? '一键重新授权' : '一键授权创建'}</button>
      <button type="button" data-act="setupTab" data-value="manual" aria-pressed="${setupTab === 'manual'}">绑定已有应用</button>
    </div>

    ${
      setupTab === 'auth'
        ? `<section class="group">
            <div class="group-head">
              <span class="group-title">应用权限范围</span>
              <small>${normalizeScopeGroups([...selectedPermGroups]).length} / ${scopeGroups.length} 组已选</small>
            </div>
            <div class="card">
              <div class="perm-group-title">必选权限（核心收发必需，不可取消）</div>
              ${required
                .map(
                  (g) => `<label class="perm-row locked">
                    <input type="checkbox" checked disabled data-perm="${e(g.id)}">
                    <span class="perm-copy">
                      <strong>${e(g.title)} <span class="tag muted">必选</span></strong>
                      <small>${e(g.description)}</small>
                    </span>
                  </label>`
                )
                .join('')}
              <div class="perm-group-title">可选权限（默认勾选，可按需取消）</div>
              ${optional
                .map(
                  (g) => `<label class="perm-row">
                    <input type="checkbox" data-perm="${e(g.id)}" ${selectedPermGroups.has(g.id) ? 'checked' : ''}>
                    <span class="perm-copy">
                      <strong>${e(g.title)}</strong>
                      <small>${e(g.description)}</small>
                    </span>
                  </label>`
                )
                .join('')}
              <details class="subtle-fold" id="scope-details">
                <summary>查看对应 Scope 名称</summary>
                <div class="stack" style="gap: 8px;">
                  ${scopeGroups
                    .filter((g) => g.required || selectedPermGroups.has(g.id))
                    .map(
                      (g) => `<div>
                        <small><strong>${e(g.title)}</strong></small>
                        <div class="scope-code-list">${g.scopes.map((sc) => `<code>${e(sc)}</code>`).join('')}</div>
                      </div>`
                    )
                    .join('')}
                </div>
              </details>
            </div>
            <small>最终生效权限以飞书授权确认页展示为准。仅申请机器人所需应用权限，不申请个人身份权限。</small>
          </section>

          <section class="group">
            <div class="group-head"><span class="group-title">飞书授权</span></div>
            <div class="card">
              <div class="setting-row">
                ${
                  a
                    ? `<div class="line">
                        ${button('external', ICONS.link + '在浏览器打开飞书授权', 'accent')}
                        ${button('copy', copyLinkLabel)}
                        ${button('qr', '手机扫码')}
                      </div>
                      <div id="qr"></div>
                      <div class="between">
                        <small id="ttl"></small>
                        <div class="line">
                          ${button('copyScope', copyScopeLabel, 'ghost sm')}
                          ${button('cancel', '取消申请', 'ghost sm')}
                        </div>
                      </div>`
                    : `<div class="line">
                        ${button('authorize', '生成授权链接 / 二维码', 'primary')}
                        ${button('copyScope', copyScopeLabel)}
                      </div>
                      <small>授权完成后将自动建立飞书长连接并同步机器人头像与名称。</small>`
                }
              </div>
            </div>
          </section>`
        : `<section class="group">
            <div class="group-head"><span class="group-title">输入已有飞书应用凭据</span></div>
            <div class="card">
              <div class="setting-row">
                <label class="field">App ID
                  <input type="text" id="appId" autocomplete="off" placeholder="输入飞书开发者后台中的 App ID">
                </label>
                <label class="field">App Secret
                  <input type="password" id="secret" autocomplete="off" placeholder="输入 App Secret（通过系统钥匙串加密保存）">
                </label>
                <div class="line">
                  ${button('manual', '保存并自动连接', 'primary')}
                  ${button('copyScope', copyScopeLabel)}
                  ${button('developer', '打开开发者后台', 'ghost sm')}
                </div>
                <small>保存后将自动建立飞书长连接；若尚未验证主人，将直接展示私聊配对码。</small>
              </div>
            </div>
          </section>`
    }
  </div>`
}

function render(reset = false) {
  const y = window.scrollY
  const focused = document.activeElement as HTMLInputElement | null
  const fields = () => [
    ...app.querySelectorAll<HTMLInputElement>('input,select,textarea,button,summary')
  ]
  const index = focused ? fields().indexOf(focused) : -1
  const from = focused?.selectionStart
  const to = focused?.selectionEnd
  const openDetails = reset
    ? []
    : [...app.querySelectorAll('details[open]')].map((el) => el.id).filter(Boolean)
  const inputs = reset
    ? []
    : fields()
        .filter((el) => el.id && ['appId', 'secret'].includes(el.id))
        .map((el) => [el.id, el.value] as const)

  const showMain = !wizard && !!state.app
  const editing = showMain && current()

  app.innerHTML =
    (state.app || apps().length ? topBar() : '') +
    `<main>
      ${state.problem ? `<div class="banner warn">${e(state.problem)}</div>` : ''}
      ${
        wizard || !state.app
          ? setupView()
          : editing
            ? editorView(editing)
            : pairingBanner() + connectionCard() + botsCard() + routingCard() + troubleshootSection()
      }
      ${
        showMain
          ? `<div class="bar" id="bar" ${dirty ? '' : 'hidden'}>
              <small id="dirty">${saving ? '正在保存修改…' : revision !== state.revision ? '设置已变更，请还原后重试' : '有未保存的修改（点击右侧保存后生效）'}</small>
              <div class="line">${button('reset', '还原', 'ghost sm', '', saving ? 'disabled' : '') + button('save', saving ? '保存中…' : '保存修改', 'accent sm', '', saving ? 'disabled' : '')}</div>
            </div>`
          : ''
      }
    </main>`

  for (const id of openDetails) {
    const el = document.getElementById(id)
    if (el instanceof HTMLDetailsElement) el.open = true
  }
  for (const [id, value] of inputs) {
    const el = document.getElementById(id)
    if (el instanceof HTMLInputElement) el.value = value
  }
  app.querySelectorAll<HTMLImageElement>('img[data-fallback]').forEach((img) => {
    img.onerror = () => {
      const parent = img.parentElement
      if (parent) parent.textContent = img.dataset.fallback || '机'
    }
  })
  if (qr && state.auth && $('#qr')) {
    const wrap = document.createElement('div')
    wrap.className = 'qr-box'
    wrap.append(qr)
    $('#qr').replaceChildren(wrap)
  }
  const after = fields()[index]
  if (
    !reset &&
    index >= 0 &&
    after?.id === focused?.id &&
    after?.tagName === focused?.tagName &&
    JSON.stringify(after?.dataset) === JSON.stringify(focused?.dataset)
  ) {
    after.focus({ preventScroll: true })
    if (from != null && to != null && ['INPUT', 'TEXTAREA'].includes(after.tagName)) {
      try {
        after.setSelectionRange(from, to)
      } catch {}
    }
  }
  window.scrollTo(0, reset ? 0 : y)
  countdown()
}

function countdown() {
  if (!state?.auth || !$('#ttl')) return
  const sec = Math.ceil((state.auth.expires - Date.now()) / 1000)
  if (sec <= 0) {
    state.auth = null
    render()
    return
  }
  $('#ttl').textContent = '本次授权链接剩余 ' + sec + ' 秒'
}

async function loadBotChats(force = false) {
  const f = current()
  if (!f) return
  if (!force && chatsBot === f.bot && chats.length > 0) return
  const targetBot = f.bot
  chatsLoading = true
  render()
  try {
    const rows = await bridge('chats', { bot: targetBot })
    if (current()?.bot !== targetBot) return
    chats = rows
    chatsBot = targetBot
  } finally {
    chatsLoading = false
  }
}

async function change(el: HTMLInputElement) {
  if (el.dataset.toggleApp) {
    const targetScope = el.dataset.toggleApp
    const targetApp = apps().find((a) => a.key === targetScope)
    if (!targetApp) return
    const wantOpen = el.checked
    const next = await bridge(wantOpen ? 'open' : 'close', { scope: targetScope })
    if (targetScope === state.scope) update(next)
    else update(await bridge('snapshot'))
    render()
    return
  }
  if (el.dataset.botEnabled) {
    const key = el.dataset.botEnabled
    const f = draft.features.find((x) => x.key === key)
    if (!f) return
    f.enabled = el.checked
    mark()
    render()
    return
  }
  if (el.dataset.perm) {
    const id = el.dataset.perm
    if (requiredScopeGroupIds.includes(id)) {
      el.checked = true
      return
    }
    if (el.checked) selectedPermGroups.add(id)
    else selectedPermGroups.delete(id)
    if (state.auth) {
      await bridge('cancel')
      state.auth = null
      qr = undefined
    }
    render()
    return
  }

  if (el.dataset.watchSenderSearch) {
    watchSenderSearch[el.dataset.watchSenderSearch] = el.value
    render()
    return
  }
  if (el.dataset.watchRoom) {
    watchRoomByRule[el.dataset.watchRoom] = el.value
    delete watchMemberFeedback[el.dataset.watchRoom]
    render()
    return
  }

  const {
    r,
    f,
    list,
    id,
    rule: ruleId,
    watchField,
    watchLines,
    watchNum,
    watchBool,
    watchChat,
    watchSender,
    groupReplyOverride,
    groupSessionOverride
  } = el.dataset
  const v: any = el.type === 'checkbox' ? el.checked : el.type === 'range' ? Number(el.value) : el.value
  const feat = current()

  if (groupReplyOverride && feat) {
    const wasDirty = dirty
    const prevFeat = structuredClone(feat)
    const prevPending = [...pendingOverrideGroups]
    feat.groupReplyModeOverrides ||= {}
    if (v === 'thread' || v === 'quote') {
      feat.groupReplyModeOverrides[groupReplyOverride] = v
    } else {
      delete feat.groupReplyModeOverrides[groupReplyOverride]
      if (!Object.hasOwn(feat.groupPolicyOverrides || {}, groupReplyOverride)) {
        if (!pendingOverrideGroups.includes(groupReplyOverride)) {
          pendingOverrideGroups.push(groupReplyOverride)
        }
      }
    }
    await autoSaveSessionChange(
      wasDirty,
      feat,
      () => {
        restoreFeature(feat.key, prevFeat)
        pendingOverrideGroups = prevPending
      },
      '已自动保存',
      '已自动保存：按群回复方式已更新'
    )
    return
  }

  if (groupSessionOverride && feat) {
    const wasDirty = dirty
    const prevFeat = structuredClone(feat)
    const prevPending = [...pendingOverrideGroups]
    feat.groupPolicyOverrides ||= {}
    if (typeof v === 'string' && v.startsWith('bind:')) {
      const chatId = v.slice('bind:'.length)
      if (chatId) {
        feat.groupPolicyOverrides[groupSessionOverride] = {
          kind: 'bind',
          chat: chatId,
          consent: true
        }
      } else {
        delete feat.groupPolicyOverrides[groupSessionOverride]
      }
    } else if (v === '__new__') {
      feat.groupPolicyOverrides[groupSessionOverride] = { kind: 'new' }
    } else {
      delete feat.groupPolicyOverrides[groupSessionOverride]
      if (!Object.hasOwn(feat.groupReplyModeOverrides || {}, groupSessionOverride)) {
        if (!pendingOverrideGroups.includes(groupSessionOverride)) {
          pendingOverrideGroups.push(groupSessionOverride)
        }
      }
    }
    await autoSaveSessionChange(
      wasDirty,
      feat,
      () => {
        restoreFeature(feat.key, prevFeat)
        pendingOverrideGroups = prevPending
      },
      '已自动保存',
      '已自动保存：按群目标会话已更新'
    )
    return
  }

  if (ruleId && feat) {
    feat.autoWatch ||= []
    const targetRule = feat.autoWatch.find((x) => x.id === ruleId)
    if (!targetRule) return
    if (watchField) {
      ;(targetRule as any)[watchField] = v
      mark()
      if (watchField === 'name') {
        const titleEl = app.querySelector(
          `[data-watch-rule="${ruleId.replace(/["\\]/g, '\\$&')}"] .watch-rule-copy strong`
        )
        if (titleEl) titleEl.textContent = String(v)
      }
      if (el.tagName === 'TEXTAREA' || el.type === 'text') return
      render()
      return
    }
    if (watchLines) {
      ;(targetRule as any)[watchLines] = splitLines(String(v))
      mark()
      const advSum = app.querySelector(
        `[data-watch-advanced-summary="${ruleId.replace(/["\\]/g, '\\$&')}"]`
      )
      if (advSum) advSum.textContent = advancedSummary(targetRule)
      return
    }
    if (watchNum) {
      const parsed = Math.trunc(Number(v))
      if (Number.isFinite(parsed)) {
        const bounds: Record<string, [number, number]> = {
          debounceSec: [0, 300],
          cooldownMin: [0, 1440],
          maxConcurrent: [1, 20],
          maxPerHour: [1, 200]
        }
        const [minV, maxV] = bounds[watchNum] || [0, 9999]
        ;(targetRule as any)[watchNum] = Math.min(maxV, Math.max(minV, parsed))
        mark()
        const escRule = ruleId.replace(/["\\]/g, '\\$&')
        const advSum = app.querySelector(`[data-watch-advanced-summary="${escRule}"]`)
        if (advSum) advSum.textContent = advancedSummary(targetRule)
        const headSum = app.querySelector(`[data-watch-head-summary="${escRule}"]`)
        if (headSum) {
          headSum.textContent = watchHeadSummary(targetRule, state.people || [])
        }
      }
      return
    }
    if (watchBool) {
      ;(targetRule as any)[watchBool] = Boolean(v)
      mark()
      render()
      return
    }
    if (watchChat) {
      const arr = targetRule.chatIds
      if (v && !arr.includes(watchChat)) arr.push(watchChat)
      if (!v && arr.includes(watchChat)) arr.splice(arr.indexOf(watchChat), 1)
      if (arr.length === 1) {
        watchRoomByRule[ruleId] = arr[0]
      } else if (arr.length > 1 && !arr.includes(watchRoomByRule[ruleId])) {
        watchRoomByRule[ruleId] = arr[0]
      }
      delete watchMemberFeedback[ruleId]
      mark()
      render()
      return
    }
    if (watchSender) {
      const arr = targetRule.senderIds
      const people: Named[] = state.people || []
      const hit = people.find((p) => p.id === watchSender || namedAllIds(p).includes(watchSender))
      const aliasSet = new Set(hit ? namedAllIds(hit) : [watchSender])
      for (let i = arr.length - 1; i >= 0; i--) {
        if (aliasSet.has(arr[i])) arr.splice(i, 1)
      }
      if (v) arr.push(hit ? hit.id : watchSender)
      targetRule.senderMode = arr.length > 0 ? 'specific_senders' : 'any_sender'
      mark()
      render()
      return
    }
  }

  if (r) {
    ;(draft as any)[r] = v
    mark()
    if (r === 'history') {
      const hv = $('#historyVal')
      if (hv) hv.textContent = v + ' 条'
      return
    }
  }
  if (f && feat) {
    ;(feat as any)[f] = v
    mark()
  }
  if (list && id) {
    const arr: string[] =
      list === 'featureGroups' ? feat!.groups : list === 'members' ? feat!.members : (draft as any)[list]
    if (v && !arr.includes(id)) arr.push(id)
    if (!v && arr.includes(id)) arr.splice(arr.indexOf(id), 1)
    mark()
  }

  switch (el.id) {
    case 'room':
      room = v
      memberFeedback = null
      render()
      return
    case 'botGroupScopeMode':
      botGroupScopeMode = v === 'selected' ? 'selected' : 'all'
      if (botGroupScopeMode === 'all' && feat?.groups.length) {
        feat.groups = []
        mark()
      }
      render()
      return
    case 'dmSessionMode':
      if (feat && DM_REPLY_MODES.some((m) => m.id === v)) {
        const wasDirty = dirty
        const prevFeat = structuredClone(feat)
        feat.dmSessionMode = v as DmSessionMode
        const label = DM_REPLY_MODES.find((m) => m.id === v)?.label || ''
        await autoSaveSessionChange(
          wasDirty,
          feat,
          () => restoreFeature(feat.key, prevFeat),
          '已自动保存',
          label ? '已自动保存：私聊回复方式已切换为' + label : '已自动保存私聊回复方式'
        )
      }
      return
    case 'dmPolicyChat':
      if (feat) {
        const wasDirty = dirty
        const prevFeat = structuredClone(feat)
        const chatId = typeof v === 'string' ? v.trim() : ''
        feat.dmPolicy = chatId
          ? { kind: 'bind', chat: chatId, consent: true }
          : { kind: 'new' }
        await autoSaveSessionChange(
          wasDirty,
          feat,
          () => restoreFeature(feat.key, prevFeat),
          '已自动保存',
          chatId ? '已自动保存：私聊目标会话已更新' : '已自动保存：私聊已切回自动管理'
        )
      }
      return
    case 'groupReplyMode':
      if (feat && GROUP_REPLY_MODES.some((m) => m.id === v)) {
        const wasDirty = dirty
        const prevFeat = structuredClone(feat)
        feat.groupReplyMode = v as GroupReplyMode
        const label = GROUP_REPLY_MODES.find((m) => m.id === v)?.label || ''
        await autoSaveSessionChange(
          wasDirty,
          feat,
          () => restoreFeature(feat.key, prevFeat),
          '已自动保存',
          label ? '已自动保存：群聊默认回复方式已切换为' + label : '已自动保存群聊默认回复方式'
        )
      }
      return
    case 'groupPolicyChat':
      if (feat) {
        const wasDirty = dirty
        const prevFeat = structuredClone(feat)
        const chatId = typeof v === 'string' ? v.trim() : ''
        applyGroupDefaultPolicy(
          feat,
          chatId ? { kind: 'bind', chat: chatId, consent: true } : { kind: 'new' }
        )
        if (!chatId && feat.groupPolicyOverrides) {
          for (const [gid, gp] of Object.entries(feat.groupPolicyOverrides)) {
            if (gp.kind === 'new') delete feat.groupPolicyOverrides[gid]
          }
        }
        await autoSaveSessionChange(
          wasDirty,
          feat,
          () => restoreFeature(feat.key, prevFeat),
          '已自动保存',
          chatId ? '已自动保存：群聊默认目标会话已更新' : '已自动保存：群聊默认已切回自动管理'
        )
      }
      return
    case 'memberAccessMode':
      if (feat && MEMBER_ACCESS_MODES.some((m) => m.id === v)) {
        feat.memberAccessMode = v as MemberAccessMode
        mark()
        render()
      }
      return
    case 'groupConfirmMode':
      if (feat && GROUP_CONFIRM_MODES.some((m) => m.id === v)) {
        const mode = v as GroupConfirmMode
        feat.groupConfirmMode = mode
        feat.delegate = mode === 'group_authorized'
        feat.needsYouToOwnerDm = mode === 'owner_dm'
        mark()
        render()
      }
      return
    case 'fallback':
      draft.fallback = v ? selected : ''
      mark()
      break
    default:
      if (!r && !f && !list) return
  }
  if (el.tagName === 'TEXTAREA' || el.type === 'text' || el.type === 'search') return
  render()
}

const typing = (el: HTMLInputElement) =>
  el.type === 'text' ||
  el.type === 'search' ||
  el.type === 'number' ||
  el.type === 'range' ||
  el.tagName === 'TEXTAREA'
for (const event of ['change', 'input'])
  app.addEventListener(event, (ev) => {
    const el = ev.target as HTMLInputElement
    if (el.type === 'range' && event === 'change') {
      void change(el).then(() => render()).catch((err) => notice(err instanceof Error ? err.message : '操作失败'))
      return
    }
    if ((event === 'input') !== typing(el)) return
    void change(el).catch((err) => {
      notice(err instanceof Error ? err.message : '操作失败')
      render()
    })
  })

async function copy(text: string, tag?: string) {
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    const node = document.createElement('textarea')
    node.value = text
    document.body.append(node)
    node.select()
    const ok = document.execCommand('copy')
    node.remove()
    if (!ok) throw Error('当前面板禁止复制，请手动选择复制')
  }
  notice('已复制')
  if (tag) flashCopied(tag)
}

async function enrolled(s: any) {
  const target = await bridge('selectApp', { scope: s.scope })
  changeView(target)
  wizard = false
  if (loading) await roster()
  notice(target.paired ? '机器人已接入并自动上线' : '已建立连接，请在飞书私聊发送配对码')
  render(true)
}

async function roster() {
  try {
    bots = await bridge('bots')
    rosterError = false
  } catch {
    rosterError = true
    bots = []
    notice('未能读取本机 Bot，请刷新列表重试')
  } finally {
    loading = false
  }
}

async function save() {
  for (const f of draft.features) {
    if (f.policy.kind === 'bind' && !f.policy.chat) {
      notice('请为「' + f.name + '」选择群聊默认目标会话')
      return
    }
    if (f.dmPolicy?.kind === 'bind' && !f.dmPolicy.chat) {
      notice('请为「' + f.name + '」选择私聊目标会话')
      return
    }
    for (const gp of Object.values(f.groupPolicyOverrides || {})) {
      if (gp.kind === 'bind' && !gp.chat) {
        notice('请为「' + f.name + '」的按群固定会话选择目标会话')
        return
      }
    }
    for (const rule of f.autoWatch || []) {
      rule.senderMode = rule.senderIds.length > 0 ? 'specific_senders' : 'any_sender'
      if (!rule.name.trim()) {
        notice('请填写群消息监听规则的名称')
        return
      }
      if (rule.enabled && !rule.chatIds.length) {
        notice('请为已启用的群消息监听规则「' + rule.name + '」勾选至少一个监听群')
        return
      }
    }
  }
  const active = current()
  if (active && botGroupScopeMode === 'selected' && !active.groups.length) {
    notice('请为「' + active.name + '」至少选择一个允许的群，或切换为「全部已加入群」')
    return
  }
  const botExpand = draft.features.some(
    (f) => !f.groups.length && state.rules.features.find((b: Feature) => b.key === f.key)?.groups.length
  )
  if (
    botExpand &&
    !(await confirmAction('放开为全部已加入群后，所有已加入的群均可触发该 Bot，确认保存？'))
  )
    return
  saving = true
  render()
  try {
    update(await bridge('save', { revision, rules: draft, expand: botExpand }), true)
    const savedCustomized = new Set(customizedGroupIdsOf(current()))
    pendingOverrideGroups = pendingOverrideGroups.filter((gid) => !savedCustomized.has(gid))
    clearTimeout(sessionSaveTimer)
    sessionSaveStatus = null
    notice('已保存「' + appName() + '」的修改')
  } finally {
    saving = false
  }
}

async function act(a: string, v: string, ruleRef = '') {
  switch (a) {
    case 'switch':
      return switchTo(v)
    case 'addApp':
      return switchTo()
    case 'reauth':
      if (!(await leave())) return
      wizard = true
      setupTab = 'auth'
      render(true)
      return
    case 'setupTab':
      setupTab = v === 'manual' ? 'manual' : 'auth'
      render()
      return
    case 'exit':
      if (!state.app && apps().length) return switchTo(back || apps()[0].key)
      if (state.auth) {
        if (!(await confirmAction('返回将取消本次授权。继续吗？'))) return
        await bridge('cancel')
        state.auth = null
      }
      if (!state.app) {
        await bridge('abandon')
        changeView(await bridge('snapshot', { scope: '' }))
      } else wizard = false
      render(true)
      return
    case 'back':
      selected = ''
      expandedWatchRule = ''
      watchSenderSearch = {}
      watchRoomByRule = {}
      memberLoading = false
      memberFeedback = null
      watchMemberLoadingRule = ''
      watchMemberFeedback = {}
      resetSessionUiState(undefined)
      chats = []
      chatsBot = ''
      render(true)
      return
    case 'edit':
      selected = v
      expandedWatchRule = ''
      watchSenderSearch = {}
      watchRoomByRule = {}
      memberLoading = false
      memberFeedback = null
      watchMemberLoadingRule = ''
      watchMemberFeedback = {}
      botGroupScopeMode = current()?.groups.length ? 'selected' : 'all'
      resetSessionUiState(current())
      chats = []
      chatsBot = ''
      chatsLoading = false
      render(true)
      await loadBotChats(true).catch(() => {})
      render()
      return
    case 'toggleGroupOverridesList':
      groupOverridesListOpen = !groupOverridesListOpen
      if (!groupOverridesListOpen) groupPickerOpen = false
      render()
      return
    case 'toggleGroupOverrideRow':
      if (expandedGroupOverrideRows.has(v)) expandedGroupOverrideRows.delete(v)
      else expandedGroupOverrideRows.add(v)
      render()
      return
    case 'toggleGroupPicker': {
      const f = current()
      if (!groupPickerOpen) {
        groupOverridesListOpen = true
        groupPickerOpen = true
        const needGroups = !state.groups?.length
        const needChats = Boolean(f && chatsBot !== f.bot && !chatsLoading)
        if (needGroups) {
          groupsLoading = true
          render()
          try {
            update(await bridge('groups', {}))
          } catch (err) {
            notice(err instanceof Error ? err.message : '未能读取已加入群聊')
          } finally {
            groupsLoading = false
          }
        }
        if (needChats) {
          await loadBotChats(true).catch(() => {})
        }
      } else {
        groupPickerOpen = false
      }
      render()
      return
    }
    case 'closeGroupPicker':
      groupPickerOpen = false
      render()
      return
    case 'refreshPickerGroups':
      groupsLoading = true
      render()
      try {
        update(await bridge('groups', {}))
        notice(
          state.groups.length
            ? '已读取 ' + state.groups.length + ' 个已加入群聊'
            : '当前尚未读取到已加入群聊'
        )
      } finally {
        groupsLoading = false
      }
      render()
      return
    case 'addGroupOverride': {
      const f = current()
      if (!f || !v) return
      if (!customizedGroupIdsOf(f).includes(v) && !pendingOverrideGroups.includes(v)) {
        pendingOverrideGroups.push(v)
      }
      expandedGroupOverrideRows.add(v)
      groupOverridesListOpen = true
      groupPickerOpen = false
      flashSessionStatus('ok', '已添加群，请选择覆盖项', 2000)
      render()
      return
    }
    case 'removeGroupOverride': {
      const f = current()
      if (!f || !v) return
      const hadOverride =
        Object.hasOwn(f.groupReplyModeOverrides || {}, v) ||
        Object.hasOwn(f.groupPolicyOverrides || {}, v)
      if (!hadOverride) {
        pendingOverrideGroups = pendingOverrideGroups.filter((id) => id !== v)
        expandedGroupOverrideRows.delete(v)
        flashSessionStatus('ok', '已恢复跟随默认', 1800)
        notice('已恢复跟随默认')
        render()
        return
      }
      const wasDirty = dirty
      const prevFeat = structuredClone(f)
      const prevPending = [...pendingOverrideGroups]
      const prevExpanded = new Set(expandedGroupOverrideRows)
      if (f.groupReplyModeOverrides) delete f.groupReplyModeOverrides[v]
      if (f.groupPolicyOverrides) delete f.groupPolicyOverrides[v]
      pendingOverrideGroups = pendingOverrideGroups.filter((id) => id !== v)
      expandedGroupOverrideRows.delete(v)
      await autoSaveSessionChange(
        wasDirty,
        f,
        () => {
          restoreFeature(f.key, prevFeat)
          pendingOverrideGroups = prevPending
          expandedGroupOverrideRows = prevExpanded
        },
        '已恢复跟随默认',
        '已自动保存：该群已恢复跟随默认',
        true
      )
      return
    }
    case 'addWatchRule': {
      const f = current()
      if (!f) return
      f.autoWatch ||= []
      const rid =
        'aw_' +
        Array.from(crypto.getRandomValues(new Uint8Array(6)), (x) => x.toString(16).padStart(2, '0')).join(
          ''
        )
      f.autoWatch.push({
        id: rid,
        name: '群消息监听规则 ' + (f.autoWatch.length + 1),
        enabled: false,
        chatIds: [],
        senderMode: 'any_sender',
        senderIds: [],
        includePatterns: [],
        excludePatterns: [],
        debounceSec: 30,
        cooldownMin: 20,
        escalatePatterns: [],
        maxConcurrent: 2,
        maxPerHour: 60,
        instructionPrompt: '',
        allowLowNoiseReaction: true,
        needsYouToOwnerDm: true
      })
      expandedWatchRule = rid
      mark()
      render()
      return
    }
    case 'toggleWatchExpand':
      expandedWatchRule = expandedWatchRule === v ? '' : v
      render()
      return
    case 'removeWatchRule': {
      const f = current()
      if (!f || !f.autoWatch) return
      const target = f.autoWatch.find((r) => r.id === v)
      if (!target) return
      if (!(await confirmAction('删除群消息监听规则「' + target.name + '」？'))) return
      f.autoWatch = f.autoWatch.filter((r) => r.id !== v)
      if (expandedWatchRule === v) expandedWatchRule = ''
      delete watchSenderSearch[v]
      delete watchRoomByRule[v]
      delete watchMemberFeedback[v]
      if (watchMemberLoadingRule === v) watchMemberLoadingRule = ''
      mark()
      render()
      return
    }
    case 'removeWatchSender': {
      const f = current()
      const target = f?.autoWatch?.find((r) => r.id === ruleRef)
      if (!target) return
      const people: Named[] = state.people || []
      const hit = people.find((p) => namedAllIds(p).includes(v))
      const drop = new Set(hit ? namedAllIds(hit) : [v])
      target.senderIds = target.senderIds.filter((sid) => !drop.has(sid))
      target.senderMode = target.senderIds.length > 0 ? 'specific_senders' : 'any_sender'
      mark()
      render()
      return
    }
    case 'watchMembers': {
      const f = current()
      const target = f?.autoWatch?.find((r) => r.id === v)
      const selectEl = app.querySelector<HTMLSelectElement>(
        'select[data-watch-room="' + v.replace(/["\\]/g, '\\$&') + '"]'
      )
      const targetRoom = (selectEl?.value || (target ? resolveWatchRoom(target) : '')).trim()
      if (!targetRoom) {
        watchMemberFeedback[v] = { tone: 'err', text: '请先点击「读取群聊」并选择一个群聊' }
        render()
        return
      }
      watchRoomByRule[v] = targetRoom
      watchMemberLoadingRule = v
      delete watchMemberFeedback[v]
      render()
      try {
        const next = await bridge('members', { room: targetRoom, includeBots: true })
        update(next)
        const fetched = next.lastMemberFetch
        const rName =
          fetched?.roomName ||
          (state.groups || []).find((g: Named) => g.id === targetRoom)?.name ||
          '该群'
        const memberCount = fetched?.selectableMembers ?? 0
        const botCount = fetched?.selectableBots ?? 0
        if (memberCount === 0 && botCount === 0) {
          watchMemberFeedback[v] = {
            tone: 'info',
            text: fetched?.ownerIncluded
              ? '已读取「' + rName + '」成员与外部机器人：当前仅包含已配对主人本人，暂无其他可勾选成员或外部机器人。'
              : '已读取「' + rName + '」成员与外部机器人：当前暂无可勾选成员或外部机器人。'
          }
        } else {
          watchMemberFeedback[v] = {
            tone: 'ok',
            text:
              '已从「' +
              rName +
              '」读取到 ' +
              memberCount +
              ' 位成员、' +
              botCount +
              ' 个外部机器人（已自动排除本插件内已绑定的机器人）。'
          }
        }
      } catch (err) {
        watchMemberFeedback[v] = {
          tone: 'err',
          text: err instanceof Error ? err.message : '读取群成员与外部机器人失败，请稍后重试'
        }
      } finally {
        watchMemberLoadingRule = ''
        render()
      }
      return
    }
    case 'add': {
      const b = bots.find((x) => x.id === v)
      if (!b || b.paused || draft.features.some((f) => f.bot === v)) return
      const name =
        b.name
          .replace(/[^\p{L}\p{N}_· -]/gu, '')
          .trim()
          .slice(0, 24) || '新 Bot'
      const prefix = name.replace(/\s+/g, '').slice(0, 20)
      let alias = prefix
      for (let i = 2; draft.features.some((f) => f.alias.toLowerCase() === alias.toLowerCase()); i++)
        alias = prefix + i
      selected = Array.from(crypto.getRandomValues(new Uint8Array(16)), (x) =>
        x.toString(16).padStart(2, '0')
      ).join('')
      draft.features.push({
        bot: v,
        key: selected,
        name,
        alias,
        enabled: true,
        public: true,
        dm: true,
        dmSessionMode: 'reuse',
        dmPolicy: { kind: 'new' },
        groupAt: true,
        groupReplyMode: 'thread',
        groupReplyModeOverrides: {},
        groupPolicyOverrides: {},
        memberAccessMode: 'owner_and_group_members',
        groupConfirmMode: 'group_owner_and_requester',
        delegate: false,
        needsYouToOwnerDm: false,
        autoWatch: [],
        mode: '简洁文本',
        policy: { kind: 'new' },
        members: [],
        groups: []
      })
      botGroupScopeMode = 'all'
      resetSessionUiState(current())
      chats = []
      chatsBot = ''
      mark()
      render(true)
      await loadBotChats(true).catch(() => {})
      render()
      return
    }
    case 'unbind': {
      const target = draft.features.find((f) => f.key === v)
      if (!target) return
      const persisted = state.rules.features.some((f: Feature) => f.key === v)
      if (!persisted) {
        draft.features = draft.features.filter((f) => f.key !== v)
        if (draft.fallback === v) draft.fallback = ''
        draft.overrides = draft.overrides
          .map((o) => ({
            ...o,
            defaultKey: o.defaultKey === v ? '' : o.defaultKey,
            policies: o.policies.filter((p) => p.key !== v)
          }))
          .filter((o) => o.defaultKey || o.policies.length)
        if (selected === v) {
          selected = ''
          chats = []
          chatsBot = ''
        }
        const stillDirty = JSON.stringify(draft) !== JSON.stringify(state.rules)
        dirty = stillDirty
        const bar = $('#bar')
        if (bar) bar.hidden = !stillDirty
        render(true)
        notice('已取消添加「' + target.name + '」')
        return
      }
      const isDefault = state.rules.fallback === v || draft.fallback === v
      const warnDirty = dirty ? '当前未保存的修改将一并放弃，' : ''
      const warnDefault = isDefault ? '该 Bot 当前为默认 Bot，移除后将清空默认设置；' : ''
      if (
        !(await confirmAction(
          '移除「' +
            target.name +
            '」的绑定？' +
            warnDirty +
            warnDefault +
            '将清除该 Bot 的飞书配置及对应话题映射（不影响 Orca 已有历史聊天），之后可随时重新绑定。'
        ))
      )
        return
      const next = await bridge('removeFeature', { key: v, confirm: true })
      if (selected === v) {
        selected = ''
        chats = []
        chatsBot = ''
      }
      update(next, true)
      render(true)
      notice('已移除「' + target.name + '」的绑定')
      return
    }
    case 'setMode': {
      const f = current()
      if (!f || !REPLY_MODES.some((m) => m.id === v)) return
      f.mode = v as Feature['mode']
      mark()
      render()
      return
    }
    case 'refreshChats':
      await loadBotChats(true)
      notice('已刷新会话列表')
      render()
      return
    case 'bots':
      await roster()
      break
    case 'reset':
      if (!(await confirmAction('放弃这台机器人全部未保存的修改？'))) return
      update(await bridge('snapshot'), true)
      resetSessionUiState(current())
      break
    case 'save':
      await save()
      break
    case 'authorize':
      state.auth = await bridge('authorize', { scopeGroups: [...selectedPermGroups] })
      break
    case 'cancel':
      await bridge('cancel')
      state.auth = null
      qr = undefined
      break
    case 'external':
    case 'developer': {
      const link = a === 'developer' ? 'https://open.feishu.cn/app' : state.auth.url
      if (!(await window.orca.shell?.openExternal(link))?.opened) notice('浏览器未打开')
      return
    }
    case 'copy':
      return copy(state.auth.url, 'auth')
    case 'copyScope':
      return copy(JSON.stringify(buildScopeManifest([...selectedPermGroups]), null, 2), 'scope')
    case 'copyPair':
      if (state.pairing?.code) return copy(state.pairing.code, 'pair')
      return
    case 'copyLogs': {
      const text = (state.logs || []).map((x: any) => date(x.time) + '  ' + x.note).join('\n')
      if (text) return copy(text, 'logs')
      return
    }
    case 'qr': {
      const canvas = document.createElement('canvas')
      await QR.toCanvas(canvas, state.auth.url, { width: 220, margin: 3 })
      qr = canvas
      const wrap = document.createElement('div')
      wrap.className = 'qr-box'
      wrap.append(canvas)
      $('#qr')?.replaceChildren(wrap)
      return
    }
    case 'manual': {
      const appInput = $<HTMLInputElement>('#appId')
      const secretInput = $<HTMLInputElement>('#secret')
      const appId = appInput.value.trim()
      const secret = secretInput.value
      secretInput.value = ''
      await enrolled(await bridge('manual', { app: appId, secret }))
      return
    }
    case 'groups': {
      update(await bridge('groups', {}))
      memberFeedback = null
      watchMemberFeedback = {}
      notice(
        state.groups.length
          ? '已读取 ' + state.groups.length + ' 个已加入群聊'
          : '当前尚未读取到已加入群聊'
      )
      break
    }
    case 'members': {
      const selectEl = document.getElementById('room') as HTMLSelectElement | null
      const targetRoom = (selectEl?.value || resolveMemberRoom(current())).trim()
      if (!targetRoom) {
        memberFeedback = { tone: 'err', text: '请先点击上方「读取群聊」并选择一个群聊' }
        render()
        return
      }
      room = targetRoom
      memberLoading = true
      memberFeedback = null
      render()
      try {
        const next = await bridge('members', { room: targetRoom })
        update(next)
        const fetched = next.lastMemberFetch
        const rName =
          fetched?.roomName ||
          (state.groups || []).find((g: Named) => g.id === targetRoom)?.name ||
          '该群'
        const memberCount = fetched?.selectableMembers ?? 0
        if (memberCount === 0) {
          memberFeedback = {
            tone: 'info',
            text: fetched?.ownerIncluded
              ? '已读取「' + rName + '」成员：当前仅包含已配对主人本人，暂无其他可勾选成员。'
              : '已读取「' + rName + '」成员：当前暂无其他可勾选成员。'
          }
        } else {
          memberFeedback = {
            tone: 'ok',
            text:
              '已从「' +
              rName +
              '」读取到 ' +
              memberCount +
              ' 位可勾选成员（已配对主人始终包含在内）。'
          }
        }
      } catch (err) {
        memberFeedback = {
          tone: 'err',
          text: err instanceof Error ? err.message : '读取群成员失败，请稍后重试'
        }
      } finally {
        memberLoading = false
        render()
      }
      return
    }
    case 'open':
    case 'close':
    case 'refreshPair':
    case 'refreshInfo':
      update(await bridge(a, {}))
      if (a === 'refreshInfo') notice('已同步机器人头像与名称')
      if (a === 'refreshPair') notice('已刷新配对码')
      break
    case 'resetTopics':
      if (
        !(await confirmAction('重置当前机器人的全部话题会话映射？新消息将重新分配 Orca 会话，不影响已有历史聊天。'))
      )
        return
      update(await bridge('resetTopics', { confirm: true }), true)
      notice('已重置话题会话绑定')
      break
    case 'remove': {
      if (
        !(await confirmAction(
          '从本机移除「' + appName() + '」？将删除它的凭据、设置和话题绑定，其他机器人继续运行。'
        ))
      )
        return
      const r = await bridge('remove', { confirm: true })
      kept.delete(state.scope)
      changeView(r.view)
      render(true)
      notice(r.cleaned ? '已移除机器人' : '已移除，请核实本机凭据清理情况')
      return
    }
  }
  render()
}

let busy = false
let refreshing = false
let again = false

async function refresh() {
  if (busy || refreshing) {
    again = true
    return
  }
  refreshing = true
  try {
    const scope = state.scope
    const s = await bridge('snapshot')
    if (busy || scope !== state.scope) {
      again = true
      return
    }
    if (!state.app && s.app) {
      busy = true
      app.inert = true
      try {
        await enrolled(s)
      } finally {
        app.inert = false
        busy = false
      }
      return
    }
    const key = (x: any) =>
      JSON.stringify([
        x.apps,
        x.problem,
        x.auth,
        x.paired,
        x.pairing,
        x.avatar,
        x.app,
        x.status,
        x.connected,
        x.revision
      ])
    const changed = key(s) !== key(state)
    update(s)
    if (changed) render()
  } catch {
    notice('刷新失败，请重新打开面板')
  } finally {
    refreshing = false
    if (again && !busy) {
      again = false
      void refresh()
    }
  }
}

app.onclick = async (ev) => {
  const b = (ev.target as Element).closest<HTMLButtonElement>('button[data-act]')
  if (!b || b.disabled || busy) return
  busy = true
  try {
    const p = act(b.dataset.act!, b.dataset.value || '', b.dataset.rule || '')
    app.inert = true
    await p
  } catch (err) {
    saving = false
    notice(err instanceof Error ? err.message : '操作失败')
    render()
  } finally {
    app.inert = false
    saving = false
    busy = false
    if (again) {
      again = false
      void refresh()
    }
  }
}

async function boot() {
  changeView(await bridge('snapshot'))
  render()
  window.orca.plugin.on('update', () => void refresh())
  if (state.app) {
    await roster()
    render()
  }
  setInterval(countdown, 1000)
}
void boot().catch(() => (app.textContent = '无法读取设置，请核对插件权限和系统钥匙串。'))
