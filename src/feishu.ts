import { WSClient, EventDispatcher, registerApp, defaultHttpInstance } from '@larksuiteoapi/node-sdk'
import {
  buildAddons,
  callbackName,
  eventName,
  requireThat,
  Issue,
  type Resource,
  type Incoming,
  type Click,
  type Msg,
  type Named
} from './model'
import { summaryFromMarkdown, type Card } from './cards'

export class FeishuApiError extends Issue {
  constructor(
    readonly code: number,
    readonly apiMsg = ''
  ) {
    super('飞书接口未通过 · ' + code)
  }
}

export type ResourceErrorCode = 'no_permission' | 'too_large' | 'unavailable' | 'network'

export class ResourceDownloadError extends Issue {
  constructor(
    readonly reasonCode: ResourceErrorCode,
    message: string
  ) {
    super(message)
  }
}

export const DEGRADED_CARD_RE = /请升级至最新版本客户端|升级飞书.*查看|Please upgrade.*view/i
export const DEGRADED_CARD_ANNOTATION = '[交互卡片消息：飞书接口未返回卡片正文]'

export function isDegradedCardText(text: string): boolean {
  const trimmed = String(text || '').trim()
  return (
    !trimmed ||
    DEGRADED_CARD_RE.test(trimmed) ||
    trimmed.startsWith('[交互卡片消息：飞书接口未返回卡片正文')
  )
}

const TRANSIENT_PROGRESS_PHRASE_RE =
  /^(?:正在(?:处理|思考|整理回复|核对状态|核对|分析|查询|加载|生成)|等待(?:响应|答复(?:，请查看下方确认卡)?|本机确认)|已收到(?:答复(?:，继续处理)?)?|处理中|思考中|接收)[.…!！。]*$/u

export function isTransientProgressMessage(msg: Msg): boolean {
  if (!msg) return false
  const isBot = Boolean(msg.own || (msg.senderType && msg.senderType !== 'user'))
  if (!isBot || msg.files.length > 0) return false
  const lines = String(msg.text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  if (!lines.length || lines.length > 6) return false
  let hasProgressPhrase = false
  for (const line of lines) {
    if (TRANSIENT_PROGRESS_PHRASE_RE.test(line)) {
      hasProgressPhrase = true
      continue
    }
    const dotIdx = line.lastIndexOf(' · ')
    if (dotIdx > 0 && TRANSIENT_PROGRESS_PHRASE_RE.test(line.slice(dotIdx + 3).trim())) {
      hasProgressPhrase = true
      continue
    }
    if (
      /^\*{0,2}查看处理记录\*{0,2}$/.test(line) ||
      /^耗时\s*\d+\s*秒\s*·\s*补充资料/.test(line) ||
      /^状态\s*·\s*(?:正在|等待|已收到|处理中|思考中)/.test(line)
    ) {
      continue
    }
    return false
  }
  return hasProgressPhrase
}

export class SharedCardTextCache {
  private map = new Map<string, string>()
  private dirty = false
  private loaded = false
  private saveTimer?: ReturnType<typeof setTimeout>

  constructor(
    private maxEntries = 800,
    private persist?: {
      load?: () => Promise<unknown>
      save?: (entries: [string, string][]) => Promise<void>
    }
  ) {}

  get size(): number {
    return this.map.size
  }

  has(messageId: string): boolean {
    return this.map.has(messageId)
  }

  get(messageId: string): string | undefined {
    const val = this.map.get(messageId)
    if (val === undefined) return undefined
    this.map.delete(messageId)
    this.map.set(messageId, val)
    return val
  }

  set(messageId: string, text: string): void {
    const cleaned = String(text || '').trim().slice(0, 8000)
    if (!messageId || !cleaned || isDegradedCardText(cleaned)) return
    if (this.map.has(messageId)) this.map.delete(messageId)
    this.map.set(messageId, cleaned)
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value
      if (oldest === undefined) break
      this.map.delete(oldest)
    }
    this.dirty = true
    this.scheduleSave()
  }

  private scheduleSave(): void {
    if (!this.persist?.save || this.saveTimer) return
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined
      void this.flush().catch(() => {})
    }, 1500)
    if (typeof (this.saveTimer as any).unref === 'function') {
      ;(this.saveTimer as any).unref()
    }
  }

  async load(): Promise<void> {
    if (this.loaded || !this.persist?.load) return
    this.loaded = true
    try {
      const raw = await this.persist.load()
      if (!Array.isArray(raw)) return
      const loadedPairs: [string, string][] = []
      for (const item of raw.slice(-this.maxEntries)) {
        if (
          Array.isArray(item) &&
          typeof item[0] === 'string' &&
          typeof item[1] === 'string' &&
          item[0].trim() &&
          item[1].trim() &&
          !isDegradedCardText(item[1])
        ) {
          loadedPairs.push([item[0].trim(), item[1].trim().slice(0, 8000)])
        }
      }
      if (!loadedPairs.length) return
      const newer = [...this.map.entries()]
      this.map.clear()
      for (const [k, v] of loadedPairs) this.map.set(k, v)
      for (const [k, v] of newer) {
        if (this.map.has(k)) this.map.delete(k)
        this.map.set(k, v)
      }
      while (this.map.size > this.maxEntries) {
        const oldest = this.map.keys().next().value
        if (oldest === undefined) break
        this.map.delete(oldest)
      }
    } catch {}
  }

  async flush(): Promise<void> {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer)
      this.saveTimer = undefined
    }
    if (!this.dirty || !this.persist?.save) return
    this.dirty = false
    try {
      await this.persist.save([...this.map.entries()])
    } catch {
      this.dirty = true
    }
  }
}

export function isThreadUnsupportedError(error: unknown): boolean {
  if (!(error instanceof FeishuApiError)) return false
  if (error.code === 230072) return true
  return /(?:not support.*thread|thread.*not support|reply_in_thread)/i.test(error.apiMsg)
}
const api = 'https://open.feishu.cn/open-apis/'
const enc = (x: string) => {
  requireThat(/^[\w-]+$/.test(x), '无效飞书资源')
  return encodeURIComponent(x)
}
export const maxBytes = 12 * 1024 * 1024
export const maxAvatarBytes = 192 * 1024
const avatarHosts =
  /(^|\.)(?:feishucdn\.com|larksuitecdn\.com|feishu\.cn|larkoffice\.com|byteimg\.com|pstatp\.com)$/i

function detectImageMime(buf: Buffer): string | undefined {
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  )
    return 'image/png'
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  )
    return 'image/webp'
  if (
    buf.length >= 6 &&
    ['GIF87a', 'GIF89a'].includes(buf.subarray(0, 6).toString('ascii'))
  )
    return 'image/gif'
  return undefined
}

export async function fetchAvatar(
  rawUrl: unknown,
  fetcher: typeof fetch = fetch
): Promise<string | undefined> {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return undefined
  let url: URL
  try {
    url = new URL(rawUrl.trim())
  } catch {
    return undefined
  }
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    (url.port && url.port !== '443') ||
    !avatarHosts.test(url.hostname) ||
    /^\d+\.\d+\.\d+\.\d+$/.test(url.hostname)
  )
    return undefined
  try {
    const res = await fetcher(url.toString(), {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(8000)
    })
    if (!res.ok || !res.body) return undefined
    const ct = (res.headers.get('content-type') || '').toLowerCase()
    if (ct && /svg|html|xml|javascript|text\//.test(ct)) return undefined
    const declared = Number(res.headers.get('content-length') || 0)
    if (declared > maxAvatarBytes) return undefined
    const reader = res.body.getReader()
    const chunks: Buffer[] = []
    let total = 0
    try {
      while (true) {
        const step = await reader.read()
        if (step.done) break
        total += step.value.length
        if (total > maxAvatarBytes) return undefined
        chunks.push(Buffer.from(step.value))
      }
    } finally {
      await reader.cancel().catch(() => {})
    }
    const buf = Buffer.concat(chunks)
    const mime = detectImageMime(buf)
    if (!mime) return undefined
    return 'data:' + mime + ';base64,' + buf.toString('base64')
  } catch {
    return undefined
  }
}
const firstNonEmpty = (...vals: unknown[]): string => {
  for (const v of vals) {
    if (typeof v === 'string' && v.trim()) return v.trim()
  }
  return ''
}
const isGenericBotName = (name?: string): boolean => {
  const n = (name || '').trim()
  return !n || n === '未命名' || n === '外部机器人' || n.startsWith('外部机器人 · ')
}
export type Attachment = {
  type: 'image' | 'file'
  content: { image_key: string } | { file_key: string }
}
export type OutboundBody =
  | Card
  | string
  | Attachment
  | { type: 'interactive'; content: { type: 'card'; data: { card_id: string } } }
export type OutboundMention = { openId: string; name?: string }
export type ReplyOptions = { replyInThread?: boolean }
export type SendMessageOptions = { mentions?: OutboundMention[] }
export type CardKit = {
  create: (title: string, status: string) => Promise<string>
  attach: (
    m: Incoming,
    id: string,
    key: string,
    opts?: { direct?: boolean; replyInThread?: boolean }
  ) => Promise<Delivery>
  update: (id: string, seq: number, text: string) => Promise<void>
  close: (id: string, seq: number, summary?: string) => Promise<void>
}
export type Delivery = { id: string; thread?: string; room?: string }
export type HistoryResult = Msg[] & { hasMoreOmitted?: boolean; rootId?: string }
export type PollBotMessagesOptions = {
  pageSize?: number
  tenant?: string
  managedIds?: ReadonlySet<string>
  knownIdentities?: readonly Named[]
}
export interface Transport {
  cardkit?: CardKit
  hydrate?(m: Incoming): Promise<Incoming>
  senderName?(m: Incoming): Promise<string | undefined>
  roomName?(room: string): Promise<string | undefined>
  resolveName?(room: string, dm: boolean, userId: string): Promise<string | undefined>
  resolveBotName?(room: string, senderId: string): Promise<string | undefined>
  pollRoomBotMessages?(
    room: string,
    startTimeSec: number,
    opts?: PollBotMessagesOptions
  ): Promise<Incoming[]>
  react(m: Incoming, emoji: string): Promise<void>
  reply(
    m: Incoming,
    body: Card | string | Attachment,
    key: string,
    opts?: ReplyOptions
  ): Promise<Delivery>
  sendMessage?(
    chatId: string,
    body: Card | string | Attachment,
    key: string,
    opts?: SendMessageOptions
  ): Promise<Delivery>
  sendDirect?(openId: string, body: Card | string | Attachment, key: string): Promise<Delivery>
  upload?(b: Buffer, ext: string, image: boolean, fileName?: string): Promise<Attachment>
  patch(id: string, body: Card): Promise<void>
  history(
    m: Incoming,
    thread: boolean,
    after: number,
    limit: number,
    guard?: () => void,
    opts?: { includeRootAnchor?: boolean }
  ): Promise<HistoryResult>
  read(m: Incoming, id: string): Promise<Msg[]>
  fetchMessage?(id: string): Promise<{ chatId?: string; threadId?: string; msgs: Msg[] }>
  file(id: string, r: Resource, fallbackId?: string): Promise<Buffer>
}
function extractInteractive(
  node: any,
  parts: string[],
  add: (kind: Resource['kind'], o: any, mediaType?: Resource['mediaType']) => void,
  self: string,
  depth = 0
) {
  if (!node || typeof node !== 'object' || depth > 14) return
  if (Array.isArray(node)) {
    const allInline =
      node.length > 0 &&
      node.every(
        (x) =>
          x &&
          typeof x === 'object' &&
          !Array.isArray(x) &&
          ['text', 'a', 'at', 'img', 'emotion', 'md', 'code_block'].includes(x.tag)
      )
    if (allInline) {
      const line: string[] = []
      for (const o of node) {
        if (o.tag === 'text' || o.tag === 'md' || o.tag === 'code_block') {
          if (o.text) line.push(String(o.text))
        } else if (o.tag === 'a') {
          const t = String(o.text || '').trim()
          const h = typeof o.href === 'string' && o.href.trim() ? o.href.trim() : ''
          if (t && h && t !== h) line.push(`${t} (${h})`)
          else if (t || h) line.push(t || h)
        } else if (o.tag === 'at') {
          if (o.user_id !== self) {
            const name = String(o.user_name || o.text || '成员').trim()
            if (name) line.push(name.startsWith('@') ? name : '@' + name)
          }
        } else if (o.tag === 'img') {
          add('image', o, 'image')
        }
      }
      const joined = line.join('').trim()
      if (joined) parts.push(joined)
      return
    }
    for (const item of node) extractInteractive(item, parts, add, self, depth + 1)
    return
  }

  for (const jsonField of ['json_card', 'raw_card_content', 'card'] as const) {
    const rawNested = node[jsonField]
    if (typeof rawNested === 'string' && rawNested.trim()) {
      try {
        const parsedNested = JSON.parse(rawNested)
        extractInteractive(parsedNested, parts, add, self, depth + 1)
      } catch {}
    } else if (rawNested && typeof rawNested === 'object') {
      extractInteractive(rawNested, parts, add, self, depth + 1)
    }
  }

  if (typeof node.title === 'string' && node.title.trim()) parts.push(node.title.trim())
  else if (node.title && typeof node.title === 'object') {
    const t = String(node.title.content ?? node.title.text ?? '').trim()
    if (t) parts.push(t)
  }
  if (node.header && typeof node.header === 'object') {
    extractInteractive(node.header.title, parts, add, self, depth + 1)
    extractInteractive(node.header.subtitle, parts, add, self, depth + 1)
  }
  if (node.i18n_header && typeof node.i18n_header === 'object') {
    const h = node.i18n_header.zh_cn || node.i18n_header.en_us
    if (h) extractInteractive(h, parts, add, self, depth + 1)
  }

  const tag = node.tag
  if (tag === 'standard_icon' || tag === 'hr') return
  if (tag === 'markdown' || tag === 'lark_md' || tag === 'plain_text' || tag === 'md') {
    const t = String(node.content ?? node.text ?? '').trim()
    if (t) parts.push(t)
    return
  }
  if (tag === 'text' || tag === 'code_block') {
    const t = String(node.text ?? node.content ?? '').trim()
    if (t) parts.push(t)
    return
  }
  if (tag === 'a') {
    const t = String(node.text || '').trim()
    const h = typeof oHref(node) === 'string' && oHref(node).trim() ? oHref(node).trim() : ''
    if (t && h && t !== h) parts.push(`${t} (${h})`)
    else if (t || h) parts.push(t || h)
    return
  }
  if (tag === 'img') {
    add('image', node, 'image')
    return
  }

  if (typeof node.content === 'string' && !tag && node.content.trim()) {
    parts.push(node.content.trim())
  }
  if (node.text) {
    if (typeof node.text === 'string' && node.text.trim()) parts.push(node.text.trim())
    else if (typeof node.text === 'object') extractInteractive(node.text, parts, add, self, depth + 1)
  }
  if (node.property && typeof node.property === 'object') {
    extractInteractive(node.property, parts, add, self, depth + 1)
  }
  if (Array.isArray(node.fields)) {
    for (const field of node.fields) extractInteractive(field, parts, add, self, depth + 1)
  }
  if (Array.isArray(node.elements)) {
    extractInteractive(node.elements, parts, add, self, depth + 1)
  }
  if (node.i18n_elements && typeof node.i18n_elements === 'object') {
    const els = node.i18n_elements.zh_cn || node.i18n_elements.en_us
    if (els) extractInteractive(els, parts, add, self, depth + 1)
  }
  if (node.body && typeof node.body === 'object') {
    extractInteractive(node.body, parts, add, self, depth + 1)
  }
  if (Array.isArray(node.columns)) {
    for (const col of node.columns) extractInteractive(col, parts, add, self, depth + 1)
  }
}
const oHref = (node: any) => (typeof node?.href === 'string' ? node.href : '')
export function parseMessage(raw: any, self: string, app: string): Msg {
  const type = raw.msg_type ?? raw.message_type
  let data: any = {}
  try {
    data = JSON.parse(raw.content ?? raw.body?.content ?? '{}')
  } catch {}
  const files: Resource[] = [],
    parts: string[] = []
  const seen = new Set<string>()
  let mediaWarning = false
  // The official post has two independent sets of structured media. Never interpret
  // markdown or <file> strings from the user as download authority.
  const add = (kind: Resource['kind'], o: any, mediaType?: Resource['mediaType']) => {
    if (o?.tag === 'standard_icon') return
    const key = kind === 'image' ? o?.image_key || o?.img_key : o?.file_key
    if (
      o?.is_folder ||
      Number(o?.file_size ?? o?.size ?? 0) > maxBytes ||
      typeof key !== 'string' ||
      !/^[a-zA-Z0-9_-]{1,160}$/.test(key)
    ) {
      mediaWarning = true
      return
    }
    if (seen.has(key)) {
      const original = files.find((r) => r.key === key && r.kind === 'file' && r.name === '附件')
      if (original && typeof o.file_name === 'string' && o.file_name) original.name = o.file_name
      return
    }
    seen.add(key)
    if (files.length >= 8) {
      mediaWarning = true
      return
    }
    const defaultName =
      kind === 'image'
        ? '图片'
        : mediaType === 'audio'
          ? '语音消息'
          : mediaType === 'media' || mediaType === 'video'
            ? '视频/媒体'
            : '附件'
    files.push({
      kind,
      key,
      name:
        kind === 'image'
          ? '图片'
          : typeof o.file_name === 'string' && o.file_name
            ? o.file_name
            : defaultName,
      ...(mediaType ? { mediaType } : {})
    })
  }
  if (type === 'post') {
    const post = data.zh_cn || data.en_us || data
    if (post.title) parts.push(post.title)
    const rows = Array.isArray(post.content) ? post.content : []
    for (const row of rows) {
      const line: string[] = []
      for (const o of Array.isArray(row) ? row : []) {
        if (!o || typeof o !== 'object') continue
        if (o.tag === 'text' || o.tag === 'a')
          line.push(String(o.text || '') + (o.href ? ' ' + o.href : ''))
        if (o.tag === 'md' || o.tag === 'code_block') line.push(String(o.text || ''))
        if (o.tag === 'at' && o.user_id !== self) {
          const name = String(o.user_name || o.text || '').trim()
          if (name) line.push(name.startsWith('@') ? name : '@' + name)
        }
        if (o.tag === 'img') add('image', o, 'image')
        if (o.tag === 'file') add('file', o, 'file')
        if (o.tag === 'media') add('file', o, 'media')
      }
      const joined = line.join('').trim()
      if (joined) parts.push(joined)
    }
    for (const zone of post === data ? [data.files] : [post.files, data.files]) {
      if (Array.isArray(zone)) for (const ref of zone) add('file', ref, 'file')
      else if (zone != null) mediaWarning = true
    }
  } else if (type === 'interactive') {
    extractInteractive(data, parts, add, self)
  } else if (type === 'text') parts.push(data.text || '')
  else if (['image', 'file', 'media', 'audio', 'video'].includes(type)) {
    const mt = (type === 'image' ? 'image' : type === 'audio' ? 'audio' : type === 'file' ? 'file' : 'media') as Resource['mediaType']
    add(type === 'image' ? 'image' : 'file', data, mt)
  }
  let text = parts.join('\n')
  if (type === 'interactive') {
    const nonDegradedParts = parts.filter((p) => p.trim() && !DEGRADED_CARD_RE.test(p))
    if (nonDegradedParts.length > 0) {
      text = nonDegradedParts.join('\n')
    } else if ((!text.trim() && files.length === 0) || DEGRADED_CARD_RE.test(text)) {
      const rawSummary = firstNonEmpty(
        data?.config?.summary?.content,
        data?.summary?.content,
        typeof data?.summary === 'string' ? data.summary : ''
      )
      text =
        rawSummary && !DEGRADED_CARD_RE.test(rawSummary)
          ? `[交互卡片消息：飞书接口未返回卡片正文（摘要：${rawSummary.slice(0, 120)}）]`
          : DEGRADED_CARD_ANNOTATION
    }
  }
  for (const mention of raw.mentions ?? []) {
    if (!mention?.key) continue
    if (mention.id?.open_id === self || mention.id === self) {
      text = text.replaceAll(mention.key, '')
    } else if (typeof mention.name === 'string' && mention.name.trim()) {
      text = text.replaceAll(mention.key, '@' + mention.name.trim())
    }
  }
  const senderId = firstNonEmpty(
    raw.sender?.id,
    raw.sender?.open_id,
    raw.sender?.open_bot_id,
    raw.sender?.app_id
  ) || undefined
  const senderName =
    firstNonEmpty(
      raw.sender?.name,
      raw.sender?.sender_name,
      raw.sender?.sender_i18n_names?.zh_cn,
      raw.sender?.sender_i18n_names?.en_us
    ) || undefined
  const rawOwnIds = [
    raw.sender?.id,
    raw.sender?.open_id,
    raw.sender?.open_bot_id,
    raw.sender?.app_id,
    raw.sender?.sender_id?.open_id,
    raw.sender?.sender_id?.open_bot_id,
    raw.sender?.sender_id?.app_id
  ]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .map((v) => v.trim())
  const isOwn = Boolean((self && rawOwnIds.includes(self)) || (app && rawOwnIds.includes(app)))
  const senderType =
    typeof raw.sender?.sender_type === 'string' && raw.sender.sender_type.trim()
      ? raw.sender.sender_type.trim()
      : isOwn
        ? 'app'
        : 'user'
  return {
    id: raw.message_id,
    root: raw.root_id || undefined,
    parent: raw.parent_id || undefined,
    thread: raw.thread_id || undefined,
    time: Number(raw.create_time),
    text: text.trim().slice(0, 14000),
    files,
    mediaWarning,
    removed: !!raw.deleted,
    own: isOwn,
    forward: type === 'merge_forward',
    ...(senderId ? { senderId } : {}),
    ...(senderName ? { senderName } : {}),
    senderType
  }
}
function hasAttachmentZone(content: string) {
  try {
    const data = JSON.parse(content)
    return (
      Array.isArray(data?.files) ||
      Array.isArray(data?.zh_cn?.files) ||
      Array.isArray(data?.en_us?.files)
    )
  } catch {
    return false
  }
}
export function message(
  e: any,
  self: string,
  opts?: { allowAutoWatch?: boolean }
): Incoming | undefined {
  const a = e.sender,
    m = e.message
  const allowAutoWatch = opts?.allowAutoWatch === true
  if (
    !a ||
    !m ||
    !m.message_id ||
    !m.chat_id ||
    !['group', 'p2p'].includes(m.chat_type) ||
    !e.tenant_key ||
    !e.event_id ||
    (a.tenant_key && a.tenant_key !== e.tenant_key)
  )
    return
  const dm = m.chat_type === 'p2p'
  const senderType =
    typeof a.sender_type === 'string' && a.sender_type.trim() ? a.sender_type.trim() : 'user'
  const isUser = senderType === 'user'
  if (isUser) {
    if (!a.sender_id?.open_id) return
  } else {
    if (!allowAutoWatch || dm) return
  }

  const rawSenderIds = [
    a.sender_id?.open_id,
    a.sender_id?.open_bot_id,
    a.sender_id?.user_id,
    a.sender_id?.union_id,
    a.sender_id?.app_id,
    a.open_id,
    a.open_bot_id,
    a.id,
    a.app_id
  ]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .map((v) => v.trim())
  const senderIds = [...new Set(rawSenderIds)]
  const actor = isUser
    ? a.sender_id.open_id
    : firstNonEmpty(
        a.sender_id?.open_id,
        a.sender_id?.open_bot_id,
        a.open_id,
        a.open_bot_id,
        a.sender_id?.app_id,
        a.sender_id?.user_id,
        a.id,
        a.app_id
      ) || 'external_bot'
  const senderUserId =
    typeof a.sender_id?.user_id === 'string' && a.sender_id.user_id.trim()
      ? a.sender_id.user_id.trim()
      : undefined
  const senderAppId =
    typeof a.sender_id?.app_id === 'string' && a.sender_id.app_id.trim()
      ? a.sender_id.app_id.trim()
      : typeof a.app_id === 'string' && a.app_id.trim()
        ? a.app_id.trim()
        : !isUser && typeof a.id === 'string' && a.id.trim()
          ? a.id.trim()
          : undefined

  const at = !!m.mentions?.some((x: any) => {
    if (x.id?.open_id !== self || !x.key) return false
    try {
      if (m.message_type === 'text') {
        const text = JSON.parse(m.content).text
        return (
          typeof text === 'string' &&
          text
            .split(x.key)
            .slice(1)
            .some((rest) => !/^\d/.test(rest))
        )
      }
      if (m.message_type === 'post') {
        const data = JSON.parse(m.content),
          body = data.zh_cn || data.en_us || data
        return body.content?.some(
          (row: any) =>
            Array.isArray(row) && row.some((o) => o.tag === 'at' && [x.key, self].includes(o.user_id))
        )
      }
    } catch {
      return false
    }
    return true
  })
  const mentionsOther = !dm && !!m.mentions?.length && !at
  // A different explicit mention must not look like a plain continuation unless auto-watch inspects it.
  if (mentionsOther && !allowAutoWatch) return
  const parsed = parseMessage(m, self, e.app_id)
  const eventSenderName = firstNonEmpty(a.name, parsed.senderName)
  const isSelf = senderIds.includes(self) || senderIds.includes(e.app_id)
  return {
    ...parsed,
    own: isSelf,
    senderType,
    ...(eventSenderName ? { senderName: eventSenderName } : {}),
    ...(senderUserId ? { senderUserId } : {}),
    ...(senderAppId ? { senderAppId } : {}),
    ...(senderIds.length ? { senderIds } : {}),
    ...(!isUser ? { isBotSender: true } : {}),
    ...(mentionsOther ? { mentionsOther: true } : {}),
    source: 'ws',
    hydrate: isUser && m.message_type === 'post' && !hasAttachmentZone(m.content),
    room: m.chat_id,
    actor,
    app: e.app_id,
    tenant: e.tenant_key,
    event: e.event_id,
    dm,
    at
  }
}
export function click(e: any, dm: boolean): Click | undefined {
  const c = e.context,
    a = e.action,
    v = a?.value,
    u = e.operator
  if (
    !e.event_id ||
    !u?.open_id ||
    !e.tenant_key ||
    (u.tenant_key && u.tenant_key !== e.tenant_key) ||
    !c?.open_message_id ||
    !c.open_chat_id ||
    typeof v?.token !== 'string' ||
    !/^[-\da-f]{36}$/i.test(v.token)
  )
    return
  return {
    dm,
    app: e.app_id,
    tenant: e.tenant_key,
    event: e.event_id,
    actor: u.open_id,
    room: c.open_chat_id,
    card: c.open_message_id,
    thread: c.thread_id,
    token: v.token,
    pick: v.pick,
    ...(typeof v.nonce === 'string' ? { nonce: v.nonce } : {}),
    ...(typeof v.action === 'string' ? { action: v.action } : {}),
    form: a.form_value || {}
  }
}
export type ClickOutcome =
  | boolean
  | { ok: boolean; type?: 'info' | 'success' | 'warning' | 'error'; toast?: string }
const silent = { fatal() {}, error() {}, warn() {}, info() {}, debug() {}, trace() {} }
export function dispatcher(
  onMsg: (e: any) => Promise<void>,
  onClick: (e: any) => Promise<ClickOutcome>
) {
  return new EventDispatcher({ logger: silent }).register({
    [eventName]: onMsg,
    [callbackName]: async (e: any) => {
      const outcome = await onClick(e).catch(() => false as ClickOutcome)
      if (typeof outcome === 'object' && outcome !== null) {
        return {
          toast: {
            type: outcome.type || (outcome.ok ? 'info' : 'warning'),
            content:
              outcome.toast ||
              (outcome.ok ? '已接收，结果以原卡为准' : '无法提交，请检查权限和卡片状态')
          }
        }
      }
      const yes = Boolean(outcome)
      return {
        toast: {
          type: yes ? 'info' : 'warning',
          content: yes ? '已接收，结果以原卡为准' : '无法提交，请检查权限和卡片状态'
        }
      }
    }
  })
}
export function connect(
  appId: string,
  appSecret: string,
  events: EventDispatcher,
  changed: (s: string) => void
) {
  requireThat(/^cli_[a-f\d]{16}$/i.test(appId), '应用标识不符合飞书长连接格式，请核实凭据')
  // The SDK cancels reconnect timers on close, but an in-flight endpoint
  // lookup can still dial a new socket. Cancel just this client's lookup.
  const discovery = new AbortController()
  const httpInstance = Object.assign(Object.create(defaultHttpInstance), {
    request: async (options: Parameters<typeof defaultHttpInstance.request>[0]) => {
      const response = await defaultHttpInstance.request({ ...options, signal: discovery.signal })
      discovery.signal.throwIfAborted()
      return response
    }
  })
  const ws = new WSClient({
    httpInstance,
    appId,
    appSecret,
    logger: silent,
    autoReconnect: true,
    handshakeTimeoutMs: 15000,
    wsConfig: { pingTimeout: 30 },
    onReady: () => changed('在线'),
    onError: () => changed('连接失败'),
    onReconnecting: () => changed('重连中'),
    onReconnected: () => changed('在线')
  })
  void ws.start({ eventDispatcher: events }).catch(() => changed('连接失败'))
  return () => {
    ws.close({ force: true })
    discovery.abort()
  }
}
export function register(
  signal: AbortSignal,
  ready: (url: string, expires: number) => void,
  appId?: string,
  scopeGroups?: string[]
) {
  return registerApp({
    signal,
    appId,
    createOnly: !appId,
    addons: buildAddons(scopeGroups),
    source: 'feishu-topics',
    onQRCodeReady: (info) => {
      const url = new URL(info.url)
      requireThat(
        url.protocol === 'https:' &&
          /(^|\.)feishu\.cn$/.test(url.hostname) &&
          !url.username &&
          !url.password,
        '授权域名异常'
      )
      ready(info.url, Date.now() + info.expireIn * 1000)
    }
  })
}
export class Feishu implements Transport {
  private self = ''
  private selfName = ''
  private cooldown = 0
  private logger?: (note: string) => void
  private memberCache = new Map<string, { at: number; names: Map<string, string> }>()
  private appMemberCache = new Map<string, { at: number; bots: Named[]; failed?: boolean }>()
  private mentionNameCache = new Map<string, { at: number; name: string }>()
  private userCache = new Map<string, { at: number; name: string }>()
  private groupCache = new Map<string, { at: number; name: string }>()
  private groupListAt = 0
  private sentReplyCache = new Map<string, string>()
  private cardMsgMap = new Map<string, string>()
  setSharedCardCache(cache: SharedCardTextCache) {
    this.sharedCardCache = cache
  }
  private lookupSent(messageId: string): string | undefined {
    return this.sentReplyCache.get(messageId) || this.sharedCardCache?.get(messageId)
  }
  private rememberSent(messageId: string, text: string) {
    const cleaned = String(text || '').trim().slice(0, 8000)
    if (!messageId || !cleaned || isDegradedCardText(cleaned)) return
    if (this.sentReplyCache.has(messageId)) this.sentReplyCache.delete(messageId)
    this.sentReplyCache.set(messageId, cleaned)
    if (this.sentReplyCache.size > 200) {
      const oldest = this.sentReplyCache.keys().next().value
      if (oldest) this.sentReplyCache.delete(oldest)
    }
    this.sharedCardCache?.set(messageId, cleaned)
  }
  private collectMentionNames(raw: any) {
    if (!Array.isArray(raw?.mentions) || !raw.mentions.length) return
    const now = Date.now()
    for (const mention of raw.mentions) {
      const name = typeof mention?.name === 'string' ? mention.name.trim() : ''
      if (!name || name === '未命名' || isGenericBotName(name)) continue
      const ids = [
        typeof mention?.id === 'string' ? mention.id.trim() : '',
        typeof mention?.id?.open_id === 'string' ? mention.id.open_id.trim() : '',
        typeof mention?.id?.open_bot_id === 'string' ? mention.id.open_bot_id.trim() : '',
        typeof mention?.id?.app_id === 'string' ? mention.id.app_id.trim() : ''
      ].filter(Boolean)
      for (const id of ids) {
        if (this.mentionNameCache.has(id)) this.mentionNameCache.delete(id)
        this.mentionNameCache.set(id, { at: now, name })
        if (this.mentionNameCache.size > 500) {
          const oldest = this.mentionNameCache.keys().next().value
          if (oldest) this.mentionNameCache.delete(oldest)
        }
      }
    }
  }
  private extractSentText(body: unknown): string {
    if (typeof body === 'string') return body.trim()
    if (!body || typeof body !== 'object') return ''
    if ('type' in body) return ''
    const parts: string[] = []
    extractInteractive(body, parts, () => {}, this.self)
    return parts.join('\n').trim()
  }
  private isDegradedInteractiveMsg(raw: any, parsed: Msg): boolean {
    const type = raw?.msg_type ?? raw?.message_type
    if (type !== 'interactive') return false
    if (!parsed.text.trim() && parsed.files.length > 0) return false
    return isDegradedCardText(parsed.text)
  }
  private restoreCachedCard(raw: any, parsed: Msg): Msg {
    const type = raw?.msg_type ?? raw?.message_type
    if (type !== 'interactive') return parsed
    const cached = this.lookupSent(parsed.id)
    if (!cached) return parsed
    return this.isDegradedInteractiveMsg(raw, parsed) ? { ...parsed, text: cached } : parsed
  }
  private async fetchRawCardMessage(messageId: string, m: Incoming): Promise<Msg | undefined> {
    for (const contentType of ['raw_card_content', 'user_card_content'] as const) {
      try {
        const { data } = await this.request(
          'im/v1/messages/' + enc(messageId) + '?card_msg_content_type=' + contentType
        )
        const item = Array.isArray(data?.items) ? data.items[0] : undefined
        if (
          !item ||
          item.message_id !== messageId ||
          (item.chat_id && item.chat_id !== m.room) ||
          (item.sender?.tenant_key && item.sender.tenant_key !== m.tenant)
        ) {
          continue
        }
        this.collectMentionNames(item)
        const parsed = parseMessage(item, this.self, this.app)
        if (!isDegradedCardText(parsed.text)) {
          this.rememberSent(messageId, parsed.text)
          return parsed
        }
      } catch {}
    }
    return undefined
  }
  private async backfillDegradedCards(
    entries: { raw: any; msg: Msg }[],
    m: Incoming,
    deadline: number,
    guard = () => {}
  ): Promise<void> {
    const targets = entries
      .filter(({ raw, msg }) => this.isDegradedInteractiveMsg(raw, msg) && !this.lookupSent(msg.id))
      .sort((a, b) => b.msg.time - a.msg.time)
      .slice(0, 5)
    if (!targets.length) return
    let idx = 0
    const workerCount = Math.min(3, targets.length)
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (idx < targets.length) {
          if (Date.now() >= deadline) return
          guard()
          const current = targets[idx++]
          const fetched = await this.fetchRawCardMessage(current.msg.id, m)
          if (fetched && !isDegradedCardText(fetched.text)) {
            current.msg.text = fetched.text
            if (fetched.files.length > 0 && current.msg.files.length === 0) {
              current.msg.files = fetched.files
            }
          }
        }
      })
    )
  }
  scopeTo(self: string, name?: string) {
    this.self = self
    if (typeof name === 'string' && name.trim()) this.selfName = name.trim()
  }
  onLog(fn: (note: string) => void) {
    this.logger = fn
  }
  cacheGroups(groups: Named[]) {
    const now = Date.now()
    for (const g of groups) {
      if (g.id && g.name && g.name !== '未命名') this.groupCache.set(g.id, { at: now, name: g.name })
    }
  }
  cacheMembers(room: string, members: Named[]) {
    const names = new Map<string, string>()
    for (const m of members) {
      if (m.id && m.name && m.name !== '未命名') names.set(m.id, m.name)
    }
    this.memberCache.set(room, { at: Date.now(), names })
  }
  async resolveName(room: string, dm: boolean, userId: string): Promise<string | undefined> {
    if (!userId) return undefined
    const now = Date.now()
    const ttl = 10 * 60 * 1000
    if (!dm && room) {
      const cached = this.memberCache.get(room)
      if (cached && now - cached.at < ttl) {
        const hit = cached.names.get(userId)
        if (hit) return hit
      } else {
        try {
          const rows = await this.list(room)
          this.cacheMembers(room, rows)
          const hit = this.memberCache.get(room)?.names.get(userId)
          if (hit) return hit
        } catch {}
      }
    }
    for (const entry of this.memberCache.values()) {
      const hit = entry.names.get(userId)
      if (hit) return hit
    }
    const u = this.userCache.get(userId)
    if (u && now - u.at < ttl) return u.name || undefined
    try {
      const res = await this.request('contact/v3/users/' + enc(userId) + '?user_id_type=open_id')
      const name = String(res?.data?.user?.name || '').trim()
      this.userCache.set(userId, { at: now, name })
      return name || undefined
    } catch {
      this.userCache.set(userId, { at: now, name: '' })
      return undefined
    }
  }
  async resolveBotName(room: string, senderId: string): Promise<string | undefined> {
    if (!senderId) return undefined
    if (this.selfName && (senderId === this.self || senderId === this.app)) {
      return this.selfName
    }
    const now = Date.now()
    const ttl = 10 * 60 * 1000
    const failTtl = 2 * 60 * 1000
    const findInBots = (bots: readonly Named[]): string | undefined => {
      const hit = bots.find(
        (b) =>
          (b.id === senderId || b.openId === senderId || b.appId === senderId) &&
          !isGenericBotName(b.name)
      )
      return hit?.name.trim() || undefined
    }
    if (room) {
      const cached = this.appMemberCache.get(room)
      const validTtl = cached?.failed ? failTtl : ttl
      if (cached && now - cached.at < validTtl) {
        const hit = findInBots(cached.bots)
        if (hit) return hit
      } else {
        try {
          const v2 = await this.listRoomMembersV2(room)
          if (v2) {
            this.appMemberCache.set(room, { at: now, bots: v2.bots })
            if (v2.users.length) this.cacheMembers(room, v2.users)
            const hit = findInBots(v2.bots)
            if (hit) return hit
          } else {
            this.appMemberCache.set(room, { at: now, bots: [], failed: true })
          }
        } catch {
          this.appMemberCache.set(room, { at: now, bots: [], failed: true })
        }
      }
    }
    for (const entry of this.appMemberCache.values()) {
      const hit = findInBots(entry.bots)
      if (hit) return hit
    }
    const mentioned = this.mentionNameCache.get(senderId)
    if (mentioned && !isGenericBotName(mentioned.name)) return mentioned.name
    return undefined
  }
  async senderName(m: Incoming): Promise<string | undefined> {
    return this.resolveName(m.room, m.dm, m.actor)
  }
  async roomName(room: string): Promise<string | undefined> {
    if (!room) return undefined
    const now = Date.now()
    const ttl = 10 * 60 * 1000
    const cached = this.groupCache.get(room)
    if (cached && now - cached.at < ttl) return cached.name || undefined
    try {
      const res = await this.request('im/v1/chats/' + enc(room))
      const name = String(res?.data?.name || '').trim()
      if (name && name !== '未命名') {
        this.groupCache.set(room, { at: now, name })
        return name
      }
    } catch {}
    if (now - this.groupListAt >= ttl) {
      this.groupListAt = now
      try {
        const rows = await this.list()
        this.cacheGroups(rows)
        const hit = this.groupCache.get(room)
        if (hit?.name) return hit.name
      } catch {}
    }
    this.groupCache.set(room, { at: now, name: '' })
    return undefined
  }
  private inScope(raw: any, m: Incoming) {
    return (
      (!raw.app_id || raw.app_id === this.app) &&
      (!raw.sender?.tenant_key || raw.sender.tenant_key === m.tenant) &&
      (!raw.mentions?.length ||
        raw.mentions.some((x: any) => this.self && (x.id?.open_id || x.id) === this.self))
    )
  }
  private auth?: { key: string; until: number }
  private pending?: Promise<string>
  constructor(
    readonly app: string,
    private secret: string,
    private fetcher = fetch,
    private sharedCardCache?: SharedCardTextCache
  ) {}
  private async json(path: string, method = 'GET', data?: any, key?: string) {
    // A rate-limited tenant only backs off its own client. The outbox
    // owns retries, so this layer never repeats a non-idempotent request.
    if (this.cooldown > Date.now()) throw Error('rate limited')
    const res = await this.fetcher(api + path, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(key ? { Authorization: 'Bearer ' + key } : {})
      },
      body: data ? JSON.stringify(data) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(12000)
    })
    if (res.status === 429) {
      this.cooldown =
        Date.now() + Math.min(60, Math.max(1, Number(res.headers.get('retry-after')) || 2)) * 1000
      throw Error('rate limited')
    }
    const b: any = await res.json()
    if (!res.ok || b.code !== 0)
      throw new FeishuApiError(Number(b.code ?? res.status), String(b.msg || ''))
    return b
  }
  private async token() {
    if (this.auth && this.auth.until > Date.now()) return this.auth.key
    if (!this.pending)
      this.pending = this.json('auth/v3/tenant_access_token/internal', 'POST', {
        app_id: this.app,
        app_secret: this.secret
      })
        .then((b) => {
          requireThat(b.tenant_access_token, '账号验证失败')
          this.auth = { key: b.tenant_access_token, until: Date.now() + (b.expire - 120) * 1000 }
          return this.auth.key
        })
        .finally(() => {
          this.pending = undefined
        })
    return this.pending
  }
  protected async request(path: string, method?: string, data?: any) {
    return this.json(path, method, data, await this.token())
  }
  async identify() {
    const { bot } = await this.request('bot/v3/info')
    requireThat(
      bot?.open_id && bot?.app_name && (!bot.app_id || bot.app_id === this.app),
      '请先启用应用机器人'
    )
    const [tenant, avatar] = await Promise.all([
      this.request('tenant/v2/tenant/query')
        .then((b) => b.data?.tenant?.tenant_key || '')
        .catch(() => ''),
      fetchAvatar(bot.avatar_url, this.fetcher)
    ])
    return {
      self: bot.open_id,
      name: bot.app_name,
      tenant,
      app: this.app,
      ...(avatar ? { avatar } : {})
    }
  }
  async grants(): Promise<string[] | null> {
    try {
      const b = await this.request('application/v6/scopes')
      if (!Array.isArray(b.data?.scopes)) return null
      return b.data.scopes
        .filter((x: any) => x.grant_status === 1 && x.scope_type !== 'user')
        .map((x: any) => x.scope_name)
    } catch {
      return null
    }
  }
  private async listRoomMembersV2(room: string): Promise<{ users: Named[]; bots: Named[] } | null> {
    const path = 'im/v1/chats/' + enc(room) + '/members/list?member_id_type=open_id'
    const users: Named[] = []
    const bots: Named[] = []
    let page = ''
    let firstPage = true
    do {
      const { data } = await this.request(path + '&page_size=100' + page)
      if (firstPage && (!data || (!Array.isArray(data.users) && !Array.isArray(data.bots)))) {
        return null
      }
      firstPage = false
      for (const x of data?.users || []) {
        const id = typeof (x?.member_id || x?.open_id) === 'string' ? String(x.member_id || x.open_id).trim() : ''
        if (!id) continue
        const cleanName = typeof x?.name === 'string' ? x.name.trim() : ''
        users.push({ id, name: cleanName || '未命名' })
      }
      for (const x of data?.bots || []) {
        const openId = firstNonEmpty(x?.member_id, x?.open_id, x?.open_bot_id)
        const appId = typeof x?.app_id === 'string' ? x.app_id.trim() : ''
        const id = openId || appId
        if (!id) continue
        const cleanName = typeof x?.name === 'string' ? x.name.trim() : ''
        bots.push({
          id,
          name: cleanName || '外部机器人',
          kind: 'bot',
          ...(openId ? { openId } : {}),
          ...(appId ? { appId } : {})
        })
      }
      page =
        data?.has_more && data?.page_token
          ? '&page_token=' + encodeURIComponent(data.page_token)
          : ''
    } while (page && users.length < 2000)
    return { users, bots }
  }
  async list(room?: string): Promise<Named[]> {
    if (room) {
      try {
        const v2 = await this.listRoomMembersV2(room)
        if (v2) {
          this.appMemberCache.set(room, { at: Date.now(), bots: v2.bots })
          return v2.users
        }
      } catch {
        // Smoothly degrade to legacy /im/v1/chats/{chat_id}/members when /members/list is unsupported or fails.
      }
    }
    const path = room
      ? 'im/v1/chats/' + enc(room) + '/members?member_id_type=open_id'
      : 'im/v1/chats?user_id_type=open_id'
    const rows: Named[] = []
    const appBots: Named[] = []
    let page = ''
    do {
      const { data } = await this.request(path + '&page_size=100' + page)
      for (const x of data?.items || []) {
        const rawId = room ? x.member_id || x.open_id : x.chat_id
        const id = typeof rawId === 'string' ? rawId.trim() : ''
        if (!id) continue
        const cleanName = typeof x.name === 'string' ? x.name.trim() : ''
        if (room && x.member_id_type === 'app') {
          const openId =
            firstNonEmpty(x.open_id, x.open_bot_id) || (id.startsWith('ou_') ? id : undefined)
          const appId =
            typeof x.app_id === 'string' && x.app_id.trim()
              ? x.app_id.trim()
              : id.startsWith('cli_')
                ? id
                : undefined
          appBots.push({
            id,
            name: cleanName || '外部机器人',
            kind: 'bot',
            ...(openId ? { openId } : {}),
            ...(appId ? { appId } : {})
          })
        } else {
          rows.push({ id, name: cleanName || '未命名' })
        }
      }
      page =
        data?.has_more && data?.page_token
          ? '&page_token=' + encodeURIComponent(data.page_token)
          : ''
    } while (page && rows.length < 2000)
    if (!room) {
      this.groupListAt = Date.now()
      this.cacheGroups(rows)
    } else {
      this.appMemberCache.set(room, { at: Date.now(), bots: appBots })
    }
    return rows
  }
  async listRoomBots(
    room: string,
    managedIds: ReadonlySet<string> = new Set()
  ): Promise<{ bots: Named[]; warning?: string }> {
    const isManagedId = (id?: string) =>
      Boolean(id && (id === this.self || id === this.app || managedIds.has(id)))
    const fallbackName = (id: string) =>
      '外部机器人 · ' + (id.length > 6 ? id.slice(-6) : id)
    const bots: Named[] = []
    const aliasIndex = new Map<string, Named>()
    const registerAliases = (entry: Named) => {
      if (entry.id) aliasIndex.set(entry.id, entry)
      if (entry.openId) aliasIndex.set(entry.openId, entry)
      if (entry.appId) aliasIndex.set(entry.appId, entry)
    }
    const addBot = (candidate: { id?: string; openId?: string; appId?: string; name?: string }) => {
      const rawId = (candidate.id || '').trim()
      const cleanOpenId =
        (candidate.openId || '').trim() || (rawId.startsWith('ou_') ? rawId : '')
      const cleanAppId =
        (candidate.appId || '').trim() || (rawId.startsWith('cli_') ? rawId : '')
      const cleanId = cleanOpenId || rawId || cleanAppId
      if (!cleanId) return
      // Exclude any Feishu Hub managed bot by checking open_id, app_id, and primary id.
      if (isManagedId(cleanId) || isManagedId(cleanOpenId) || isManagedId(cleanAppId)) return
      const cleanName = (candidate.name || '').trim()
      const hasRealName = Boolean(cleanName && cleanName !== '未命名' && cleanName !== '外部机器人')
      const existing =
        (cleanOpenId ? aliasIndex.get(cleanOpenId) : undefined) ||
        (cleanAppId ? aliasIndex.get(cleanAppId) : undefined) ||
        aliasIndex.get(cleanId)
      if (existing) {
        if (cleanOpenId && !existing.openId) existing.openId = cleanOpenId
        if (cleanAppId && !existing.appId) existing.appId = cleanAppId
        if (
          hasRealName &&
          (existing.name === '外部机器人' ||
            existing.name === '未命名' ||
            existing.name.startsWith('外部机器人 · '))
        ) {
          existing.name = cleanName
        }
        registerAliases(existing)
        return
      }
      const entry: Named = {
        id: cleanId,
        name: hasRealName ? cleanName : fallbackName(cleanId),
        kind: 'bot',
        ...(cleanOpenId ? { openId: cleanOpenId } : {}),
        ...(cleanAppId ? { appId: cleanAppId } : {})
      }
      bots.push(entry)
      registerAliases(entry)
    }
    if (!this.appMemberCache.has(room)) {
      try {
        const v2 = await this.listRoomMembersV2(room)
        if (v2) this.appMemberCache.set(room, { at: Date.now(), bots: v2.bots })
      } catch {}
    }
    const cachedApps = this.appMemberCache.get(room)
    if (cachedApps) {
      for (const b of cachedApps.bots) {
        addBot({ id: b.id, openId: b.openId, appId: b.appId, name: b.name })
      }
    }
    let warning: string | undefined
    try {
      const q = new URLSearchParams({
        container_id_type: 'chat',
        container_id: room,
        sort_type: 'ByCreateTimeDesc',
        page_size: '50'
      })
      for (let p = 0; p < 2; p++) {
        const { data } = await this.request('im/v1/messages?' + q)
        for (const x of data?.items || []) {
          const sender = x?.sender
          const senderType =
            typeof sender?.sender_type === 'string' ? sender.sender_type.trim().toLowerCase() : ''
          if (!senderType || senderType === 'user') continue
          const rawId = typeof sender?.id === 'string' ? sender.id.trim() : ''
          const openId =
            firstNonEmpty(
              sender?.open_id,
              sender?.open_bot_id,
              (sender?.id_type === 'open_id' || sender?.id_type === 'open_bot_id') && rawId
                ? rawId
                : ''
            ) || undefined
          const appId =
            typeof sender?.app_id === 'string' && sender.app_id.trim()
              ? sender.app_id.trim()
              : sender?.id_type === 'app_id' && rawId
                ? rawId
                : undefined
          const id = openId || rawId || appId || ''
          if (!id) continue
          const senderName = typeof sender?.name === 'string' ? sender.name.trim() : ''
          addBot({ id, openId, appId, name: senderName })
        }
        if (!data?.has_more || !data?.page_token) break
        q.set('page_token', data.page_token)
      }
    } catch {
      warning =
        '暂未能扫描群内近期消息中的自定义机器人（如需补全自定义 Webhook 机器人，请授予「读取群聊历史与群消息」权限）'
    }
    return { bots, ...(warning ? { warning } : {}) }
  }
  async pollRoomBotMessages(
    room: string,
    startTimeSec: number,
    opts?: PollBotMessagesOptions
  ): Promise<Incoming[]> {
    const q = new URLSearchParams({
      container_id_type: 'chat',
      container_id: room,
      start_time: String(Math.max(0, Math.floor(startTimeSec))),
      sort_type: 'ByCreateTimeDesc',
      page_size: String(opts?.pageSize ?? 20)
    })
    const { data } = await this.request('im/v1/messages?' + q)
    const knownBots: Named[] = [
      ...(this.appMemberCache.get(room)?.bots || []),
      ...(opts?.knownIdentities || [])
    ]
    const managed = opts?.managedIds
    const isManagedId = (id?: string) =>
      Boolean(id && (id === this.self || id === this.app || managed?.has(id)))
    const rows: Incoming[] = []
    for (const x of data?.items || []) {
      if (!x?.message_id || x.deleted) continue
      if (x.chat_id && x.chat_id !== room) continue
      if (opts?.tenant && x.sender?.tenant_key && x.sender.tenant_key !== opts.tenant) continue
      const sender = x.sender || {}
      const senderType =
        typeof sender.sender_type === 'string' ? sender.sender_type.trim().toLowerCase() : ''
      if (senderType !== 'app' && senderType !== 'bot') continue

      const rawId = typeof sender.id === 'string' ? sender.id.trim() : ''
      const idType = typeof sender.id_type === 'string' ? sender.id_type.trim().toLowerCase() : ''
      const rawOpenBotId = firstNonEmpty(
        sender.open_id,
        sender.open_bot_id,
        (idType === 'open_id' || idType === 'open_bot_id') ? rawId : '',
        rawId.startsWith('ou_') ? rawId : ''
      )
      const rawAppId = firstNonEmpty(
        sender.app_id,
        idType === 'app_id' ? rawId : '',
        rawId.startsWith('cli_') ? rawId : ''
      )
      const probeIds = new Set([rawAppId, rawOpenBotId, rawId].filter(Boolean))
      let matchedBot: Named | undefined
      for (const entry of knownBots) {
        const entryIds = [entry.id, entry.openId, entry.appId]
          .map((v) => (typeof v === 'string' ? v.trim() : ''))
          .filter(Boolean)
        if (entryIds.some((id) => probeIds.has(id))) {
          matchedBot = entry
          if (!isGenericBotName(entry.name)) break
        }
      }
      const resolvedOpenBotId = firstNonEmpty(
        rawOpenBotId,
        matchedBot?.openId,
        matchedBot?.id?.startsWith('ou_') ? matchedBot.id : ''
      )
      const resolvedAppId = firstNonEmpty(
        rawAppId,
        matchedBot?.appId,
        matchedBot?.id?.startsWith('cli_') ? matchedBot.id : ''
      )
      const senderIds = [...new Set([resolvedAppId, resolvedOpenBotId, rawId].filter(Boolean))]
      if (senderIds.some((id) => isManagedId(id))) continue

      this.collectMentionNames(x)
      const parsed = parseMessage(x, this.self, this.app)
      if (parsed.removed || parsed.own) continue
      const resolvedName = !isGenericBotName(parsed.senderName)
        ? parsed.senderName!.trim()
        : matchedBot && !isGenericBotName(matchedBot.name)
          ? matchedBot.name.trim()
          : undefined
      const actor = resolvedOpenBotId || resolvedAppId || rawId || 'external_bot'
      rows.push({
        ...parsed,
        own: false,
        senderType,
        ...(resolvedName ? { senderName: resolvedName } : {}),
        ...(resolvedAppId ? { senderAppId: resolvedAppId } : {}),
        ...(senderIds.length ? { senderIds } : {}),
        isBotSender: true,
        source: 'poll',
        room,
        actor,
        app: this.app,
        tenant: opts?.tenant || x.sender?.tenant_key || '',
        event: 'poll:' + x.message_id,
        dm: false,
        at: false
      })
    }
    rows.sort((a, b) => a.time - b.time || a.id.localeCompare(b.id))
    return rows
  }
  async react(m: Incoming, emoji: string) {
    await this.request('im/v1/messages/' + enc(m.id) + '/reactions', 'POST', {
      reaction_type: { emoji_type: emoji }
    })
  }
  async upload(b: Buffer, ext: string, image: boolean, fileName?: string): Promise<Attachment> {
    const form = new FormData()
    const file = new Blob([new Uint8Array(b)])
    if (image) {
      form.append('image_type', 'message')
      form.append('image', file, 'image' + ext)
    } else {
      const safeName =
        fileName && fileName.length <= 180 && !/[\/\\:\x00-\x1F]|\.\./.test(fileName)
          ? fileName
          : 'attachment' + ext
      form.append('file_type', 'stream')
      form.append('file_name', safeName)
      form.append('file', file, safeName)
    }
    const res = await this.fetcher(api + 'im/v1/' + (image ? 'images' : 'files'), {
      method: 'POST',
      body: form,
      headers: { Authorization: 'Bearer ' + (await this.token()) },
      redirect: 'error',
      signal: AbortSignal.timeout(20000)
    })
    const r: any = await res.json()
    requireThat(
      res.ok && r.code === 0 && (image ? r.data?.image_key : r.data?.file_key),
      '附件上传未获确认'
    )
    return image
      ? { type: 'image', content: { image_key: r.data.image_key } }
      : { type: 'file', content: { file_key: r.data.file_key } }
  }
  cardkit: CardKit = {
    create: async (title, status) => {
      const spec = {
        schema: '2.0',
        config: {
          update_multi: true,
          streaming_mode: true,
          enable_forward: false,
          width_mode: 'fill',
          summary: { content: '处理中…' }
        },
        header: { title: { tag: 'plain_text', content: title }, template: 'blue' },
        body: { elements: [{ tag: 'markdown', element_id: 'body', content: status }] }
      }
      const { data } = await this.request('cardkit/v1/cards', 'POST', {
        type: 'card_json',
        data: JSON.stringify(spec)
      })
      requireThat(data?.card_id, 'CardKit 未返回卡片标识')
      return enc(data.card_id)
    },
    attach: async (m, id, key, opts) => {
      const cardId = enc(id)
      const payload = {
        type: 'interactive' as const,
        content: { type: 'card' as const, data: { card_id: cardId } }
      }
      const delivery = opts?.direct
        ? await this.sendMessage(m.room, payload, key)
        : await this.reply(m, payload, key, { replyInThread: opts?.replyInThread })
      this.cardMsgMap.set(cardId, delivery.id)
      if (this.cardMsgMap.size > 100) {
        const oldest = this.cardMsgMap.keys().next().value
        if (oldest) this.cardMsgMap.delete(oldest)
      }
      return delivery
    },
    update: async (id, seq, text) => {
      const cardId = enc(id)
      await this.request('cardkit/v1/cards/' + cardId + '/elements/body/content', 'PUT', {
        content: text,
        sequence: seq,
        uuid: 'c_' + id + '_' + seq
      })
      const msgId = this.cardMsgMap.get(cardId)
      if (msgId) this.rememberSent(msgId, text)
    },
    close: async (id, seq, summary) => {
      const cardId = enc(id)
      const summaryText = summary ? summaryFromMarkdown(summary, 72) : '查看回复'
      await this.request('cardkit/v1/cards/' + cardId + '/settings', 'PATCH', {
        settings: JSON.stringify({
          config: { streaming_mode: false, summary: { content: summaryText || '查看回复' } }
        }),
        sequence: seq,
        uuid: 's_' + id + '_' + seq
      })
      const msgId = this.cardMsgMap.get(cardId)
      if (msgId && summary && !this.lookupSent(msgId)) {
        this.rememberSent(msgId, summary)
      }
    }
  }
  async reply(m: Incoming, body: OutboundBody, key: string, opts?: ReplyOptions) {
    requireThat(m.app === this.app, '消息不属于此应用')
    const attached = typeof body === 'object' && 'type' in body ? body : null
    const wantThread = opts?.replyInThread !== false
    const sendOnce = async (msgType: string, contentObj: unknown, inThread: boolean, reqKey: string) =>
      this.request('im/v1/messages/' + enc(m.id) + '/reply', 'POST', {
        msg_type: msgType,
        content: JSON.stringify(contentObj),
        reply_in_thread: inThread,
        uuid: reqKey
      })
    const sendWithThread = async (msgType: string, contentObj: unknown, reqKey: string) => {
      if (!wantThread) {
        return await sendOnce(msgType, contentObj, false, reqKey)
      }
      try {
        return await sendOnce(msgType, contentObj, true, reqKey)
      } catch (error) {
        if (isThreadUnsupportedError(error)) {
          this.logger?.('当前会话不支持话题回复，已自动改用直接引用回复')
          return await sendOnce(msgType, contentObj, false, reqKey.slice(0, 44) + '_nt')
        }
        throw error
      }
    }
    let res: any
    if (typeof body === 'string') {
      const postBody = { zh_cn: { title: '', content: [[{ tag: 'md', text: body }]] } }
      try {
        res = await sendWithThread('post', postBody, key)
      } catch (error) {
        if (error instanceof FeishuApiError) {
          this.logger?.('飞书富文本消息未通过，已改用纯文本回复')
          res = await sendWithThread('text', { text: body }, key.slice(0, 44) + '_tx')
        } else {
          throw error
        }
      }
    } else {
      res = await sendWithThread(attached?.type || 'interactive', attached?.content || body, key)
    }
    const { data } = res
    requireThat(
      data?.message_id &&
        (!data.chat_id || data.chat_id === m.room) &&
        (!m.thread || !data.thread_id || m.thread === data.thread_id),
      '原话题无法核验，已停止发送'
    )
    const sentText = this.extractSentText(body)
    if (sentText) this.rememberSent(data.message_id, sentText)
    return { id: data.message_id, thread: data.thread_id || undefined }
  }
  async sendMessage(
    chatId: string,
    body: OutboundBody,
    key: string,
    opts?: SendMessageOptions
  ): Promise<Delivery> {
    requireThat(/^[\w-]+$/.test(chatId), '无效会话标识')
    const attached = typeof body === 'object' && 'type' in body ? body : null
    const sendOnce = (msgType: string, contentObj: unknown, reqKey: string) =>
      this.request('im/v1/messages?receive_id_type=chat_id', 'POST', {
        receive_id: chatId,
        msg_type: msgType,
        content: JSON.stringify(contentObj),
        uuid: reqKey
      })
    const cleanMentions = (opts?.mentions || [])
      .filter(
        (x): x is OutboundMention =>
          !!x && typeof x.openId === 'string' && /^(?:all|[\w-]+)$/.test(x.openId.trim())
      )
      .slice(0, 20)
      .map((x) => ({
        openId: x.openId.trim(),
        name: String(x.name || '')
          .replace(/[<>\r\n\t]/g, ' ')
          .trim()
          .slice(0, 32)
      }))
    let res: any
    if (typeof body === 'string') {
      const mentionTags = cleanMentions
        .map((m) => `<at user_id="${m.openId}">${m.name}</at>`)
        .join(' ')
      const textBody = mentionTags ? `${mentionTags} ${body}` : body
      if (/<at\s+user_id=/i.test(body)) {
        res = await sendOnce('text', { text: textBody }, key)
      } else if (cleanMentions.length > 0) {
        const atRow = cleanMentions.flatMap((m) => [
          { tag: 'at', user_id: m.openId, ...(m.name ? { user_name: m.name } : {}) },
          { tag: 'text', text: ' ' }
        ])
        const postBody = { zh_cn: { title: '', content: [atRow, [{ tag: 'md', text: body }]] } }
        try {
          res = await sendOnce('post', postBody, key)
        } catch (error) {
          if (error instanceof FeishuApiError) {
            this.logger?.('飞书富文本消息未通过，已改用纯文本发送')
            res = await sendOnce('text', { text: textBody }, key.slice(0, 44) + '_tx')
          } else {
            throw error
          }
        }
      } else {
        const postBody = { zh_cn: { title: '', content: [[{ tag: 'md', text: body }]] } }
        try {
          res = await sendOnce('post', postBody, key)
        } catch (error) {
          if (error instanceof FeishuApiError) {
            this.logger?.('飞书富文本消息未通过，已改用纯文本发送')
            res = await sendOnce('text', { text: body }, key.slice(0, 44) + '_tx')
          } else {
            throw error
          }
        }
      }
    } else {
      res = await sendOnce(attached?.type || 'interactive', attached?.content || body, key)
    }
    const { data } = res
    requireThat(
      data?.message_id && (!data.chat_id || data.chat_id === chatId),
      '会话消息未获确认'
    )
    const sentText =
      typeof body === 'string' && cleanMentions.length > 0
        ? cleanMentions.map((m) => (m.name ? '@' + m.name : '')).filter(Boolean).join(' ') +
          (cleanMentions.some((m) => m.name) ? ' ' : '') +
          body
        : this.extractSentText(body)
    if (sentText) this.rememberSent(data.message_id, sentText)
    return {
      id: data.message_id,
      room: data.chat_id || chatId,
      thread: data.thread_id || undefined
    }
  }
  async sendDirect(openId: string, body: OutboundBody, key: string): Promise<Delivery> {
    requireThat(/^[\w-]+$/.test(openId), '无效收件人标识')
    const attached = typeof body === 'object' && 'type' in body ? body : null
    let res: any
    if (typeof body === 'string') {
      const postBody = { zh_cn: { title: '', content: [[{ tag: 'md', text: body }]] } }
      try {
        res = await this.request('im/v1/messages?receive_id_type=open_id', 'POST', {
          receive_id: openId,
          msg_type: 'post',
          content: JSON.stringify(postBody),
          uuid: key
        })
      } catch (error) {
        if (error instanceof FeishuApiError) {
          this.logger?.('私聊富文本消息未通过，已改用纯文本发送')
          res = await this.request('im/v1/messages?receive_id_type=open_id', 'POST', {
            receive_id: openId,
            msg_type: 'text',
            content: JSON.stringify({ text: body }),
            uuid: key.slice(0, 44) + '_tx'
          })
        } else {
          throw error
        }
      }
    } else {
      res = await this.request('im/v1/messages?receive_id_type=open_id', 'POST', {
        receive_id: openId,
        msg_type: attached?.type || 'interactive',
        content: JSON.stringify(attached?.content || body),
        uuid: key
      })
    }
    const { data } = res
    requireThat(data?.message_id, '私聊消息未获确认')
    const sentText = this.extractSentText(body)
    if (sentText) this.rememberSent(data.message_id, sentText)
    return {
      id: data.message_id,
      room: data.chat_id || undefined,
      thread: data.thread_id || undefined
    }
  }
  async patch(id: string, body: Card) {
    await this.request('im/v1/messages/' + enc(id), 'PATCH', { content: JSON.stringify(body) })
    const sentText = this.extractSentText(body)
    if (sentText) this.rememberSent(id, sentText)
  }
  async hydrate(m: Incoming): Promise<Incoming> {
    requireThat(m.app === this.app && !!m.actor && !!m.room, '消息不属于此应用')
    const rows = (await this.request('im/v1/messages/' + enc(m.id))).data?.items
    const raw = rows?.[0]
    requireThat(
      Array.isArray(rows) &&
        rows.length === 1 &&
        raw?.message_id === m.id &&
        raw.chat_id === m.room &&
        raw.sender?.id === m.actor &&
        (!raw.sender?.sender_type || raw.sender.sender_type === 'user') &&
        (!raw.sender?.tenant_key || raw.sender.tenant_key === m.tenant) &&
        (!m.thread || raw.thread_id === m.thread) &&
        (!m.root || raw.root_id === m.root) &&
        (!m.parent || raw.parent_id === m.parent) &&
        !raw.deleted,
      '消息来源不一致或已撤回'
    )
    requireThat(this.inScope(raw, m), '消息所属机器人不一致')
    this.collectMentionNames(raw)
    const full = parseMessage(raw, this.self, this.app)
    return {
      ...m,
      text: full.text,
      files: full.files,
      mediaWarning: full.mediaWarning,
      forward: full.forward,
      hydrate: false
    }
  }
  async read(m: Incoming, id: string) {
    requireThat(m.app === this.app, '引用不属于此应用')
    const { data } = await this.request('im/v1/messages/' + enc(id))
    const raw = data.items || []
    requireThat(raw.length && raw[0].message_id === id && raw[0].chat_id === m.room, '引用不在当前会话')
    const isForwardContainer =
      raw[0].msg_type === 'merge_forward' || raw[0].message_type === 'merge_forward'
    const entries = raw
      .filter(
        (x: any, idx: number) =>
          (!x.sender?.tenant_key || x.sender.tenant_key === m.tenant) &&
          (x.chat_id === m.room || (isForwardContainer && idx > 0 && !x.chat_id)) &&
          (!Number.isFinite(Number(x.create_time)) || Number(x.create_time) <= m.time)
      )
      .slice(0, 40)
      .map((x: any, idx: number) => {
        this.collectMentionNames(x)
        const parsed = this.restoreCachedCard(x, parseMessage(x, this.self, this.app))
        const msg =
          isForwardContainer && idx > 0 && parsed.id !== id ? { ...parsed, containerId: id } : parsed
        return { raw: x, msg }
      })
    await this.backfillDegradedCards(entries, m, Date.now() + 8000)
    return entries.map((e: { raw: any; msg: Msg }) => e.msg)
  }
  async fetchMessage(id: string): Promise<{ chatId?: string; threadId?: string; msgs: Msg[] }> {
    const { data } = await this.request('im/v1/messages/' + enc(id))
    const raw = Array.isArray(data?.items) ? data.items : []
    if (!raw.length || raw[0]?.message_id !== id) {
      throw new FeishuApiError(230011, 'message not found')
    }
    if (raw[0].deleted) {
      throw new Issue('该消息已撤回或删除')
    }
    const chatId = typeof raw[0].chat_id === 'string' && raw[0].chat_id.trim() ? raw[0].chat_id.trim() : undefined
    const threadId =
      typeof raw[0].thread_id === 'string' && raw[0].thread_id.trim() ? raw[0].thread_id.trim() : undefined
    const isForwardContainer =
      raw[0].msg_type === 'merge_forward' || raw[0].message_type === 'merge_forward'
    const entries = raw.slice(0, 40).map((x: any, idx: number) => {
      this.collectMentionNames(x)
      const parsed = this.restoreCachedCard(x, parseMessage(x, this.self, this.app))
      const msg =
        isForwardContainer && idx > 0 && parsed.id !== id ? { ...parsed, containerId: id } : parsed
      return { raw: x, msg }
    })
    const synthetic: Incoming = {
      app: this.app,
      tenant: raw[0].sender?.tenant_key || '',
      event: 'fetch:' + id,
      room: chatId || '',
      dm: false,
      actor: '',
      id,
      text: '',
      time: Number(raw[0].create_time) || Date.now(),
      files: [],
      at: false
    }
    await this.backfillDegradedCards(entries, synthetic, Date.now() + 8000)
    return {
      ...(chatId ? { chatId } : {}),
      ...(threadId ? { threadId } : {}),
      msgs: entries.map((e: { raw: any; msg: Msg }) => e.msg)
    }
  }
  async history(
    m: Incoming,
    thread: boolean,
    after: number,
    limit: number,
    guard = () => {},
    opts?: { includeRootAnchor?: boolean }
  ): Promise<HistoryResult> {
    requireThat(m.app === this.app, '历史不属于此应用')
    requireThat(!thread || m.thread, '缺少话题标识')
    const effLimit = Math.min(Math.max(1, limit), 50)
    const includeRootAnchor = opts?.includeRootAnchor !== false
    const deadline = Date.now() + 15000
    const acceptRow = (x: any, minTimeExclusive: number): Msg | undefined => {
      if (
        (x.sender?.tenant_key && m.tenant && x.sender.tenant_key !== m.tenant) ||
        x.chat_id !== m.room ||
        (thread && x.thread_id !== m.thread) ||
        (!thread && x.thread_id && x.root_id)
      )
        return undefined
      this.collectMentionNames(x)
      const msg = this.restoreCachedCard(x, parseMessage(x, this.self, this.app))
      const skipOwn = thread && after > 0
      if (
        (skipOwn && msg.own) ||
        msg.removed ||
        msg.id === m.id ||
        msg.time >= m.time ||
        isTransientProgressMessage(msg)
      )
        return undefined
      if (minTimeExclusive > 0 ? msg.time <= minTimeExclusive : msg.time < 0) return undefined
      return msg
    }

    // First-entry / rebuilt thread fetch (no watermark): fetch latest desc page and, if older messages exist,
    // lock the thread root via an ascending top-2 fetch so long threads return [root] + [omitted] + [latest 19].
    if (!after && thread && includeRootAnchor) {
      guard()
      const descQ = new URLSearchParams({
        container_id_type: 'thread',
        container_id: m.thread!,
        sort_type: 'ByCreateTimeDesc',
        page_size: String(Math.max(20, effLimit)),
        end_time: String(Math.floor(m.time / 1000) + 1)
      })
      const { data } = await this.request('im/v1/messages?' + descQ)
      const valid: { raw: any; msg: Msg }[] = []
      const seenIds = new Set<string>()
      for (const x of data?.items || []) {
        const msg = acceptRow(x, 0)
        if (msg && !seenIds.has(msg.id)) {
          seenIds.add(msg.id)
          valid.push({ raw: x, msg })
        }
      }
      const recentCap = Math.max(1, effLimit - 1)
      if (data?.has_more) {
        const recent = valid.slice(0, recentCap)
        const recentIds = new Set(recent.map((x) => x.msg.id))
        let rootEntry: { raw: any; msg: Msg } | undefined
        if (Date.now() < deadline) {
          guard()
          try {
            const ascQ = new URLSearchParams({
              container_id_type: 'thread',
              container_id: m.thread!,
              sort_type: 'ByCreateTimeAsc',
              page_size: '2',
              end_time: String(Math.floor(m.time / 1000) + 1)
            })
            const ascRes = await this.request('im/v1/messages?' + ascQ)
            const ascValid: { raw: any; msg: Msg }[] = []
            for (const x of ascRes?.data?.items || []) {
              const msg = acceptRow(x, 0)
              if (msg) ascValid.push({ raw: x, msg })
            }
            rootEntry =
              (m.root ? ascValid.find((x) => x.msg.id === m.root) : undefined) || ascValid[0]
          } catch {
            // Gracefully keep recent page even if root anchor lookup fails.
          }
        }
        const chosen =
          rootEntry && !recentIds.has(rootEntry.msg.id) ? [...recent, rootEntry] : recent
        await this.backfillDegradedCards(chosen, m, deadline, guard)
        return Object.assign(
          chosen.map((e) => e.msg),
          {
            hasMoreOmitted: true,
            ...(rootEntry ? { rootId: rootEntry.msg.id } : {})
          }
        )
      }
      if (valid.length > effLimit) {
        const recent = valid.slice(0, recentCap)
        const recentIds = new Set(recent.map((x) => x.msg.id))
        const rootEntry =
          (m.root ? valid.find((x) => x.msg.id === m.root) : undefined) || valid[valid.length - 1]
        if (rootEntry && !recentIds.has(rootEntry.msg.id)) {
          const chosen = [...recent, rootEntry]
          await this.backfillDegradedCards(chosen, m, deadline, guard)
          return Object.assign(
            chosen.map((e) => e.msg),
            {
              hasMoreOmitted: true,
              rootId: rootEntry.msg.id
            }
          )
        }
        const chosen = valid.slice(0, effLimit)
        await this.backfillDegradedCards(chosen, m, deadline, guard)
        return chosen.map((e) => e.msg)
      }
      const chosen = valid.slice(0, effLimit)
      await this.backfillDegradedCards(chosen, m, deadline, guard)
      return chosen.map((e) => e.msg)
    }

    const q = new URLSearchParams({
      container_id_type: thread ? 'thread' : 'chat',
      container_id: thread ? m.thread! : m.room,
      sort_type: 'ByCreateTimeDesc',
      page_size: '50',
      end_time: String(Math.floor(m.time / 1000) + 1)
    })
    if (after) q.set('start_time', String(Math.floor(after / 1000)))
    const rows: { raw: any; msg: Msg }[] = []
    let morePages = false
    for (let p = 0; p < 10; p++) {
      guard()
      if (Date.now() > deadline) break
      const { data } = await this.request('im/v1/messages?' + q)
      for (const x of data?.items || []) {
        const msg = acceptRow(x, after)
        if (msg) rows.push({ raw: x, msg })
      }
      morePages = Boolean(data?.has_more && data?.page_token)
      if (rows.length >= effLimit || !morePages) break
      q.set('page_token', data.page_token)
    }
    const hasMoreOmitted = rows.length > effLimit || morePages
    const chosen = rows.slice(0, effLimit)
    await this.backfillDegradedCards(chosen, m, deadline, guard)

    // Lightly enrich recent main-room messages that have a thread_id with up to 4 latest sub-replies.
    if (!thread && chosen.length > 0 && Date.now() < deadline - 2000) {
      const threaded = chosen
        .filter((e) => Boolean(e.msg.thread) && !e.msg.replies?.length)
        .sort((a, b) => b.msg.time - a.msg.time)
        .slice(0, 3)
      for (const entry of threaded) {
        if (Date.now() >= deadline - 1500) break
        guard()
        try {
          const subQ = new URLSearchParams({
            container_id_type: 'thread',
            container_id: entry.msg.thread!,
            sort_type: 'ByCreateTimeDesc',
            page_size: '6',
            end_time: String(Math.floor(m.time / 1000) + 1)
          })
          const subRes = await this.request('im/v1/messages?' + subQ)
          const subEntries: { raw: any; msg: Msg }[] = []
          for (const sx of subRes?.data?.items || []) {
            if (
              !sx?.message_id ||
              sx.deleted ||
              sx.message_id === entry.msg.id ||
              sx.message_id === m.id ||
              sx.chat_id !== m.room ||
              (sx.sender?.tenant_key && sx.sender.tenant_key !== m.tenant)
            )
              continue
            this.collectMentionNames(sx)
            const sm = this.restoreCachedCard(sx, parseMessage(sx, this.self, this.app))
            if (sm.removed || sm.time >= m.time || isTransientProgressMessage(sm)) continue
            subEntries.push({ raw: sx, msg: sm })
          }
          if (subEntries.length) {
            const topSubs = subEntries.slice(0, 4)
            await this.backfillDegradedCards(topSubs, m, deadline, guard)
            entry.msg.replies = topSubs.map((e) => e.msg).sort((a, b) => a.time - b.time)
          }
        } catch {}
      }
    }

    const result: HistoryResult = chosen.map((e) => e.msg)
    if (hasMoreOmitted) result.hasMoreOmitted = true
    return result
  }
  private async downloadResource(
    msgId: string,
    r: Resource
  ): Promise<
    | { ok: true; data: Buffer }
    | { ok: false; retryable: boolean; reasonCode: ResourceErrorCode; message: string }
  > {
    let res: Response
    try {
      res = await this.fetcher(
        api + 'im/v1/messages/' + enc(msgId) + '/resources/' + enc(r.key) + '?type=' + r.kind,
        {
          headers: { Authorization: 'Bearer ' + (await this.token()) },
          redirect: 'error',
          signal: AbortSignal.timeout(20000)
        }
      )
    } catch (err) {
      if (err instanceof Issue) throw err
      return {
        ok: false,
        retryable: false,
        reasonCode: 'network',
        message: '下载超时或网络异常'
      }
    }
    if (!res.ok) {
      let code: number | undefined
      try {
        const text = await res.text()
        const parsed = JSON.parse(text)
        if (typeof parsed?.code === 'number') code = parsed.code
      } catch {}
      if (res.status === 403 || code === 99991672 || code === 99991668 || code === 99991663) {
        return {
          ok: false,
          retryable: false,
          reasonCode: 'no_permission',
          message: '缺少附件读取权限 im:resource'
        }
      }
      const retryable = res.status === 400 || res.status === 404 || code === 234003
      return {
        ok: false,
        retryable,
        reasonCode: 'unavailable',
        message: retryable ? '资源不可用或已失效' : '飞书附件接口拒绝访问'
      }
    }
    if (!res.body) {
      return { ok: false, retryable: false, reasonCode: 'unavailable', message: '资源不可用或已失效' }
    }
    if (Number(res.headers.get('content-length') || 0) > maxBytes) {
      return { ok: false, retryable: false, reasonCode: 'too_large', message: '超过 12 MB 大小上限' }
    }
    const reader = res.body.getReader(),
      parts: Buffer[] = []
    let size = 0
    try {
      while (true) {
        const chunk = await reader.read()
        if (chunk.done) break
        size += chunk.value.length
        if (size > maxBytes) {
          return {
            ok: false,
            retryable: false,
            reasonCode: 'too_large',
            message: '超过 12 MB 大小上限'
          }
        }
        parts.push(Buffer.from(chunk.value))
      }
    } finally {
      await reader.cancel().catch(() => {})
    }
    const buf = Buffer.concat(parts)
    const ct = (res.headers.get('content-type') || '').toLowerCase()
    if ((ct.includes('application/json') || r.kind === 'image') && buf.length < 4096) {
      try {
        const parsed = JSON.parse(buf.toString('utf8'))
        if (parsed && parsed.code === 234003 && typeof parsed.msg === 'string') {
          return {
            ok: false,
            retryable: true,
            reasonCode: 'unavailable',
            message: '资源不可用或已失效'
          }
        }
        if (
          parsed &&
          (parsed.code === 99991672 || parsed.code === 99991668 || parsed.code === 99991663)
        ) {
          return {
            ok: false,
            retryable: false,
            reasonCode: 'no_permission',
            message: '缺少附件读取权限 im:resource'
          }
        }
      } catch {}
    }
    return { ok: true, data: buf }
  }
  async file(id: string, r: Resource, fallbackId?: string) {
    const primary = await this.downloadResource(id, r)
    if (primary.ok) return primary.data
    if (primary.retryable && fallbackId && fallbackId !== id) {
      const secondary = await this.downloadResource(fallbackId, r)
      if (secondary.ok) return secondary.data
      throw new ResourceDownloadError(secondary.reasonCode, secondary.message)
    }
    throw new ResourceDownloadError(primary.reasonCode, primary.message)
  }
}
