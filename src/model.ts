import { z } from 'zod'
import { randomUUID, createHash } from 'node:crypto'
import permissions from './scopes.json'
import {
  eventName,
  callbackName,
  scopeGroups,
  defaultScopeGroupIds,
  requiredScopeGroupIds,
  normalizeScopeGroups,
  resolveTenantScopes,
  buildScopeManifest,
  buildAddons
} from './permissions'
export {
  eventName,
  callbackName,
  scopeGroups,
  defaultScopeGroupIds,
  requiredScopeGroupIds,
  normalizeScopeGroups,
  resolveTenantScopes,
  buildScopeManifest,
  buildAddons
}
export const scopes = permissions.scopes.tenant
export const addons = buildAddons()
export const uid = () => randomUUID()
export const hash = (...args: unknown[]) =>
  createHash('sha256').update(JSON.stringify(args)).digest('hex')
export class Issue extends Error {}
export class TransientIssue extends Issue {}
export function requireThat(val: unknown, message: string): asserts val {
  if (!val) throw new Issue(message)
}
export const reason = (e: unknown) =>
  e instanceof Issue ? e.message : '服务暂时不可用，请检查连接和权限'
const id = z
  .string()
  .min(1)
  .max(180)
  .regex(/^[\w:.~-]+$/)
  .refine((x) => !['constructor', '__proto__', 'prototype'].includes(x))
const label = z
  .string()
  .trim()
  .min(1)
  .max(24)
  .regex(/^[\p{L}\p{N}_· -]+$/u)
const ids = z.array(id).max(500)
import {
  isValidPattern,
  type AutoWatchPayload,
  type AutoWatchRuntimeState
} from './autowatch'
export const modes = ['简洁文本', '流式卡片', '分步折叠'] as const
export type ReplyMode = (typeof modes)[number]
export const defaultReplyMode: ReplyMode = '简洁文本'
export const dmSessionModes = ['reuse', 'topic'] as const
export type DmSessionMode = (typeof dmSessionModes)[number]
export const groupReplyModes = ['thread', 'quote'] as const
export type GroupReplyMode = (typeof groupReplyModes)[number]
export const memberAccessModes = ['owner_and_group_members', 'owner_only', 'selected'] as const
export type MemberAccessMode = (typeof memberAccessModes)[number]
export const groupConfirmModes = ['group_owner_and_requester', 'group_authorized', 'owner_dm'] as const
export type GroupConfirmMode = (typeof groupConfirmModes)[number]
export const senderModes = [
  'any_sender',
  'specific_senders',
  'any_external_bot',
  'specific_or_external_bot'
] as const
export type SenderMode = (typeof senderModes)[number]
const patternItem = z.string().trim().min(1).max(200)
const autoWatchRule = z.object({
  id,
  name: z.string().trim().min(1).max(40),
  enabled: z.boolean().default(false),
  chatIds: ids.default([]),
  senderMode: z.enum(senderModes).default('any_sender'),
  senderIds: ids.default([]),
  includePatterns: z.array(patternItem).max(20).default([]),
  excludePatterns: z.array(patternItem).max(20).default([]),
  debounceSec: z.number().int().min(0).max(300).default(30),
  cooldownMin: z.number().int().min(0).max(1440).default(20),
  escalatePatterns: z.array(patternItem).max(20).default([]),
  maxConcurrent: z.number().int().min(1).max(20).default(2),
  maxPerHour: z.number().int().min(1).max(200).default(60),
  instructionPrompt: z.string().trim().max(2000).default(''),
  allowLowNoiseReaction: z.boolean().default(true),
  needsYouToOwnerDm: z.boolean().default(true)
})
export type AutoWatchRule = z.infer<typeof autoWatchRule>
const policy = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('new') }),
  z.object({
    kind: z.literal('seed'),
    summary: z.string().trim().min(1).max(4000),
    version: z.number().int().positive()
  }),
  z.object({ kind: z.literal('bind'), chat: id, consent: z.literal(true) }),
  z.object({
    kind: z.literal('branch'),
    source: id,
    anchor: id,
    preview: z.string().max(160),
    date: z.string().max(60),
    branches: ids.min(1),
    consent: z.literal(true)
  })
])
const groupPolicy = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('new') }),
  z.object({ kind: z.literal('bind'), chat: id, consent: z.literal(true) })
])
export type GroupPolicy = z.infer<typeof groupPolicy>
export type DmPolicy = GroupPolicy
const feature = z.object({
  key: id,
  bot: id,
  name: label,
  alias: label.regex(/^\S+$/),
  enabled: z.boolean(),
  public: z.boolean(),
  dm: z.boolean().default(true),
  dmSessionMode: z.enum(dmSessionModes).default('reuse'),
  dmPolicy: groupPolicy.optional(),
  groupAt: z.boolean().default(true),
  groupReplyMode: z.enum(groupReplyModes).default('thread'),
  groupReplyModeOverrides: z.record(z.string(), z.enum(groupReplyModes)).default({}),
  groupPolicyOverrides: z.record(id, groupPolicy).default({}),
  members: ids,
  groups: ids,
  memberAccessMode: z.enum(memberAccessModes).default('owner_and_group_members'),
  groupConfirmMode: z.enum(groupConfirmModes).default('group_owner_and_requester'),
  delegate: z.boolean().default(false),
  needsYouToOwnerDm: z.boolean().default(false),
  autoWatch: z.array(autoWatchRule).max(30).default([]),
  mode: z.enum(modes).default(defaultReplyMode),
  policy
})
const rules = z.object({
  dm: z.boolean().default(true),
  at: z.boolean().default(true),
  people: ids.default([]),
  groups: ids.default([]),
  history: z.number().int().min(0).max(50),
  fallback: z.union([id, z.literal('')]),
  features: z.array(feature).max(50),
  overrides: z
    .array(
      z.object({
        group: id,
        defaultKey: z.union([id, z.literal('')]),
        policies: z.array(z.object({ key: id, policy }))
      })
    )
    .max(100),
  relay: z.boolean().default(false),
  accessVersion: z.number().int().optional()
})
export type Rules = z.infer<typeof rules>
export type Feature = z.infer<typeof feature>
export type Policy = z.infer<typeof policy>
export type Identity = {
  app: string
  tenant: string
  owner: string
  ownerName?: string
  self: string
  name: string
  avatar?: string
}
export type Named = {
  id: string
  name: string
  kind?: 'user' | 'bot'
  openId?: string
  appId?: string
}
export type Chat = Named & {
  home: boolean
  closed: boolean
  rawName?: string
  updatedAt?: string
  lastActivityAt?: number
  lastAsked?: string
  lastSaid?: string
}
export type Channel = { room: string; dm: boolean; actor: string }
export type Resource = {
  kind: 'image' | 'file'
  key: string
  name: string
  mediaType?: 'image' | 'file' | 'audio' | 'video' | 'media'
}
export type Msg = {
  id: string
  time: number
  root?: string
  parent?: string
  thread?: string
  containerId?: string
  text: string
  files: Resource[]
  forward?: boolean
  mediaWarning?: boolean
  removed?: boolean
  own?: boolean
  senderId?: string
  senderName?: string
  senderType?: string
  replies?: Msg[]
}
export type Incoming = IdentityEvent &
  Channel &
  Msg & {
    at: boolean
    hydrate?: boolean
    senderUserId?: string
    senderAppId?: string
    senderIds?: string[]
    isBotSender?: boolean
    mentionsOther?: boolean
    source?: 'ws' | 'poll'
  }
export type IdentityEvent = { app: string; tenant: string; event: string }
export type Click = IdentityEvent &
  Channel & {
    token: string
    card: string
    thread?: string
    form: Record<string, unknown>
    pick?: number
    quote?: string
    nonce?: string
    action?: string
  }
export type Decision = { prompt: string; options: string[]; multi: boolean; recommended?: number }
export type Question = {
  number: number
  version: number
  event: string
  uid: string
  title?: string
  body?: string
  decisions: Decision[]
}
export type OwnerDmMirror = {
  active: boolean
  activatedAt?: number
  sourceGroupName?: string
  sourceUrl?: string
  mirroredHashes?: string[]
}
export type Topic = {
  key: string
  bot: string
  room: string
  dm: boolean
  person: string
  root: string
  thread?: string
  chat?: string
  strategy: Policy['kind']
  source?: string
  anchor?: string
  version: number
  cursor: number
  seen: string[]
  lastSeenMessageId?: string
  lastSeenAtMs?: number
  lastHandledCreateTime?: string
  dmReuse?: boolean
  groupShared?: boolean
  slotKey?: string
  slotGeneration?: number
  forcedThread?: boolean
  dmOnlyJobTags?: string[]
  syncedRulesHash?: string
  syncedChatId?: string
  policyVersion: number
  label: string
  lastInputId?: string
  lastDeliveredAt?: number
  lastDeliveredTextHash?: string
  lastDeliveredTurnId?: string
  lastObservedActivityAt?: number
  lastObservedSaidHash?: string
  lastActiveAt?: number
  watchActive?: boolean
  jobTags?: string[]
  deliveredHashes?: string[]
  handledQuestions?: string[]
  desktopInterruptedAt?: number
  autoWatchRuleId?: string
  autoWatchRuleName?: string
  allowLowNoiseReaction?: boolean
  needsYouToOwnerDm?: boolean
  ownerDmMirror?: OwnerDmMirror
  replyInThread?: boolean
  targetKind?: 'bot' | 'session'
  outboundBoundAt?: number
  outboundApp?: string
}
export type Stage =
  | 'recovering'
  | 'choose'
  | 'queued'
  | 'creating'
  | 'verifying'
  | 'running'
  | 'asking'
  | 'answering'
  | 'outbox'
  | 'review'
  | 'done'
export type Job = {
  id: string
  topic: string
  input: Incoming
  stage: Stage
  start: number
  policy?: Policy
  request?: string
  reply?: string
  progress?: string
  stream?: {
    card: string
    seq: number
    hash?: string
    closed?: boolean
    failed?: boolean
    prefix?: string
  }
  pages?: number
  before?: { room?: number; thread?: number }
  noted?: boolean
  waitingFor?: string

  error?: string
  attempt?: number
  retry?: number
  dir?: string
  cleanAfter?: number
  answerBy?: string
  lastCheck?: number
  partial?: string
  sourceCount?: number
  present?: string[]
  latestMessageId?: string
  latestAtMs?: number
  historyFailed?: boolean
  ambientIds?: string[]
  rulesHash?: string
  outAt?: number
  parts?: number
  tagRetryCount?: number
  missingTagHash?: string
  groupDelivered?: boolean
  ownerDmOnly?: boolean
  shared?: string
  interimHash?: string
  activityAt?: number
  saidHash?: string
  asyncFollowUp?: boolean
  replay?: { key: string; text: string; terminal?: string; subject?: string }
  autoWatch?: AutoWatchPayload
  forceIndependentThread?: boolean
  draftHash?: string
  queueCard?: {
    token: string
    cardId?: string
    threadId?: string
    ahead: number
    state: 'waiting' | 'transferred' | 'running' | 'replied' | 'closed'
    patchedState?: 'waiting' | 'transferred' | 'running' | 'replied'
    patchAttempts?: number
    nextPatchAt?: number
    questionPreview?: string
  }
}
export type Ticket = {
  token: string
  job: string
  type: 'ask' | 'choose' | 'probe' | 'queue'
  card?: string
  expires: number
  choices?: string[]
  q?: Question
  state: 'open' | 'locked' | 'accepted' | 'closed'
  actor?: string
  at?: number
  nonce?: string
  digest?: string
  receipt?: string
  answerSummary?: string
  sent?: boolean
  targetDm?: boolean
  targetRoom?: string
  sourceGroupName?: string
  sourceRoom?: string
  sourceMessageId?: string
  sourceUrl?: string
  ahead?: number
  botName?: string
}
export type QueueFallbackRef = {
  topicKey: string
  featureKey: string
  bot: string
  room: string
  dm: boolean
}
export type State = {
  identity: Identity
  directory?: { groups: Named[]; people: Named[] }
  rules: Rules
  revision: number
  online: boolean
  topics: Record<string, Topic>
  refs: Record<string, string>
  seen: Record<string, number>
  jobs: Record<string, Job>
  cards: Record<string, Ticket>
  logs: { time: number; note: string }[]
  checks: Record<string, number>
  grants: string[] | null
  chatRules?: Record<string, string>
  dmSessions?: Record<string, string>
  groupSessions?: Record<string, string>
  slotGenerations?: Record<string, number>
  queueFallbackThreads?: Record<string, QueueFallbackRef>
  autoWatchState?: AutoWatchRuntimeState
}
export function fresh(identity: Identity): State {
  return {
    identity,
    rules: {
      dm: true,
      at: true,
      people: [],
      groups: [],
      features: [],
      history: 10,
      fallback: '',
      overrides: [],
      relay: false,
      accessVersion: 2
    },
    revision: 0,
    online: false,
    topics: {},
    refs: {},
    seen: {},
    jobs: {},
    cards: {},
    logs: [],
    checks: {},
    grants: null
  }
}
export function log(s: State, note: string) {
  s.logs.unshift({ note, time: Date.now() })
  s.logs.length = Math.min(60, s.logs.length)
}
function migrateLegacyPolicy(p: unknown): unknown {
  if (p && typeof p === 'object' && !Array.isArray(p) && (p as Record<string, unknown>).kind === 'fork') {
    return { kind: 'new' }
  }
  return p
}
function migratePoliciesInRules(obj: Record<string, any>): Record<string, any> {
  let changed = false
  const features = Array.isArray(obj.features)
    ? obj.features.map((f: any) => {
        if (!f || typeof f !== 'object') return f
        const nextPolicy = migrateLegacyPolicy(f.policy)
        const nextDmPolicy = f.dmPolicy !== undefined ? migrateLegacyPolicy(f.dmPolicy) : f.dmPolicy
        if (nextPolicy === f.policy && nextDmPolicy === f.dmPolicy) return f
        changed = true
        return {
          ...f,
          policy: nextPolicy,
          ...(nextDmPolicy !== undefined ? { dmPolicy: nextDmPolicy } : {})
        }
      })
    : obj.features
  const overrides = Array.isArray(obj.overrides)
    ? obj.overrides.map((o: any) => {
        if (!o || typeof o !== 'object' || !Array.isArray(o.policies)) return o
        let oChanged = false
        const policies = o.policies.map((entry: any) => {
          if (!entry || typeof entry !== 'object') return entry
          const nextPolicy = migrateLegacyPolicy(entry.policy)
          if (nextPolicy === entry.policy) return entry
          oChanged = true
          changed = true
          return { ...entry, policy: nextPolicy }
        })
        return oChanged ? { ...o, policies } : o
      })
    : obj.overrides
  return changed ? { ...obj, features, overrides } : obj
}
export function effectiveReplyMode(f: { mode?: unknown } | undefined): ReplyMode {
  return f && typeof f.mode === 'string' && (modes as readonly string[]).includes(f.mode)
    ? (f.mode as ReplyMode)
    : defaultReplyMode
}
export function effectiveDmSessionMode(
  f: { dmSessionMode?: DmSessionMode } | undefined
): DmSessionMode {
  return f?.dmSessionMode === 'topic' ? 'topic' : 'reuse'
}
export function effectiveGroupReplyMode(
  f:
    | {
        groupReplyMode?: GroupReplyMode
        groupReplyModeOverrides?: Record<string, GroupReplyMode>
      }
    | undefined,
  room?: string
): GroupReplyMode {
  if (
    room &&
    f?.groupReplyModeOverrides &&
    Object.hasOwn(f.groupReplyModeOverrides, room)
  ) {
    const ov = f.groupReplyModeOverrides[room]
    if (ov === 'quote' || ov === 'thread') return ov
  }
  return f?.groupReplyMode === 'quote' ? 'quote' : 'thread'
}
export function toFixedPolicy(p: Policy | GroupPolicy | undefined): GroupPolicy {
  return p?.kind === 'bind' ? { kind: 'bind', chat: p.chat, consent: true } : { kind: 'new' }
}
export function effectiveDmPolicy(f: Pick<Feature, 'policy' | 'dmPolicy'>): GroupPolicy {
  return f.dmPolicy !== undefined ? f.dmPolicy : toFixedPolicy(f.policy)
}
export function setDmPolicy(f: Pick<Feature, 'policy' | 'dmPolicy'>, next: GroupPolicy) {
  f.dmPolicy = next
}
export function setGroupDefaultPolicy(f: Pick<Feature, 'policy' | 'dmPolicy'>, next: GroupPolicy) {
  if (f.dmPolicy === undefined) {
    f.dmPolicy = toFixedPolicy(f.policy)
  }
  f.policy = next
}
export function effectiveFeaturePolicy(
  s: Pick<State, 'rules'>,
  f: Pick<Feature, 'key' | 'policy' | 'dmPolicy' | 'groupPolicyOverrides'>,
  room?: string,
  dm?: boolean
): { policy: Policy; source: 'dm' | 'group' | 'legacy_override' | 'global' } {
  if (dm === true || (!room && dm !== false)) {
    return { policy: f.dmPolicy ?? f.policy, source: 'dm' }
  }
  if (room) {
    if (f.groupPolicyOverrides && Object.hasOwn(f.groupPolicyOverrides, room)) {
      return { policy: f.groupPolicyOverrides[room], source: 'group' }
    }
    const legacy = s.rules.overrides
      .find((o) => o.group === room)
      ?.policies.find((p) => p.key === f.key)?.policy
    if (legacy) {
      return { policy: legacy, source: 'legacy_override' }
    }
  }
  return { policy: f.policy, source: 'global' }
}
export function virtualSessionFeature(s: State): Feature {
  return {
    key: '',
    bot: '',
    name: s.identity.name || '本地会话',
    alias: 'session',
    enabled: true,
    public: false,
    dm: true,
    dmSessionMode: 'reuse',
    groupAt: true,
    groupReplyMode: 'quote',
    groupReplyModeOverrides: {},
    groupPolicyOverrides: {},
    members: [],
    groups: [],
    memberAccessMode: 'owner_only',
    groupConfirmMode: 'group_owner_and_requester',
    delegate: false,
    needsYouToOwnerDm: false,
    autoWatch: [],
    mode: defaultReplyMode,
    policy: { kind: 'new' }
  }
}
export function effectiveMemberAccessMode(
  f: Pick<Feature, 'members'> & { memberAccessMode?: MemberAccessMode }
): MemberAccessMode {
  if (f.memberAccessMode && (memberAccessModes as readonly string[]).includes(f.memberAccessMode)) {
    return f.memberAccessMode
  }
  return Array.isArray(f.members) && f.members.length > 0 ? 'selected' : 'owner_and_group_members'
}
export function effectiveGroupConfirmMode(
  f: Pick<Feature, 'delegate' | 'needsYouToOwnerDm'> & { groupConfirmMode?: GroupConfirmMode }
): GroupConfirmMode {
  if (f.groupConfirmMode && (groupConfirmModes as readonly string[]).includes(f.groupConfirmMode)) {
    return f.groupConfirmMode
  }
  if (f.needsYouToOwnerDm) return 'owner_dm'
  if (f.delegate) return 'group_authorized'
  return 'group_owner_and_requester'
}
function migrateFeatureAccessModes(f: any): any {
  if (!f || typeof f !== 'object') return f
  const mode = effectiveReplyMode(f)
  const hasValidMemberMode = (memberAccessModes as readonly string[]).includes(f.memberAccessMode)
  const memberAccessMode: MemberAccessMode = hasValidMemberMode
    ? f.memberAccessMode
    : Array.isArray(f.members) && f.members.length > 0
      ? 'selected'
      : 'owner_and_group_members'
  const hasValidConfirmMode = (groupConfirmModes as readonly string[]).includes(f.groupConfirmMode)
  const groupConfirmMode: GroupConfirmMode = hasValidConfirmMode
    ? f.groupConfirmMode
    : f.needsYouToOwnerDm === true
      ? 'owner_dm'
      : f.delegate === true
        ? 'group_authorized'
        : 'group_owner_and_requester'
  const delegate = groupConfirmMode === 'group_authorized'
  const needsYouToOwnerDm = groupConfirmMode === 'owner_dm'
  let autoWatch = f.autoWatch
  let autoWatchChanged = false
  if (Array.isArray(f.autoWatch)) {
    const nextAw = f.autoWatch.map((rule: any) => {
      if (!rule || typeof rule !== 'object') return rule
      if (rule.senderMode !== undefined) return rule
      autoWatchChanged = true
      const hasSenders = Array.isArray(rule.senderIds) && rule.senderIds.length > 0
      return {
        ...rule,
        senderMode: hasSenders ? 'specific_senders' : 'any_sender'
      }
    })
    if (autoWatchChanged) autoWatch = nextAw
  }
  if (
    f.mode === mode &&
    f.memberAccessMode === memberAccessMode &&
    f.groupConfirmMode === groupConfirmMode &&
    f.delegate === delegate &&
    f.needsYouToOwnerDm === needsYouToOwnerDm &&
    !autoWatchChanged
  ) {
    return f
  }
  return {
    ...f,
    mode,
    memberAccessMode,
    groupConfirmMode,
    delegate,
    needsYouToOwnerDm,
    ...(autoWatchChanged ? { autoWatch } : {})
  }
}
export function upgradeRules(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw
  const obj = migratePoliciesInRules(raw as Record<string, any>)
  if (!Array.isArray(obj.features)) return obj
  let next: Record<string, any> = obj
  if (obj.accessVersion !== 2) {
    const needsCarry = obj.features.some(
      (f: any) =>
        f &&
        typeof f === 'object' &&
        (typeof f.dm !== 'boolean' || typeof f.groupAt !== 'boolean' || typeof f.delegate !== 'boolean')
    )
    if (!needsCarry) {
      next = { ...obj, accessVersion: 2 }
    } else {
      const outerGroups: string[] = Array.isArray(obj.groups) ? obj.groups : []
      const outerPeople: string[] = Array.isArray(obj.people) ? obj.people : []
      const outerDm = obj.dm !== false
      const outerAt = obj.at !== false
      const outerRelay = obj.relay === true
      const carried = obj.features.map((f: any) => {
        if (!f || typeof f !== 'object') return f
        const fGroups: string[] = Array.isArray(f.groups) ? f.groups : []
        const fMembers: string[] = Array.isArray(f.members) ? f.members : []
        const groups = fGroups.length
          ? outerGroups.length
            ? fGroups.filter((g) => outerGroups.includes(g))
            : [...fGroups]
          : [...outerGroups]
        const members = fMembers.length
          ? outerPeople.length
            ? fMembers.filter((m) => outerPeople.includes(m))
            : []
          : []
        return {
          ...f,
          dm: typeof f.dm === 'boolean' ? f.dm : outerDm && !fGroups.length,
          groupAt: typeof f.groupAt === 'boolean' ? f.groupAt : outerAt,
          groups,
          members,
          delegate: typeof f.delegate === 'boolean' ? f.delegate : outerRelay
        }
      })
      next = {
        ...obj,
        dm: true,
        at: true,
        people: [],
        groups: [],
        relay: false,
        accessVersion: 2,
        features: carried
      }
    }
  }
  let changed = false
  const normalizedFeatures = next.features.map((f: any) => {
    const m = migrateFeatureAccessModes(f)
    if (m !== f) changed = true
    return m
  })
  return changed ? { ...next, features: normalizedFeatures } : next
}
export function sanitizeSessionSharedSlots(state: State): boolean {
  let changed = false
  const isSessionKey = (topicKey: unknown): boolean =>
    typeof topicKey === 'string' && state.topics?.[topicKey]?.targetKind === 'session'

  if (state.groupSessions && typeof state.groupSessions === 'object') {
    for (const [slot, topicKey] of Object.entries(state.groupSessions)) {
      if (isSessionKey(topicKey)) {
        delete state.groupSessions[slot]
        bumpSlotGeneration(state, slot)
        changed = true
      }
    }
  }
  if (state.dmSessions && typeof state.dmSessions === 'object') {
    for (const [slot, topicKey] of Object.entries(state.dmSessions)) {
      if (isSessionKey(topicKey)) {
        delete state.dmSessions[slot]
        bumpSlotGeneration(state, slot)
        changed = true
      }
    }
  }
  if (state.queueFallbackThreads && typeof state.queueFallbackThreads === 'object') {
    for (const [fbKey, fb] of Object.entries(state.queueFallbackThreads)) {
      if (fb && isSessionKey(fb.topicKey)) {
        delete state.queueFallbackThreads[fbKey]
        changed = true
      }
    }
  }
  if (state.topics && typeof state.topics === 'object') {
    for (const t of Object.values(state.topics)) {
      if (!t || t.targetKind !== 'session') continue
      if (Object.hasOwn(t, 'slotKey')) {
        delete t.slotKey
        changed = true
      }
      if (Object.hasOwn(t, 'slotGeneration')) {
        delete t.slotGeneration
        changed = true
      }
      if (Object.hasOwn(t, 'groupShared')) {
        delete t.groupShared
        changed = true
      }
      if (Object.hasOwn(t, 'dmReuse')) {
        delete t.dmReuse
        changed = true
      }
    }
  }
  if (state.jobs && typeof state.jobs === 'object') {
    for (const j of Object.values(state.jobs)) {
      if (!j?.queueCard || !isSessionKey(j.topic)) continue
      if (j.queueCard.state === 'waiting') {
        j.queueCard.state = 'closed'
        changed = true
      }
      const card = state.cards?.[j.queueCard.token]
      if (card && card.type === 'queue' && card.state === 'open') {
        card.state = 'closed'
        changed = true
      }
    }
  }
  return changed
}
export function migrateLegacyState(state: State): State {
  if (state.rules && Array.isArray((state.rules as any).features)) {
    for (const f of (state.rules as any).features) {
      if (
        f &&
        typeof f === 'object' &&
        f.policy &&
        typeof f.policy === 'object' &&
        ['fork', 'seed', 'branch'].includes(f.policy.kind)
      ) {
        f.policy = { kind: 'new' }
      }
      if (
        f &&
        typeof f === 'object' &&
        f.dmPolicy &&
        typeof f.dmPolicy === 'object' &&
        ['fork', 'seed', 'branch'].includes(f.dmPolicy.kind)
      ) {
        f.dmPolicy = { kind: 'new' }
      }
    }
  }
  state.rules = validate(state.rules)
  if (state.topics && typeof state.topics === 'object') {
    for (const t of Object.values(state.topics)) {
      if ((t.strategy as string) === 'fork') {
        t.strategy = 'new'
        delete t.source
        delete (t as Record<string, unknown>).sourceTitle
      }
    }
  }
  if (state.jobs && typeof state.jobs === 'object') {
    for (const j of Object.values(state.jobs)) {
      if ((j.policy as Record<string, unknown> | undefined)?.kind === 'fork') {
        j.policy = { kind: 'new' }
      }
    }
  }
  sanitizeSessionSharedSlots(state)
  return state
}
export function validate(raw: unknown) {
  const r = rules.safeParse(upgradeRules(raw))
  requireThat(r.success, '请检查别名、群、成员、会话和确认项，历史范围为 0–50')
  const v = { ...r.data, accessVersion: 2 }
  const unique = (xs: string[]) => new Set(xs).size === xs.length
  const keys = v.features.map((f) => f.key)
  requireThat(unique(keys) && unique(v.features.map((f) => normalize(f.alias))), '绑定或别名不能重复')
  requireThat(!v.fallback || keys.includes(v.fallback), '默认 Bot 不存在')
  requireThat(unique(v.overrides.map((x) => x.group)), '同一群不能配置两个默认值')
  const bindOwner = new Map<string, string>(),
    branchChats = new Set<string>(),
    sources = new Set<string>(),
    watchRuleIds = new Set<string>()
  const claimBindChat = (chat: string, featureKey: string, conflictMsg: string) => {
    requireThat(!branchChats.has(chat), conflictMsg)
    const owner = bindOwner.get(chat)
    requireThat(!owner || owner === featureKey, conflictMsg)
    bindOwner.set(chat, featureKey)
  }
  for (const f of v.features) {
    requireThat(
      f.policy.kind === 'new' || f.policy.kind === 'bind',
      '新话题方式仅支持新建独立会话或复用固定会话'
    )
    if (f.policy.kind === 'bind') {
      claimBindChat(f.policy.chat, f.key, '同一会话不能重复用于多个 Bot 或规则')
    }
    if (f.dmPolicy?.kind === 'bind') {
      claimBindChat(f.dmPolicy.chat, f.key, '同一会话不能重复用于多个 Bot 或规则')
    }
    for (const gp of Object.values(f.groupPolicyOverrides || {})) {
      if (gp.kind === 'bind') {
        claimBindChat(gp.chat, f.key, '同一会话不能重复用于多个 Bot 或规则')
      }
    }
    for (const rule of f.autoWatch) {
      requireThat(!watchRuleIds.has(rule.id), '群消息监听规则 ID 不能重复')
      watchRuleIds.add(rule.id)
      for (const pat of [...rule.includePatterns, ...rule.excludePatterns, ...rule.escalatePatterns]) {
        requireThat(isValidPattern(pat), '群消息监听规则包含无效正则表达式：' + pat)
      }
    }
  }
  for (const o of v.overrides) {
    requireThat(!o.defaultKey || keys.includes(o.defaultKey), '群默认 Bot 不存在')
    requireThat(unique(o.policies.map((x) => x.key)), '同一个群内每个 Bot 只能有一种会话方式')
    for (const { key, policy: p } of o.policies) {
      requireThat(keys.includes(key), '群规则缺少对应的 Bot')
      if (p.kind === 'branch') {
        sources.add(p.source)
        for (const chat of p.branches) {
          requireThat(!branchChats.has(chat) && !bindOwner.has(chat), '同一会话不能重复用于其他群规则或分支')
          branchChats.add(chat)
        }
      } else if (p.kind === 'bind') {
        claimBindChat(p.chat, key, '同一会话不能重复用于其他群规则或分支')
      }
    }
  }
  for (const source of sources)
    requireThat(!branchChats.has(source) && !bindOwner.has(source), '不允许向分支源会话投递')
  return v
}
export const normalize = (x: string) => x.normalize('NFKC').toLowerCase()
export function featureAllowed(s: State, c: Channel, f: Feature) {
  const i = s.identity
  if (!c.actor || !i.owner || !i.tenant || !f.enabled) return false
  if (c.dm ? !f.dm : !f.groupAt) return false
  if (!c.dm && f.groups.length && !f.groups.includes(c.room)) return false
  const mode = effectiveMemberAccessMode(f)
  if (mode === 'owner_only') return c.actor === i.owner
  if (mode === 'owner_and_group_members') return c.dm ? c.actor === i.owner : true
  return c.actor === i.owner || f.members.includes(c.actor)
}
export function allowed(s: State, c: Channel, f?: Feature) {
  const i = s.identity
  if (!c.actor || !i.owner || !i.tenant) return false
  if (f) return featureAllowed(s, c, f)
  if (!s.rules.features.length) return c.actor === i.owner
  return s.rules.features.some((x) => featureAllowed(s, c, x))
}
export const scope = (m: Channel) => [m.dm ? 'dm' : 'group', m.room, m.dm ? m.actor : '']
export const ref = (m: Channel, value: string) => hash(...scope(m), value)
export const dmReuseSlot = (featureKey: string, room: string, actor: string) =>
  hash('dm-reuse', featureKey, room, actor)
export const groupSharedSlot = (app: string, featureKey: string, bot: string, room: string) =>
  hash('group-shared', app, featureKey, bot, room)
export const groupSharedTopicKey = (
  app: string,
  featureKey: string,
  bot: string,
  room: string,
  generation: number
) => hash('group-shared-topic', app, featureKey, bot, room, generation)
export const currentSlotGeneration = (s: State, slot: string) => s.slotGenerations?.[slot] ?? 0
export const bumpSlotGeneration = (s: State, slot: string) => {
  const next = currentSlotGeneration(s, slot) + 1
  s.slotGenerations = { ...(s.slotGenerations || {}), [slot]: next }
  return next
}
export function findQueueFallback(s: State, m: Incoming): QueueFallbackRef | undefined {
  if (!s.queueFallbackThreads) return undefined
  for (const id of [m.thread, m.parent]) {
    if (!id) continue
    const hit = s.queueFallbackThreads[ref(m, id)]
    if (hit && hit.room === m.room && hit.dm === m.dm) {
      if (s.topics[hit.topicKey]?.targetKind === 'session') continue
      return hit
    }
  }
  return undefined
}
export function findTopic(s: State, m: Incoming) {
  const hits = [m.thread, m.root, m.parent, m.id]
    .filter(Boolean)
    .map((x) => s.refs[ref(m, x!)])
    .filter(Boolean)
  const uniq = [...new Set(hits)]
  if (uniq.length > 1) {
    // In non-thread quote chains (main group or DM without m.thread), Feishu preserves the original
    // ancestor root_id across rebinds, unbinds, /new rotations, or /alias switches. When m.parent
    // directly resolves to a non-thread topic that was split off from the older root topic, follow
    // the directly quoted m.parent instead of falsely flagging a thread conflict.
    const parentHit = !m.thread && m.parent ? s.refs[ref(m, m.parent)] : undefined
    const rootHit = !m.thread && m.root ? s.refs[ref(m, m.root)] : undefined
    const parentTopic = parentHit ? s.topics[parentHit] : undefined
    const rootTopic = rootHit ? s.topics[rootHit] : undefined
    if (
      parentHit &&
      rootHit &&
      parentHit !== rootHit &&
      uniq.every((k) => k === parentHit || k === rootHit) &&
      parentTopic &&
      rootTopic &&
      !parentTopic.thread &&
      !rootTopic.thread &&
      !parentTopic.forcedThread &&
      !rootTopic.forcedThread &&
      (m.dm || (parentTopic.replyInThread === false && rootTopic.replyInThread === false))
    ) {
      return parentHit
    }
    requireThat(false, '回复链存在冲突，请引用唯一的原话题')
  }
  return uniq[0] || ''
}
export function permitted(s: State, t: Topic, c: Channel) {
  if (!c.actor || !s.identity.owner || !s.identity.tenant) return false
  if (t.targetKind === 'session') {
    if (t.room !== c.room || t.dm !== c.dm || (t.dm && t.person !== c.actor)) return false
    if (t.key) {
      const f = s.rules.features.find((x) => x.key === t.key)
      return !!(f && featureAllowed(s, c, f))
    }
    return allowed(s, c)
  }
  const f = s.rules.features.find((f) => f.key === t.key && f.bot === t.bot)
  if (!f || !f.enabled) return false
  if (t.autoWatchRuleId) {
    const rule = f.autoWatch?.find((r) => r.id === t.autoWatchRuleId)
    const mode = effectiveMemberAccessMode(f)
    return !!(
      rule &&
      rule.enabled &&
      rule.chatIds.includes(t.room) &&
      !t.dm &&
      !c.dm &&
      t.room === c.room &&
      (c.actor === t.person ||
        c.actor === s.identity.owner ||
        mode === 'owner_and_group_members' ||
        (mode === 'selected' && f.members.includes(c.actor)))
    )
  }
  return !!(
    allowed(s, c, f) &&
    t.room === c.room &&
    t.dm === c.dm &&
    (!t.dm || t.person === c.actor)
  )
}
export function diagnoseAccessDenial(
  s: State,
  m: Incoming
): { code: string; message: string } | undefined {
  const i = s.identity
  if (!m.actor || !i.owner || !i.tenant || m.app !== i.app || m.tenant !== i.tenant) return undefined
  const features = s.rules.features
  if (!features.length) {
    if (m.actor !== i.owner) {
      return {
        code: 'member_denied',
        message: '⚠️ 暂无权限：你当前不在允许使用范围内，请联系机器人管理员。'
      }
    }
    return {
      code: 'no_feature',
      message: '⚠️ 暂时无法处理：当前飞书机器人尚未绑定任何 Orca Bot，请在 Feishu Hub 添加绑定。'
    }
  }
  const enabled = features.filter((f) => f.enabled)
  if (!enabled.length) {
    return {
      code: 'all_disabled',
      message: '⚠️ 暂时无法处理：当前绑定的 Orca Bot 已全部暂停，请在 Feishu Hub 重新启用。'
    }
  }
  const alias = m.text.match(/^\/([^\s]+)/u)?.[1]
  if (alias) {
    const byAlias = features.find((f) => normalize(f.alias) === normalize(alias))
    if (byAlias && !byAlias.enabled) {
      return {
        code: 'alias_disabled:' + byAlias.key,
        message: `⚠️ 暂时无法处理：指定的 Bot「${byAlias.name}」（/${byAlias.alias}）已暂停。`
      }
    }
    if (byAlias && !featureAllowed(s, m, byAlias)) {
      if (m.dm && !byAlias.dm) {
        return {
          code: 'dm_disabled:' + byAlias.key,
          message: `⚠️ 暂时无法处理：Bot「${byAlias.name}」未开启私聊响应，请在 Feishu Hub 中开启「允许私聊」。`
        }
      }
      if (!m.dm && !byAlias.groupAt) {
        return {
          code: 'group_at_disabled:' + byAlias.key,
          message: `⚠️ 暂时无法处理：Bot「${byAlias.name}」未开启群内 @ 响应，请在 Feishu Hub 中开启「群内 @ 机器人」。`
        }
      }
      if (!m.dm && byAlias.groups.length && !byAlias.groups.includes(m.room)) {
        return {
          code: 'group_not_allowed:' + byAlias.key,
          message: `⚠️ 暂时无法处理：当前群未在 Bot「${byAlias.name}」允许的群范围内，请在 Feishu Hub 中添加此群。`
        }
      }
      return {
        code: 'member_denied:' + byAlias.key,
        message: m.dm
          ? `⚠️ 暂无权限：Bot「${byAlias.name}」的私聊仅对已配对主人或白名单成员开放。`
          : `⚠️ 暂无权限：你当前不在 Bot「${byAlias.name}」的允许人员范围内，请联系管理员添加权限。`
      }
    }
  }
  const entryOk = enabled.filter((f) => (m.dm ? f.dm : f.groupAt))
  if (!entryOk.length) {
    return m.dm
      ? {
          code: 'dm_disabled',
          message: '⚠️ 暂时无法处理：当前未开启私聊响应，请在 Feishu Hub 的「访问与安全」中开启「允许私聊」。'
        }
      : {
          code: 'group_at_disabled',
          message: '⚠️ 暂时无法处理：当前未开启群内 @ 响应，请在 Feishu Hub 的「访问与安全」中开启「群内 @ 机器人」。'
        }
  }
  const groupOk = m.dm ? entryOk : entryOk.filter((f) => !f.groups.length || f.groups.includes(m.room))
  if (!groupOk.length) {
    return {
      code: 'group_not_allowed',
      message: '⚠️ 暂时无法处理：当前群未在允许的群范围内，请在 Feishu Hub 的「访问与安全」中添加此群。'
    }
  }
  return {
    code: m.dm ? 'dm_member_denied' : 'group_member_denied',
    message: m.dm
      ? '⚠️ 暂无权限：当前私聊仅对已配对主人或白名单成员开放。'
      : '⚠️ 暂无权限：你当前不在允许人员范围内，请联系机器人管理员在 Feishu Hub 添加权限。'
  }
}
export function route(
  s: State,
  m: Incoming,
  selected?: string,
  opts?: {
    forceNewDmTopic?: boolean
    forceNewGroupSlot?: boolean
    forceIndependentThread?: boolean
  }
) {
  if (m.app !== s.identity.app || m.tenant !== s.identity.tenant)
    return { stop: '消息来源或发送人未获授权' }
  const alias = m.text.match(/^\/([^\s]+)/u)?.[1]
  const override = !m.dm ? s.rules.overrides.find((o) => o.group === m.room) : undefined
  const forceBypassTopic = Boolean(
    opts?.forceNewDmTopic || opts?.forceNewGroupSlot || opts?.forceIndependentThread
  )

  let topic = forceBypassTopic ? '' : findTopic(s, m)
  let bound = topic ? s.topics[topic] : undefined
  const queueFallback = !bound && !forceBypassTopic ? findQueueFallback(s, m) : undefined

  if (
    !m.dm &&
    !m.thread &&
    !m.at &&
    bound &&
    !bound.autoWatchRuleId &&
    bound.replyInThread === false
  ) {
    return { stop: '非话题群聊回复需要真实 @' }
  }

  if (bound?.targetKind === 'session') {
    if (!permitted(s, bound, m)) {
      return { stop: '⚠️ 暂无权限：该会话当前无权访问，请检查群范围或人员权限设置。', hint: true }
    }
    const f =
      (bound.key ? s.rules.features.find((x) => x.key === bound!.key) : undefined) ||
      (s.rules.fallback
        ? s.rules.features.find((x) => x.key === s.rules.fallback && x.enabled)
        : undefined) ||
      s.rules.features.find((x) => x.enabled) ||
      virtualSessionFeature(s)
    return {
      feature: f,
      topic,
      policy: { kind: 'new' as const },
      why: '回流本地会话'
    }
  }

  if (!allowed(s, m)) return { stop: '消息来源或发送人未获授权' }
  const list = s.rules.features.filter((f) => allowed(s, m, f))
  const exact = alias ? list.find((f) => normalize(f.alias) === normalize(alias)) : undefined
  let detachedBoundKey = ''
  if (m.dm && bound && !forceBypassTopic) {
    const boundFeat = s.rules.features.find((f) => f.key === bound!.key)
    const isNonThreadDm = !bound.forcedThread && bound.replyInThread !== true && !m.thread
    if (isNonThreadDm && boundFeat) {
      const curDmPolicy = effectiveFeaturePolicy(s, boundFeat, m.room, true).policy
      const dmPolicyMismatch =
        (curDmPolicy.kind === 'bind' && (bound.strategy !== 'bind' || bound.chat !== curDmPolicy.chat)) ||
        (curDmPolicy.kind !== 'bind' && bound.strategy === 'bind')
      if (alias && exact && exact.key !== bound.key) {
        topic = ''
        bound = undefined
      } else if (dmPolicyMismatch) {
        detachedBoundKey = bound.key
        topic = ''
        bound = undefined
      } else {
        const isReuse =
          bound.dmReuse || (effectiveDmSessionMode(boundFeat) === 'reuse' && bound.strategy !== 'bind')
        if (isReuse) {
          // If /new rotated this DM reuse slot away from an older quoted topic, do not jump back to the stale topic.
          const activeKey = s.dmSessions?.[dmReuseSlot(bound.key, m.room, m.actor)]
          if (activeKey !== topic) {
            topic = ''
            bound = undefined
          }
        }
      }
    }
  }
  if (
    !m.dm &&
    bound &&
    !bound.forcedThread &&
    !bound.autoWatchRuleId &&
    !m.thread &&
    bound.replyInThread === false &&
    !forceBypassTopic
  ) {
    if (alias && exact && exact.key !== bound.key) {
      topic = ''
      bound = undefined
    } else {
      const boundFeat = s.rules.features.find((f) => f.key === bound!.key)
      const curGroupPolicy = boundFeat
        ? effectiveFeaturePolicy(s, boundFeat, m.room, false).policy
        : undefined
      const groupPolicyMismatch = Boolean(
        curGroupPolicy &&
          ((curGroupPolicy.kind === 'bind' &&
            (bound.strategy !== 'bind' || bound.chat !== curGroupPolicy.chat)) ||
            (curGroupPolicy.kind !== 'bind' && bound.strategy === 'bind'))
      )
      if (groupPolicyMismatch) {
        detachedBoundKey = bound.key
        topic = ''
        bound = undefined
      } else if (bound.groupShared) {
        const slot = groupSharedSlot(s.identity.app, bound.key, bound.bot, m.room)
        const activeKey = s.groupSessions?.[slot]
        if (activeKey !== topic) {
          topic = ''
          bound = undefined
        }
      }
    }
  }

  if (!m.dm && !m.at && !bound && !(queueFallback && m.thread))
    return { stop: '群首问需要真实 @' }
  if (bound && !permitted(s, bound, m)) {
    const boundKey = bound.key
    const boundFeat = s.rules.features.find((f) => f.key === boundKey)
    const msg = !boundFeat
      ? '⚠️ 暂时无法处理：该话题对应的 Bot 绑定已移除，请另开新话题。'
      : !boundFeat.enabled
        ? `⚠️ 暂时无法处理：该话题对应的 Bot「${boundFeat.name}」已暂停。`
        : '⚠️ 暂无权限：该话题当前无权访问，请检查群范围或人员权限设置。'
    return { stop: msg, hint: true }
  }
  if (bound && alias && bound.key !== exact?.key)
    return { stop: '此话题已绑定，请另开新话题切换 Bot', hint: true }
  let key =
    bound?.key ||
    selected ||
    exact?.key ||
    detachedBoundKey ||
    queueFallback?.featureKey ||
    override?.defaultKey ||
    s.rules.fallback
  if (alias && !exact) {
    const byAlias = s.rules.features.find((f) => normalize(f.alias) === normalize(alias))
    if (byAlias) {
      const denial = diagnoseAccessDenial(s, m)
      if (denial) return { stop: denial.message, hint: true }
    }
    const publicList = list.filter((x) => x.public)
    const availableHint = publicList.length
      ? '当前可用：' + publicList.map((x) => `/${x.alias}（${x.name}）`).join('、')
      : '当前无公开可用别名'
    return { stop: `⚠️ 未找到可用别名 /${alias}。${availableHint}`, hint: true }
  }
  if (!list.length) {
    return {
      stop: '⚠️ 暂时无法处理：当前没有可用的 Orca Bot，请在 Feishu Hub 绑定或启用。',
      hint: true
    }
  }
  const f = key ? list.find((f) => f.key === key) : list.length === 1 ? list[0] : undefined
  if (key && !f) return { stop: '⚠️ 暂时无法处理：指定的 Bot 已暂停或不可用', hint: true }
  if (!f) {
    if (
      !bound &&
      !opts?.forceIndependentThread &&
      !queueFallback &&
      m.parent &&
      m.dm &&
      list.every((x) => effectiveDmSessionMode(x) === 'topic')
    ) {
      return { stop: '无法确认原话题，请引用原问题或回复卡，或另发新消息', hint: true }
    }
    return { choices: list.filter((x) => x.public), topic }
  }
  const dmMode = effectiveDmSessionMode(f)
  if (!bound && !opts?.forceIndependentThread && !queueFallback && m.parent && m.dm && dmMode === 'topic') {
    return { stop: '无法确认原话题，请引用原问题或回复卡，或另发新消息', hint: true }
  }
  const resolvedPolicy = effectiveFeaturePolicy(s, f, m.room, m.dm)
  const policy: Policy = opts?.forceIndependentThread ? { kind: 'new' } : resolvedPolicy.policy
  const policySource = opts?.forceIndependentThread ? 'global' : resolvedPolicy.source

  if (
    m.dm &&
    !bound &&
    !opts?.forceNewDmTopic &&
    !opts?.forceIndependentThread &&
    dmMode === 'reuse' &&
    (policy.kind === 'new' || policy.kind === 'seed')
  ) {
    const activeKey = s.dmSessions?.[dmReuseSlot(f.key, m.room, m.actor)]
    const activeTopic = activeKey ? s.topics[activeKey] : undefined
    if (
      activeKey &&
      activeTopic &&
      activeTopic.targetKind !== 'session' &&
      permitted(s, activeTopic, m)
    ) {
      topic = activeKey
      bound = activeTopic
    }
  }
  if (
    !m.dm &&
    !bound &&
    (!m.thread || Boolean(queueFallback)) &&
    !opts?.forceNewGroupSlot &&
    !opts?.forceIndependentThread &&
    effectiveGroupReplyMode(f, m.room) === 'quote' &&
    (policy.kind === 'new' || policy.kind === 'seed')
  ) {
    const slot = groupSharedSlot(s.identity.app, f.key, f.bot, m.room)
    const activeKey = s.groupSessions?.[slot]
    const activeTopic = activeKey ? s.topics[activeKey] : undefined
    if (
      activeKey &&
      activeTopic &&
      activeTopic.targetKind !== 'session' &&
      permitted(s, activeTopic, m)
    ) {
      topic = activeKey
      bound = activeTopic
    }
  }
  return {
    feature: f,
    topic,
    policy,
    policySource,
    why: bound
      ? m.dm && bound.dmReuse
        ? '续用私聊会话'
        : bound.groupShared
          ? '续用群专属会话'
          : '续用原话题'
      : opts?.forceIndependentThread
        ? '独立会话指令'
        : selected
          ? '发起人选择'
          : alias
            ? '显式别名'
            : override?.defaultKey
              ? '群默认'
              : s.rules.fallback
                ? '机器人默认'
                : '唯一可用'
  }
}
// Correlation syntax is reserved, not the ordinary FT- business prefix.
// Match both bare protocol tokens and malformed or repeated control envelopes.
const PAIRING_CODE_RE = /(?<![A-Za-z0-9_-])ORCA-[A-Z0-9]{6}(?![A-Za-z0-9_-])/u
export function privateControl(value: string) {
  const normalized = value.normalize('NFKC').replace(/[\u200B-\u200F\u2060\uFEFF]/gu, '')
  if (PAIRING_CODE_RE.test(normalized)) return true
  const compact = normalized.replace(/\s+/g, '')
  return /(?:\[\s*FT\s*[-_:]|FT-(?:READ|PAIR|AUTH|ACK|TOKEN)[-_:]|FT-[a-f0-9]{16,}|FT-[a-z0-9_]{24,}|ACK-[a-z0-9]{12,}|配对(?:码)?[-:：=]|(?:测试)?授权码[:=])/iu.test(
    compact
  )
}
export function blockReason(x: string): string | undefined {
  if (!x.trim()) return '空内容'
  if (privateControl(x)) return '内部协议控制标记'
  if (/orca_session_id:[\w-]{5,}/i.test(x)) return '内部会话标识'
  if (/<\s*\/?(?:think|analysis|reasoning)\b/i.test(x)) return '内部思考标签'
  return undefined
}
const SECRET_PLACEHOLDER_RE =
  /^(?:[xX*0_-]+|your[_-]|example[_-]|demo[_-]|sample[_-]|placeholder|test[_-]?only|invalid|changeme|replace[_-]?me)/i
export function redactSecrets(x: string): { text: string; matched: string[] } {
  const matched = new Set<string>()
  let text = x
  const replaceWith = (re: RegExp, label: string, replacer: string | ((...args: any[]) => string)) => {
    const next = text.replace(re, (...args) => {
      const out = typeof replacer === 'function' ? replacer(...args) : replacer
      if (out !== args[0]) matched.add(label)
      return out
    })
    text = next
  }
  replaceWith(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
    '私钥块',
    '[已脱敏]'
  )
  replaceWith(
    /(?<![A-Za-z0-9_-])(?:sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}|(?:ghp_|gho_|ghu_|ghs_|github_pat_)[A-Za-z0-9_]{20,}|xox[bpa]-[A-Za-z0-9-]{16,}|ap1-[a-f0-9]{12,})/gi,
    '高熵密钥',
    '[已脱敏]'
  )
  replaceWith(
    /\b(Bearer\s+)[A-Za-z0-9._~+/-]{24,}={0,2}/gi,
    'Bearer 令牌',
    (_full: string, prefix: string) => prefix + '[已脱敏]'
  )
  replaceWith(
    /\b(app[_-]?secret|client[_-]?secret|private[_-]?key|tenant[_-]?access[_-]?token|refresh[_-]?token)(["']?\s*[:=：]\s*["']?)([A-Za-z0-9._~+/=-]{16,})(["']?)/gi,
    '敏感凭据赋值',
    (full: string, key: string, sep: string, val: string, quote: string) => {
      if (SECRET_PLACEHOLDER_RE.test(val) || /^(.)\1+$/.test(val)) return full
      return `${key}${sep}[已脱敏]${quote}`
    }
  )
  replaceWith(
    /(?:~|(?:\/(?:Application Support|[^\s/"'`<>()（）\[\]【】，。；：！？、])+)+)\/[^\s/"'`<>()（）\[\]【】，。；：！？、]*feishu-hub-(?:context|send)\.mjs/gi,
    '本机工具路径',
    '[已脱敏]'
  )
  replaceWith(
    /(?:~|(?:\/(?:Application Support|[^\s/"'`<>()（）\[\]【】，。；：！？、])+)*)\/Library\/Application Support\/orca\/feishu-hub(?:\/[^\s"'`<>()（）\[\]【】，。；：！？、]*)?/gi,
    '本机桥接路径',
    '[已脱敏]'
  )
  replaceWith(
    /(?:~|(?:\/(?:Application Support|[^\s/"'`<>()（）\[\]【】，。；：！？、])+)+)\/(?:ipc\.sock|ipc\.token)/gi,
    '本机桥接路径',
    '[已脱敏]'
  )
  replaceWith(
    /(?:~|(?:\/(?:Application Support|[^\s/"'`<>()（）\[\]【】，。；：！？、])+)*)\/\.orca\/feishu-tmp(?:\/[^\s"'`<>()（）\[\]【】，。；：！？、]*)?/gi,
    '本机临时附件路径',
    '[已脱敏]'
  )
  replaceWith(
    /(?:\/[^\s/"'`<>()（）\[\]【】，。；：！？、]+)+\/ft-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:\/[^\s"'`<>()（）\[\]【】，。；：！？、]*)?/gi,
    '本机临时附件路径',
    '[已脱敏]'
  )
  return { text, matched: [...matched] }
}
export function sanitizeOutbound(x: string): {
  ok: boolean
  text: string
  blocked?: string
  redacted: string[]
} {
  const blocked = blockReason(x)
  if (blocked) return { ok: false, text: '', blocked, redacted: [] }
  const { text, matched } = redactSecrets(x)
  if (!text.trim()) return { ok: false, text: '', blocked: '空内容', redacted: matched }
  return { ok: true, text, redacted: matched }
}
export function historicalText(x: string) {
  return (
    (!x.trim() || safe(x)) &&
    !/(?:\bQA-[\w-]{3,}|校验码\s*[:：=]|配对[-：:]|\b(?:app[_ -]?secret|client[_ -]?secret)\s*[:=])/iu.test(
      x
    )
  )
}
export function diagnostic(value: string | undefined) {
  return !value || historicalText(value) ? value : '内容已隐藏，请在本机核对'
}
export function safe(x: string) {
  return !!x.trim() && !blockReason(x) && redactSecrets(x).matched.length === 0
}
export function scopeDiff(grants: string[] | null, checks: Record<string, number> = {}) {
  const literal = grants === null ? null : scopes.filter((k) => !grants.includes(k))
  const covered: Record<string, string> = {}
  for (const scope of literal || []) {
    if (['im:chat:readonly', 'im:chat.group_info:readonly'].includes(scope)) {
      if (checks.groupDetail && checks.groupSearch) covered[scope] = '群能力已验证'
      else if (grants?.includes('im:chat:read')) covered[scope] = '已有群读取权限'
    }
    if (scope === 'im:message:readonly' && grants?.includes('im:message'))
      covered[scope] = '已有消息读写权限'
  }
  return {
    literal,
    covered,
    missing: literal?.filter((k) => !covered[k]) ?? null,
    extra: grants?.filter((k) => !scopes.includes(k)) || []
  }
}
