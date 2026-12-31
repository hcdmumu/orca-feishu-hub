import { historyPage } from './scoped-history'
import {
  collectPollableAutoWatchChatIds,
  diagnoseAutoWatchMatch,
  extractFingerprint,
  extractSenderIdentifiers,
  feishuMessageLink,
  isLowNoiseAllowed,
  isManagedSelfMessage,
  matchesAnyPattern,
  parseLowNoiseReaction,
  shouldRedirectNeedsYouToOwnerDm,
  type AutoWatchPayload,
  type DebounceBucket
} from './autowatch'
import {
  allowed,
  bumpSlotGeneration,
  currentSlotGeneration,
  diagnoseAccessDenial,
  dmReuseSlot,
  effectiveDmSessionMode,
  effectiveFeaturePolicy,
  effectiveGroupConfirmMode,
  effectiveGroupReplyMode,
  effectiveReplyMode,
  findQueueFallback,
  findTopic,
  groupSharedSlot,
  groupSharedTopicKey,
  hash,
  Issue,
  TransientIssue,
  log,
  normalize,
  permitted,
  reason,
  ref,
  requireThat,
  route,
  safe,
  sanitizeOutbound,
  sanitizeSessionSharedSlots,
  uid,
  virtualSessionFeature,
  type AutoWatchRule,
  type GroupReplyMode,
  type Policy,
  type State,
  type Job,
  type Topic,
  type Ticket,
  type Click,
  type Incoming,
  type IdentityEvent,
  type Feature,
  type Question,
  type Msg,
  type Named
} from './model'
import { Serial, Store } from './store'
import { ATTACHMENT_TTL_MS, buildBridgeRules, clean, context, fileType } from './context'
import {
  extractTaskSummary,
  formatSessionTitle,
  isAsyncWakePrompt,
  isChatGoneError,
  isFeishuPrompt,
  isFinishedChatState,
  LostReceipt,
  marker,
  parseAssistantText,
  parseTimestampMs,
  readQuestion,
  type BotPort,
  type ChatEntry
} from './orca'
import {
  FeishuApiError,
  type Attachment,
  type ClickOutcome,
  type Delivery,
  type OutboundMention,
  type Transport
} from './feishu'
import {
  buildOverflowPreviewMarkdown,
  cardByteLength,
  decode,
  MAX_CARD_BYTES,
  overflowPreviewCard,
  queueNoticeCard,
  queueStatusCard,
  statusCard,
  summaryFromMarkdown,
  ticketCard,
  type Card
} from './cards'

const minute = 60000
const ACTIVE_WINDOW_MS = 30 * minute
const WATCH_EXPIRE_MS = 24 * 60 * minute
const ACTIVE_POLL_MS = 4000
const QUIET_POLL_MS = 20000
const AUTO_WATCH_POLL_INTERVAL_MS = 10000
const AUTO_WATCH_POLL_OVERLAP_SEC = 5
const AUTO_WATCH_POLL_BACKOFF_BASE_MS = 30000
const AUTO_WATCH_POLL_BACKOFF_MAX_MS = 60000
const AUTO_WATCH_POLL_SEEN_TTL_MS = 5 * minute
const MAX_AMBIENT_PER_TOPIC = 20
const MAX_AMBIENT_TOPICS = 200
const AMBIENT_TTL_MS = 24 * 60 * minute

class AmbientBuffer {
  private buckets = new Map<string, { updatedAt: number; items: Msg[] }>()
  private key(botId: string, threadId: string) {
    return `${botId}::${threadId}`
  }
  push(botId: string, threadId: string, m: Incoming, now: number) {
    if (!botId || !threadId || !m.id || (!m.text.trim() && !m.files.length)) return
    this.prune(now)
    const k = this.key(botId, threadId)
    const existing = this.buckets.get(k)
    const items = existing ? existing.items : []
    if (existing) this.buckets.delete(k)
    if (!items.some((x) => x.id === m.id)) {
      items.push({
        id: m.id,
        time: m.time,
        root: m.root,
        parent: m.parent,
        thread: m.thread,
        text: m.text.slice(0, 1600),
        files: [],
        senderId: m.senderId || m.actor,
        senderName: m.senderName,
        senderType: m.senderType || 'user'
      })
      if (items.length > MAX_AMBIENT_PER_TOPIC) {
        items.splice(0, items.length - MAX_AMBIENT_PER_TOPIC)
      }
    }
    this.buckets.set(k, { updatedAt: now, items })
    while (this.buckets.size > MAX_AMBIENT_TOPICS) {
      const oldest = this.buckets.keys().next().value
      if (!oldest) break
      this.buckets.delete(oldest)
    }
  }
  peek(botId: string, threadId: string, now: number): Msg[] {
    if (!botId || !threadId) return []
    const k = this.key(botId, threadId)
    const entry = this.buckets.get(k)
    if (!entry) return []
    if (now - entry.updatedAt > AMBIENT_TTL_MS) {
      this.buckets.delete(k)
      return []
    }
    this.buckets.delete(k)
    this.buckets.set(k, { updatedAt: entry.updatedAt, items: entry.items })
    return [...entry.items]
  }
  consume(botId: string, threadId: string, ids: readonly string[]) {
    if (!botId || !threadId || !ids.length) return
    const k = this.key(botId, threadId)
    const entry = this.buckets.get(k)
    if (!entry) return
    const drop = new Set(ids)
    const kept = entry.items.filter((x) => !drop.has(x.id))
    if (kept.length) this.buckets.set(k, { updatedAt: entry.updatedAt, items: kept })
    else this.buckets.delete(k)
  }
  clear() {
    this.buckets.clear()
  }
  private prune(now: number) {
    for (const [k, entry] of this.buckets) {
      if (now - entry.updatedAt > AMBIENT_TTL_MS) this.buckets.delete(k)
    }
  }
}

function chunkText(answer: string, size = 3000): string[] {
  return Array.from(answer).reduce<string[]>((a, v, n) => {
    if (n % size === 0) a.push('')
    a[a.length - 1] += v
    return a
  }, [])
}

function resetTopicForChatRebuild(s: State, topicKey: string) {
  const topic = s.topics[topicKey]
  if (!topic) return
  const oldChat = topic.chat
  delete topic.chat
  delete topic.lastHandledCreateTime
  delete topic.lastSeenAtMs
  delete topic.lastSeenMessageId
  delete topic.syncedRulesHash
  delete topic.syncedChatId
  if (oldChat && s.chatRules) delete s.chatRules[oldChat]
  topic.cursor = 0
  topic.seen = []
  log(s, '原 Orca 会话已不存在，已自动重建独立会话并补拉话题历史')
}

function resetTopicContextForNew(s: State, topicKey: string) {
  const topic = s.topics[topicKey]
  if (!topic) return
  const oldChat = topic.chat
  delete topic.chat
  delete topic.lastHandledCreateTime
  delete topic.lastSeenAtMs
  delete topic.lastSeenMessageId
  delete topic.syncedRulesHash
  delete topic.syncedChatId
  delete topic.desktopInterruptedAt
  if (oldChat && s.chatRules) delete s.chatRules[oldChat]
  topic.cursor = 0
  topic.seen = []
  topic.jobTags = []
  topic.deliveredHashes = []
  topic.watchActive = false
  if (topic.ownerDmMirror) topic.ownerDmMirror.active = false
  topic.version = (topic.version || 0) + 1
}

function sharedQueueKey(s: State, t: Topic | undefined, topicKey: string): string | undefined {
  if (!t || t.targetKind === 'session') return undefined
  if (t.strategy === 'bind' && t.chat) return 'chat:' + t.chat
  if (t.dmReuse) return 'topic:' + topicKey
  if (t.groupShared) return 'topic:' + topicKey
  return undefined
}

function countSharedAhead(s: State, qKey: string, excludeJobId?: string): number {
  let count = 0
  for (const other of Object.values(s.jobs)) {
    if (
      other.id === excludeJobId ||
      other.stage === 'done' ||
      other.stage === 'review' ||
      other.stage === 'choose'
    )
      continue
    if (sharedQueueKey(s, s.topics[other.topic], other.topic) === qKey) count++
  }
  return count
}

function isTopicBusy(s: State, topicKey: string, excludeJobId?: string): boolean {
  const targetChat = s.topics[topicKey]?.chat
  for (const other of Object.values(s.jobs)) {
    if (other.id === excludeJobId || other.stage === 'done' || other.stage === 'review') continue
    if (other.topic === topicKey) return true
    if (targetChat && s.topics[other.topic]?.chat === targetChat) return true
  }
  return false
}

function parseSlashCommand(
  s: State,
  m: Incoming
): { cmd: 'new' | 'solo'; rest: string; explicitKey?: string } | undefined {
  const trimmed = m.text.trim()
  if (!trimmed.startsWith('/')) return undefined
  const hasNewAlias = s.rules.features.some((f) => normalize(f.alias) === 'new')
  const hasSoloAlias = s.rules.features.some((f) => normalize(f.alias) === 'solo')

  if (!hasNewAlias) {
    const newMatch = trimmed.match(/^\/new(?:\s+([\s\S]*))?$/i)
    if (newMatch) return { cmd: 'new', rest: (newMatch[1] || '').trim() }
  }
  if (!hasSoloAlias) {
    const soloMatch = trimmed.match(/^\/solo(?:\s+([\s\S]*))?$/i)
    if (soloMatch) return { cmd: 'solo', rest: (soloMatch[1] || '').trim() }
  }

  const aliasPrefix = trimmed.match(/^\/([^\s]+)\s+([\s\S]+)$/u)
  if (aliasPrefix) {
    const alias = aliasPrefix[1]
    const feat = s.rules.features.find((f) => allowed(s, m, f) && normalize(f.alias) === normalize(alias))
    if (feat) {
      const tail = aliasPrefix[2].trim()
      if (!hasNewAlias) {
        const nm = tail.match(/^\/new(?:\s+([\s\S]*))?$/i)
        if (nm) return { cmd: 'new', rest: (nm[1] || '').trim(), explicitKey: feat.key }
      }
      if (!hasSoloAlias) {
        const sm = tail.match(/^\/solo(?:\s+([\s\S]*))?$/i)
        if (sm) return { cmd: 'solo', rest: (sm[1] || '').trim(), explicitKey: feat.key }
      }
    }
  }
  return undefined
}

type AutoWatchPollRoomState = {
  watchStartedAtMs: number
  watermarkMs: number
  nextPollAt: number
  inFlight: boolean
  consecutiveErrors: number
}

const isGenericBotName = (name?: string) => {
  const n = (name || '').trim()
  return !n || n === '未命名' || n === '外部机器人' || n.startsWith('外部机器人 · ')
}

export function formatAutoWatchLog(params: {
  source: 'ws' | 'poll'
  result: string
  messageId?: string
  chatId?: string
  senderType?: string
  ruleName?: string
  detail?: string
}): string {
  const cleanToken = (v?: string, max = 64) => {
    const s = (v || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, max)
    return s && safe(s) ? s : ''
  }
  const parts = ['群消息监听', `source=${params.source}`]
  const messageId = cleanToken(params.messageId, 64)
  if (messageId) parts.push(`message_id=${messageId}`)
  const chatId = cleanToken(params.chatId, 64)
  if (chatId) parts.push(`chat_id=${chatId}`)
  const senderType = cleanToken(params.senderType, 24)
  if (senderType) parts.push(`senderType=${senderType}`)
  const ruleName = cleanToken(params.ruleName, 40)
  if (ruleName) parts.push(`ruleName=${ruleName}`)
  parts.push(`result=${cleanToken(params.result, 64) || 'unknown'}`)
  const detail = cleanToken(params.detail, 48)
  if (detail) parts.push(detail)
  return parts.join(' ')
}
export function resolveGroupReplyInThread(
  f:
    | {
        groupReplyMode?: GroupReplyMode
        groupReplyModeOverrides?: Record<string, GroupReplyMode>
      }
    | undefined,
  room?: string
): boolean {
  return effectiveGroupReplyMode(f, room) !== 'quote'
}
function buildQuestionPreview(m: Incoming): string | undefined {
  const raw = String(m.text || '')
    .replace(/\r\n?/g, '\n')
    .replace(/\s+/g, ' ')
    .trim()
  if (!raw) return m.files.length ? '[附件/图片]' : undefined
  const out = sanitizeOutbound(raw)
  if (!out.ok) return undefined
  const chars = Array.from(out.text)
  const clipped = chars.length > 60 ? chars.slice(0, 59).join('').trimEnd() + '…' : out.text
  return clipped || undefined
}

const cards = (s: State, j: Job) => Object.values(s.cards).filter((c) => c.job === j.id)
function claim(
  s: State,
  m: Incoming,
  chosen?: string,
  id = uid() as string,
  opts?: {
    forceNewDmTopic?: boolean
    forceNewGroupSlot?: boolean
    forceIndependentThread?: boolean
  }
) {
  const r = route(s, m, chosen, opts)
  if (r.stop) return { stop: r.stop, hint: r.hint }
  const j: Job = {
    id,
    input: m,
    topic: '',
    start: Date.now(),
    stage: 'queued',
    ...(opts?.forceIndependentThread ? { forceIndependentThread: true } : {})
  }
  if (r.choices) {
    if (!r.choices.length) return { stop: '请指定可用别名', hint: true }
    j.stage = 'choose'
    s.jobs[id] = j
    return {
      ticket: ticket(
        s,
        j,
        'choose',
        undefined,
        r.choices.map((f) => f.key)
      )
    }
  }
  const f = r.feature!,
    p = r.policy!
  const existingTopic = r.topic ? s.topics[r.topic] : undefined
  const isSessionTopic = existingTopic?.targetKind === 'session'
  const forcedThread =
    !isSessionTopic && (opts?.forceIndependentThread === true || existingTopic?.forcedThread === true)
  const existingRootOwner = Boolean(
    m.root && (s.topics[ref(m, m.root)] || s.refs[ref(m, m.root)])
  )
  const root = !r.topic && (forcedThread || existingRootOwner) ? m.id : m.root || m.id
  const dmReuse =
    !isSessionTopic &&
    !forcedThread &&
    m.dm &&
    (!m.thread || Boolean(findQueueFallback(s, m))) &&
    effectiveDmSessionMode(f) === 'reuse' &&
    (p.kind === 'new' || p.kind === 'seed')
  const groupShared =
    !isSessionTopic &&
    !forcedThread &&
    !m.dm &&
    (!m.thread || Boolean(findQueueFallback(s, m))) &&
    effectiveGroupReplyMode(f, m.room) === 'quote' &&
    (p.kind === 'new' || p.kind === 'seed')
  const dmSlot = dmReuse ? dmReuseSlot(f.key, m.room, m.actor) : undefined
  const grpSlot = groupShared ? groupSharedSlot(s.identity.app, f.key, f.bot, m.room) : undefined
  const slotGen = grpSlot
    ? currentSlotGeneration(s, grpSlot)
    : dmSlot
      ? currentSlotGeneration(s, dmSlot)
      : undefined
  const key =
    r.topic ||
    (forcedThread
      ? ref(m, 'thread:' + m.id)
      : groupShared
        ? groupSharedTopicKey(s.identity.app, f.key, f.bot, m.room, slotGen!)
        : opts?.forceNewDmTopic
          ? ref(m, m.id)
          : ref(m, root))
  if (!s.topics[key]) {
    const groupReplyInThread = forcedThread
      ? true
      : !m.dm
        ? Boolean(m.thread) || resolveGroupReplyInThread(f, m.room)
        : undefined
    const replyInThread = forcedThread
      ? true
      : m.dm
        ? effectiveDmSessionMode(f) === 'topic'
        : groupReplyInThread
    const t: Topic = {
      root,
      key: f.key,
      bot: f.bot,
      room: m.room,
      thread: forcedThread
        ? m.thread
        : dmReuse || groupShared || groupReplyInThread === false
          ? undefined
          : m.thread,
      dm: m.dm,
      ...(dmReuse ? { dmReuse: true } : {}),
      ...(groupShared ? { groupShared: true } : {}),
      ...(grpSlot || dmSlot ? { slotKey: grpSlot || dmSlot, slotGeneration: slotGen } : {}),
      ...(forcedThread ? { forcedThread: true } : {}),
      ...(replyInThread !== undefined ? { replyInThread } : {}),
      person: m.actor,
      strategy: p.kind,
      version: p.kind === 'seed' ? p.version : s.revision,
      policyVersion: s.revision,
      cursor: 0,
      seen: [],
      label: (forcedThread ? '独立会话 ' : '话题 ') + (Object.keys(s.topics).length + 1)
    }
    if (p.kind === 'branch' || p.kind === 'bind') {
      const isDmBind = p.kind === 'bind' && r.policySource === 'dm'
      const isManagedBind =
        p.kind === 'bind' &&
        (r.policySource === 'dm' || r.policySource === 'global' || r.policySource === 'group')
      requireThat(isDmBind || !m.dm, '专用会话只允许绑定到指定群')
      const occupiedEntries = Object.entries(s.topics).filter(([, t]) => t.targetKind !== 'session')
      const activeTopicKeys = new Set(
        Object.values(s.jobs)
          .filter((x) => x.stage !== 'done' && x.stage !== 'review')
          .map((x) => x.topic)
          .filter(Boolean)
      )
      const target =
        p.kind === 'branch'
          ? p.branches.find((x) => !occupiedEntries.some(([, t]) => t.chat === x || t.source === x))
          : p.chat
      requireThat(target, '暂无可用分支，请在 Orca 桌面创建并补充分支')
      requireThat(
        !occupiedEntries.some(([tk, t]) => {
          if (t.source === target) return true
          if (t.chat !== target) return false
          if (p.kind !== 'bind') return true
          if (t.bot !== f.bot || t.key !== f.key) return true
          if (isManagedBind) {
            return t.strategy !== 'bind' && activeTopicKeys.has(tk)
          }
          return t.dm || t.room !== m.room || t.strategy !== 'bind'
        }),
        '会话已在其他信任范围内使用'
      )
      if (p.kind === 'branch') {
        requireThat(
          target !== p.source && !occupiedEntries.some(([, t]) => t.chat === p.source),
          '禁止写入分支源'
        )
        t.source = p.source
        t.anchor = p.anchor
      }
      t.chat = target
    }
    s.topics[key] = t
    j.policy = p
  }
  j.topic = key
  const t = s.topics[key]
  const isSession = t.targetKind === 'session'
  const quoteGroup = !forcedThread && !m.dm && !m.thread && t.replyInThread === false
  if (!isSession && dmReuse && dmSlot) {
    t.dmReuse = true
    t.slotKey = dmSlot
    s.dmSessions = { ...(s.dmSessions || {}), [dmSlot]: key }
  } else if (!isSession && groupShared && grpSlot) {
    t.groupShared = true
    t.slotKey = grpSlot
    t.thread = undefined
    t.replyInThread = false
    s.groupSessions = { ...(s.groupSessions || {}), [grpSlot]: key }
  } else if (quoteGroup) {
    t.thread = undefined
  } else if (!forcedThread) {
    requireThat(!m.thread || !t.thread || t.thread === m.thread, '实际话题与已绑定话题不一致')
    t.thread ||= m.thread
    if (!m.dm && m.thread) t.replyInThread = true
  }
  const hasActiveJob = isTopicBusy(s, key, id)
  if (!hasActiveJob) {
    t.lastInputId = m.id
    t.person = m.actor
    t.lastActiveAt = Date.now()
    delete t.desktopInterruptedAt
    if (!m.dm && t.ownerDmMirror?.active) {
      t.ownerDmMirror.active = false
    }
  }
  t.jobTags = [...new Set([...(t.jobTags || []), marker(id)])].slice(-20)
  j.ownerDmOnly = false
  for (const a of [t.root, m.id, ...(dmReuse || groupShared || quoteGroup ? [] : [m.thread])].filter(Boolean))
    s.refs[ref(m, a!)] = key
  const qKey = sharedQueueKey(s, t, key)
  const ahead = qKey ? countSharedAhead(s, qKey, id) : 0
  s.jobs[id] = j
  if (qKey && ahead >= 2) {
    const qToken = ticket(s, j, 'queue')
    const qt = s.cards[qToken]
    qt.expires = Date.now() + 24 * 60 * minute
    qt.nonce = uid()
    qt.ahead = ahead
    qt.botName = s.identity.name || f.name
    const questionPreview = buildQuestionPreview(m)
    j.queueCard = {
      token: qToken,
      ahead,
      state: 'waiting',
      ...(questionPreview ? { questionPreview } : {})
    }
    return { id, queueTicket: qToken }
  }
  return { id }
}
function claimAutoWatch(
  s: State,
  m: Incoming,
  f: Feature,
  rule: AutoWatchRule,
  aw: AutoWatchPayload,
  now: number,
  id = uid() as string
) {
  // AutoWatch alerts ALWAYS use independent thread & independent Orca session,
  // never mixing into group shared slots, pre-bound local sessions, or feature-level fixed sessions.
  const p: Policy = { kind: 'new' }
  const rawRoot = m.root || m.id
  const rawKey = ref(m, rawRoot)
  const existingAtRoot = s.topics[rawKey]
  const conflictWithNonWatch = Boolean(
    existingAtRoot &&
      (existingAtRoot.targetKind === 'session' ||
        existingAtRoot.groupShared ||
        existingAtRoot.strategy === 'bind' ||
        !existingAtRoot.autoWatchRuleId)
  )
  const root = conflictWithNonWatch ? m.id : rawRoot
  const key = conflictWithNonWatch ? ref(m, 'aw:' + m.id) : rawKey
  if (!s.topics[key]) {
    const t: Topic = {
      root,
      key: f.key,
      bot: f.bot,
      room: m.room,
      thread: m.thread,
      dm: false,
      replyInThread: true,
      person: m.actor,
      strategy: p.kind,
      version: s.revision,
      policyVersion: s.revision,
      cursor: 0,
      seen: [],
      label: '话题 ' + (Object.keys(s.topics).length + 1),
      autoWatchRuleId: rule.id,
      autoWatchRuleName: rule.name,
      allowLowNoiseReaction: rule.allowLowNoiseReaction,
      needsYouToOwnerDm: rule.needsYouToOwnerDm
    }
    s.topics[key] = t
  }
  const t = s.topics[key]
  t.thread ||= m.thread
  t.replyInThread = true
  t.lastInputId = m.id
  t.lastActiveAt = now
  t.autoWatchRuleId ||= rule.id
  t.autoWatchRuleName ||= rule.name
  t.allowLowNoiseReaction = rule.allowLowNoiseReaction
  t.needsYouToOwnerDm = rule.needsYouToOwnerDm
  t.jobTags = [...new Set([...(t.jobTags || []), marker(id)])].slice(-20)
  delete t.desktopInterruptedAt
  for (const a of [t.root, m.id, m.thread].filter(Boolean)) s.refs[ref(m, a!)] = key
  const j: Job = {
    id,
    input: m,
    topic: key,
    start: now,
    stage: 'queued',
    policy: p,
    autoWatch: aw
  }
  s.jobs[id] = j
  return { id }
}
function ticket(s: State, j: Job, type: Ticket['type'], q?: Question, choices?: string[]) {
  const token = uid()
  const c: Ticket = {
    token,
    job: j.id,
    type,
    expires: Date.now() + (q ? 30 : 10) * minute,
    q,
    choices,
    state: 'open'
  }
  s.cards[token] = c
  return token
}
function identity(s: State, x: IdentityEvent) {
  return !!x.event && x.app === s.identity.app && x.tenant === s.identity.tenant && !!s.identity.tenant
}
function aliasTopic(
  s: State,
  topicKey: string,
  channel: { room: string; dm: boolean; actor: string },
  d: Delivery
) {
  const t = s.topics[topicKey]
  if (!t) return
  const noThread = Boolean(
    !t.forcedThread &&
      ((t.targetKind !== 'session' && (t.dmReuse || t.groupShared)) ||
        (!t.dm && t.replyInThread === false))
  )
  if (d.thread && !t.thread && !noThread) t.thread = d.thread
  const idKey = ref(channel, d.id)
  if (!s.refs[idKey] || s.refs[idKey] === topicKey) s.refs[idKey] = topicKey
  if (d.thread && !noThread) {
    const thKey = ref(channel, d.thread)
    if (!s.refs[thKey] || s.refs[thKey] === topicKey) s.refs[thKey] = topicKey
  }
}
function alias(s: State, j: Job, d: Delivery) {
  if (!j.topic) return
  aliasTopic(s, j.topic, j.input, d)
}
const finish = (j: Job, now = Date.now()) => {
  j.stage = 'done'
  j.input.text = ''
  j.input.files = []
  delete j.policy
  delete j.replay
  delete j.reply
  if (j.dir) {
    j.cleanAfter = Math.max(j.cleanAfter || 0, now + ATTACHMENT_TTL_MS)
  }
  delete j.present
  delete j.latestMessageId
  delete j.latestAtMs
  delete j.historyFailed
  delete j.ambientIds
  delete j.rulesHash
  delete j.interimHash
  delete j.activityAt
  delete j.saidHash
  delete j.groupDelivered
  if (j.queueCard?.questionPreview) delete j.queueCard.questionPreview
}
const mask = (id: string) => hash(id).slice(0, 6)
const ANSWER_SUMMARY_MAX_CHARS = 400
function formatAnswerSummary(answer: string, q?: Question): string | undefined {
  const normalized = String(answer || '')
    .replace(/\r\n?/g, '\n')
    .trim()
  if (!normalized) return undefined
  const single =
    q && q.decisions.length === 1 ? normalized.replace(/^1\.\s+/, '').trim() : normalized
  const out = sanitizeOutbound(single)
  if (!out.ok) return undefined
  const chars = Array.from(out.text)
  if (chars.length <= ANSWER_SUMMARY_MAX_CHARS) return out.text
  let clipped = chars
    .slice(0, Math.max(1, ANSWER_SUMMARY_MAX_CHARS - 1))
    .join('')
    .trimEnd()
  const fences = clipped.match(/```/g)
  if (fences && fences.length % 2 === 1) clipped += '\n```'
  return clipped + '…'
}
function receipt(c: Ticket) {
  return (
    '已答复 · 成员 ' +
    mask(c.actor!) +
    ' · ' +
    new Date(c.at!).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })
  )
}
const sendingKey = (j: Job, step: string) => hash(j.id, step).slice(0, 32)
const formatLowNoiseDmText = (emoji: string) => `已按确认处理（状态标记：${emoji}）`
export class Engine {
  private running = new Set<string>()
  private closing = false
  private committing = new Set<string>()
  private watching = false
  private watchingChats = new Set<string>()
  private botWatchNext = new Map<string, number>()
  private botHasPendingAsync = new Map<string, boolean>()
  private chatPending = new Set<string>()
  private debounceBuckets = new Map<string, DebounceBucket>()
  private autoWatchPollRooms = new Map<string, AutoWatchPollRoomState>()
  private polledMessageIds = new Map<string, number>()
  private denyNoticeUntil = new Map<string, number>()
  private ambientBuffer = new AmbientBuffer()
  private queueCardPatchLocks = new Map<string, Serial>()
  constructor(
    readonly db: Store,
    readonly bot: BotPort,
    readonly io: Transport,
    private rulesProvider: (targetKind?: 'bot' | 'session') => { text: string; hash: string } = (
      targetKind
    ) => buildBridgeRules(undefined, targetKind),
    private managedIdsProvider?: () => ReadonlySet<string>,
    private clock: () => number = () => Date.now(),
    private knownIdentitiesProvider?: () => readonly Named[],
    private managedBotIdentitiesProvider?: () => readonly Named[],
    private contextHelper?: {
      command: () => string | undefined
      ipcDir?: () => string | undefined
      isReady?: () => boolean
      onObserveMessage?: (msg: Msg, chatId?: string) => void
    }
  ) {}
  private managedIds(): ReadonlySet<string> {
    const ids = new Set<string>()
    if (this.s.identity.app) ids.add(this.s.identity.app)
    if (this.s.identity.self) ids.add(this.s.identity.self)
    if (this.managedIdsProvider) {
      for (const id of this.managedIdsProvider()) if (id) ids.add(id)
    }
    return ids
  }
  private managedBotIdentities(): Named[] {
    const out: Named[] = []
    if (this.managedBotIdentitiesProvider) {
      for (const item of this.managedBotIdentitiesProvider()) {
        if (item?.id || item?.openId || item?.appId) out.push(item)
      }
    }
    const i = this.s.identity
    if ((i.app || i.self) && i.name) {
      out.push({
        id: i.self || i.app,
        name: i.name,
        kind: 'bot',
        ...(i.self ? { openId: i.self } : {}),
        ...(i.app ? { appId: i.app } : {})
      })
    }
    return out
  }
  private knownIdentities(): Named[] {
    const base = this.s.directory?.people || []
    const extra = this.knownIdentitiesProvider ? this.knownIdentitiesProvider() : []
    return extra.length ? [...base, ...extra] : [...base]
  }
  private async logAutoWatch(params: {
    source: 'ws' | 'poll'
    result: string
    messageId?: string
    chatId?: string
    senderType?: string
    ruleName?: string
    detail?: string
  }) {
    const note = formatAutoWatchLog(params)
    await this.db.edit((s) => log(s, note)).catch(() => {})
  }
  get s() {
    return this.db.state
  }
  stop() {
    this.closing = true
    this.debounceBuckets.clear()
    this.autoWatchPollRooms.clear()
    this.polledMessageIds.clear()
    this.ambientBuffer.clear()
    this.queueCardPatchLocks.clear()
  }
  private resolveTopicFeature(t: Topic | undefined): Feature | undefined {
    if (!t) return undefined
    if (t.targetKind === 'session') {
      return (
        (t.key ? this.s.rules.features.find((x) => x.key === t.key) : undefined) ||
        (this.s.rules.fallback
          ? this.s.rules.features.find((x) => x.key === this.s.rules.fallback && x.enabled)
          : undefined) ||
        this.s.rules.features.find((x) => x.enabled) ||
        virtualSessionFeature(this.s)
      )
    }
    return this.s.rules.features.find((x) => x.key === t.key && x.bot === t.bot)
  }
  private resolveHintFeature(m: Incoming, choices?: readonly string[]): Feature | undefined {
    if (choices?.length) {
      const first = this.s.rules.features.find((x) => x.key === choices[0])
      if (first) return first
    }
    const alias = m.text?.match(/^\/([^\s]+)/u)?.[1]
    if (alias) {
      const byAlias = this.s.rules.features.find((x) => normalize(x.alias) === normalize(alias))
      if (byAlias) return byAlias
    }
    if (this.s.rules.fallback) {
      const fb = this.s.rules.features.find((x) => x.key === this.s.rules.fallback)
      if (fb) return fb
    }
    const allowedFeats = this.s.rules.features.filter((x) => allowed(this.s, m, x))
    if (allowedFeats.length === 1) return allowedFeats[0]
    return undefined
  }
  private effectiveReplyInThread(m: Incoming, t?: Topic, f?: Feature): boolean {
    if (t?.forcedThread) return true
    if (m.dm) return true
    if (m.thread) return true
    if (t?.autoWatchRuleId) return true
    if (typeof t?.replyInThread === 'boolean') return t.replyInThread
    if (t?.targetKind === 'session') return false
    return resolveGroupReplyInThread(f, m.room)
  }
  private assert(j: Job, actor?: string) {
    const t = this.s.topics[j.topic]
    requireThat(
      !this.closing && !!t && permitted(this.s, t, { ...j.input, actor: actor || j.input.actor }),
      '权限或绑定变更，停止投递'
    )
    return this.resolveTopicFeature(t) || virtualSessionFeature(this.s)
  }
  private shouldSendDmDirect(
    m: Incoming,
    t?: Topic,
    f?: Feature,
    choices?: readonly string[]
  ): boolean {
    if (!m.dm) return false
    if (t?.forcedThread || m.thread) return false
    if (t) {
      if (t.replyInThread === true) return false
      if (t.targetKind !== 'session' && t.dmReuse) return true
    }
    if (f) return effectiveDmSessionMode(f) === 'reuse'
    if (t) {
      const tf = this.s.rules.features.find((x) => x.key === t.key && x.bot === t.bot)
      if (tf) return effectiveDmSessionMode(tf) === 'reuse'
    }
    if (choices?.length) {
      const choiceFeatures = choices
        .map((k) => this.s.rules.features.find((x) => x.key === k))
        .filter((x): x is Feature => Boolean(x))
      if (choiceFeatures.length > 0) {
        return choiceFeatures.some((x) => effectiveDmSessionMode(x) === 'reuse')
      }
    }
    const alias = m.text?.match(/^\/([^\s]+)/u)?.[1]
    if (alias) {
      const byAlias = this.s.rules.features.find((x) => normalize(x.alias) === normalize(alias))
      if (byAlias) return effectiveDmSessionMode(byAlias) === 'reuse'
    }
    try {
      const existing = findTopic(this.s, m)
      const bound = existing ? this.s.topics[existing] : undefined
      if (bound) {
        if (bound.targetKind === 'session') return bound.replyInThread !== true
        const bf = this.s.rules.features.find((x) => x.key === bound.key && x.bot === bound.bot)
        if (bf) return effectiveDmSessionMode(bf) === 'reuse'
        if (bound.dmReuse) return true
      }
    } catch {}
    if (this.s.rules.fallback) {
      const fb = this.s.rules.features.find((x) => x.key === this.s.rules.fallback)
      if (fb) return effectiveDmSessionMode(fb) === 'reuse'
    }
    const dmAllowed = this.s.rules.features.filter((x) => allowed(this.s, m, x))
    if (dmAllowed.length > 0) {
      return dmAllowed.some((x) => effectiveDmSessionMode(x) === 'reuse')
    }
    const enabled = this.s.rules.features.filter((x) => x.enabled)
    if (enabled.length > 0) {
      return enabled.some((x) => effectiveDmSessionMode(x) === 'reuse')
    }
    if (this.s.rules.features.length > 0) {
      return this.s.rules.features.some((x) => effectiveDmSessionMode(x) === 'reuse')
    }
    return true
  }
  private shouldSendMainGroupDirect(
    m: Incoming,
    t?: Topic,
    f?: Feature,
    job?: Job
  ): boolean {
    if (m.dm) return false
    if (typeof this.io.sendMessage !== 'function') return false
    if (this.effectiveReplyInThread(m, t, f)) return false
    const hasQueueThread = (j?: Job) => {
      const qc = j?.queueCard
      if (!qc || qc.state === 'transferred' || qc.state === 'closed') return false
      // Once a queue card is sent (or in-flight) with reply_in_thread=true on m.id, Feishu
      // promotes m.id into a thread root and ignores reply_in_thread=false on /reply.
      // Only skip sendMessage if cardId was already saved without threadId (legacy 230072 group).
      return !qc.cardId || Boolean(qc.threadId)
    }
    if (job?.queueCard) return hasQueueThread(job)
    if (m.id) {
      return Object.values(this.s.jobs).some(
        (x) => x.input.id === m.id && x.input.room === m.room && hasQueueThread(x)
      )
    }
    return false
  }
  private async buildMainGroupQuoteHeader(
    m: Incoming,
    job?: Job
  ): Promise<{ mentions: OutboundMention[]; cardPrefix: string; textPrefix: string }> {
    const validOpenId = Boolean(m.actor && /^[\w-]+$/.test(m.actor))
    const senderName = validOpenId ? await this.resolveSenderName(m).catch(() => '') : ''
    const cleanName =
      senderName && senderName !== '飞书成员' && senderName !== '本人' ? senderName : ''
    const mentions: OutboundMention[] = validOpenId
      ? [{ openId: m.actor, ...(cleanName ? { name: cleanName } : {}) }]
      : []
    const preview = job?.queueCard?.questionPreview || buildQuestionPreview(m)
    const quoteLine = preview ? `> 原问题：${preview}` : ''
    const cardHeaderParts = [validOpenId ? `<at id="${m.actor}"></at>` : '', quoteLine].filter(
      Boolean
    )
    const cardPrefix = cardHeaderParts.length ? cardHeaderParts.join('\n') + '\n\n' : ''
    const textPrefix = quoteLine ? quoteLine + '\n\n' : ''
    return { mentions, cardPrefix, textPrefix }
  }
  private async sendOutbound(
    m: Incoming,
    body: Card | string | Attachment,
    key: string,
    ctx?: {
      topic?: Topic
      feature?: Feature
      choices?: readonly string[]
      job?: Job
      mentions?: OutboundMention[]
    }
  ): Promise<Delivery> {
    if (
      this.shouldSendDmDirect(m, ctx?.topic, ctx?.feature, ctx?.choices) &&
      typeof this.io.sendMessage === 'function'
    ) {
      return this.io.sendMessage(m.room, body, key)
    }
    const feat = ctx?.feature || this.resolveHintFeature(m, ctx?.choices)
    if (this.shouldSendMainGroupDirect(m, ctx?.topic, feat, ctx?.job)) {
      return this.io.sendMessage!(
        m.room,
        body,
        key,
        ctx?.mentions?.length ? { mentions: ctx.mentions } : undefined
      )
    }
    const replyInThread = this.effectiveReplyInThread(m, ctx?.topic, feat)
    return this.io.reply(m, body, key, { replyInThread })
  }
  private async resolveRoomName(m: Incoming): Promise<string | undefined> {
    if (m.dm) return undefined
    const known = this.s.directory?.groups.find((g) => g.id === m.room)?.name
    if (known && known !== '未命名') return known.trim().slice(0, 32)
    if (this.io.roomName) {
      const fetched = await this.io.roomName(m.room).catch(() => undefined)
      if (fetched && fetched.trim() && fetched !== '未命名') {
        return fetched.trim().slice(0, 32)
      }
    }
    return undefined
  }
  private async formatIssueNote(
    base: string,
    id: string,
    ctx?: { input?: Incoming; topic?: Topic }
  ): Promise<string> {
    const j = id ? this.s.jobs[id] : undefined
    const t = (j ? this.s.topics[j.topic] : undefined) || ctx?.topic
    const m = j?.input || ctx?.input
    if (!t && !m) return base
    const f = t ? this.s.rules.features.find((x) => x.key === t.key) : undefined
    const parts: string[] = []
    if (f) {
      const botLabel = f.alias ? `${f.name} /${f.alias}` : f.name
      if (safe(botLabel)) parts.push('Bot：' + botLabel)
    }
    if (m) {
      if (m.dm) {
        parts.push('私聊')
      } else {
        const roomName = await this.resolveRoomName(m).catch(() => undefined)
        const roomLabel = roomName && safe(roomName) ? roomName : '群 ' + mask(m.room)
        parts.push('群：' + roomLabel)
      }
      if (m.actor) {
        const rawSender = await this.resolveSenderName(m).catch(() => '')
        const fallbackUser = m.actor === this.s.identity.owner ? '本人' : '成员 ' + mask(m.actor)
        const chosen =
          rawSender && rawSender !== '飞书成员' && safe(rawSender) ? rawSender : fallbackUser
        parts.push('用户：' + chosen)
      }
    }
    if (!parts.length) return base
    const enriched = `${base}（${parts.join(' · ')}）`
    return safe(enriched) ? enriched : base
  }
  private async issue(
    id: string,
    error: unknown,
    review = true,
    ctx?: { input?: Incoming; topic?: Topic }
  ) {
    const base = error instanceof Issue ? error.message : '请求未完成，请在本机核对'
    const note = await this.formatIssueNote(base, id, ctx).catch(() => base)
    await this.db.edit((s) => {
      const j = s.jobs[id]
      if (j && j.stage !== 'done') {
        if (review) j.stage = 'review'
        j.error = note
        j.attempt = (j.attempt || 0) + 1
        j.retry = Date.now() + Math.min(120, 2 ** Math.min(j.attempt, 7)) * 1000
      }
      log(s, note)
    })
  }
  async recover() {
    const now = this.clock()
    const dirs: { id: string; dir?: string }[] = []
    await this.db.edit((s) => {
      sanitizeSessionSharedSlots(s)
      for (const j of Object.values(s.jobs)) {
        if (j.stage === 'creating') {
          j.stage = 'review'
          j.error = '投递中断，先在 Orca 核对，不自动重发'
        }
        const expired = typeof j.cleanAfter === 'number' && j.cleanAfter <= now
        if (expired || j.stage === 'queued' || j.stage === 'done' || j.stage === 'review') {
          dirs.push({ id: j.id, dir: j.dir })
          delete j.cleanAfter
          delete j.dir
        }
      }
      for (const c of Object.values(s.cards)) {
        if (c.state === 'locked' && c.type !== 'ask') c.state = 'open'
      }
    })
    await Promise.all(
      dirs.map(({ id, dir }) => clean(id, dir ? { dirSlug: dir } : undefined).catch(() => {}))
    )
  }
  private async sendCard(token: string) {
    const c = this.s.cards[token],
      j = this.s.jobs[c.job],
      m = j.input,
      t = this.s.topics[j.topic]
    if (c.type === 'ask') this.assert(j)
    else requireThat(allowed(this.s, m) && !this.closing, '权限已变更')
    const labels = c.choices?.map(
      (k) =>
        this.s.rules.features.find((f) => f.key === k && f.public && allowed(this.s, m, f))?.name ||
        '已不可用'
    )
    const redirectDm = c.type === 'ask' && !m.dm && !!t && shouldRedirectNeedsYouToOwnerDm(this.s, t)
    if (redirectDm) {
      requireThat(
        this.s.identity.owner && typeof this.io.sendDirect === 'function',
        'Needs you 私聊定向推送不可用'
      )
      const groupName = await this.resolveRoomName(m).catch(() => undefined)
      const sourceMessageId = m.id || t.lastInputId || t.root
      const sourceUrl = feishuMessageLink(t.room, sourceMessageId)
      const dmTicket: Ticket = {
        ...c,
        targetDm: true,
        sourceGroupName: groupName,
        sourceRoom: t.room,
        sourceMessageId,
        sourceUrl
      }
      const card = ticketCard(dmTicket, '等待确认 · 来自群聊', labels)
      let d: Delivery
      try {
        d = await this.io.sendDirect!(this.s.identity.owner, card, token)
      } catch (e) {
        const msg = 'Needs you 私聊定向推送失败：' + reason(e)
        await this.db.edit((s) => {
          if (s.cards[token]) s.cards[token].state = 'closed'
          log(s, msg)
        })
        throw new Issue(msg)
      }
      await this.db.edit((s) => {
        const cardRec = s.cards[token]
        if (!cardRec) return
        cardRec.card = d.id
        cardRec.targetDm = true
        if (d.room) cardRec.targetRoom = d.room
        if (groupName) cardRec.sourceGroupName = groupName
        cardRec.sourceRoom = t.room
        cardRec.sourceMessageId = sourceMessageId
        cardRec.sourceUrl = sourceUrl
      })
      return
    }
    const f = t ? this.resolveTopicFeature(t) : this.resolveHintFeature(m, c.choices)
    const directDm = this.shouldSendDmDirect(m, t, f, c.choices)
    const directMainGroup = !directDm && this.shouldSendMainGroupDirect(m, t, f, j)
    const replyInThread = this.effectiveReplyInThread(m, t, f)
    const cardTitle = directDm
      ? '等待确认'
      : replyInThread
        ? '等待确认 · 请在原话题答复'
        : '等待确认 · 请引用回复答复'
    const card = ticketCard(c, cardTitle, labels, { replyInThread })
    let d: Delivery
    try {
      d = await this.sendOutbound(m, card, token, { topic: t, feature: f, choices: c.choices, job: j })
    } catch (e) {
      if (c.type === 'ask') {
        const msg = 'Needs you 交互卡片发送失败：' + reason(e)
        await this.db.edit((s) => {
          if (s.cards[token]) s.cards[token].state = 'closed'
          log(s, msg)
        })
        throw new Issue(msg)
      }
      throw e
    }
    await this.db.edit((s) => {
      s.cards[token].card = d.id
      if (!directDm && !directMainGroup && replyInThread && d.thread) s.jobs[j.id].input.thread ||= d.thread
      alias(s, s.jobs[j.id], d)
    })
  }
  private resolveQueueCardTarget(
    j: Job
  ): { targetState: 'running' | 'replied' | 'transferred'; card: Card } | undefined {
    const qc = j.queueCard
    if (!qc || qc.state === 'closed') return undefined
    const cardId = qc.cardId || this.s.cards[qc.token]?.card
    if (qc.state === 'transferred') {
      if (j.progress && cardId && j.progress === cardId) return undefined
      return {
        targetState: 'transferred',
        card: queueStatusCard('✓ 已转入独立会话并行处理', 'green')
      }
    }
    if (j.stage === 'done' || qc.state === 'replied') {
      return {
        targetState: 'replied',
        card: queueStatusCard(j.input.dm ? '✓ 已在主对话回复' : '✓ 已在主群回复', 'green')
      }
    }
    if (j.stage !== 'queued' || qc.state === 'running') {
      return {
        targetState: 'running',
        card: queueStatusCard(
          j.input.dm ? '已轮到处理中，完成后将回复到主对话…' : '已轮到处理中，完成后将回复到主群…',
          'blue'
        )
      }
    }
    return undefined
  }
  private async syncQueueCard(jobId: string) {
    if (this.closing) return
    let lock = this.queueCardPatchLocks.get(jobId)
    if (!lock) {
      lock = new Serial()
      this.queueCardPatchLocks.set(jobId, lock)
    }
    try {
      await lock.run(async () => {
        if (this.closing) return
        const j = this.s.jobs[jobId]
        const qc = j?.queueCard
        if (!j || !qc) return
        const cardId = qc.cardId || this.s.cards[qc.token]?.card
        if (!cardId) return
        const resolved = this.resolveQueueCardTarget(j)
        if (!resolved || qc.patchedState === resolved.targetState) return
        try {
          await this.io.patch(cardId, resolved.card)
          await this.db
            .edit((s) => {
              const cur = s.jobs[jobId]?.queueCard
              if (!cur) return
              cur.patchedState = resolved.targetState
              cur.patchAttempts = 0
              delete cur.nextPatchAt
              if (
                resolved.targetState === 'replied' &&
                (cur.state === 'waiting' || cur.state === 'running')
              ) {
                cur.state = 'replied'
              }
              if (s.cards[cur.token] && s.cards[cur.token].state === 'open') {
                s.cards[cur.token].state = 'closed'
              }
            })
            .catch(() => {})
        } catch {
          const now = this.clock()
          await this.db
            .edit((s) => {
              const cur = s.jobs[jobId]?.queueCard
              if (!cur) return
              const attempts = (cur.patchAttempts || 0) + 1
              cur.patchAttempts = attempts
              cur.nextPatchAt = now + Math.min(30000, 2000 * 2 ** Math.min(attempts - 1, 4))
              if (attempts === 1 || attempts === 8) {
                log(s, '排队提示卡状态更新待重试')
              }
            })
            .catch(() => {})
        }
      })
    } finally {
      const latest = this.s.jobs[jobId]
      const qc = latest?.queueCard
      const done =
        !latest ||
        ((latest.stage === 'done' || latest.stage === 'review') &&
          (!qc ||
            qc.state === 'closed' ||
            qc.patchedState === 'replied' ||
            qc.patchedState === 'transferred'))
      if (done) this.queueCardPatchLocks.delete(jobId)
    }
  }
  private async sendQueueCard(token: string) {
    const c = this.s.cards[token]
    const j = c ? this.s.jobs[c.job] : undefined
    const t = j ? this.s.topics[j.topic] : undefined
    if (
      this.closing ||
      !c ||
      c.type !== 'queue' ||
      c.state !== 'open' ||
      !j ||
      !t ||
      t.targetKind === 'session' ||
      j.stage !== 'queued' ||
      j.queueCard?.state !== 'waiting'
    ) {
      return
    }
    const card = queueNoticeCard(c, j.input.dm)
    let d: Delivery
    try {
      d = await this.io.reply(j.input, card, sendingKey(j, 'queue_card'), { replyInThread: true })
    } catch {
      await this.db
        .edit((s) => {
          if (s.cards[token]) s.cards[token].state = 'closed'
          if (s.jobs[j.id]?.queueCard) s.jobs[j.id].queueCard!.state = 'closed'
          log(s, '排队提示卡发送失败，任务仍继续排队处理')
        })
        .catch(() => {})
      return
    }
    await this.db.edit((s) => {
      const cardRec = s.cards[token]
      const jobRec = s.jobs[j.id]
      if (cardRec) cardRec.card = d.id
      if (jobRec?.queueCard) {
        jobRec.queueCard.cardId = d.id
        if (d.thread) jobRec.queueCard.threadId = d.thread
        jobRec.queueCard.patchedState ||= 'waiting'
        if (jobRec.stage === 'done' && jobRec.queueCard.state !== 'transferred') {
          jobRec.queueCard.state = 'replied'
          if (cardRec && cardRec.state === 'open') cardRec.state = 'closed'
        } else if (jobRec.stage !== 'queued' && jobRec.queueCard.state === 'waiting') {
          jobRec.queueCard.state = 'running'
          if (cardRec && cardRec.state === 'open') cardRec.state = 'closed'
        }
      }
      if (jobRec?.queueCard?.state !== 'transferred' && t.targetKind !== 'session') {
        s.queueFallbackThreads ||= {}
        const fb = {
          topicKey: j.topic,
          featureKey: t.key,
          bot: t.bot,
          room: j.input.room,
          dm: j.input.dm
        }
        s.queueFallbackThreads[ref(j.input, d.id)] = fb
        if (d.thread) s.queueFallbackThreads[ref(j.input, d.thread)] = fb
        const keys = Object.keys(s.queueFallbackThreads)
        if (keys.length > 300) {
          for (const k of keys.slice(0, keys.length - 300)) delete s.queueFallbackThreads[k]
        }
      }
    })
    await this.syncQueueCard(j.id)
  }
  private async finalizeQueueCard(jobId: string) {
    const j = this.s.jobs[jobId]
    const qc = j?.queueCard
    if (!qc || qc.state === 'transferred' || qc.state === 'closed') return
    await this.db
      .edit((s) => {
        const cur = s.jobs[jobId]
        if (cur?.queueCard && cur.queueCard.state !== 'transferred' && cur.queueCard.state !== 'closed') {
          cur.queueCard.state = 'replied'
          cur.queueCard.patchAttempts = 0
          delete cur.queueCard.nextPatchAt
        }
        if (s.cards[qc.token] && s.cards[qc.token].state === 'open') {
          s.cards[qc.token].state = 'closed'
        }
      })
      .catch(() => {})
    await this.syncQueueCard(jobId)
  }
  async receive(m: Incoming) {
    const now = this.clock()
    if (
      this.closing ||
      !identity(this.s, m) ||
      m.removed ||
      m.own ||
      !m.id ||
      !Number.isFinite(m.time) ||
      m.time < now - 24 * 60 * minute ||
      m.time > now + minute
    )
      return
    const isHuman = !m.isBotSender && (!m.senderType || m.senderType === 'user')
    const quoted = isHuman && m.parent && Object.values(this.s.cards).find((c) => c.card === m.parent)
    if (quoted) {
      if (quoted.type === 'ask' && quoted.state === 'open')
        return this.submit({ ...m, card: m.parent!, token: quoted.token, quote: m.text, form: {} })
      if (quoted.type !== 'ask' || quoted.state !== 'accepted') return
    }
    const normalEligible = isHuman && !m.mentionsOther && allowed(this.s, m)
    if (!normalEligible) {
      const aw = await this.handleAutoWatchCandidate(m)
      if (aw.matched) return aw.jobId
      if (isHuman && !m.mentionsOther) {
        let existingTopic = ''
        try {
          existingTopic = findTopic(this.s, m)
        } catch {}
        const bound = existingTopic ? this.s.topics[existingTopic] : undefined
        const boundFeat = bound
          ? this.s.rules.features.find((f) => f.key === bound.key)
          : undefined
        // Strict non-thread @Bot gate: in non-thread quote mode (replyInThread === false),
        // replying without @Bot must be silently ignored (never trigger, never send denial).
        if (!m.dm && !m.thread && !m.at && bound && !bound.autoWatchRuleId && bound.replyInThread === false) {
          return undefined
        }
        // Unauthorized regular member speaking WITHOUT @Bot inside a bound group topic:
        // stay silent (no denial) and buffer as untrusted ambient context for the next authorized turn.
        if (!m.dm && !m.at && bound && boundFeat?.enabled) {
          this.ambientBuffer.push(bound.bot, bound.thread || bound.root || existingTopic, m, now)
          return undefined
        }
        const explicit = m.dm || m.at || Boolean(bound)
        if (explicit) {
          const denial = bound
            ? (() => {
                if (!boundFeat)
                  return {
                    code: 'topic_removed:' + bound.key,
                    message: '⚠️ 暂时无法处理：该话题对应的 Bot 绑定已移除，请另开新话题。'
                  }
                if (!boundFeat.enabled)
                  return {
                    code: 'topic_disabled:' + bound.key,
                    message: `⚠️ 暂时无法处理：该话题对应的 Bot「${boundFeat.name}」已暂停。`
                  }
                return diagnoseAccessDenial(this.s, m)
              })()
            : diagnoseAccessDenial(this.s, m)
          if (denial) await this.replyDenial(m, denial)
        }
      }
      return undefined
    }
    let result
    try {
      result = await this.db.edit((s) => {
        if (this.closing || !identity(s, m) || !allowed(s, m)) return
        const existing = findTopic(s, m)
        const existingBound = existing ? s.topics[existing] : undefined
        const queueFb = !existing ? findQueueFallback(s, m) : undefined
        if (
          !m.dm &&
          !m.at &&
          (!(existing || (queueFb && m.thread)) ||
            (!m.thread &&
              existingBound &&
              !existingBound.autoWatchRuleId &&
              existingBound.replyInThread === false))
        ) {
          return { tryAutoWatch: true as const }
        }
        if (!m.dm && !m.at && existingBound && !permitted(s, existingBound, m)) {
          const bf = s.rules.features.find((f) => f.key === existingBound.key)
          if (bf?.enabled) {
            return {
              ambientBound: {
                bot: existingBound.bot,
                threadId: existingBound.thread || existingBound.root || existing
              }
            }
          }
        }
        if (!this.mark(s, m, m.id)) return
        s.checks.event = s.checks[eventKey(m)] = Date.now()
        if (m.actor === s.identity.owner && m.text === '/测试按钮') {
          const id = uid(),
            j: Job = { id, topic: '', stage: 'choose', input: m, start: Date.now() }
          s.jobs[id] = j
          return { ticket: ticket(s, j, 'probe') }
        }
        if (m.text === '/查看绑定' || m.text === '/新话题' || m.text === '/换机器人') {
          const t = s.topics[existing],
            f = t && s.rules.features.find((x) => x.key === t.key)
          return {
            hint: true,
            stop:
              m.text === '/查看绑定' && t && permitted(s, t, m) && f
                ? f.name + '  /' + f.alias + ' · ' + t.label
                : '请另开话题，用 /别名 选择 Orca Bot。'
          }
        }

        const slash = parseSlashCommand(s, m)
        if (slash?.cmd === 'solo') {
          const allowedList = s.rules.features.filter((f) => allowed(s, m, f))
          const override = !m.dm ? s.rules.overrides.find((o) => o.group === m.room) : undefined
          const targetKey =
            slash.explicitKey ||
            override?.defaultKey ||
            s.rules.fallback ||
            (allowedList.length === 1 ? allowedList[0].key : '')
          const targetFeat = targetKey ? allowedList.find((f) => f.key === targetKey) : undefined
          const botDisplayName = s.identity.name || targetFeat?.name || '机器人'
          if (!slash.rest && !m.files.length) {
            return {
              hint: true,
              stop: m.dm
                ? '请在 /solo 后输入具体问题，例如：/solo 帮我分析这段日志'
                : `请在 /solo 后输入具体问题，例如：@${botDisplayName} /solo 帮我分析这段日志`
            }
          }
          const nextMsg: Incoming = { ...m, text: slash.rest }
          return claim(s, nextMsg, slash.explicitKey, undefined, { forceIndependentThread: true })
        }

        if (slash?.cmd === 'new') {
          const allowedList = s.rules.features.filter((f) => allowed(s, m, f))
          const override = !m.dm ? s.rules.overrides.find((o) => o.group === m.room) : undefined
          const targetKey =
            slash.explicitKey ||
            existingBound?.key ||
            override?.defaultKey ||
            s.rules.fallback ||
            (allowedList.length === 1 ? allowedList[0].key : '')
          const targetFeat = targetKey ? allowedList.find((f) => f.key === targetKey) : undefined
          const botDisplayName = s.identity.name || targetFeat?.name || '机器人'

          // 1. Inside a non-bind independent thread (/solo, autoWatch, DM/Group independent thread):
          // allow resetting that thread's own Orca session without being blocked by group/global fixed bind.
          const isIndependentThread = Boolean(
            existingBound &&
              !existingBound.dmReuse &&
              !existingBound.groupShared &&
              existingBound.targetKind !== 'session' &&
              existingBound.strategy !== 'bind' &&
              (m.thread || existingBound.replyInThread !== false)
          )
          if (isIndependentThread && existingBound) {
            if (!m.dm && m.actor !== s.identity.owner) {
              return {
                hint: true,
                stop: `仅主人可重置本群会话，如需开独立会话请发 @${botDisplayName} /solo 问题`
              }
            }
            if (!permitted(s, existingBound, m) || (m.dm && m.actor !== existingBound.person)) {
              return { hint: true, stop: '⚠️ 暂无权限重置当前话题会话。' }
            }
            if (isTopicBusy(s, existing)) {
              return {
                hint: true,
                stop: m.dm
                  ? '当前会话还有任务处理中，请稍候完成后再发 /new 切换新会话。'
                  : `当前话题还有任务处理中，请稍后再试；如需立即开独立会话请发 @${botDisplayName} /solo 问题`
              }
            }
            resetTopicContextForNew(s, existing)
            if (!slash.rest && !m.files.length) {
              return {
                hint: true,
                stop: '已开启新会话，下一条将从全新对话开始。'
              }
            }
            const nextMsg: Incoming = { ...m, text: slash.rest }
            return claim(s, nextMsg, existingBound.key)
          }

          // 2. Fixed session enabled (DM, per-group, or group default) -> always block /new with clear guidance
          const resolvedPolicy = targetFeat
            ? effectiveFeaturePolicy(s, targetFeat, m.room, m.dm)
            : undefined
          if (resolvedPolicy?.policy.kind === 'bind') {
            return {
              fixedBindNew: {
                botId: targetFeat!.bot,
                chatId: resolvedPolicy.policy.chat,
                featureName: targetFeat!.name,
                scope:
                  resolvedPolicy.source === 'dm'
                    ? ('dm' as const)
                    : resolvedPolicy.source === 'global'
                      ? ('global' as const)
                      : ('group' as const)
              }
            }
          }
          if (!targetFeat && allowedList.length > 0) {
            const resolvedList = allowedList.map((f) => ({
              f,
              ...effectiveFeaturePolicy(s, f, m.room, m.dm)
            }))
            if (resolvedList.every((x) => x.policy.kind === 'bind')) {
              const firstBind = resolvedList[0]
              return {
                fixedBindNew: {
                  botId: firstBind.f.bot,
                  chatId: (firstBind.policy as { kind: 'bind'; chat: string }).chat,
                  featureName: firstBind.f.name,
                  scope:
                    firstBind.source === 'dm'
                      ? ('dm' as const)
                      : firstBind.source === 'global'
                        ? ('global' as const)
                        : ('group' as const)
                }
              }
            }
          }

          // 3. Group chat: strictly owner-only
          if (!m.dm && m.actor !== s.identity.owner) {
            return {
              hint: true,
              stop: `仅主人可重置本群会话，如需开独立会话请发 @${botDisplayName} /solo 问题`
            }
          }

          // 4. Group main-room shared slot (owner)
          if (!m.dm) {
            if (!targetFeat) {
              return {
                hint: true,
                stop: '请先指定 Bot 别名或设置默认 Bot 后再发 /new。'
              }
            }
            if (effectiveGroupReplyMode(targetFeat, m.room) !== 'quote') {
              if (!slash.rest && !m.files.length) {
                return {
                  hint: true,
                  stop: '当前群为独立话题模式，每次新 @ 机器人都会自动开启独立会话。'
                }
              }
              return claim(s, { ...m, text: slash.rest }, targetFeat.key)
            }
            const slot = groupSharedSlot(s.identity.app, targetFeat.key, targetFeat.bot, m.room)
            const rawActiveKey = s.groupSessions?.[slot]
            const activeKey =
              rawActiveKey && s.topics[rawActiveKey]?.targetKind !== 'session'
                ? rawActiveKey
                : undefined
            if (activeKey && isTopicBusy(s, activeKey)) {
              return {
                hint: true,
                stop: `当前本群会话还有任务处理中，请稍后再试；如需立即开独立会话请发 @${botDisplayName} /solo 问题`
              }
            }
            bumpSlotGeneration(s, slot)
            if (s.groupSessions) delete s.groupSessions[slot]
            if (!slash.rest && !m.files.length) {
              return {
                hint: true,
                stop: '已开启新会话，下一条将从全新对话开始。'
              }
            }
            return claim(s, { ...m, text: slash.rest }, targetFeat.key, undefined, {
              forceNewGroupSlot: true
            })
          }

          // 5. DM /new
          const dmFeatures = targetFeat ? [targetFeat] : allowedList
          for (const df of dmFeatures) {
            const slot = dmReuseSlot(df.key, m.room, m.actor)
            const rawActiveKey = s.dmSessions?.[slot]
            const activeKey =
              rawActiveKey && s.topics[rawActiveKey]?.targetKind !== 'session'
                ? rawActiveKey
                : undefined
            if (activeKey && isTopicBusy(s, activeKey)) {
              return {
                hint: true,
                stop: '当前会话还有任务处理中，请稍候完成后再发 /new 切换新会话。'
              }
            }
          }
          let cleared = false
          const anyReuse = dmFeatures.some((f) => effectiveDmSessionMode(f) === 'reuse')
          for (const df of dmFeatures) {
            const slot = dmReuseSlot(df.key, m.room, m.actor)
            bumpSlotGeneration(s, slot)
            if (s.dmSessions?.[slot]) {
              delete s.dmSessions[slot]
              cleared = true
            }
          }
          if (!slash.rest && !m.files.length) {
            return {
              hint: true,
              stop: anyReuse
                ? '已开启新会话，下一条将从全新对话开始。'
                : cleared
                  ? '已重置私聊会话。'
                  : '当前为独立话题模式，每条新私聊已自动开启独立会话。'
            }
          }
          return claim(s, { ...m, text: slash.rest }, targetFeat?.key, undefined, {
            forceNewDmTopic: true
          })
        }
        if (
          Object.values(s.jobs).some(
            (j) =>
              j.stage === 'choose' &&
              j.input.room === m.room &&
              ((m.root || m.id) === (j.input.root || j.input.id) ||
                (m.thread && m.thread === j.input.thread))
          )
        )
          return
        return claim(s, m)
      })
    } catch (e) {
      await this.issue('', e, true, { input: m })
      return
    }
    if (!result) return
    if ('ambientBound' in result && result.ambientBound) {
      this.ambientBuffer.push(result.ambientBound.bot, result.ambientBound.threadId, m, now)
      return undefined
    }
    if ('tryAutoWatch' in result) {
      return this.handleAutoWatchCandidate(m)
    }
    if ('fixedBindNew' in result) {
      if (!result.fixedBindNew) return
      const { botId, chatId, scope } = result.fixedBindNew
      let chatName = ''
      try {
        const list = await this.bot.chats(botId)
        chatName = list.find((c) => c.id === chatId)?.name || ''
      } catch {}
      const prefix =
        scope === 'dm'
          ? '当前私聊已绑定固定会话'
          : scope === 'group'
            ? '当前群已绑定固定会话'
            : '当前已绑定固定会话'
      const msg = chatName
        ? `${prefix}「${chatName}」，无法通过 /new 切换新会话，如需更换请在插件配置中调整。`
        : `${prefix}，无法通过 /new 切换新会话，如需更换请在插件配置中调整。`
      await this.sendOutbound(m, msg, uid()).catch(() =>
        this.issue('', new Issue('提示未能投递'), true, { input: m })
      )
      return
    }
    if (result.stop) {
      if (result.hint && allowed(this.s, m))
        await this.sendOutbound(m, result.stop, uid()).catch(() =>
          this.issue('', new Issue('提示未能投递'), true, { input: m })
        )
      return
    }
    if (result.ticket)
      await this.sendCard(result.ticket).catch((e) => this.issue(this.s.cards[result.ticket!].job, e))
    if (result.id) {
      const j = this.s.jobs[result.id]
      try {
        this.assert(j)
        if (this.s.grants === null || this.s.grants.includes('im:message.reactions:write_only'))
          await this.io.react(m, 'OK')
      } catch {}
      if ('queueTicket' in result && result.queueTicket) {
        await this.sendQueueCard(result.queueTicket).catch(() => {})
      }
    }
    return result.id
  }
  private async replyDenial(m: Incoming, denial: { code: string; message: string }) {
    const now = this.clock()
    const freshMsg = await this.db.edit((s) => {
      if (this.closing || !identity(s, m)) return false
      return this.mark(s, m, m.id)
    })
    if (!freshMsg) return
    const coolKey = hash('deny', m.room, m.actor, denial.code)
    if ((this.denyNoticeUntil.get(coolKey) || 0) > now) return
    this.denyNoticeUntil.set(coolKey, now + 30_000)
    if (this.denyNoticeUntil.size > 500) {
      for (const [k, until] of this.denyNoticeUntil) {
        if (until <= now) this.denyNoticeUntil.delete(k)
      }
    }
    await this.sendOutbound(m, denial.message, hash('deny-reply', m.id).slice(0, 32)).catch(() => {})
  }
  private async handleAutoWatchCandidate(
    m: Incoming
  ): Promise<{ matched: true; jobId?: string } | { matched: false }> {
    if (m.dm || !m.room) return { matched: false }
    const diagnosis = diagnoseAutoWatchMatch(
      this.s,
      m,
      this.managedIds(),
      this.knownIdentities()
    )
    if (diagnosis.matched) {
      const jobId = await this.enqueueAutoWatch(m, diagnosis.matched.feature, diagnosis.matched.rule)
      return { matched: true, jobId }
    }
    if (diagnosis.watched || m.source === 'poll') {
      await this.logAutoWatch({
        source: m.source === 'poll' ? 'poll' : 'ws',
        messageId: m.id,
        chatId: m.room,
        senderType: m.senderType || (m.isBotSender ? 'app' : 'user'),
        ruleName: diagnosis.ruleName,
        result: 'skipped:' + diagnosis.reason
      })
    }
    return { matched: false }
  }
  private async enqueueAutoWatch(m: Incoming, feature: Feature, rule: AutoWatchRule) {
    const now = this.clock()
    const source: 'ws' | 'poll' = m.source === 'poll' ? 'poll' : 'ws'
    const senderType = m.senderType || (m.isBotSender ? 'app' : 'user')
    const contentSource = m.text.trim() || m.files.map((f) => f.name).join(' ')
    const fp = extractFingerprint(m.room, contentSource)
    const bucketKey = hash('aw-bucket', feature.key, rule.id, fp)
    const isEscalated = matchesAnyPattern(m.text, rule.escalatePatterns)

    const existingBucket = this.debounceBuckets.get(bucketKey)
    if (existingBucket) {
      const freshEvent = await this.db.edit((s) => this.mark(s, m, m.id))
      if (!freshEvent) {
        await this.logAutoWatch({
          source,
          messageId: m.id,
          chatId: m.room,
          senderType,
          ruleName: rule.name,
          result: 'skipped:duplicate'
        })
        return
      }
      existingBucket.count++
      existingBucket.lastAt = Math.max(existingBucket.lastAt, m.time)
      existingBucket.lastMsg = m
      existingBucket.escalated = existingBucket.escalated || isEscalated
      if (m.text.trim() && existingBucket.samples.length < 3) {
        existingBucket.samples.push(m.text.trim().slice(0, 400))
      }
      await this.logAutoWatch({
        source,
        messageId: m.id,
        chatId: m.room,
        senderType,
        ruleName: rule.name,
        result: 'merged'
      })
      return
    }

    const cd = this.s.autoWatchState?.cooldowns?.[bucketKey]
    let brokeCooldown = false
    let suppressedBefore = 0
    if (rule.cooldownMin > 0 && cd && now < cd.until) {
      if (isEscalated && !cd.escalated) {
        brokeCooldown = true
        suppressedBefore = cd.suppressedCount || 0
      } else {
        const freshCooldownEvent = await this.db.edit((s) => {
          if (!this.mark(s, m, m.id)) return false
          s.autoWatchState ||= { cooldowns: {}, hourly: {} }
          const cur = s.autoWatchState.cooldowns[bucketKey]
          if (cur) {
            cur.suppressedCount = (cur.suppressedCount || 0) + 1
            cur.lastSuppressedAt = now
          }
          log(
            s,
            formatAutoWatchLog({
              source,
              messageId: m.id,
              chatId: m.room,
              senderType,
              ruleName: rule.name,
              result: 'skipped:cooldown'
            })
          )
          return true
        })
        if (!freshCooldownEvent) {
          await this.logAutoWatch({
            source,
            messageId: m.id,
            chatId: m.room,
            senderType,
            ruleName: rule.name,
            result: 'skipped:duplicate'
          })
        }
        return
      }
    }

    const freshEvent = await this.db.edit((s) => this.mark(s, m, m.id))
    if (!freshEvent) {
      await this.logAutoWatch({
        source,
        messageId: m.id,
        chatId: m.room,
        senderType,
        ruleName: rule.name,
        result: 'skipped:duplicate'
      })
      return
    }

    const bucket: DebounceBucket = {
      key: bucketKey,
      featureKey: feature.key,
      ruleId: rule.id,
      ruleName: rule.name,
      room: m.room,
      fingerprint: fp,
      firstMsg: m,
      lastMsg: m,
      count: 1,
      firstAt: m.time,
      lastAt: m.time,
      flushAt: now + rule.debounceSec * 1000,
      escalated: isEscalated,
      brokeCooldown,
      suppressedBefore,
      samples: m.text.trim() ? [m.text.trim().slice(0, 400)] : []
    }
    this.debounceBuckets.set(bucketKey, bucket)
    await this.logAutoWatch({
      source,
      messageId: m.id,
      chatId: m.room,
      senderType,
      ruleName: rule.name,
      result: 'enqueued'
    })
    if (rule.debounceSec === 0) {
      this.debounceBuckets.delete(bucketKey)
      return this.triggerAutoWatchBucket(bucket, now)
    }
    return undefined
  }
  async pollAutoWatch(now = this.clock()) {
    if (
      this.closing ||
      !this.io.pollRoomBotMessages ||
      !this.s.identity.owner ||
      !this.s.identity.tenant ||
      !this.s.identity.app
    ) {
      return
    }
    const chatIds = collectPollableAutoWatchChatIds(this.s)
    const activeSet = new Set(chatIds)
    for (const [room, st] of this.autoWatchPollRooms) {
      if (!activeSet.has(room) && !st.inFlight) this.autoWatchPollRooms.delete(room)
    }
    if (this.polledMessageIds.size > 0) {
      for (const [msgId, ts] of this.polledMessageIds) {
        if (now - ts > AUTO_WATCH_POLL_SEEN_TTL_MS || this.polledMessageIds.size > 500) {
          this.polledMessageIds.delete(msgId)
        }
      }
    }
    if (!chatIds.length) return

    const managed = this.managedIds()
    const known = this.knownIdentities()
    for (const chatId of chatIds) {
      if (this.closing) return
      let roomState = this.autoWatchPollRooms.get(chatId)
      if (!roomState) {
        // Establish startup/enable baseline watermark so pre-existing historical messages are never replayed.
        roomState = {
          watchStartedAtMs: now,
          watermarkMs: now,
          nextPollAt: now + AUTO_WATCH_POLL_INTERVAL_MS,
          inFlight: false,
          consecutiveErrors: 0
        }
        this.autoWatchPollRooms.set(chatId, roomState)
        continue
      }
      if (roomState.inFlight || now < roomState.nextPollAt) continue
      roomState.inFlight = true
      try {
        const startTimeSec = Math.max(
          0,
          Math.floor(roomState.watermarkMs / 1000) - AUTO_WATCH_POLL_OVERLAP_SEC
        )
        const fetched = await this.io.pollRoomBotMessages(chatId, startTimeSec, {
          pageSize: 20,
          tenant: this.s.identity.tenant,
          managedIds: managed,
          knownIdentities: known
        })
        roomState.consecutiveErrors = 0
        roomState.nextPollAt = this.clock() + AUTO_WATCH_POLL_INTERVAL_MS
        const ordered = [...fetched].sort((a, b) => a.time - b.time || a.id.localeCompare(b.id))
        let maxTime = roomState.watermarkMs
        for (const msg of ordered) {
          if (this.closing) break
          if (!Number.isFinite(msg.time) || msg.time < roomState.watchStartedAtMs) continue
          maxTime = Math.max(maxTime, msg.time)
          if (this.polledMessageIds.has(msg.id)) continue
          this.polledMessageIds.set(msg.id, now)
          if (isManagedSelfMessage(msg, managed)) {
            await this.logAutoWatch({
              source: 'poll',
              messageId: msg.id,
              chatId,
              senderType: msg.senderType || 'app',
              result: 'skipped:managed_bot'
            })
            continue
          }
          if (this.s.seen[hash('msg', msg.id)]) {
            await this.logAutoWatch({
              source: 'poll',
              messageId: msg.id,
              chatId,
              senderType: msg.senderType || 'app',
              result: 'skipped:duplicate'
            })
            continue
          }
          await this.receive(msg.source === 'poll' ? msg : { ...msg, source: 'poll' })
        }
        roomState.watermarkMs = maxTime
      } catch (err) {
        roomState.consecutiveErrors++
        const backoffMs =
          roomState.consecutiveErrors === 1
            ? AUTO_WATCH_POLL_BACKOFF_BASE_MS
            : AUTO_WATCH_POLL_BACKOFF_MAX_MS
        roomState.nextPollAt = this.clock() + backoffMs
        const code = err instanceof FeishuApiError ? String(err.code) : 'network'
        await this.logAutoWatch({
          source: 'poll',
          chatId,
          result: 'poll_error',
          detail: 'code=' + code
        })
      } finally {
        roomState.inFlight = false
        if (!activeSet.has(chatId)) this.autoWatchPollRooms.delete(chatId)
      }
    }
  }
  async flushAutoWatch(now = this.clock()) {
    if (this.closing || !this.debounceBuckets.size) return
    const ready: DebounceBucket[] = []
    for (const [k, b] of this.debounceBuckets) {
      if (now >= b.flushAt) {
        this.debounceBuckets.delete(k)
        ready.push(b)
      }
    }
    for (const bucket of ready) {
      if (this.closing) return
      await this.triggerAutoWatchBucket(bucket, now).catch((e) =>
        this.issue('', e, false, { input: bucket.firstMsg })
      )
    }
  }
  private async triggerAutoWatchBucket(bucket: DebounceBucket, now = this.clock()) {
    const source: 'ws' | 'poll' = bucket.firstMsg.source === 'poll' ? 'poll' : 'ws'
    const senderType =
      bucket.firstMsg.senderType || (bucket.firstMsg.isBotSender ? 'app' : 'user')
    const result = await this.db.edit((s) => {
      if (this.closing) return undefined
      const f = s.rules.features.find((x) => x.key === bucket.featureKey && x.enabled)
      const rule = f?.autoWatch?.find((r) => r.id === bucket.ruleId && r.enabled)
      if (!f || !rule || !rule.chatIds.includes(bucket.room)) {
        log(
          s,
          formatAutoWatchLog({
            source,
            messageId: bucket.firstMsg.id,
            chatId: bucket.room,
            senderType,
            ruleName: bucket.ruleName,
            result: 'skipped:rule_disabled'
          })
        )
        return undefined
      }

      const activeInRoom = Object.values(s.jobs).filter(
        (j) =>
          !!j.autoWatch &&
          j.input.room === bucket.room &&
          j.stage !== 'done' &&
          j.stage !== 'review'
      ).length
      if (activeInRoom >= rule.maxConcurrent) {
        log(
          s,
          formatAutoWatchLog({
            source,
            messageId: bucket.firstMsg.id,
            chatId: bucket.room,
            senderType,
            ruleName: rule.name,
            result: 'skipped:max_concurrent',
            detail: `单群并发上限(${rule.maxConcurrent})`
          })
        )
        return undefined
      }

      s.autoWatchState ||= { cooldowns: {}, hourly: {} }
      const recentHourly = (s.autoWatchState.hourly[bucket.room] || []).filter(
        (ts) => ts > now - 60 * minute
      )
      if (recentHourly.length >= rule.maxPerHour) {
        s.autoWatchState.hourly[bucket.room] = recentHourly
        log(
          s,
          formatAutoWatchLog({
            source,
            messageId: bucket.firstMsg.id,
            chatId: bucket.room,
            senderType,
            ruleName: rule.name,
            result: 'skipped:max_per_hour',
            detail: `每小时上限(${rule.maxPerHour})`
          })
        )
        return undefined
      }
      s.autoWatchState.hourly[bucket.room] = [...recentHourly, now]
      if (rule.cooldownMin > 0) {
        s.autoWatchState.cooldowns[bucket.key] = {
          until: now + rule.cooldownMin * minute,
          escalated: bucket.escalated,
          suppressedCount: 0,
          lastTriggeredAt: now
        }
      } else {
        delete s.autoWatchState.cooldowns[bucket.key]
      }
      s.checks.event = now
      const aw: AutoWatchPayload = {
        ruleId: rule.id,
        ruleName: rule.name,
        fingerprint: bucket.fingerprint,
        mergedCount: bucket.count,
        firstAt: bucket.firstAt,
        lastAt: bucket.lastAt,
        ...(bucket.suppressedBefore ? { suppressedBefore: bucket.suppressedBefore } : {}),
        ...(bucket.brokeCooldown ? { brokeCooldown: true } : {}),
        ...(rule.instructionPrompt ? { instructionPrompt: rule.instructionPrompt } : {}),
        allowLowNoiseReaction: rule.allowLowNoiseReaction,
        needsYouToOwnerDm: rule.needsYouToOwnerDm,
        ...(bucket.samples.length > 1 ? { samples: bucket.samples } : {})
      }
      const claimed = claimAutoWatch(s, bucket.firstMsg, f, rule, aw, now)
      log(
        s,
        formatAutoWatchLog({
          source,
          messageId: bucket.firstMsg.id,
          chatId: bucket.room,
          senderType,
          ruleName: rule.name,
          result: 'dispatched'
        })
      )
      return {
        ...claimed,
        allowLowNoiseReaction: rule.allowLowNoiseReaction
      }
    })
    if (!result?.id) return undefined
    if (!result.allowLowNoiseReaction) {
      const j = this.s.jobs[result.id]
      try {
        this.assert(j)
        if (this.s.grants === null || this.s.grants.includes('im:message.reactions:write_only'))
          await this.io.react(bucket.firstMsg, 'OK')
      } catch {}
    }
    return result.id
  }
  private mark(s: State, x: IdentityEvent, msg?: string) {
    const keys = [hash('event', x.event), ...(msg ? [hash('msg', msg)] : [])]
    if (keys.some((k) => s.seen[k])) return false
    keys.forEach((k) => (s.seen[k] = Date.now()))
    return true
  }
  check(c: Ticket, x: Click, s = this.s) {
    const j = s.jobs[c.job],
      m = j?.input,
      t = j ? s.topics[j.topic] : undefined,
      f = t ? s.rules.features.find((v) => v.key === t.key && v.bot === t.bot) : undefined
    if (c.type === 'queue') {
      if (!t || t.targetKind === 'session') return false
      const actorOk = Boolean(x.actor && m && (x.actor === m.actor || x.actor === s.identity.owner))
      const nonceOk = !c.nonce || !x.nonce || x.nonce === c.nonce
      return !!(
        m &&
        actorOk &&
        nonceOk &&
        x.card &&
        x.card === c.card &&
        x.room === m.room &&
        m.dm === x.dm &&
        identity(s, x) &&
        c.expires > this.clock() &&
        (!x.thread || !j.queueCard?.threadId || x.thread === j.queueCard.threadId)
      )
    }
    if (c.type === 'ask' && c.targetDm) {
      return !!(
        m &&
        t &&
        f &&
        x.actor &&
        x.actor === s.identity.owner &&
        x.dm &&
        x.card &&
        x.card === c.card &&
        (!c.targetRoom || x.room === c.targetRoom) &&
        identity(s, x) &&
        c.expires > this.clock() &&
        permitted(s, t, { room: t.room, dm: t.dm, actor: s.identity.owner })
      )
    }
    const confirmMode = f ? effectiveGroupConfirmMode(f) : 'group_owner_and_requester'
    const groupActorCanConfirm =
      confirmMode === 'group_authorized'
        ? true
        : confirmMode === 'owner_dm'
          ? x.actor === s.identity.owner
          : x.actor === s.identity.owner || x.actor === m.actor
    const askAllowed =
      c.type === 'ask' &&
      !!t &&
      !!f &&
      permitted(s, t, x) &&
      (m.dm ? m.actor === x.actor : groupActorCanConfirm)
    return !!(
      m &&
      x.actor &&
      x.card &&
      x.card === c.card &&
      x.room === m.room &&
      m.dm === x.dm &&
      (!m.dm || m.actor === x.actor) &&
      identity(s, x) &&
      (c.type === 'ask' ? askAllowed : allowed(s, x) && m.actor === x.actor) &&
      c.expires > this.clock() &&
      (!x.thread ||
        (t?.targetKind !== 'session' && t?.dmReuse && m.dm && !m.thread) ||
        x.thread === m.thread ||
        ((t?.targetKind === 'session' || !t?.dmReuse) && x.thread === t?.thread))
    )
  }
  async submitDetailed(x: Click): Promise<ClickOutcome> {
    if (this.closing || !Object.hasOwn(this.s.cards, x.token)) return false
    const c = this.s.cards[x.token]
    if (c.type === 'queue') {
      const j0 = this.s.jobs[c.job]
      const m0 = j0?.input
      if (
        !m0 ||
        !x.actor ||
        !x.card ||
        x.card !== c.card ||
        x.room !== m0.room ||
        m0.dm !== x.dm ||
        !identity(this.s, x)
      ) {
        return { ok: false, type: 'warning', toast: '无法操作，卡片状态无效' }
      }
      if (c.nonce && x.nonce && x.nonce !== c.nonce) {
        return { ok: false, type: 'warning', toast: '卡片校验未通过' }
      }
      if (x.actor !== m0.actor && x.actor !== this.s.identity.owner) {
        return { ok: false, type: 'warning', toast: '仅原提问人或主人可操作转出' }
      }
      if (c.expires <= this.clock()) {
        return { ok: false, type: 'warning', toast: '该排队卡片已过期' }
      }
      const outcome = await this.db.edit((s) => {
        const k = s.cards[x.token]
        const j = k ? s.jobs[k.job] : undefined
        const oldTopic = j ? s.topics[j.topic] : undefined
        if (this.closing || !k || !j || !oldTopic || oldTopic.targetKind === 'session') {
          if (oldTopic?.targetKind === 'session') {
            if (k && k.state === 'open') k.state = 'closed'
            if (j?.queueCard && j.queueCard.state === 'waiting') j.queueCard.state = 'closed'
          }
          return { action: 'invalid' as const }
        }
        if (!this.mark(s, x)) {
          return { action: 'duplicate' as const }
        }
        const canTransfer =
          j.stage === 'queued' &&
          !this.running.has(j.id) &&
          k.state === 'open' &&
          j.queueCard?.state === 'waiting'
        if (!canTransfer) {
          if (k.state === 'open') k.state = 'closed'
          const alreadyTransferred = j.queueCard?.state === 'transferred'
          const alreadyDone = j.stage === 'done'
          const text = alreadyTransferred
            ? '✓ 已转入独立会话并行处理'
            : alreadyDone
              ? j.input.dm
                ? '✓ 已在主对话回复'
                : '✓ 已在主群回复'
              : '已开始处理，无需重复转出'
          return {
            action: 'late' as const,
            cardId: j.queueCard?.cardId || k.card,
            text,
            tone: (alreadyDone || alreadyTransferred ? 'green' : 'blue') as 'green' | 'blue',
            skipPatch: alreadyTransferred
          }
        }
        const f = s.rules.features.find((v) => v.key === oldTopic.key && v.bot === oldTopic.bot)
        if (!f || !f.enabled || !permitted(s, oldTopic, j.input)) {
          k.state = 'closed'
          return { action: 'denied' as const }
        }
        const cardId = j.queueCard?.cardId || k.card
        const threadId = j.queueCard?.threadId || x.thread
        const newTopicKey = ref(j.input, 'qthread:' + j.id)
        const now = this.clock()
        const newTopic: Topic = {
          root: j.input.id,
          key: f.key,
          bot: f.bot,
          room: j.input.room,
          thread: threadId,
          dm: j.input.dm,
          replyInThread: true,
          forcedThread: true,
          person: j.input.actor,
          strategy: 'new',
          version: s.revision,
          policyVersion: s.revision,
          cursor: 0,
          seen: [],
          label: '独立会话 ' + (Object.keys(s.topics).length + 1),
          lastInputId: j.input.id,
          lastActiveAt: now,
          jobTags: [marker(j.id)]
        }
        s.topics[newTopicKey] = newTopic
        s.refs[ref(j.input, j.input.id)] = newTopicKey
        if (cardId) s.refs[ref(j.input, cardId)] = newTopicKey
        if (threadId) s.refs[ref(j.input, threadId)] = newTopicKey
        if (s.queueFallbackThreads) {
          if (cardId) delete s.queueFallbackThreads[ref(j.input, cardId)]
          if (threadId) delete s.queueFallbackThreads[ref(j.input, threadId)]
        }
        j.topic = newTopicKey
        j.policy = { kind: 'new' }
        j.forceIndependentThread = true
        if (threadId) j.input.thread = threadId
        j.queueCard!.state = 'transferred'
        if (effectiveReplyMode(f) !== '简洁文本' && cardId) {
          j.progress = cardId
          j.queueCard!.patchedState = 'transferred'
        }
        k.state = 'accepted'
        k.actor = x.actor
        k.at = now
        return {
          action: 'transferred' as const,
          cardId,
          replyMode: effectiveReplyMode(f),
          feature: structuredClone(f),
          topic: structuredClone(newTopic),
          job: structuredClone(j)
        }
      })
      if (outcome.action === 'transferred') {
        if (outcome.cardId) {
          if (outcome.replyMode === '简洁文本') {
            await this.syncQueueCard(outcome.job.id)
          } else {
            const patchCard = statusCard(outcome.feature, outcome.topic, outcome.job, '正在思考…')
            await this.io.patch(outcome.cardId, patchCard).catch(() => {})
          }
        }
        return { ok: true, type: 'info', toast: '已转入独立会话并行处理' }
      }
      if (outcome.action === 'late') {
        if (outcome.cardId && !outcome.skipPatch) {
          await this.io.patch(outcome.cardId, queueStatusCard(outcome.text, outcome.tone)).catch(() => {})
        }
        return { ok: false, type: 'info', toast: outcome.text }
      }
      if (outcome.action === 'duplicate') {
        return { ok: false, type: 'info', toast: '请勿重复点击' }
      }
      return { ok: false, type: 'warning', toast: '权限或任务状态已变化，无法转出' }
    }
    const ok = await this.submit(x)
    return ok
  }
  async submit(x: Click) {
    if (this.closing || !Object.hasOwn(this.s.cards, x.token)) return false
    const c = this.s.cards[x.token]
    if (c.type === 'queue') {
      const res = await this.submitDetailed(x)
      return typeof res === 'boolean' ? res : res.ok
    }
    if (c.state !== 'open' || !this.check(c, x)) return false
    let answer = ''
    let queueTicket: string | undefined
    try {
      if (c.type === 'ask') answer = decode(c, x)
      const ok = await this.db.edit((s) => {
        const k = s.cards[x.token],
          j = s.jobs[k.job]
        if (
          this.closing ||
          k.state !== 'open' ||
          !this.check(k, x, s) ||
          !this.mark(s, x, x.quote ? (x as any).id : undefined)
        )
          return false
        if (k.type === 'choose') {
          const key = k.choices?.[x.pick ?? -1]
          requireThat(
            key && s.rules.features.some((f) => f.key === key && f.public && allowed(s, x, f)),
            '候选已变化'
          )
          requireThat(!findTopic(s, j.input), '原问题已经绑定')
          const r = claim(
            s,
            j.input,
            key,
            j.id,
            j.forceIndependentThread ? { forceIndependentThread: true } : undefined
          )
          requireThat(r.id, '候选已不可用')
          if ('queueTicket' in r && r.queueTicket) queueTicket = r.queueTicket
          alias(s, s.jobs[j.id], { id: k.card! })
          const chosenName = s.rules.features.find((f) => f.key === key)!.name
          k.state = 'accepted'
          k.receipt = '已选择 · ' + chosenName
          k.answerSummary = chosenName
        } else if (k.type === 'probe') {
          requireThat(!x.quote && x.actor === s.identity.owner, '仅本人能验证')
          k.state = 'accepted'
          k.receipt = '已收到本人点击 · 卡片回传正常'
          finish(j)
        } else {
          requireThat(j.stage === 'asking', '问题已关闭')
          k.state = 'locked'
          k.digest = hash(answer)
          k.nonce = 'ACK-' + uid().replaceAll('-', '')
          const summary = formatAnswerSummary(answer, k.q)
          if (summary) k.answerSummary = summary
          j.stage = 'answering'
          delete j.request
        }
        k.actor = x.actor
        k.at = Date.now()
        return true
      })
      if (!ok) return false
      if (c.type === 'ask') await this.forward(x, answer)
      else {
        await this.ack(x.token)
        if (queueTicket) await this.sendQueueCard(queueTicket).catch(() => {})
      }
      return true
    } catch {
      return false
    }
  }
  private async forward(x: Click, answer: string) {
    const token = x.token,
      c = this.s.cards[token],
      j = this.s.jobs[c.job],
      t = this.s.topics[j.topic]
    this.committing.add(j.id)
    try {
      if (!(await this.bot.current(t, c.q!))) {
        await this.db.edit((s) => {
          s.cards[token].state = 'closed'
          s.jobs[j.id].stage = 'running'
          delete s.jobs[j.id].request
          log(s, '问题版本已改变，旧卡失效')
        })
        if (c.targetDm && c.card && !c.sent) {
          await this.io
            .patch(
              c.card,
              ticketCard(
                { ...c, answerSummary: undefined, receipt: '该轮待确认已更新，旧卡片已失效' },
                '状态更新'
              )
            )
            .catch(() => {})
        }
        return
      }
      if (!this.check(c, x) || this.closing) {
        await this.db.edit((s) => {
          s.cards[token].state = 'open'
          s.jobs[j.id].stage = 'asking'
        })
        return
      }
      const r = await this.bot.relay(t, c.q!, answer, c.nonce!, j.id, () =>
        requireThat(!this.closing && this.check(c, x), '答复权限已变化')
      )
      await this.db.edit((s) => {
        s.jobs[j.id].request = r.request
      })
    } catch {
      await this.issue(j.id, new Issue('答复写入待核对，禁止再次提交'), false)
    } finally {
      this.committing.delete(j.id)
    }
  }
  private async ack(token: string) {
    const c = this.s.cards[token],
      j = this.s.jobs[c.job]
    if (!c.card || !c.receipt || c.sent || this.closing) return
    if (c.type === 'ask') this.assert(j, c.targetDm ? this.s.identity.owner : c.actor)
    else if (!allowed(this.s, j.input)) return
    await this.io.patch(c.card, ticketCard(c, '处理回执'))
    await this.db.edit((s) => {
      s.cards[token].sent = true
      if (c.type === 'probe') s.checks.callback = Date.now()
    })
  }
  // Exactly one active job for each topic and for each dedicated Chat. A deferred poll holds its place.
  async tick() {
    if (this.closing) return
    await this.flushAutoWatch()
    const now = this.clock(),
      topics = new Set<string>(),
      chats = new Set<string>(),
      slots = new Set<string>(),
      batch: Promise<void>[] = [],
      queueSyncs: Promise<void>[] = []
    for (const j of Object.values(this.s.jobs)) {
      const qc = j.queueCard
      if (qc && qc.state !== 'closed' && (qc.patchAttempts || 0) < 8) {
        const cardId = qc.cardId || this.s.cards[qc.token]?.card
        const resolved = cardId ? this.resolveQueueCardTarget(j) : undefined
        if (
          resolved &&
          qc.patchedState !== resolved.targetState &&
          (!qc.nextPatchAt || qc.nextPatchAt <= now)
        ) {
          queueSyncs.push(this.syncQueueCard(j.id))
        }
      }
      if (j.stage === 'done' || j.stage === 'review') continue
      const topicObj = this.s.topics[j.topic]
      const chat = topicObj?.chat
      const slot = topicObj?.targetKind === 'session' ? undefined : topicObj?.slotKey
      if (
        (j.topic && topics.has(j.topic)) ||
        (chat && chats.has(chat)) ||
        (slot && slots.has(slot))
      )
        continue
      if (j.topic) topics.add(j.topic)
      if (chat) chats.add(chat)
      if (slot) slots.add(slot)
      if (
        this.running.has(j.id) ||
        this.committing.has(j.id) ||
        (chat && this.watchingChats.has(chat)) ||
        (j.retry && j.retry > now)
      )
        continue
      const pending = cards(this.s, j).find((c) => c.state === 'open')
      if (j.stage === 'choose' && pending && pending.expires > now) continue
      this.running.add(j.id)
      batch.push(this.step(j.id).finally(() => this.running.delete(j.id)))
      if (batch.length >= 8) break
    }
    await Promise.all([...batch, ...queueSyncs])
  }
  async maintain() {
    const now = this.clock()
    for (const c of Object.values(this.s.cards)) {
      if (c.receipt && !c.sent && this.s.jobs[c.job]?.stage !== 'review' && now - c.at! < 30 * minute)
        await this.ack(c.token).catch(() => {})
    }
    const dueDirs: { id: string; dir?: string }[] = []
    for (const j of Object.values(this.s.jobs)) {
      const expired = typeof j.cleanAfter === 'number' && j.cleanAfter <= now
      const purgingWithDir =
        j.stage === 'done' &&
        now - j.start > 26 * 60 * minute &&
        !cards(this.s, j).length &&
        !!j.dir
      if (expired || purgingWithDir) {
        dueDirs.push({ id: j.id, dir: j.dir })
      }
    }
    if (dueDirs.length) {
      await Promise.all(
        dueDirs.map(({ id, dir }) =>
          clean(id, dir ? { dirSlug: dir } : undefined).catch(() => {})
        )
      )
    }
    const cleanedIds = new Set(dueDirs.map((x) => x.id))
    await this.db.edit((s) => {
      for (const id of cleanedIds) {
        const j = s.jobs[id]
        if (!j) continue
        if (typeof j.cleanAfter !== 'number' || j.cleanAfter <= now) {
          delete j.cleanAfter
          delete j.dir
        }
      }
      for (const [key, v] of Object.entries(s.seen)) if (v < now - 25 * 60 * minute) delete s.seen[key]
      for (const [k, c] of Object.entries(s.cards))
        if (c.expires < now - 24 * 60 * minute && s.jobs[c.job]?.stage === 'done') delete s.cards[k]
      for (const [k, j] of Object.entries(s.jobs)) {
        if (j.stage === 'done' && now - j.start > 26 * 60 * minute && !cards(s, j).length)
          delete s.jobs[k]
        else if (j.stage === 'review' && now - j.start > 24 * 60 * minute) {
          j.input.text = ''
          j.input.files = []
          delete j.reply
          delete j.policy
          delete j.replay
        }
      }
      if (s.autoWatchState) {
        for (const [k, cd] of Object.entries(s.autoWatchState.cooldowns)) {
          if (cd.until < now - 60 * minute) delete s.autoWatchState.cooldowns[k]
        }
        for (const [room, list] of Object.entries(s.autoWatchState.hourly)) {
          const kept = list.filter((ts) => ts > now - 60 * minute)
          if (kept.length) s.autoWatchState.hourly[room] = kept
          else delete s.autoWatchState.hourly[room]
        }
      }
    })
  }
  private async step(id: string) {
    let j = this.s.jobs[id],
      t = this.s.topics[j.topic]
    try {
      if (j.stage === 'choose') {
        await this.db.edit((s) => {
          for (const c of cards(s, j)) c.state = 'closed'
          finish(s.jobs[id])
          log(s, '选择或自检已过期')
        })
        return
      }
      const locked = cards(this.s, j).find((c) => c.state === 'locked')
      if (j.stage === 'answering' && locked) {
        this.assert(j, locked.actor)
        if (await this.bot.confirmed(t, locked.q!, locked.nonce!, locked.digest)) {
          await this.db.edit((s) => {
            const c = s.cards[locked.token]
            c.state = 'accepted'
            c.receipt = receipt(c)
            const now = this.clock()
            const topic = s.topics[j.topic]
            const takeoverDm = Boolean(topic && !topic.dm && c.targetDm)
            if (takeoverDm && topic) {
              const prev = topic.ownerDmMirror
              const groupName = c.sourceGroupName || prev?.sourceGroupName
              const sourceUrl =
                c.sourceUrl || prev?.sourceUrl || feishuMessageLink(topic.room, j.input.id || topic.lastInputId || topic.root)
              topic.ownerDmMirror = {
                active: true,
                activatedAt: now,
                ...(groupName ? { sourceGroupName: groupName } : {}),
                ...(sourceUrl ? { sourceUrl } : {}),
                ...(prev?.mirroredHashes ? { mirroredHashes: prev.mirroredHashes } : {})
              }
              topic.dmOnlyJobTags = [...new Set([...(topic.dmOnlyJobTags || []), marker(id)])].slice(-20)
              topic.lastActiveAt = Math.max(topic.lastActiveAt || 0, now)
              topic.watchActive = true
            }
            const next = s.jobs[id]
            next.stage = 'running'
            next.answerBy = c.actor
            if (takeoverDm) {
              next.ownerDmOnly = true
            }
            delete next.waitingFor
            next.noted = false
            delete next.error
            s.checks.answer = now
          })
          await this.ack(locked.token).catch(() => this.issue('', new Issue('答复已确认，原卡待修复')))
          if (
            permitted(this.s, t, j.input) &&
            !isLowNoiseAllowed(this.s, t) &&
            !shouldRedirectNeedsYouToOwnerDm(this.s, t) &&
            !this.s.jobs[id]?.ownerDmOnly
          )
            await this.progress(this.s.jobs[id], t, '已收到答复，继续处理…')
        } else if (Date.now() - locked.at! > 10 * minute)
          await this.issue(id, new Issue('未确认写入，请在 Orca 核对'))
        return
      }
      if (j.stage === 'asking') {
        const c = cards(this.s, j).find((c) => c.state === 'open')
        let permValid = false
        if (c && c.expires > this.clock()) {
          const active = this.s.rules.features.find((f) => f.key === t.key && f.bot === t.bot)
          permValid = !!(
            active?.enabled &&
            permitted(this.s, t, { ...j.input, actor: t.dm ? t.person : this.s.identity.owner })
          )
          if (permValid && (await this.bot.current(t, c.q!))) {
            if (!j.asyncFollowUp && t.chat && permitted(this.s, t, j.input)) {
              const result = await this.bot.poll(t, j).catch(() => undefined)
              if (result?.answer) {
                const outInterim = sanitizeOutbound(result.answer)
                if (outInterim.ok && j.interimHash !== hash(outInterim.text)) {
                  const redactedTags = [
                    ...new Set([...(result.redacted || []), ...outInterim.redacted])
                  ]
                  if (redactedTags.length) {
                    const redactNote = await this.formatIssueNote(
                      '回复已自动脱敏发送（命中：' + redactedTags.join('、') + '）',
                      id
                    ).catch(() => '回复已自动脱敏发送')
                    await this.db.edit((s) => log(s, redactNote)).catch(() => {})
                  }
                  await this.deliverInterim(
                    j,
                    t,
                    outInterim.text,
                    result.activityAt,
                    result.saidHash
                  )
                }
              }
            }
            return
          }
        }
        await this.db.edit((s) => {
          if (c && s.cards[c.token].state !== 'open') return
          if (c) s.cards[c.token].state = 'closed'
          if (s.jobs[id].stage === 'asking') {
            if (s.jobs[id].asyncFollowUp) {
              finish(s.jobs[id])
            } else {
              s.jobs[id].stage = 'running'
              s.jobs[id].noted = false
              delete s.jobs[id].waitingFor
              delete s.jobs[id].request
            }
          }
        })
        if (permValid && c?.targetDm && c.card && !c.sent) {
          await this.io
            .patch(
              c.card,
              ticketCard(
                { ...c, answerSummary: undefined, receipt: '该轮待确认已更新或已在 Orca 处理' },
                '状态更新'
              )
            )
            .catch(() => {})
        }
        if (
          this.s.jobs[id].stage === 'running' &&
          permitted(this.s, t, j.input) &&
          !isLowNoiseAllowed(this.s, t) &&
          !shouldRedirectNeedsYouToOwnerDm(this.s, t)
        )
          await this.progress(this.s.jobs[id], t, '正在核对状态…')
        return
      }
      this.assert(j)
      if (j.stage === 'queued' || j.stage === 'recovering') {
        if (j.stage === 'queued') {
          const activateQueueCard = j.queueCard?.state === 'waiting'
          const needsTopicActivate =
            t.lastInputId !== j.input.id ||
            t.person !== j.input.actor ||
            (!j.input.dm && Boolean(t.ownerDmMirror?.active)) ||
            activateQueueCard
          if (needsTopicActivate) {
            const nowAct = this.clock()
            await this.db.edit((s) => {
              const curJob = s.jobs[id]
              const curTopic = curJob ? s.topics[curJob.topic] : undefined
              if (curTopic && curJob) {
                curTopic.lastInputId = curJob.input.id
                curTopic.person = curJob.input.actor
                curTopic.lastActiveAt = Math.max(curTopic.lastActiveAt || 0, nowAct)
                delete curTopic.desktopInterruptedAt
                if (!curJob.input.dm && curTopic.ownerDmMirror?.active) {
                  curTopic.ownerDmMirror.active = false
                }
              }
              if (curJob?.queueCard?.state === 'waiting') {
                curJob.queueCard.state = 'running'
                if (s.cards[curJob.queueCard.token]?.state === 'open') {
                  s.cards[curJob.queueCard.token].state = 'closed'
                }
              }
            })
            j = this.s.jobs[id]
            t = this.s.topics[j.topic]
          }
          if (activateQueueCard && !this.closing) {
            await this.syncQueueCard(id)
          }
        }
        let prompt = j.replay?.text
        let subject = j.replay?.subject
        let chatRebuilt = false
        const buildContextForJob = async (ignoreWatermark: boolean) => {
          const sender = await this.resolveSenderName(j.input)
          const rulesInfo = this.rulesProvider(t.targetKind)
          const targetChatId = t.chat || ''
          const syncedHash = targetChatId
            ? this.s.chatRules?.[targetChatId] ||
              (t.syncedChatId === targetChatId ? t.syncedRulesHash : undefined)
            : undefined
          const rulesSynced = Boolean(!ignoreWatermark && targetChatId && syncedHash === rulesInfo.hash)
          const ambientThreadId = t.thread || t.root || j.topic
          const ambientMessages = !t.dm
            ? this.ambientBuffer.peek(t.bot, ambientThreadId, this.clock())
            : undefined
          const sourceRoomName =
            t.targetKind === 'session' ? await this.resolveRoomName(j.input) : undefined
          const logNote = (note: string) => {
            void this.db.edit((s) => log(s, note)).catch(() => {})
          }
          const helperCmd =
            this.contextHelper &&
            (!this.contextHelper.isReady || this.contextHelper.isReady())
              ? this.contextHelper.command()
              : undefined
          const ipcDirOverride = this.contextHelper?.ipcDir?.()
          const data = await context(
            this.io,
            t,
            j,
            this.s.rules.history,
            () => {
              this.assert(j)
            },
            {
              rulesSynced,
              rules: rulesInfo,
              currentSpeaker: sender,
              resolveSpeaker: (msg) => this.resolveMsgSpeaker(j.input, msg),
              ignoreWatermark,
              ambientMessages,
              ...(sourceRoomName ? { sourceRoomName } : {}),
              ...(helperCmd
                ? {
                    ipcContext: {
                      command: helperCmd,
                      ...(ipcDirOverride ? { ipcDir: ipcDirOverride } : {})
                    }
                  }
                : {}),
              ...(this.contextHelper?.onObserveMessage
                ? { onObserveMessage: this.contextHelper.onObserveMessage }
                : {}),
              onLog: logNote
            }
          )
          this.assert(j)
          await this.db.edit((s) => {
            const a = s.jobs[id]
            a.stage = 'creating'
            a.present = data.ids
            a.latestMessageId = data.latestMessageId
            a.latestAtMs = data.latestAtMs
            a.historyFailed = data.historyFailed
            a.ambientIds = data.ambientIds
            a.rulesHash = data.rulesHash
            a.before = data.before
            a.sourceCount = data.ids.length - 1
            a.partial = data.partial
            if (data.dir) a.dir = data.dir
            if (data.previews) s.checks.preview = Date.now()
            if (data.files) s.checks.files = Date.now()
            if (a.sourceCount) s.checks.history = Date.now()
          })
          this.assert(j)
          let nextSubject = subject
          if (!t.chat && !nextSubject) {
            const summary = extractTaskSummary({
              text: data.userText,
              quotedText: data.quotedText,
              files: data.userFiles
            })
            nextSubject = formatSessionTitle(sender, j.start, summary)
          }
          return { prompt: data.prompt, subject: nextSubject }
        }
        if (!prompt) {
          if (t.chat) {
            try {
              await this.bot.verify(t.bot, t.chat, { targetKind: t.targetKind })
              if (t.strategy === 'branch' && !t.cursor) {
                requireThat(t.source && t.anchor, '缺少可核实的分支来源')
                await this.bot.verifyBranch(t.bot, t.source, t.anchor, t.chat)
              }
            } catch (e) {
              if (
                t.targetKind !== 'session' &&
                (t.strategy === 'new' || t.strategy === 'seed') &&
                isChatGoneError(e)
              ) {
                requireThat(
                  (await this.bot.bots()).some((b) => b.id === t.bot),
                  'Bot 已暂停，未读取资料'
                )
                await this.db.edit((s) => resetTopicForChatRebuild(s, j.topic))
                t = this.s.topics[j.topic]
                chatRebuilt = true
              } else {
                throw e
              }
            }
          } else {
            requireThat(
              (await this.bot.bots()).some((b) => b.id === t.bot),
              'Bot 已暂停，未读取资料'
            )
          }
          if (!j.progress) await this.progress(j, t, '正在处理…')
          j = this.s.jobs[id]
          t = this.s.topics[j.topic]
          const built = await buildContextForJob(chatRebuilt)
          prompt = built.prompt
          subject = built.subject
        }
        if (!t.chat && !subject) {
          const sender = await this.resolveSenderName(j.input)
          const summary = extractTaskSummary({ text: j.input.text, files: j.input.files })
          subject = formatSessionTitle(sender, j.start, summary)
        }
        let rec
        try {
          if (t.strategy === 'branch' && !t.cursor && !j.replay) {
            requireThat(t.chat && t.source && t.anchor, '未核实分支')
            await this.bot.verifyBranch(t.bot, t.source, t.anchor, t.chat)
            this.assert(j)
          }
          rec = await this.bot.start(
            t.bot,
            t.chat,
            prompt,
            id,
            () => {
              this.assert(j)
            },
            j.replay,
            subject,
            { targetKind: t.targetKind }
          )
        } catch (e) {
          if (
            t.chat &&
            !j.replay &&
            t.targetKind !== 'session' &&
            (t.strategy === 'new' || t.strategy === 'seed') &&
            isChatGoneError(e)
          ) {
            requireThat(
              (await this.bot.bots()).some((b) => b.id === t.bot),
              'Bot 已暂停，未读取资料'
            )
            await this.db.edit((s) => resetTopicForChatRebuild(s, j.topic))
            j = this.s.jobs[id]
            t = this.s.topics[j.topic]
            const rebuilt = await buildContextForJob(true)
            prompt = rebuilt.prompt
            subject = rebuilt.subject
            rec = await this.bot.start(
              t.bot,
              undefined,
              prompt,
              id,
              () => {
                this.assert(j)
              },
              undefined,
              subject
            )
          } else if (e instanceof LostReceipt && !j.replay) {
            await this.db.edit((s) => {
              const a = s.jobs[id]
              a.replay = { key: e.key, terminal: e.terminal, text: prompt!, subject }
              a.stage = 'recovering'
              a.retry = Date.now() + 3000
            })
            return
          } else {
            throw e
          }
        }
        const acceptedAmbientIds = this.s.jobs[id]?.ambientIds || []
        const ambientThreadId = t.thread || t.root || j.topic
        await this.db.edit((s) => {
          const a = s.jobs[id],
            topic = s.topics[j.topic],
            feat = s.rules.features.find((f) => f.key === topic.key && f.bot === topic.bot),
            effPolicy = feat
              ? effectiveFeaturePolicy(s, feat, topic.room, topic.dm)
              : undefined,
            managedBind =
              topic.strategy === 'bind' &&
              effPolicy?.policy.kind === 'bind' &&
              effPolicy.policy.chat === rec.chat &&
              (effPolicy.source === 'dm' ||
                effPolicy.source === 'global' ||
                effPolicy.source === 'group'),
            activeTopics = new Set(
              Object.values(s.jobs)
                .filter((x) => x.id !== id && x.stage !== 'done' && x.stage !== 'review')
                .map((x) => x.topic)
                .filter(Boolean)
            )
          requireThat(
            rec.chat &&
              (!topic.chat || topic.chat === rec.chat) &&
              !Object.entries(s.topics).some(([xk, x]) => {
                if (x.source === rec.chat) return true
                if (x === topic || x.chat !== rec.chat) return false
                if (topic.targetKind === 'session' && x.targetKind === 'session') return false
                if (x.targetKind === 'session' && topic.targetKind !== 'session') return false
                if (topic.strategy === 'bind' && x.key === topic.key && x.bot === topic.bot) {
                  if (managedBind) {
                    return x.strategy !== 'bind' && activeTopics.has(xk)
                  }
                  return (x.strategy !== 'bind' && activeTopics.has(xk)) || x.room !== topic.room
                }
                return true
              }),
            '新会话归属冲突，停止投递'
          )
          topic.chat = rec.chat
          const appliedRulesHash = a.rulesHash || this.rulesProvider(topic.targetKind).hash
          topic.syncedRulesHash = appliedRulesHash
          topic.syncedChatId = rec.chat
          s.chatRules = { ...(s.chatRules || {}), [rec.chat]: appliedRulesHash }
          if (!a.historyFailed) {
            const nextWm = Math.max(
              Number(topic.lastHandledCreateTime || 0) || 0,
              a.latestAtMs || a.input.time
            )
            if (Number.isFinite(nextWm) && nextWm > 0) {
              topic.lastHandledCreateTime = String(nextWm)
            }
          }
          a.request = rec.request
          a.stage = 'verifying'
          a.input.text = ''
          a.input.files = []
          delete a.policy
          delete a.replay
          delete a.retry
          delete a.ambientIds
        })
        if (acceptedAmbientIds.length) {
          this.ambientBuffer.consume(t.bot, ambientThreadId, acceptedAmbientIds)
        }
        j = this.s.jobs[id]
        t = this.s.topics[j.topic]
      }
      if (j.stage === 'verifying') {
        await this.bot.verify(t.bot, t.chat!, { targetKind: t.targetKind })
        await this.db.edit((s) => {
          s.jobs[id].stage = 'running'
          s.checks.chat = Date.now()
        })
        return
      }
      if (j.stage === 'running') {
        if (Date.now() - j.start > 24 * 60 * minute)
          throw new Issue('超过一天未获可验证结果，请本机核对')
        const result = await this.bot.poll(t, j)
        if (result.history) {
          const scope = result.history
          const page = await historyPage(
            this.io,
            t,
            j,
            scope,
            () => {
              this.assert(j)
            },
            {
              resolveSpeaker: (msg) => this.resolveMsgSpeaker(j.input, msg)
            }
          )
          this.assert(j)
          await this.db.edit((s) => {
            const a = s.jobs[id]
            a.stage = 'creating'
            a.pages = (a.pages || 0) + 1
            a.before = { ...a.before, [scope]: page.before }
            a.present = [...(a.present || []), ...page.ids]
            a.sourceCount = (a.sourceCount || 0) + page.ids.length
            if (page.ids.length) s.checks.page = Date.now()
          })
          try {
            this.assert(j)
            const rec = await this.bot.start(
              t.bot,
              t.chat,
              page.text,
              id,
              () => {
                this.assert(j)
              },
              undefined,
              undefined,
              { targetKind: t.targetKind }
            )
            requireThat(rec.chat === t.chat && rec.request, '补读结果未能送达同一 Chat')
            await this.db.edit((s) => {
              const a = s.jobs[id]
              a.request = rec.request
              a.stage = 'running'
            })
          } catch (e) {
            if (!(e instanceof LostReceipt)) throw e
            await this.db.edit((s) => {
              const a = s.jobs[id]
              a.replay = { key: e.key, text: page.text }
              a.stage = 'recovering'
              a.retry = Date.now() + 3000
            })
          }
          return
        }
        if (result.draft && j.stream && !j.stream.failed) {
          const outDraft = sanitizeOutbound(result.draft)
          if (outDraft.ok) {
            await this.streamText(j, outDraft.text, false)
            return
          }
        } else if (
          result.draft &&
          j.progress &&
          j.queueCard?.state === 'transferred' &&
          effectiveReplyMode(this.assert(j)) === '流式卡片'
        ) {
          const outDraft = sanitizeOutbound(result.draft)
          if (outDraft.ok && j.draftHash !== hash(outDraft.text)) {
            const f = this.assert(j)
            await this.io
              .patch(j.progress, statusCard(f, t, j, '正在生成…', outDraft.text))
              .catch(() => {})
            await this.db.edit((s) => {
              if (s.jobs[id]) s.jobs[id].draftHash = hash(outDraft.text)
            })
            return
          }
        }
        if (result.question) {
          const q = result.question
          const alreadySent = cards(this.s, j).some(
            (c) => c.q?.event === q.event && c.q?.version === q.version
          )
          if (result.answer) {
            const outInterim = sanitizeOutbound(result.answer)
            if (outInterim.ok && j.interimHash !== hash(outInterim.text)) {
              await this.deliverInterim(j, t, outInterim.text, result.activityAt, result.saidHash)
              j = this.s.jobs[id]
              t = this.s.topics[j.topic]
            }
          }
          if (alreadySent) return
          const waiting = hash(q.uid, q.event, q.version)
          if (j.waitingFor !== waiting && !result.answer) {
            if (!shouldRedirectNeedsYouToOwnerDm(this.s, t) && !isLowNoiseAllowed(this.s, t)) {
              await this.progress(j, t, '等待答复，请查看下方确认卡')
            }
            await this.db.edit((s) => {
              s.jobs[id].waitingFor = waiting
              s.jobs[id].noted = false
            })
          }
          this.assert(j)
          const token = await this.db.edit((s) => {
            s.jobs[id].stage = 'asking'
            const topic = s.topics[j.topic]
            if (topic) {
              topic.handledQuestions = [...new Set([...(topic.handledQuestions || []), waiting])].slice(-50)
              topic.lastActiveAt = Date.now()
            }
            return ticket(s, j, 'ask', q)
          })
          await this.sendCard(token)
          return
        }
        if (result.missingTag) {
          if ((j.tagRetryCount || 0) < 1) {
            const tag = marker(j.id)
            const correction = `[格式纠偏] 本轮未检测到有效的 [${tag}] 开头标记，无法回传飞书。请不要重复解释过程，直接以 [${tag}] 开头输出本轮最终答复。`
            try {
              this.assert(j)
              const rec = await this.bot.start(
                t.bot,
                t.chat,
                correction,
                id,
                () => {
                  this.assert(j)
                },
                undefined,
                undefined,
                { targetKind: t.targetKind }
              )
              requireThat(rec.chat === t.chat && rec.request, '格式纠偏未能送达同一 Chat')
              await this.db.edit((s) => {
                const a = s.jobs[id]
                a.tagRetryCount = (a.tagRetryCount || 0) + 1
                a.missingTagHash = result.missingTagHash
                a.request = rec.request
                a.stage = 'running'
                log(s, '助手回复缺少本轮标记，已自动发送 1 次格式纠偏')
              })
            } catch (e) {
              if (!(e instanceof LostReceipt)) throw e
              await this.db.edit((s) => {
                const a = s.jobs[id]
                a.tagRetryCount = (a.tagRetryCount || 0) + 1
                a.replay = { key: e.key, text: correction }
                a.stage = 'recovering'
                a.retry = Date.now() + 3000
              })
            }
            return
          }
          throw new Issue('本轮助手未按协议格式回复，请在 Orca 查看完整输出')
        }
        const out = result.answer ? sanitizeOutbound(result.answer) : undefined
        if (
          !result.answer ||
          j.interimHash === hash(result.answer) ||
          (out?.ok && j.interimHash === hash(out.text))
        ) {
          if (j.waitingFor)
            await this.db.edit((s) => {
              delete s.jobs[id].waitingFor
            })
          if (
            (!j.noted ||
              (j.stream && !j.stream.failed && result.phase && j.stream.hash !== hash(result.phase))) &&
            Date.now() - j.start > 5000
          ) {
            if (!j.ownerDmOnly) await this.progress(j, t, result.phase || '正在处理…')
            await this.db.edit((s) => {
              s.jobs[id].noted = true
            })
          }
          return
        }
        requireThat(
          out?.ok,
          '回复含受限内部标记（' + (out?.blocked || '未通过校验') + '），仅在 Orca 核对'
        )
        const redactedTags = [...new Set([...(result.redacted || []), ...out.redacted])]
        const redactNote = redactedTags.length
          ? await this.formatIssueNote(
              '回复已自动脱敏发送（命中：' + redactedTags.join('、') + '）',
              id
            ).catch(() => '回复已自动脱敏发送')
          : ''
        const now = this.clock()
        await this.db.edit((s) => {
          const a = s.jobs[id],
            topic = s.topics[j.topic]
          a.reply = out.text
          a.activityAt = result.activityAt
          a.saidHash = result.saidHash
          a.stage = 'outbox'
          a.outAt = now
          if (a.dir) a.cleanAfter = now + ATTACHMENT_TTL_MS
          a.attempt = 0
          if (redactNote) log(s, redactNote)
          if (topic.cursor) s.checks.follow = now
          const nextCursor = Math.max(topic.cursor, a.latestAtMs || a.input.time)
          topic.cursor = nextCursor
          topic.lastSeenAtMs = Math.max(topic.lastSeenAtMs || 0, nextCursor)
          topic.lastSeenMessageId = a.latestMessageId || a.input.id
          topic.seen = [...new Set([...topic.seen, ...(a.present || [])])].slice(-300)
        })
        j = this.s.jobs[id]
      }
      if (j.stage === 'outbox') await this.deliver(j, t)
    } catch (e) {
      if (this.closing) return
      const curJob = this.s.jobs[id]
      const stage = curJob?.stage
      const now = this.clock()
      const isTransientCliIssue =
        e instanceof TransientIssue ||
        (e instanceof Issue && e.message === 'Orca 命令未获确认，请在本机核对')
      const retryableError = !(e instanceof Issue) || isTransientCliIssue
      const retry =
        (stage === 'outbox' && now - (j.outAt || 0) < 4 * minute) ||
        (stage === 'queued' && !(e instanceof Issue) && (j.attempt || 0) < 2) ||
        (['running', 'verifying'].includes(stage || '') &&
          retryableError &&
          (j.attempt || 0) < 5) ||
        (['answering', 'asking'].includes(stage || '') &&
          !(e instanceof Issue) &&
          (j.attempt || 0) < 5)
      await this.issue(id, e, !retry)
      if (stage === 'queued') {
        const dirSlug = curJob?.dir
        await clean(id, dirSlug ? { dirSlug } : undefined).catch(() => {})
        await this.db
          .edit((s) => {
            const a = s.jobs[id]
            if (a) {
              delete a.dir
              delete a.cleanAfter
            }
          })
          .catch(() => {})
      } else if (!retry && curJob?.dir) {
        await this.db
          .edit((s) => {
            const a = s.jobs[id]
            if (a && a.dir && typeof a.cleanAfter !== 'number') {
              a.cleanAfter = now + ATTACHMENT_TTL_MS
            }
          })
          .catch(() => {})
      }
      if (!retry && stage !== 'outbox') {
        const cur = this.s.jobs[id] || j
        try {
          const curTopic = this.s.topics[cur.topic] || t
          const f = this.assert(cur)
          const rawReason = e instanceof Issue ? e.message : '本机处理异常，请稍后重试'
          const safeReason = safe(rawReason) ? rawReason : '本机处理异常，请在本机核对'
          const errMsg = '⚠️ 暂时无法处理：' + safeReason
          const dmErrorOnly = Boolean(
            cur.ownerDmOnly ||
              cards(this.s, cur).some(
                (c) =>
                  c.type === 'ask' &&
                  c.targetDm &&
                  (c.state === 'locked' || c.state === 'accepted')
              )
          )
          const directMainGroup =
            !dmErrorOnly &&
            !this.shouldSendDmDirect(cur.input, curTopic, f) &&
            this.shouldSendMainGroupDirect(cur.input, curTopic, f, cur)
          const errHeader = directMainGroup
            ? await this.buildMainGroupQuoteHeader(cur.input, cur)
            : undefined
          const errCardPrefix = errHeader?.cardPrefix || ''
          const errTextBody = (errHeader?.textPrefix || '') + errMsg
          const errCardOpts = errCardPrefix ? { prefix: errCardPrefix } : undefined
          if (dmErrorOnly) {
            await this.deliverOwnerDmError({ f, t: curTopic, job: cur, errMsg })
          } else if (cur.progress && cur.stream && !cur.stream.failed && !cur.stream.closed) {
            const ok = await this.streamText(cur, errMsg, true)
            if (!ok) {
              const d = await this.sendOutbound(cur.input, errTextBody, sendingKey(cur, 'err'), {
                topic: curTopic,
                feature: f,
                job: cur,
                mentions: errHeader?.mentions
              })
              await this.db.edit((s) => alias(s, cur, d))
            }
          } else if (cur.progress) {
            try {
              await this.io.patch(
                cur.progress,
                statusCard(f, curTopic, cur, '暂时无法处理', errMsg, errCardOpts)
              )
            } catch (patchErr) {
              if (patchErr instanceof Issue && patchErr.message.startsWith('飞书接口未通过')) {
                const d = await this.sendOutbound(cur.input, errTextBody, sendingKey(cur, 'err'), {
                  topic: curTopic,
                  feature: f,
                  job: cur,
                  mentions: errHeader?.mentions
                })
                await this.db.edit((s) => alias(s, cur, d))
              }
            }
          } else {
            const d = await this.sendOutbound(
              cur.input,
              effectiveReplyMode(f) === '简洁文本'
                ? errTextBody
                : statusCard(f, curTopic, cur, '暂时无法处理', errMsg, errCardOpts),
              sendingKey(cur, 'err'),
              {
                topic: curTopic,
                feature: f,
                job: cur,
                ...(effectiveReplyMode(f) === '简洁文本' ? { mentions: errHeader?.mentions } : {})
              }
            )
            await this.db.edit((s) => alias(s, cur, d))
          }
        } catch {}
        if (cur.queueCard && (cur.queueCard.state === 'running' || cur.queueCard.state === 'waiting')) {
          await this.finalizeQueueCard(cur.id).catch(() => {})
        }
      }
    }
  }
  private async resolveMsgSpeaker(m: Incoming, msg: Msg): Promise<string> {
    if (
      msg.senderName &&
      msg.senderName.trim() &&
      msg.senderName !== '未命名' &&
      !isGenericBotName(msg.senderName)
    ) {
      return msg.senderName.trim().slice(0, 24)
    }
    if (
      msg.own ||
      (msg.senderId && (msg.senderId === this.s.identity.self || msg.senderId === this.s.identity.app))
    ) {
      return this.s.identity.name || '机器人'
    }
    if (msg.senderType && msg.senderType !== 'user') {
      if (msg.senderId) {
        const managed = this.managedBotIdentities().find((p) =>
          [p.id, p.openId, p.appId].includes(msg.senderId)
        )
        if (managed && !isGenericBotName(managed.name)) return managed.name.trim().slice(0, 24)
        const known = this.knownIdentities().find((p) =>
          [p.id, p.openId, p.appId].includes(msg.senderId)
        )
        if (known && !isGenericBotName(known.name)) return known.name.trim().slice(0, 24)
        if (this.io.resolveBotName) {
          const fetched = await this.io.resolveBotName(m.room, msg.senderId).catch(() => undefined)
          if (fetched && fetched.trim() && !isGenericBotName(fetched)) {
            return fetched.trim().slice(0, 24)
          }
        }
      }
      return ''
    }
    const uidKey = msg.senderId
    if (uidKey) {
      const isOwner = uidKey === this.s.identity.owner
      const known = this.s.directory?.people.find((p) => p.id === uidKey)?.name
      if (known && known !== '未命名') return known
      if (isOwner && this.s.identity.ownerName) return this.s.identity.ownerName
      if (this.io.resolveName) {
        const fetched = await this.io.resolveName(m.room, m.dm, uidKey).catch(() => undefined)
        if (fetched && fetched.trim() && fetched !== '未命名') {
          const cleanName = fetched.trim().slice(0, 24)
          if (isOwner && this.s.identity.ownerName !== cleanName) {
            await this.db
              .edit((s) => {
                s.identity.ownerName = cleanName
              })
              .catch(() => {})
          }
          return cleanName
        }
      }
      if (isOwner) return '本人'
    }
    return '群成员'
  }
  private async resolveSenderName(m: Incoming): Promise<string> {
    if (m.isBotSender || (m.senderType && m.senderType !== 'user')) {
      if (!isGenericBotName(m.senderName)) {
        return m.senderName!.trim().slice(0, 24)
      }
      const ids = new Set(extractSenderIdentifiers(m))
      if (ids.size > 0) {
        const managed = this.managedBotIdentities().find(
          (p) =>
            [p.id, p.openId, p.appId].some((id) => Boolean(id && ids.has(id.trim()))) &&
            !isGenericBotName(p.name)
        )
        if (managed) return managed.name.trim().slice(0, 24)
        const known = this.knownIdentities().find((p) =>
          [p.id, p.openId, p.appId].some((id) => Boolean(id && ids.has(id.trim()))) &&
          !isGenericBotName(p.name)
        )
        if (known) return known.name.trim().slice(0, 24)
        if (this.io.resolveBotName) {
          for (const id of ids) {
            const fetched = await this.io.resolveBotName(m.room, id).catch(() => undefined)
            if (fetched && fetched.trim() && !isGenericBotName(fetched)) {
              return fetched.trim().slice(0, 24)
            }
          }
        }
      }
      return '外部机器人'
    }
    const isOwner = m.actor === this.s.identity.owner
    const known = this.s.directory?.people.find((p) => p.id === m.actor)?.name
    if (known && known !== '未命名') return known
    if (isOwner && this.s.identity.ownerName) return this.s.identity.ownerName
    if (this.io.senderName) {
      const fetched = await this.io.senderName(m).catch(() => undefined)
      if (fetched && fetched.trim() && fetched !== '未命名') {
        const cleanName = fetched.trim().slice(0, 24)
        if (isOwner && this.s.identity.ownerName !== cleanName) {
          await this.db
            .edit((s) => {
              s.identity.ownerName = cleanName
            })
            .catch(() => {})
        }
        return cleanName
      }
    }
    return isOwner ? '本人' : '飞书成员'
  }
  private async deliverPayload(params: {
    f: Feature
    t: Topic
    input: Incoming
    answer: string
    cardStatus: string
    cardJob: Job
    allowStream: boolean
    allowProgressPatch: boolean
    startPart?: number
    keyFor: (step: string) => string
    checkGuard: () => boolean
    onStep: (delivery: Delivery | undefined, partIndex: number, totalParts: number) => Promise<void>
  }) {
    const {
      f,
      t,
      input,
      answer,
      cardStatus,
      cardJob,
      allowStream,
      allowProgressPatch,
      startPart = 0,
      keyFor,
      checkGuard,
      onStep
    } = params
    const directMainGroup =
      !this.shouldSendDmDirect(input, t, f) &&
      this.shouldSendMainGroupDirect(input, t, f, cardJob)
    const header = directMainGroup
      ? await this.buildMainGroupQuoteHeader(input, cardJob)
      : undefined
    const cardPrefix = header?.cardPrefix || ''
    const cardOpts = cardPrefix ? { prefix: cardPrefix } : undefined
    const textPrefix = header?.textPrefix || ''
    const textMentions = header?.mentions
    const fullCard = statusCard(f, t, cardJob, cardStatus, answer, cardOpts)
    const cardBytes = cardByteLength(fullCard)

    // 1. Over 24 KB card payload -> upload full Markdown as reply.md + concise summary preview card + file message.
    if (cardBytes > MAX_CARD_BYTES && startPart === 0) {
      let uploaded: Attachment | undefined
      if (this.io.upload) {
        try {
          if (!checkGuard()) return
          uploaded = await this.io.upload(Buffer.from(answer, 'utf8'), '.md', false, 'reply.md')
        } catch {
          uploaded = undefined
        }
      }
      if (uploaded) {
        const previewCard = overflowPreviewCard(
          f,
          t,
          cardJob,
          cardStatus,
          answer,
          'reply.md',
          cardOpts
        )
        const previewMd = buildOverflowPreviewMarkdown(answer, 'reply.md')
        const previewText = textPrefix + previewMd
        if (!checkGuard()) return
        let previewDelivery: Delivery | undefined
        try {
          if (
            allowStream &&
            cardJob.progress &&
            cardJob.stream &&
            !cardJob.stream.failed &&
            (cardJob.stream.closed || (await this.streamText(cardJob, previewMd, true)))
          ) {
            // Stream closed with preview markdown.
          } else if (allowProgressPatch && cardJob.progress) {
            await this.io.patch(cardJob.progress, previewCard)
          } else if (effectiveReplyMode(f) === '简洁文本') {
            previewDelivery = await this.sendOutbound(
              input,
              previewText,
              keyFor('overflow_preview'),
              {
                topic: t,
                feature: f,
                job: cardJob,
                mentions: textMentions
              }
            )
          } else {
            previewDelivery = await this.sendOutbound(
              input,
              previewCard,
              keyFor('overflow_preview'),
              {
                topic: t,
                feature: f,
                job: cardJob
              }
            )
          }
        } catch (e) {
          if (!(e instanceof Issue) || !e.message.startsWith('飞书接口未通过')) throw e
          if (!checkGuard()) return
          previewDelivery = await this.sendOutbound(
            input,
            previewText,
            keyFor('overflow_preview'),
            {
              topic: t,
              feature: f,
              job: cardJob,
              mentions: textMentions
            }
          )
        }
        await onStep(previewDelivery, 0, 2)
        if (!checkGuard()) return
        const fileDelivery = await this.sendOutbound(input, uploaded, keyFor('overflow_file'), {
          topic: t,
          feature: f,
          job: cardJob
        })
        await onStep(fileDelivery, 1, 2)
        return
      }
      await this.db
        .edit((s) => log(s, '超长回复附件上传失败或不可用，已自动改用分段投递'))
        .catch(() => {})
    }

    // 2. Within 24 KB -> single complete card or message without needless splitting.
    let cardRejected = false
    if (cardBytes <= MAX_CARD_BYTES && startPart === 0) {
      if (!checkGuard()) return
      let delivery: Delivery | undefined
      if (
        allowStream &&
        cardJob.progress &&
        cardJob.stream &&
        !cardJob.stream.failed &&
        (cardJob.stream.closed || (await this.streamText(cardJob, answer, true)))
      ) {
        await onStep(undefined, 0, 1)
        return
      }
      if (effectiveReplyMode(f) === '简洁文本') {
        delivery = await this.sendOutbound(input, textPrefix + answer, keyFor('0'), {
          topic: t,
          feature: f,
          job: cardJob,
          mentions: textMentions
        })
        await onStep(delivery, 0, 1)
        return
      }
      try {
        if (allowProgressPatch && cardJob.progress) {
          await this.io.patch(cardJob.progress, fullCard)
        } else {
          delivery = await this.sendOutbound(input, fullCard, keyFor('0'), {
            topic: t,
            feature: f,
            job: cardJob
          })
        }
        await onStep(delivery, 0, 1)
        return
      } catch (e) {
        if (!(e instanceof Issue) || !e.message.startsWith('飞书接口未通过')) throw e
        cardRejected = true
      }
    }

    // 3. Safe chunked fallback (upload failed for >24 KB, card API rejected, or resuming mid-chunk retry).
    const parts = chunkText(answer, 3000)
    for (let i = startPart; i < parts.length; i++) {
      if (!checkGuard()) return
      const text = parts[i]
      const key = keyFor(String(i))
      const chunkTextPayload = i === 0 ? textPrefix + text : text
      const chunkMentions = i === 0 ? textMentions : undefined
      const chunkCardOpts = i === 0 ? cardOpts : undefined
      let delivery: Delivery | undefined
      try {
        if (
          !i &&
          !cardRejected &&
          allowStream &&
          cardJob.progress &&
          cardJob.stream &&
          !cardJob.stream.failed &&
          (cardJob.stream.closed || (await this.streamText(cardJob, text, true)))
        ) {
          // Confirmed stream carries chunk 0.
        } else if (effectiveReplyMode(f) === '简洁文本' || i > 0 || cardRejected) {
          delivery = await this.sendOutbound(input, chunkTextPayload, key, {
            topic: t,
            feature: f,
            job: cardJob,
            mentions: chunkMentions
          })
        } else if (allowProgressPatch && cardJob.progress) {
          await this.io.patch(
            cardJob.progress,
            statusCard(f, t, cardJob, cardStatus, text, chunkCardOpts)
          )
        } else {
          delivery = await this.sendOutbound(
            input,
            statusCard(f, t, cardJob, cardStatus, text, chunkCardOpts),
            key,
            {
              topic: t,
              feature: f,
              job: cardJob
            }
          )
        }
      } catch (e) {
        if (
          i ||
          effectiveReplyMode(f) === '简洁文本' ||
          !(e instanceof Issue) ||
          !e.message.startsWith('飞书接口未通过')
        )
          throw e
        if (!checkGuard()) return
        cardRejected = true
        delivery = await this.sendOutbound(input, chunkTextPayload, key, {
          topic: t,
          feature: f,
          job: cardJob,
          mentions: chunkMentions
        })
      }
      await onStep(delivery, i, parts.length)
    }
  }
  private async deliverInterim(
    j: Job,
    t: Topic,
    answer: string,
    activityAt?: number,
    saidHash?: string
  ) {
    const f = this.assert(j)
    const out = sanitizeOutbound(answer)
    requireThat(
      out.ok,
      '结果含受限内部标记（' + (out.blocked || '未通过校验') + '），仅在 Orca 核对'
    )
    const cleanAnswer = out.text
    const ansHash = hash(cleanAnswer)
    const reactionEmoji = isLowNoiseAllowed(this.s, t)
      ? parseLowNoiseReaction(cleanAnswer)
      : undefined
    if (j.ownerDmOnly) {
      const dmAnswer = reactionEmoji ? formatLowNoiseDmText(reactionEmoji) : cleanAnswer
      const now = this.clock()
      await this.deliverOwnerDmMirror({
        f,
        t,
        topicKey: j.topic,
        answer: dmAnswer,
        now,
        cardJob: j,
        force: true
      })
      await this.db.edit((s) => {
        const a = s.jobs[j.id]
        const topic = s.topics[j.topic]
        a.interimHash = ansHash
        delete a.progress
        delete a.stream
        s.checks.delivered = now
        if (topic) {
          topic.lastDeliveredAt = now
          topic.lastActiveAt = now
          topic.lastDeliveredTextHash = ansHash
          topic.lastDeliveredTurnId = activityAt ? String(activityAt) : hash(j.id, cleanAnswer)
          if (activityAt !== undefined)
            topic.lastObservedActivityAt = Math.max(topic.lastObservedActivityAt || 0, activityAt)
          if (saidHash) topic.lastObservedSaidHash = saidHash
          topic.deliveredHashes = [...new Set([...(topic.deliveredHashes || []), ansHash])].slice(
            -30
          )
          topic.watchActive = true
          delete topic.desktopInterruptedAt
        }
      })
      return
    }
    if (reactionEmoji) {
      this.assert(j)
      if (this.s.grants === null || this.s.grants.includes('im:message.reactions:write_only')) {
        await this.io.react(j.input, reactionEmoji)
      }
      await this.db.edit((s) => {
        const a = s.jobs[j.id]
        const topic = s.topics[j.topic]
        a.interimHash = ansHash
        delete a.progress
        delete a.stream
        const now = this.clock()
        s.checks.delivered = now
        if (topic) {
          topic.lastDeliveredAt = now
          topic.lastActiveAt = now
          topic.lastDeliveredTextHash = ansHash
          topic.lastDeliveredTurnId = activityAt ? String(activityAt) : hash(j.id, cleanAnswer)
          if (activityAt !== undefined)
            topic.lastObservedActivityAt = Math.max(topic.lastObservedActivityAt || 0, activityAt)
          if (saidHash) topic.lastObservedSaidHash = saidHash
          topic.deliveredHashes = [...new Set([...(topic.deliveredHashes || []), ansHash])].slice(
            -30
          )
          topic.watchActive = true
          delete topic.desktopInterruptedAt
        }
        log(s, '低扰表情反馈：' + reactionEmoji)
      })
      return
    }
    const cardStatus = shouldRedirectNeedsYouToOwnerDm(this.s, t) ? '已完成' : '等待确认'
    const baseKey = 'interim_' + ansHash.slice(0, 8)
    await this.deliverPayload({
      f,
      t,
      input: j.input,
      answer: cleanAnswer,
      cardStatus,
      cardJob: j,
      allowStream: true,
      allowProgressPatch: true,
      keyFor: (step) => sendingKey(j, step === '0' ? baseKey : `${baseKey}_${step}`),
      checkGuard: () => {
        this.assert(j)
        return true
      },
      onStep: async (delivery, partIndex, totalParts) => {
        await this.db.edit((s) => {
          const a = s.jobs[j.id]
          if (delivery) alias(s, a, delivery)
          if (partIndex === totalParts - 1) {
            const topic = s.topics[j.topic]
            a.interimHash = ansHash
            delete a.progress
            delete a.stream
            const now = this.clock()
            s.checks.delivered = now
            if (topic) {
              topic.lastDeliveredAt = now
              topic.lastActiveAt = now
              topic.lastDeliveredTextHash = ansHash
              topic.lastDeliveredTurnId = activityAt ? String(activityAt) : hash(j.id, cleanAnswer)
              if (activityAt !== undefined)
                topic.lastObservedActivityAt = Math.max(
                  topic.lastObservedActivityAt || 0,
                  activityAt
                )
              if (saidHash) topic.lastObservedSaidHash = saidHash
              topic.deliveredHashes = [...new Set([...(topic.deliveredHashes || []), ansHash])].slice(
                -30
              )
              topic.watchActive = true
              delete topic.desktopInterruptedAt
            }
          }
        })
      }
    })
  }
  private async streamText(j: Job, text: string, final: boolean) {
    const api = this.io.cardkit
    const stream = this.s.jobs[j.id]?.stream
    if (!api || !stream || stream.failed || stream.closed) return false
    const out = sanitizeOutbound(text)
    requireThat(
      out.ok,
      '流式正文含受限内部标记（' + (out.blocked || '未通过校验') + '），仅可在本机核对'
    )
    const cleanText = out.text
    const renderedText = (stream.prefix || '') + cleanText
    try {
      if (stream.hash !== hash(renderedText)) {
        this.assert(j)
        const seq = stream.seq + 1
        await api.update(stream.card, seq, renderedText)
        await this.db.edit((s) => {
          const x = s.jobs[j.id].stream!
          x.seq = seq
          x.hash = hash(renderedText)
          s.checks.stream = Date.now()
        })
      }
      if (final) {
        const next = this.s.jobs[j.id].stream!
        this.assert(j)
        await api.close(next.card, next.seq + 1, summaryFromMarkdown(cleanText, 72))
        await this.db.edit((s) => {
          const x = s.jobs[j.id].stream!
          x.seq++
          x.closed = true
        })
      }
      return true
    } catch (e) {
      if (!(e instanceof Issue) || !e.message.startsWith('飞书接口未通过')) throw e
      await this.db.edit((s) => {
        s.jobs[j.id].stream!.failed = true
        log(s, '流式卡片更新受限，将尝试在原话题继续回复')
      })
      return false
    }
  }
  private async progress(j: Job, t: Topic, status: string) {
    const f = this.assert(j)
    if (j.ownerDmOnly || effectiveReplyMode(f) === '简洁文本' || isLowNoiseAllowed(this.s, t)) return
    const directDm = this.shouldSendDmDirect(j.input, t, f)
    const directMainGroup = !directDm && this.shouldSendMainGroupDirect(j.input, t, f, j)
    const header = directMainGroup ? await this.buildMainGroupQuoteHeader(j.input, j) : undefined
    const cardPrefix = header?.cardPrefix || ''
    const card = statusCard(
      f,
      t,
      j,
      status,
      undefined,
      cardPrefix ? { prefix: cardPrefix } : undefined
    )
    try {
      const kit = this.io.cardkit
      if (
        effectiveReplyMode(f) === '流式卡片' &&
        kit &&
        !j.stream?.failed &&
        this.s.grants?.includes('cardkit:card:write')
      ) {
        if (!j.progress) {
          let id = j.stream?.card
          if (!id) {
            try {
              id = await kit.create(f.name, cardPrefix + status)
              await this.db.edit((s) => {
                s.jobs[j.id].stream = {
                  card: id!,
                  seq: 0,
                  ...(cardPrefix ? { prefix: cardPrefix } : {})
                }
              })
            } catch {
              await this.issue('', new Issue('CardKit 暂不可用，使用普通卡片'), true, {
                input: j.input,
                topic: t
              })
            }
          }
          if (id) {
            this.assert(j)
            try {
              const replyInThread = this.effectiveReplyInThread(j.input, t, f)
              const d = await kit.attach(
                j.input,
                id,
                sendingKey(j, status),
                directDm || directMainGroup ? { direct: true } : { replyInThread }
              )
              await this.db.edit((s) => {
                alias(s, j, d)
                s.jobs[j.id].progress = d.id
              })
              return
            } catch (e) {
              if (!(e instanceof Issue) || !e.message.startsWith('飞书接口未通过')) throw e
              await this.db.edit((s) => {
                s.jobs[j.id].stream!.failed = true
                log(s, '流式卡未发送，改用普通卡片')
              })
            }
          }
        } else if (await this.streamText(j, status, false)) return
      }
      this.assert(j)
      if (j.progress) await this.io.patch(j.progress, card)
      else {
        const d = await this.sendOutbound(j.input, card, sendingKey(j, status), {
          topic: t,
          feature: f,
          job: j
        })
        await this.db.edit((s) => {
          alias(s, j, d)
          s.jobs[j.id].progress = d.id
        })
      }
    } catch {
      await this.issue('', new Issue('过程卡未更新，将尝试原话题文本'), true, {
        input: j.input,
        topic: t
      })
    }
  }
  private shouldMirrorOwnerDm(t: Topic | undefined, now = this.clock()): boolean {
    if (
      !t ||
      t.dm ||
      !t.ownerDmMirror?.active ||
      !this.s.identity.owner ||
      typeof this.io.sendDirect !== 'function' ||
      this.closing
    ) {
      return false
    }
    const lastActivity = Math.max(
      t.ownerDmMirror.activatedAt || 0,
      t.lastActiveAt || 0,
      t.lastDeliveredAt || 0
    )
    if (lastActivity > 0 && now - lastActivity > WATCH_EXPIRE_MS) {
      return false
    }
    return true
  }
  private ownerDmMirrorDedupId(t: Topic, topicKey: string, mirrorAnswer: string): string {
    return hash('dm-mirror', t.chat || topicKey, hash(mirrorAnswer))
  }
  private async markOwnerDmMirrored(topicKey: string, dedupId: string) {
    await this.db.edit((s) => {
      const topic = s.topics[topicKey]
      if (!topic?.ownerDmMirror) return
      topic.ownerDmMirror.mirroredHashes = [
        ...new Set([...(topic.ownerDmMirror.mirroredHashes || []), dedupId])
      ].slice(-50)
    })
  }
  private ownerDmSourceHeader(t: Topic): string {
    const rawGroupLabel =
      t.ownerDmMirror?.sourceGroupName ||
      this.s.directory?.groups.find((g) => g.id === t.room)?.name ||
      t.room
    const groupLabel = rawGroupLabel && safe(rawGroupLabel) ? rawGroupLabel : '群 ' + mask(t.room)
    const sourceUrl = t.ownerDmMirror?.sourceUrl || feishuMessageLink(t.room, t.lastInputId || t.root)
    return sourceUrl ? `来源群：${groupLabel} · [查看原群消息](${sourceUrl})` : `来源群：${groupLabel}`
  }
  private async deliverOwnerDmError(params: {
    f: Feature
    t: Topic
    job: Job
    errMsg: string
  }) {
    const { f, t, job, errMsg } = params
    const owner = this.s.identity.owner
    if (this.closing || !owner || typeof this.io.sendDirect !== 'function') return
    const sourceHeader = this.ownerDmSourceHeader(t)
    const checked = sanitizeOutbound(`${sourceHeader}\n\n${errMsg}`)
    const finalMsg = checked.ok ? checked.text : errMsg
    if (effectiveReplyMode(f) === '简洁文本') {
      await this.io.sendDirect(owner, finalMsg, sendingKey(job, 'dm_err'))
      return
    }
    try {
      await this.io.sendDirect(
        owner,
        statusCard(f, t, job, '暂时无法处理', finalMsg),
        sendingKey(job, 'dm_err')
      )
    } catch (e) {
      if (!(e instanceof Issue) || !e.message.startsWith('飞书接口未通过')) throw e
      if (this.closing) return
      await this.io.sendDirect(owner, finalMsg, sendingKey(job, 'dm_err_tx'))
    }
  }
  private async deliverOwnerDmMirror(params: {
    f: Feature
    t: Topic
    topicKey: string
    answer: string
    now: number
    cardJob: Job
    force?: boolean
  }) {
    const { f, t, topicKey, answer, now, cardJob, force } = params
    if (!force && !this.shouldMirrorOwnerDm(t, now)) return
    const owner = this.s.identity.owner
    if (this.closing || !owner || typeof this.io.sendDirect !== 'function') return

    const out = sanitizeOutbound(answer)
    if (!out.ok) return
    const cleanAnswer = out.text
    const dedupId = this.ownerDmMirrorDedupId(t, topicKey, cleanAnswer)
    if (t.ownerDmMirror?.mirroredHashes?.includes(dedupId)) return

    const sourceHeader = this.ownerDmSourceHeader(t)
    const checkedCombined = sanitizeOutbound(`${sourceHeader}\n\n${cleanAnswer}`)
    if (!checkedCombined.ok) return
    const finalMarkdown = checkedCombined.text

    const keyFor = (step: string) => hash('dm-mirror-send', dedupId, step).slice(0, 32)
    const fullCard = statusCard(f, t, cardJob, '已完成', finalMarkdown)
    const cardBytes = cardByteLength(fullCard)

    if (cardBytes > MAX_CARD_BYTES) {
      let uploaded: Attachment | undefined
      if (this.io.upload) {
        try {
          if (this.closing) return
          uploaded = await this.io.upload(Buffer.from(finalMarkdown, 'utf8'), '.md', false, 'reply.md')
        } catch {
          uploaded = undefined
        }
      }
      if (uploaded) {
        const previewMd = buildOverflowPreviewMarkdown(finalMarkdown, 'reply.md')
        const previewCard = overflowPreviewCard(f, t, cardJob, '已完成', finalMarkdown, 'reply.md')
        if (this.closing) return
        if (effectiveReplyMode(f) === '简洁文本') {
          await this.io.sendDirect(owner, previewMd, keyFor('overflow_preview'))
        } else {
          try {
            await this.io.sendDirect(owner, previewCard, keyFor('overflow_preview'))
          } catch (e) {
            if (!(e instanceof Issue) || !e.message.startsWith('飞书接口未通过')) throw e
            if (this.closing) return
            await this.io.sendDirect(owner, previewMd, keyFor('overflow_preview_tx'))
          }
        }
        if (this.closing) return
        await this.io.sendDirect(owner, uploaded, keyFor('overflow_file'))
        await this.markOwnerDmMirrored(topicKey, dedupId)
        return
      }
    }

    const isTextMode = effectiveReplyMode(f) === '简洁文本'
    if (cardBytes <= MAX_CARD_BYTES && !isTextMode) {
      if (this.closing) return
      try {
        await this.io.sendDirect(owner, fullCard, keyFor('0'))
        await this.markOwnerDmMirrored(topicKey, dedupId)
        return
      } catch (e) {
        if (!(e instanceof Issue) || !e.message.startsWith('飞书接口未通过')) throw e
      }
    }

    const parts = chunkText(finalMarkdown, 3000)
    for (let i = 0; i < parts.length; i++) {
      if (this.closing) return
      await this.io.sendDirect(owner, parts[i], keyFor(String(i)))
    }
    await this.markOwnerDmMirrored(topicKey, dedupId)
  }
  private async deliver(j: Job, t: Topic) {
    const f = this.assert(j)
    const out = sanitizeOutbound(j.reply || '')
    requireThat(
      out.ok,
      '结果含受限内部标记（' + (out.blocked || '未通过校验') + '），仅在 Orca 核对'
    )
    const answer = out.text
    const reactionEmoji = isLowNoiseAllowed(this.s, t) ? parseLowNoiseReaction(answer) : undefined

    if (j.ownerDmOnly) {
      requireThat(
        !this.closing && !!this.s.identity.owner && typeof this.io.sendDirect === 'function',
        '主人私聊推送不可用，已暂停回推告警群'
      )
      const dmAnswer = reactionEmoji ? formatLowNoiseDmText(reactionEmoji) : answer
      const now = this.clock()
      await this.deliverOwnerDmMirror({
        f,
        t,
        topicKey: j.topic,
        answer: dmAnswer,
        now,
        cardJob: j,
        force: true
      })
      await this.db.edit((s) => {
        const job = s.jobs[j.id]
        const topic = s.topics[j.topic]
        const actAt = job?.activityAt
        const sHash = job?.saidHash
        s.checks.delivered = now
        if (topic) {
          const ansHash = hash(answer)
          topic.lastDeliveredAt = now
          topic.lastActiveAt = now
          topic.lastDeliveredTextHash = ansHash
          topic.lastDeliveredTurnId = actAt ? String(actAt) : hash(j.id, answer)
          if (actAt !== undefined)
            topic.lastObservedActivityAt = Math.max(topic.lastObservedActivityAt || 0, actAt)
          if (sHash) topic.lastObservedSaidHash = sHash
          topic.deliveredHashes = [...new Set([...(topic.deliveredHashes || []), ansHash])].slice(
            -30
          )
          topic.watchActive = true
          delete topic.desktopInterruptedAt
        }
        if (job) {
          job.parts = 1
          if (job.stage !== 'done') finish(job, now)
        }
      })
      await this.finalizeQueueCard(j.id)
      return
    }

    if (reactionEmoji) {
      this.assert(j)
      if (this.s.grants === null || this.s.grants.includes('im:message.reactions:write_only')) {
        await this.io.react(j.input, reactionEmoji)
      }
      await this.db.edit((s) => {
        const topic = s.topics[j.topic]
        const actAt = s.jobs[j.id].activityAt
        const sHash = s.jobs[j.id].saidHash
        s.jobs[j.id].parts = 1
        const now = this.clock()
        s.checks.delivered = now
        if (topic) {
          const ansHash = hash(answer)
          topic.lastDeliveredAt = now
          topic.lastActiveAt = now
          topic.lastDeliveredTextHash = ansHash
          topic.lastDeliveredTurnId = actAt ? String(actAt) : hash(j.id, answer)
          if (actAt !== undefined)
            topic.lastObservedActivityAt = Math.max(topic.lastObservedActivityAt || 0, actAt)
          if (sHash) topic.lastObservedSaidHash = sHash
          topic.deliveredHashes = [...new Set([...(topic.deliveredHashes || []), ansHash])].slice(
            -30
          )
          topic.watchActive = true
          delete topic.desktopInterruptedAt
        }
        finish(s.jobs[j.id], now)
        log(s, '低扰表情反馈：' + reactionEmoji)
      })
      await this.finalizeQueueCard(j.id)
      return
    }

    await this.deliverPayload({
      f,
      t,
      input: j.input,
      answer,
      cardStatus: '已完成',
      cardJob: j,
      allowStream: true,
      allowProgressPatch: true,
      startPart: j.parts || 0,
      keyFor: (step) => sendingKey(j, 'final' + step),
      checkGuard: () => {
        this.assert(j)
        return true
      },
      onStep: async (delivery, partIndex, totalParts) => {
        await this.db.edit((s) => {
          if (delivery) alias(s, j, delivery)
          s.jobs[j.id].parts = partIndex + 1
          if (partIndex === totalParts - 1) {
            const topic = s.topics[j.topic]
            const actAt = s.jobs[j.id].activityAt
            const sHash = s.jobs[j.id].saidHash
            const now = this.clock()
            s.checks.delivered = now
            if (topic) {
              const ansHash = hash(answer)
              topic.lastDeliveredAt = now
              topic.lastActiveAt = now
              topic.lastDeliveredTextHash = ansHash
              topic.lastDeliveredTurnId = actAt ? String(actAt) : hash(j.id, answer)
              if (actAt !== undefined)
                topic.lastObservedActivityAt = Math.max(
                  topic.lastObservedActivityAt || 0,
                  actAt
                )
              if (sHash) topic.lastObservedSaidHash = sHash
              topic.deliveredHashes = [
                ...new Set([...(topic.deliveredHashes || []), ansHash])
              ].slice(-30)
              topic.watchActive = true
              delete topic.desktopInterruptedAt
            }
            finish(s.jobs[j.id], now)
          }
        })
      }
    })
    await this.finalizeQueueCard(j.id)
  }
  async share(id: string, name: string, data: string) {
    const job = this.s.jobs[id]
    requireThat(
      this.io.upload &&
        job?.stage === 'done' &&
        job.topic &&
        job.parts &&
        Date.now() - job.start < 24 * 60 * minute &&
        !job.shared,
      '仅支持已完成话题的一次手动回传'
    )
    this.assert(job)
    requireThat(
      typeof data === 'string' && data.length < 700000 && typeof name === 'string' && safe(name),
      '附件名称或大小不安全'
    )
    const b = Buffer.from(data, 'base64'),
      image = /\.(?:png|jpe?g|webp|gif)$/i.test(name)
    requireThat(b.length <= 512 * 1024, '回传文件限制 512 KB')
    const ext = fileType(b, { name, key: 'local', kind: image ? 'image' : 'file' })
    await this.db.edit((s) => {
      requireThat(!s.jobs[id].shared, '已提交，请勿重复发送')
      s.jobs[id].shared = '上传中'
    })
    try {
      this.assert(job)
      const post = await this.io.upload(b, ext, image)
      const f = this.assert(job)
      const t = this.s.topics[job.topic]
      const d = await this.sendOutbound(job.input, post, sendingKey(job, 'attachment'), {
        topic: t,
        feature: f,
        job
      })
      await this.db.edit((s) => {
        alias(s, job, d)
        s.jobs[id].shared = '已回传'
        s.checks.upload = Date.now()
      })
    } catch (e) {
      await this.db.edit((s) => {
        s.jobs[id].shared = '回传待核对'
        log(s, '附件回传待核对，不重复上传')
      })
      throw e
    }
  }
  private syncBusyChat(chatId: string): boolean {
    for (const j of Object.values(this.s.jobs)) {
      if (j.stage === 'done' || j.stage === 'review') continue
      if (this.s.topics[j.topic]?.chat === chatId) return true
    }
    for (const id of [...this.running, ...this.committing]) {
      const j = this.s.jobs[id]
      if (j && this.s.topics[j.topic]?.chat === chatId) return true
    }
    return false
  }
  private syncBusyTopic(topicKey: string): boolean {
    for (const j of Object.values(this.s.jobs)) {
      if (j.stage === 'done' || j.stage === 'review') continue
      if (j.topic === topicKey) return true
    }
    return false
  }
  private isActiveJobTag(tag?: string): boolean {
    if (!tag) return false
    return Object.values(this.s.jobs).some((j) => j.stage !== 'done' && marker(j.id) === tag)
  }
  private syntheticInput(t: Topic, now: number): Incoming {
    return {
      app: this.s.identity.app,
      tenant: this.s.identity.tenant,
      event: 'async-' + uid(),
      room: t.room,
      dm: t.dm,
      actor: t.person,
      id: t.lastInputId || t.root,
      root: t.root,
      thread: t.thread,
      text: '',
      time: now,
      files: [],
      at: !t.dm
    }
  }
  private resolveAsyncTarget(
    entries: { topicKey: string; t: Topic }[],
    chatEntries: ChatEntry[],
    chatInfo: { lastAsked?: string },
    tag?: string
  ): { target?: { topicKey: string; t: Topic }; desktopInterrupted?: boolean; isAsyncWake: boolean; ambiguous?: boolean } {
    if (entries.length === 1 && entries[0].t.strategy !== 'bind' && entries[0].t.targetKind !== 'session') {
      return { target: entries[0], isAsyncWake: true }
    }
    const distinctTargets = new Set(
      entries.map((e) => (e.t.dm ? 'dm:' + e.t.person : 'room:' + e.t.room))
    )
    const isMultiDestination = distinctTargets.size > 1
    let triggerIdx = -1
    for (let i = chatEntries.length - 2; i >= 0; i--) {
      if (chatEntries[i]?.kind === 'message' && chatEntries[i]?.role === 'user') {
        triggerIdx = i
        break
      }
    }
    const triggerText = (triggerIdx >= 0 ? chatEntries[triggerIdx]?.text : undefined) || chatInfo.lastAsked || ''
    const wake = isAsyncWakePrompt(triggerText)
    if (tag) {
      const hit = entries.find((e) => e.t.jobTags?.includes(tag))
      return hit ? { target: hit, isAsyncWake: true } : { isAsyncWake: wake }
    }
    if (!wake) {
      return { desktopInterrupted: true, isAsyncWake: false }
    }
    const allTags = entries.flatMap((e) => e.t.jobTags || [])
    let originUser: ChatEntry | undefined
    for (let i = triggerIdx - 1; i >= 0; i--) {
      const e = chatEntries[i]
      if (e?.kind !== 'message' || e.role !== 'user') continue
      if (isAsyncWakePrompt(e.text || '')) continue
      originUser = e
      break
    }
    if (originUser) {
      const originText = originUser.text || ''
      if (!isFeishuPrompt(originText, allTags)) {
        return { desktopInterrupted: true, isAsyncWake: false }
      }
      const matchedByTag = entries.find((e) =>
        (e.t.jobTags || []).some((tg) => originText.includes(tg))
      )
      if (matchedByTag) {
        return { target: matchedByTag, isAsyncWake: true }
      }
      const anchorRoom = originText.match(/\[飞书锚点\][^\n]*\bchat_id=([^\s]+)/)?.[1]
      if (anchorRoom) {
        const roomMatches = entries.filter((e) => e.t.room === anchorRoom)
        if (roomMatches.length > 0) {
          return { target: roomMatches[0], isAsyncWake: true }
        }
        return { isAsyncWake: true, ambiguous: true }
      }
      if (isMultiDestination) {
        return { isAsyncWake: true, ambiguous: true }
      }
      return { target: entries[0], isAsyncWake: true }
    }
    if (isMultiDestination) {
      return { isAsyncWake: true, ambiguous: true }
    }
    if (
      entries[0].t.desktopInterruptedAt &&
      entries[0].t.desktopInterruptedAt >= (entries[0].t.lastDeliveredAt || 0)
    ) {
      return { desktopInterrupted: true, isAsyncWake: false }
    }
    return { target: entries[0], isAsyncWake: true }
  }
  private async recordObserved(
    topicKeys: string[],
    chatInfo: { lastActivityAt?: number; lastSaid?: string },
    opts?: { desktopInterruptedAt?: number; skipHash?: string; logNote?: string }
  ) {
    await this.db.edit((s) => {
      const saidHash = chatInfo.lastSaid ? hash(chatInfo.lastSaid) : undefined
      for (const topicKey of topicKeys) {
        const topic = s.topics[topicKey]
        if (!topic) continue
        if (chatInfo.lastActivityAt !== undefined)
          topic.lastObservedActivityAt = Math.max(topic.lastObservedActivityAt || 0, chatInfo.lastActivityAt)
        if (saidHash) topic.lastObservedSaidHash = saidHash
        if (opts?.desktopInterruptedAt !== undefined)
          topic.desktopInterruptedAt = Math.max(topic.desktopInterruptedAt || 0, opts.desktopInterruptedAt)
        if (opts?.skipHash) {
          topic.lastDeliveredTextHash = opts.skipHash
          topic.deliveredHashes = [...new Set([...(topic.deliveredHashes || []), opts.skipHash])].slice(-30)
        }
      }
      if (opts?.logNote) log(s, opts.logNote)
    })
  }
  private async deliverAsyncReply(
    topicKey: string,
    answer: string,
    chatInfo: { lastActivityAt?: number; lastSaid?: string },
    now: number,
    forceDmOnly = false
  ) {
    const t = this.s.topics[topicKey]
    if (!t || !t.chat || this.closing || this.syncBusyChat(t.chat)) return
    const f = this.resolveTopicFeature(t)
    if (!f || !permitted(this.s, t, { room: t.room, dm: t.dm, actor: t.person })) return
    const cleanHash = hash(answer)
    const dmTakeover = forceDmOnly || this.shouldMirrorOwnerDm(t, now)
    const reactionEmoji = isLowNoiseAllowed(this.s, t) ? parseLowNoiseReaction(answer) : undefined

    const input = this.syntheticInput(t, now)
    const cardJob: Job = { id: uid(), topic: topicKey, input, stage: 'outbox', start: now, sourceCount: 0 }

    if (dmTakeover) {
      const dmAnswer = reactionEmoji ? formatLowNoiseDmText(reactionEmoji) : answer
      const dmDedupId = this.ownerDmMirrorDedupId(t, topicKey, dmAnswer)
      const dmAlreadySent = Boolean(t.ownerDmMirror?.mirroredHashes?.includes(dmDedupId))
      if (dmAlreadySent) {
        if (t.lastDeliveredTextHash !== cleanHash) {
          await this.recordObserved([topicKey], chatInfo, { skipHash: cleanHash })
        }
        return
      }
      await this.deliverOwnerDmMirror({
        f,
        t,
        topicKey,
        answer: dmAnswer,
        now,
        cardJob,
        force: forceDmOnly
      })
      await this.db.edit((s) => {
        const topic = s.topics[topicKey]
        if (topic) {
          topic.lastDeliveredAt = now
          topic.lastActiveAt = now
          topic.lastDeliveredTextHash = cleanHash
          topic.lastDeliveredTurnId =
            chatInfo.lastActivityAt !== undefined
              ? String(chatInfo.lastActivityAt)
              : hash('async', cleanHash, now)
          if (chatInfo.lastActivityAt !== undefined)
            topic.lastObservedActivityAt = Math.max(
              topic.lastObservedActivityAt || 0,
              chatInfo.lastActivityAt
            )
          if (chatInfo.lastSaid) topic.lastObservedSaidHash = hash(chatInfo.lastSaid)
          topic.deliveredHashes = [...new Set([...(topic.deliveredHashes || []), cleanHash])].slice(
            -30
          )
          topic.watchActive = true
          delete topic.desktopInterruptedAt
        }
        s.checks.delivered = now
      })
      return
    }

    if (t.lastDeliveredTextHash === cleanHash) return

    if (reactionEmoji) {
      if (this.s.grants === null || this.s.grants.includes('im:message.reactions:write_only')) {
        await this.io.react(input, reactionEmoji)
      }
      await this.db.edit((s) => {
        const topic = s.topics[topicKey]
        if (topic) {
          topic.lastDeliveredAt = now
          topic.lastActiveAt = now
          topic.lastDeliveredTextHash = cleanHash
          topic.lastDeliveredTurnId =
            chatInfo.lastActivityAt !== undefined
              ? String(chatInfo.lastActivityAt)
              : hash('async', cleanHash, now)
          if (chatInfo.lastActivityAt !== undefined)
            topic.lastObservedActivityAt = Math.max(
              topic.lastObservedActivityAt || 0,
              chatInfo.lastActivityAt
            )
          if (chatInfo.lastSaid) topic.lastObservedSaidHash = hash(chatInfo.lastSaid)
          topic.deliveredHashes = [...new Set([...(topic.deliveredHashes || []), cleanHash])].slice(
            -30
          )
          topic.watchActive = true
          delete topic.desktopInterruptedAt
        }
        s.checks.delivered = now
        log(s, '异步低扰表情反馈：' + reactionEmoji)
      })
      return
    }

    await this.deliverPayload({
      f,
      t,
      input,
      answer,
      cardStatus: '已完成',
      cardJob,
      allowStream: false,
      allowProgressPatch: false,
      keyFor: (step) => hash(t.chat!, 'async', cleanHash, step).slice(0, 32),
      checkGuard: () => !this.closing && !this.syncBusyChat(t.chat!),
      onStep: async (delivery, partIndex, totalParts) => {
        await this.db.edit((s) => {
          if (delivery) aliasTopic(s, topicKey, input, delivery)
          if (partIndex === totalParts - 1) {
            const topic = s.topics[topicKey]
            if (topic) {
              topic.lastDeliveredAt = now
              topic.lastActiveAt = now
              topic.lastDeliveredTextHash = cleanHash
              topic.lastDeliveredTurnId =
                chatInfo.lastActivityAt !== undefined
                  ? String(chatInfo.lastActivityAt)
                  : hash('async', cleanHash, now)
              if (chatInfo.lastActivityAt !== undefined)
                topic.lastObservedActivityAt = Math.max(
                  topic.lastObservedActivityAt || 0,
                  chatInfo.lastActivityAt
                )
              if (chatInfo.lastSaid) topic.lastObservedSaidHash = hash(chatInfo.lastSaid)
              topic.deliveredHashes = [
                ...new Set([...(topic.deliveredHashes || []), cleanHash])
              ].slice(-30)
              topic.watchActive = true
              delete topic.desktopInterruptedAt
            }
            s.checks.delivered = now
          }
        })
      }
    })
    const pendingQueued = Object.values(this.s.jobs).filter(
      (x) =>
        x.topic === topicKey &&
        x.input.id === input.id &&
        x.queueCard &&
        (x.queueCard.state === 'waiting' || x.queueCard.state === 'running')
    )
    for (const pj of pendingQueued) {
      await this.finalizeQueueCard(pj.id).catch(() => {})
    }
  }
  private async pushAsyncNeedsYou(
    topicKey: string,
    q: Question,
    chatInfo: { lastActivityAt?: number; lastSaid?: string },
    now: number
  ) {
    const t = this.s.topics[topicKey]
    if (!t || !t.chat || this.closing || this.syncBusyChat(t.chat)) return
    if (!permitted(this.s, t, { room: t.room, dm: t.dm, actor: t.person })) return
    const qKey = hash(q.uid, q.event, q.version)
    if (t.handledQuestions?.includes(qKey)) return
    const jobId = uid()
    const input = this.syntheticInput(t, now)
    const token = await this.db.edit((s) => {
      const topic = s.topics[topicKey]
      if (!topic || topic.handledQuestions?.includes(qKey)) return ''
      const j: Job = {
        id: jobId,
        topic: topicKey,
        input,
        stage: 'asking',
        start: now,
        sourceCount: 0,
        asyncFollowUp: true
      }
      s.jobs[jobId] = j
      topic.handledQuestions = [...new Set([...(topic.handledQuestions || []), qKey])].slice(-50)
      topic.jobTags = [...new Set([...(topic.jobTags || []), marker(jobId)])].slice(-20)
      topic.lastActiveAt = now
      if (chatInfo.lastActivityAt !== undefined)
        topic.lastObservedActivityAt = Math.max(topic.lastObservedActivityAt || 0, chatInfo.lastActivityAt)
      if (chatInfo.lastSaid) topic.lastObservedSaidHash = hash(chatInfo.lastSaid)
      return ticket(s, j, 'ask', q)
    })
    if (!token) return
    try {
      await this.sendCard(token)
    } catch {
      await this.db
        .edit((s) => {
          if (s.jobs[jobId] && s.jobs[jobId].stage !== 'done') finish(s.jobs[jobId])
        })
        .catch(() => {})
    }
  }
  async watch(now = this.clock(), force = false) {
    if (this.closing || this.watching) return
    if (!this.bot.inspectChat && !this.bot.listNeedsYou) return
    this.watching = true
    try {
      const expiredKeys: string[] = []
      const byBot = new Map<string, { topicKey: string; t: Topic }[]>()
      const bySessionChat = new Map<string, { topicKey: string; t: Topic }[]>()
      for (const [topicKey, t] of Object.entries(this.s.topics)) {
        if (!t.chat || !t.watchActive) continue
        const lastActive = t.lastActiveAt || t.lastDeliveredAt || 0
        if (now - lastActive > WATCH_EXPIRE_MS) {
          expiredKeys.push(topicKey)
          continue
        }
        if (this.syncBusyTopic(topicKey) || this.syncBusyChat(t.chat)) continue
        if (t.targetKind === 'session') {
          if (!permitted(this.s, t, { room: t.room, dm: t.dm, actor: t.person })) continue
          const list = bySessionChat.get(t.chat) || []
          list.push({ topicKey, t })
          bySessionChat.set(t.chat, list)
          continue
        }
        const f = this.s.rules.features.find((x) => x.key === t.key && x.bot === t.bot)
        if (!f?.enabled || !permitted(this.s, t, { room: t.room, dm: t.dm, actor: t.person })) continue
        const list = byBot.get(t.bot) || []
        list.push({ topicKey, t })
        byBot.set(t.bot, list)
      }
      if (expiredKeys.length) {
        await this.db
          .edit((s) => {
            for (const k of expiredKeys) {
              if (s.topics[k]) {
                s.topics[k].watchActive = false
                if (s.topics[k].ownerDmMirror) s.topics[k].ownerDmMirror!.active = false
              }
            }
          })
          .catch(() => {})
      }
      for (const [botId, botTopics] of byBot) {
        if (this.closing) return
        const hasActiveTopic = botTopics.some(
          ({ t }) => now - (t.lastActiveAt || t.lastDeliveredAt || 0) <= ACTIVE_WINDOW_MS
        )
        const isActive = hasActiveTopic || this.botHasPendingAsync.get(botId) === true
        const interval = isActive ? ACTIVE_POLL_MS : QUIET_POLL_MS
        if (!force && (this.botWatchNext.get(botId) || 0) > now) continue
        this.botWatchNext.set(botId, now + interval)

        let chats
        try {
          chats = await this.bot.chats(botId)
        } catch {
          continue
        }
        const needsBatch = this.bot.listNeedsYou
          ? await this.bot.listNeedsYou(botId).catch(() => ({ items: [], inProgressCount: 0 }))
          : { items: [], inProgressCount: 0 }
        let botPending = (needsBatch.inProgressCount || 0) > 0

        const byChat = new Map<string, { topicKey: string; t: Topic }[]>()
        for (const entry of botTopics) {
          const list = byChat.get(entry.t.chat!) || []
          list.push(entry)
          byChat.set(entry.t.chat!, list)
        }

        for (const [chatId, entries] of byChat) {
          if (this.closing || this.syncBusyChat(chatId)) continue
          entries.sort(
            (a, b) =>
              (b.t.lastActiveAt || b.t.lastDeliveredAt || 0) -
              (a.t.lastActiveAt || a.t.lastDeliveredAt || 0)
          )
          const chatInfo = chats.find((c) => c.id === chatId && !c.closed)
          if (!chatInfo) continue

          const chatItems = needsBatch.items.filter((item: any) => {
            if (item?.chat?.id !== chatId) return false
            if (item.status !== 'needs_you' || item.closedAt) return false
            const qEvent = item.question?.eventId
            if (!qEvent || !item.uid || !Number.isSafeInteger(item.version)) return false
            const qKey = hash(item.uid, qEvent, item.version)
            if (entries.some(({ t }) => t.handledQuestions?.includes(qKey))) return false
            if (
              Object.values(this.s.cards).some(
                (c) =>
                  c.type === 'ask' &&
                  c.q &&
                  c.q.uid === item.uid &&
                  c.q.event === qEvent &&
                  c.q.version === item.version
              )
            )
              return false
            return true
          })

          const maxObservedAt = Math.max(0, ...entries.map(({ t }) => t.lastObservedActivityAt || 0))
          const saidHash = chatInfo.lastSaid ? hash(chatInfo.lastSaid) : undefined
          const saidBody = chatInfo.lastSaid ? parseAssistantText(chatInfo.lastSaid).text : ''
          const saidBodyHash = saidBody ? hash(saidBody) : undefined
          const activityAdvanced =
            typeof chatInfo.lastActivityAt === 'number' && chatInfo.lastActivityAt > maxObservedAt
          const saidAdvanced =
            !!saidHash && entries.every(({ t }) => t.lastObservedSaidHash !== saidHash)
          const saidBodyIsNew =
            !!saidBodyHash && entries.every(({ t }) => t.lastDeliveredTextHash !== saidBodyHash)
          const hasPending = this.chatPending.has(chatId)
          const shouldInspect =
            activityAdvanced ||
            (maxObservedAt === 0 && saidAdvanced) ||
            (saidAdvanced &&
              (entries.some(({ t }) => !!t.lastObservedSaidHash) || saidBodyIsNew)) ||
            hasPending ||
            chatItems.length > 0

          if (!shouldInspect) continue

          this.watchingChats.add(chatId)
          try {
            if (this.closing || this.syncBusyChat(chatId)) continue
            const snap = this.bot.inspectChat
              ? await this.bot.inspectChat(botId, chatId).catch(() => undefined)
              : undefined
            const finished = snap ? isFinishedChatState(snap.state) : false
            if (snap && !finished) {
              this.chatPending.add(chatId)
              botPending = true
            } else {
              this.chatPending.delete(chatId)
            }

            let resolvedReplyTarget: { topicKey: string; t: Topic } | undefined
            let resolvedDesktopInterrupted = false
            let resolvedAsyncWake = false

            if (snap && finished) {
              const latest = snap.entries.at(-1)
              if (
                latest?.kind === 'message' &&
                latest.role === 'assistant' &&
                !latest.shortened &&
                typeof latest.text === 'string'
              ) {
                const parsed = parseAssistantText(latest.text)
                if (this.isActiveJobTag(parsed.tag)) continue
                const resolved = this.resolveAsyncTarget(entries, snap.entries, chatInfo, parsed.tag)
                resolvedReplyTarget = resolved.target
                resolvedDesktopInterrupted = !!resolved.desktopInterrupted
                resolvedAsyncWake = resolved.isAsyncWake
                const isIgnoredText =
                  !parsed.text ||
                  /^NO_REPLY$/i.test(parsed.text) ||
                  /^\[?FT-READ-/i.test(parsed.text)
                if (isIgnoredText) {
                  await this.recordObserved(
                    entries.map((e) => e.topicKey),
                    chatInfo
                  )
                } else if (resolved.desktopInterrupted) {
                  await this.recordObserved(
                    entries.map((e) => e.topicKey),
                    chatInfo,
                    { desktopInterruptedAt: chatInfo.lastActivityAt || now }
                  )
                } else if (resolved.target) {
                  const out = sanitizeOutbound(parsed.text)
                  const cleanHash = hash(out.ok ? out.text : parsed.text)
                  const targetTopic = this.s.topics[resolved.target.topicKey]
                  const reactionForMirror =
                    out.ok && targetTopic && isLowNoiseAllowed(this.s, targetTopic)
                      ? parseLowNoiseReaction(out.text)
                      : undefined
                  const mirrorTextCandidate = reactionForMirror
                    ? formatLowNoiseDmText(reactionForMirror)
                    : out.ok
                      ? out.text
                      : ''
                  const mirrorPending =
                    out.ok &&
                    !!targetTopic &&
                    this.shouldMirrorOwnerDm(targetTopic, now) &&
                    targetTopic.lastDeliveredTextHash === cleanHash &&
                    (targetTopic.lastDeliveredAt || 0) >= (targetTopic.ownerDmMirror?.activatedAt || 0) &&
                    !targetTopic.ownerDmMirror?.mirroredHashes?.includes(
                      this.ownerDmMirrorDedupId(
                        targetTopic,
                        resolved.target.topicKey,
                        mirrorTextCandidate
                      )
                    )
                  const alreadyDelivered =
                    !mirrorPending &&
                    (targetTopic?.lastDeliveredTextHash === cleanHash ||
                      (targetTopic?.deliveredHashes?.includes(cleanHash) &&
                        (chatInfo.lastActivityAt === undefined ||
                          chatInfo.lastActivityAt <= (targetTopic.lastObservedActivityAt || 0))))
                  if (alreadyDelivered) {
                    await this.recordObserved(
                      entries.map((e) => e.topicKey),
                      chatInfo
                    )
                  } else if (!out.ok) {
                    const note = await this.formatIssueNote(
                      '异步回复含受限内部标记（' + (out.blocked || '未通过校验') + '），仅在 Orca 核对',
                      '',
                      { input: this.syntheticInput(resolved.target.t, now), topic: resolved.target.t }
                    ).catch(() => '异步回复含受限内部标记，仅在 Orca 核对')
                    await this.recordObserved(
                      [resolved.target.topicKey],
                      chatInfo,
                      { skipHash: cleanHash, logNote: note }
                    )
                  } else {
                    if (out.redacted.length) {
                      const note = await this.formatIssueNote(
                        '异步回复已自动脱敏发送（命中：' + out.redacted.join('、') + '）',
                        '',
                        { input: this.syntheticInput(resolved.target.t, now), topic: resolved.target.t }
                      ).catch(() => '异步回复已自动脱敏发送')
                      await this.db.edit((s) => log(s, note)).catch(() => {})
                    }
                    const forceDmForTag = Boolean(
                      parsed.tag && targetTopic?.dmOnlyJobTags?.includes(parsed.tag)
                    )
                    await this.deliverAsyncReply(
                      resolved.target.topicKey,
                      out.text,
                      chatInfo,
                      now,
                      forceDmForTag
                    ).catch(
                      (e) => {
                        this.chatPending.add(chatId)
                        botPending = true
                        return this.issue('', e, false, {
                          input: this.syntheticInput(resolved.target!.t, now),
                          topic: resolved.target!.t
                        })
                      }
                    )
                  }
                } else {
                  await this.recordObserved(
                    entries.map((e) => e.topicKey),
                    chatInfo,
                    resolved.ambiguous
                      ? { logNote: '共享固定会话异步回复无法唯一确认来源群，已保守跳过防串群' }
                      : undefined
                  )
                }
              }
            }

            if (
              chatItems.length > 0 &&
              this.bot.showItem &&
              !this.closing &&
              !this.syncBusyChat(chatId)
            ) {
              const earliestTopicTime = Math.min(
                ...entries.map(({ t }) =>
                  Math.min(
                    t.cursor || Infinity,
                    t.lastDeliveredAt || Infinity,
                    t.lastActiveAt || Infinity
                  )
                )
              )
              for (const item of chatItems) {
                const itemTs = parseTimestampMs(item.updatedAt ?? item.createdAt)
                if (
                  itemTs !== undefined &&
                  Number.isFinite(earliestTopicTime) &&
                  itemTs < earliestTopicTime - 60000
                )
                  continue
                const isMultiDestination =
                  new Set(entries.map((e) => (e.t.dm ? 'dm:' + e.t.person : 'room:' + e.t.room))).size > 1
                let qTarget: { topicKey: string; t: Topic } | undefined
                if (entries.length === 1 && entries[0].t.strategy !== 'bind') {
                  qTarget = entries[0]
                } else {
                  const qText = typeof item.question?.text === 'string' ? item.question.text : ''
                  const tags: string[] = qText.match(/FT-[0-9a-f]{16,64}/gi) || []
                  if (tags.length > 0) {
                    qTarget = entries.find((e) =>
                      tags.some((tg) => e.t.jobTags?.includes(tg))
                    )
                  } else if (!resolvedDesktopInterrupted) {
                    const candidate = isMultiDestination
                      ? resolvedReplyTarget
                      : resolvedReplyTarget || entries[0]
                    if (candidate) {
                      const notInterrupted =
                        !candidate.t.desktopInterruptedAt ||
                        candidate.t.desktopInterruptedAt < (candidate.t.lastDeliveredAt || 0)
                      const wakeOk =
                        resolvedAsyncWake ||
                        !!resolvedReplyTarget ||
                        isAsyncWakePrompt(chatInfo.lastAsked || '')
                      if (notInterrupted && wakeOk) qTarget = candidate
                    }
                  }
                }
                if (!qTarget) continue
                try {
                  const shown = await this.bot.showItem(item.number)
                  const q = readQuestion(shown?.item, qTarget.t, undefined, {
                    allowUntagged: true,
                    events: shown?.events
                  })
                  if (q) {
                    await this.pushAsyncNeedsYou(qTarget.topicKey, q, chatInfo, now)
                    break
                  }
                } catch (e) {
                  await this.issue('', e, false, {
                    input: this.syntheticInput(qTarget.t, now),
                    topic: qTarget.t
                  })
                }
              }
            }
          } finally {
            this.watchingChats.delete(chatId)
          }
        }
        this.botHasPendingAsync.set(botId, botPending)
      }
      if (bySessionChat.size > 0 && this.bot.inspectChat) {
        for (const [chatId, entries] of bySessionChat) {
          if (this.closing || this.syncBusyChat(chatId)) continue
          const sessionKey = '__session__:' + chatId
          const hasActiveTopic = entries.some(
            ({ t }) => now - (t.lastActiveAt || t.lastDeliveredAt || 0) <= ACTIVE_WINDOW_MS
          )
          const interval = hasActiveTopic || this.chatPending.has(chatId) ? ACTIVE_POLL_MS : QUIET_POLL_MS
          if (!force && (this.botWatchNext.get(sessionKey) || 0) > now) continue
          this.botWatchNext.set(sessionKey, now + interval)
          entries.sort(
            (a, b) =>
              (b.t.lastActiveAt || b.t.lastDeliveredAt || 0) -
              (a.t.lastActiveAt || a.t.lastDeliveredAt || 0)
          )
          this.watchingChats.add(chatId)
          try {
            if (this.closing || this.syncBusyChat(chatId)) continue
            const snap = await this.bot.inspectChat('', chatId).catch(() => undefined)
            if (!snap) continue
            const finished = isFinishedChatState(snap.state)
            if (!finished) {
              this.chatPending.add(chatId)
              continue
            }
            this.chatPending.delete(chatId)
            const latest = snap.entries.at(-1)
            if (
              latest?.kind !== 'message' ||
              latest.role !== 'assistant' ||
              latest.shortened ||
              typeof latest.text !== 'string'
            )
              continue
            const latestSaidHash = hash(latest.text)
            const parsed = parseAssistantText(latest.text)
            if (this.isActiveJobTag(parsed.tag)) continue
            const chatInfo = { lastActivityAt: now, lastSaid: latest.text, lastAsked: undefined as string | undefined }
            const resolved = this.resolveAsyncTarget(entries, snap.entries, chatInfo, parsed.tag)
            const unchangedSaid = entries.every(({ t }) => t.lastObservedSaidHash === latestSaidHash)
            const isIgnoredText =
              !parsed.text ||
              /^NO_REPLY$/i.test(parsed.text) ||
              /^\[?FT-READ-/i.test(parsed.text)
            if (isIgnoredText) {
              if (unchangedSaid) continue
              await this.recordObserved(
                entries.map((e) => e.topicKey),
                chatInfo
              )
            } else if (resolved.desktopInterrupted) {
              if (
                unchangedSaid &&
                entries.every(({ t }) => typeof t.desktopInterruptedAt === 'number')
              )
                continue
              await this.recordObserved(
                entries.map((e) => e.topicKey),
                chatInfo,
                { desktopInterruptedAt: now }
              )
            } else if (resolved.target) {
              const out = sanitizeOutbound(parsed.text)
              const cleanHash = hash(out.ok ? out.text : parsed.text)
              const targetTopic = this.s.topics[resolved.target.topicKey]
              const alreadyDelivered =
                targetTopic?.lastDeliveredTextHash === cleanHash ||
                targetTopic?.deliveredHashes?.includes(cleanHash)
              if (alreadyDelivered) {
                if (unchangedSaid) continue
                await this.recordObserved(
                  entries.map((e) => e.topicKey),
                  chatInfo
                )
              } else if (!out.ok) {
                await this.recordObserved([resolved.target.topicKey], chatInfo, {
                  skipHash: cleanHash
                })
              } else {
                await this.deliverAsyncReply(resolved.target.topicKey, out.text, chatInfo, now).catch(
                  (e) => {
                    this.chatPending.add(chatId)
                    return this.issue('', e, false, {
                      input: this.syntheticInput(resolved.target!.t, now),
                      topic: resolved.target!.t
                    })
                  }
                )
              }
            }
          } finally {
            this.watchingChats.delete(chatId)
          }
        }
      }
    } finally {
      this.watching = false
    }
  }
  async resolve(id: string, action: 'discard' | 'redeliver') {
    await this.db.edit((s) => {
      const j = s.jobs[id]
      requireThat(j?.stage === 'review', '仅处理待核对记录')
      if (action === 'redeliver') {
        requireThat(j.reply, '没有可补投的结果')
        j.stage = 'outbox'
        j.outAt = this.clock()
        delete j.retry
      } else {
        finish(j, this.clock())
        for (const c of cards(s, j)) c.state = 'closed'
      }
      log(s, action === 'discard' ? '已手动结束核对' : '已申请仅补投原结果')
    })
    if (action === 'discard') {
      await this.finalizeQueueCard(id).catch(() => {})
    }
  }
}
function eventKey(m: Incoming) {
  return m.dm ? 'dm' : m.at ? 'at' : 'event'
}
