import {
  effectiveGroupConfirmMode,
  hash,
  type AutoWatchRule,
  type Feature,
  type Incoming,
  type Named,
  type State,
  type Topic
} from './model'

export type CooldownEntry = {
  until: number
  escalated: boolean
  suppressedCount: number
  lastTriggeredAt: number
  lastSuppressedAt?: number
}

export type AutoWatchRuntimeState = {
  cooldowns: Record<string, CooldownEntry>
  hourly: Record<string, number[]>
}

export type AutoWatchPayload = {
  ruleId: string
  ruleName: string
  fingerprint: string
  mergedCount: number
  firstAt: number
  lastAt: number
  suppressedBefore?: number
  brokeCooldown?: boolean
  instructionPrompt?: string
  allowLowNoiseReaction: boolean
  needsYouToOwnerDm: boolean
  samples?: string[]
}

export type DebounceBucket = {
  key: string
  featureKey: string
  ruleId: string
  ruleName: string
  room: string
  fingerprint: string
  firstMsg: Incoming
  lastMsg: Incoming
  count: number
  firstAt: number
  lastAt: number
  flushAt: number
  escalated: boolean
  brokeCooldown: boolean
  suppressedBefore: number
  samples: string[]
}

const PRESERVED_CODES = new Set([
  '400',
  '401',
  '403',
  '404',
  '408',
  '409',
  '429',
  '500',
  '502',
  '503',
  '504'
])

export function compilePattern(raw: string): RegExp {
  const trimmed = raw.trim()
  const slashMatch = trimmed.match(/^\/(.+)\/([gimsuy]*)$/)
  if (slashMatch) {
    const flags = slashMatch[2].replace(/[gy]/g, '')
    return new RegExp(slashMatch[1], flags)
  }
  return new RegExp(trimmed, 'i')
}

export function isValidPattern(raw: string): boolean {
  try {
    compilePattern(raw)
    return true
  } catch {
    return false
  }
}

export function matchesAnyPattern(text: string, patterns: readonly string[]): boolean {
  if (!patterns.length) return false
  const target = String(text || '').slice(0, 14000)
  for (const raw of patterns) {
    if (!raw || !raw.trim()) continue
    try {
      if (compilePattern(raw).test(target)) return true
    } catch {
      if (target.toLowerCase().includes(raw.trim().toLowerCase())) return true
    }
  }
  return false
}

export function extractSenderIdentifiers(m: Incoming): string[] {
  const set = new Set<string>()
  const add = (v?: string) => {
    const s = typeof v === 'string' ? v.trim() : ''
    if (s) set.add(s)
  }
  add(m.actor)
  add(m.senderId)
  add(m.senderUserId)
  add(m.senderAppId)
  if (Array.isArray(m.senderIds)) {
    for (const id of m.senderIds) add(id)
  }
  return [...set]
}

export function isManagedSelfMessage(m: Incoming, managedIds: ReadonlySet<string>): boolean {
  if (m.own) return true
  for (const id of extractSenderIdentifiers(m)) {
    if (managedIds.has(id)) return true
  }
  return false
}

export function isExternalBotMessage(m: Incoming, managedIds: ReadonlySet<string>): boolean {
  if (isManagedSelfMessage(m, managedIds)) return false
  if (m.isBotSender) return true
  const st = (m.senderType || '').toLowerCase()
  return Boolean(st && st !== 'user')
}

export function matchesSender(
  m: Incoming,
  rule: AutoWatchRule,
  managedIds: ReadonlySet<string>,
  knownIdentities: readonly Named[] = []
): boolean {
  // Non-disableable anti-loop redline: never trigger on self or any Feishu Hub managed bot.
  if (isManagedSelfMessage(m, managedIds)) return false
  const ids = new Set(extractSenderIdentifiers(m))
  const targetIds = new Set(
    rule.senderIds.map((v) => (typeof v === 'string' ? v.trim() : '')).filter(Boolean)
  )
  if ((targetIds.size > 0 || ids.size > 0) && knownIdentities.length > 0) {
    for (const entry of knownIdentities) {
      const aliases = [entry.id, entry.openId, entry.appId]
        .map((v) => (typeof v === 'string' ? v.trim() : ''))
        .filter(Boolean)
      if (aliases.some((a) => targetIds.has(a))) {
        for (const a of aliases) targetIds.add(a)
      }
      if (aliases.some((a) => ids.has(a))) {
        for (const a of aliases) ids.add(a)
      }
    }
  }
  const hitSpecific = targetIds.size > 0 && [...ids].some((id) => targetIds.has(id))
  const hitExternalBot = isExternalBotMessage(m, managedIds)
  switch (rule.senderMode) {
    case 'any_sender':
      return true
    case 'specific_senders':
      return hitSpecific
    case 'any_external_bot':
      return hitExternalBot
    case 'specific_or_external_bot':
      return hitSpecific || hitExternalBot
    default:
      return false
  }
}

export function matchesContent(m: Incoming, rule: AutoWatchRule): boolean {
  const text = (m.text || '').trim()
  if (!text && !m.files.length) return false
  if (rule.excludePatterns.length && matchesAnyPattern(text, rule.excludePatterns)) {
    return false
  }
  if (rule.includePatterns.length && !matchesAnyPattern(text, rule.includePatterns)) {
    return false
  }
  return true
}

export function collectPollableAutoWatchChatIds(s: State): string[] {
  const rooms = new Set<string>()
  for (const feature of s.rules.features) {
    if (!feature.enabled || !feature.autoWatch?.length) continue
    for (const rule of feature.autoWatch) {
      if (!rule.enabled || !rule.chatIds.length) continue
      const mayMatchExternalBot =
        rule.senderMode === 'any_sender' ||
        rule.senderMode === 'any_external_bot' ||
        rule.senderMode === 'specific_or_external_bot' ||
        (rule.senderMode === 'specific_senders' && rule.senderIds.length > 0)
      if (!mayMatchExternalBot) continue
      for (const chatId of rule.chatIds) {
        if (chatId && chatId.trim()) rooms.add(chatId.trim())
      }
    }
  }
  return [...rooms]
}

export type AutoWatchMatchDiagnosis =
  | { matched: { feature: Feature; rule: AutoWatchRule }; watched: true }
  | {
      matched?: undefined
      watched: boolean
      reason: 'not_watched' | 'managed_bot' | 'sender_mismatch' | 'content_mismatch'
      ruleName?: string
    }

export function diagnoseAutoWatchMatch(
  s: State,
  m: Incoming,
  managedIds: ReadonlySet<string>,
  extraKnownIdentities: readonly Named[] = []
): AutoWatchMatchDiagnosis {
  if (m.dm || !m.room) return { watched: false, reason: 'not_watched' }
  const knownIdentities = extraKnownIdentities.length
    ? [...(s.directory?.people || []), ...extraKnownIdentities]
    : s.directory?.people || []
  const candidates: { feature: Feature; rule: AutoWatchRule }[] = []
  for (const feature of s.rules.features) {
    if (!feature.enabled || !feature.autoWatch?.length) continue
    for (const rule of feature.autoWatch) {
      if (!rule.enabled) continue
      if (!rule.chatIds.includes(m.room)) continue
      candidates.push({ feature, rule })
    }
  }
  if (!candidates.length) return { watched: false, reason: 'not_watched' }
  if (isManagedSelfMessage(m, managedIds)) {
    return { watched: true, reason: 'managed_bot', ruleName: candidates[0].rule.name }
  }
  let contentMismatchRule: string | undefined
  for (const { feature, rule } of candidates) {
    if (!matchesSender(m, rule, managedIds, knownIdentities)) continue
    if (!matchesContent(m, rule)) {
      contentMismatchRule ||= rule.name
      continue
    }
    return { matched: { feature, rule }, watched: true }
  }
  if (contentMismatchRule) {
    return { watched: true, reason: 'content_mismatch', ruleName: contentMismatchRule }
  }
  return { watched: true, reason: 'sender_mismatch', ruleName: candidates[0].rule.name }
}

export function matchAutoWatchRule(
  s: State,
  m: Incoming,
  managedIds: ReadonlySet<string>,
  extraKnownIdentities: readonly Named[] = []
): { feature: Feature; rule: AutoWatchRule } | undefined {
  return diagnoseAutoWatchMatch(s, m, managedIds, extraKnownIdentities).matched
}

export function normalizeForFingerprint(text: string): string {
  let s = String(text || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\r\n?/g, '\n')

  // Strip URL query strings and fragments while keeping scheme/host/path (endpoint identity).
  s = s.replace(/(https?:\/\/[^\s?#)）\]>]+)(?:[?#][^\s)）\]>]*)?/gi, '$1')

  // Strip ISO / standard dates and timestamps.
  s = s.replace(
    /\b\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?(?:[t\s]+\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:z|[+-]\d{2}:?\d{2})?)?/gi,
    '#'
  )
  s = s.replace(/\b\d{1,2}[-/]\d{1,2}\s+\d{1,2}:\d{2}(?::\d{2})?\b/g, '#')
  s = s.replace(/\b\d{1,2}:\d{2}:\d{2}(?:\.\d+)?\b/g, '#')

  // Strip UUIDs.
  s = s.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '#')

  // Strip TraceID / RequestID / SpanID / ReqID / EventID / CorrelationID key-values.
  s = s.replace(
    /\b(trace[_-]?id|req(?:uest)?[_-]?id|span[_-]?id|log[_-]?id|event[_-]?id|correlation[_-]?id|x-request-id|msg[_-]?id|message[_-]?id)(\s*[:=：]\s*)[a-z0-9._-]+/gi,
    '$1$2#'
  )

  // Strip long hex / random alphanumeric tokens (>=16 hex chars).
  s = s.replace(/\b[0-9a-f]{16,}\b/gi, '#')

  // Strip volatile percentages, durations, sizes, and counts.
  s = s.replace(/\b\d+(?:\.\d+)?\s*(?:%|ms|us|µs|ns|s|sec|secs|min|mins|kb|mb|gb|tb|qps|tps|rpm|bps)\b/gi, '#')
  s = s.replace(/\d+(?:\.\d+)?\s*(?:次|条|个|秒|毫秒|分钟|小时|笔|人|台)/g, '#')

  // Strip volatile severity labels so WARN -> CRITICAL on the same incident shares a fingerprint
  // and cleanly triggers escalation break-cooldown with accumulated suppressed counts.
  s = s.replace(
    /(?:^|[\s【\[\(（,:：-])(?:critical|warning|warn|fatal|info|p[0-3]|严重|紧急|警告|一般)(?=$|[\s】\]\)）,.:：-])/gi,
    ' '
  )

  // Strip remaining volatile numbers while preserving common HTTP error codes (e.g. 429, 500, 502, 503, 504).
  s = s.replace(/\b\d+(?:\.\d+)?\b/g, (num) => (PRESERVED_CODES.has(num) ? num : '#'))

  // Collapse whitespace and repeated placeholders.
  s = s
    .replace(/\s+/g, ' ')
    .replace(/(?:#\s*){2,}/g, '# ')
    .trim()

  return s.slice(0, 400)
}

export function extractFingerprint(chatId: string, text: string): string {
  const core = normalizeForFingerprint(text)
  return hash('aw-fp', chatId, core).slice(0, 24)
}

export function parseLowNoiseReaction(text: string): string | undefined {
  const m = String(text || '')
    .trim()
    .match(/^\[FEISHU_REACT:([A-Za-z0-9_]{1,32})\]$/i)
  return m ? m[1].toUpperCase() : undefined
}

export function shouldRedirectNeedsYouToOwnerDm(s: State, t: Topic): boolean {
  if (t.dm || !s.identity.owner) return false
  const f = s.rules.features.find((x) => x.key === t.key && x.bot === t.bot)
  if (!f) return !!t.needsYouToOwnerDm
  const botOwnerDm = effectiveGroupConfirmMode(f) === 'owner_dm'
  if (t.autoWatchRuleId) {
    const rule = f.autoWatch?.find((r) => r.id === t.autoWatchRuleId)
    if (rule) return rule.needsYouToOwnerDm || botOwnerDm
    return !!t.needsYouToOwnerDm || botOwnerDm
  }
  return botOwnerDm || !!t.needsYouToOwnerDm
}

export function isLowNoiseAllowed(s: State, t: Topic): boolean {
  if (t.dm) return false
  const f = s.rules.features.find((x) => x.key === t.key && x.bot === t.bot)
  if (t.autoWatchRuleId) {
    const rule = f?.autoWatch?.find((r) => r.id === t.autoWatchRuleId)
    if (rule) return rule.allowLowNoiseReaction
  }
  return !!t.allowLowNoiseReaction
}

export function feishuMessageLink(room: string, messageId?: string): string {
  const base = 'https://applink.feishu.cn/client/chat/open?openChatId=' + encodeURIComponent(room)
  return messageId ? base + '&openMessageId=' + encodeURIComponent(messageId) : base
}
