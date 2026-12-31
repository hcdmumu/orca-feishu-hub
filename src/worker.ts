import type { OrcaWorkerApi } from 'orca/worker'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { isChatGoneError, NativeBots } from './orca'
import { Engine, formatAutoWatchLog } from './engine'
import { Store, Serial, credentialKey, selectionKey } from './store'
import { Accounts, emptyApp, reserved } from './accounts'
import {
  click,
  message,
  connect,
  dispatcher,
  Feishu,
  FeishuApiError,
  register,
  SharedCardTextCache,
  type OutboundMention
} from './feishu'
import {
  IpcServer,
  type IpcAppSummary,
  type IpcHandler,
  type IpcSnapshot,
  type SendAndBindRequest,
  type SendAndBindResult
} from './ipc'
import { resolveContextCommand } from './context'
import {
  ContextIpcService,
  type ContextRobotAdapter,
  type DownloadResourceRequest,
  type DownloadResourceResult,
  type ReadHistoryRequest,
  type ReadHistoryResult
} from './context-ipc'
import {
  bumpSlotGeneration,
  diagnostic,
  effectiveFeaturePolicy,
  log,
  hash,
  Issue,
  normalize,
  normalizeScopeGroups,
  ref,
  requireThat,
  reason,
  sanitizeOutbound,
  sanitizeSessionSharedSlots,
  scopeDiff,
  validate,
  uid,
  type Feature,
  type State,
  type Named,
  type Incoming,
  type Topic
} from './model'

export type Auth = { url: string; expires: number; scopeGroups: string[] }
type Platform = {
  connect: typeof connect
  register: typeof register
  create: (app: string, secret: string) => Feishu
}

const PAIR_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const PAIR_TTL_MS = 30 * 60 * 1000
const CARD_CACHE_STORAGE_KEY = 'robots.v1.cardCache'

export function resolveContextHelperPath(): string | undefined {
  const candidates = [
    './bin/feishu-hub-context.mjs',
    '../bin/feishu-hub-context.mjs',
    '../scripts/feishu-hub-context.mjs',
    '../plugin/bin/feishu-hub-context.mjs'
  ]
  for (const rel of candidates) {
    try {
      const p = fileURLToPath(new URL(rel, import.meta.url))
      if (existsSync(p)) return p
    } catch {}
  }
  return undefined
}

function namedIds(entry: Named): string[] {
  return [...new Set([entry.id, entry.openId, entry.appId].filter((v): v is string => Boolean(v && v.trim())))]
}

function isExcludedNamed(entry: Named, excluded: ReadonlySet<string>): boolean {
  return namedIds(entry).some((id) => excluded.has(id))
}

function mergeNamedPeople(
  existing: readonly Named[],
  incoming: readonly Named[],
  excluded: ReadonlySet<string>
): Named[] {
  const result: Named[] = []
  const aliasIndex = new Map<string, number>()
  const indexEntry = (idx: number, entry: Named) => {
    for (const id of namedIds(entry)) aliasIndex.set(id, idx)
  }
  const upsert = (raw: Named) => {
    if (!raw?.id || isExcludedNamed(raw, excluded)) return
    const ids = namedIds(raw)
    let hitIdx: number | undefined
    for (const id of ids) {
      const idx = aliasIndex.get(id)
      if (idx !== undefined) {
        hitIdx = idx
        break
      }
    }
    if (hitIdx === undefined) {
      const copy: Named = { ...raw }
      result.push(copy)
      indexEntry(result.length - 1, copy)
      return
    }
    const prev = result[hitIdx]
    const nextOpenId = raw.openId || prev.openId
    const nextAppId = raw.appId || prev.appId
    const nextKind = raw.kind || prev.kind
    const rawHasRealName = Boolean(
      raw.name &&
        raw.name !== '未命名' &&
        raw.name !== '外部机器人' &&
        !raw.name.startsWith('外部机器人 · ')
    )
    const prevIsFallback =
      !prev.name ||
      prev.name === '未命名' ||
      prev.name === '外部机器人' ||
      prev.name.startsWith('外部机器人 · ')
    const nextName = rawHasRealName || prevIsFallback ? raw.name || prev.name : prev.name
    const nextId = nextKind === 'bot' && nextOpenId ? nextOpenId : raw.id || prev.id
    const merged: Named = {
      id: nextId,
      name: nextName,
      ...(nextKind ? { kind: nextKind } : {}),
      ...(nextOpenId ? { openId: nextOpenId } : {}),
      ...(nextAppId ? { appId: nextAppId } : {})
    }
    result[hitIdx] = merged
    indexEntry(hitIdx, merged)
  }
  for (const v of existing) upsert(v)
  for (const v of incoming) upsert(v)
  return result
}

export function makePairingCode(): string {
  const bytes = randomBytes(6)
  let suffix = ''
  for (let i = 0; i < 6; i++) suffix += PAIR_ALPHABET[bytes[i] % PAIR_ALPHABET.length]
  return 'ORCA-' + suffix
}

export class Controller implements IpcHandler {
  readonly accounts: Accounts
  readonly cardCache: SharedCardTextCache
  readonly contextIpc: ContextIpcService
  private catalog = new Serial()
  private indicators = new Serial()
  private stopped = false
  private entries = new Map<string, Robot>()
  private last = ''
  private bots: NativeBots
  private ipc?: IpcServer
  private ipcCustomDir?: string
  private cleanupTimer?: ReturnType<typeof setInterval>
  private platform: Platform
  constructor(
    private host: OrcaWorkerApi,
    bots: NativeBots | undefined = undefined,
    platform?: Platform
  ) {
    this.bots = bots || new NativeBots()
    this.accounts = new Accounts(host)
    this.cardCache = new SharedCardTextCache(800, {
      load: () => this.host.storage.get(CARD_CACHE_STORAGE_KEY),
      save: (entries) => this.host.storage.set(CARD_CACHE_STORAGE_KEY, entries)
    })
    this.contextIpc = new ContextIpcService({
      robots: () => [...this.entries.values()].map((r) => r.contextAdapter()),
      managedBotIdentities: () => this.managedBotIdentities()
    })
    this.platform = platform || {
      connect,
      register,
      create: (app, secret) => new Feishu(app, secret, fetch, this.cardCache)
    }
  }
  async startIpc(dirOverride?: string): Promise<boolean> {
    if (dirOverride) this.ipcCustomDir = dirOverride
    if (!this.ipc) {
      this.ipc = new IpcServer(this, dirOverride)
    }
    const ok = await this.ipc.start()
    if (ok && !this.cleanupTimer) {
      this.cleanupTimer = setInterval(() => {
        void this.contextIpc.pruneExpiredDownloads().catch(() => {})
      }, 60_000)
      if (typeof (this.cleanupTimer as any).unref === 'function') {
        ;(this.cleanupTimer as any).unref()
      }
    }
    this.host.panels.post('update', {})
    return ok
  }
  ipcReady(): boolean {
    return Boolean(this.ipc?.snapshot().ready)
  }
  ipcDirOverride(): string | undefined {
    if (this.ipcCustomDir) return this.ipcCustomDir
    const envDir = process.env.FEISHU_HUB_IPC_DIR
    return envDir && envDir.trim() ? envDir.trim() : undefined
  }
  ipcStatus(): IpcSnapshot {
    if (this.ipc) return this.ipc.snapshot()
    return new IpcServer(this).snapshot()
  }
  async readHistory(req: ReadHistoryRequest): Promise<ReadHistoryResult> {
    requireThat(!this.stopped, '插件正在关闭')
    return this.contextIpc.readHistory(req)
  }
  async downloadResource(req: DownloadResourceRequest): Promise<DownloadResourceResult> {
    requireThat(!this.stopped, '插件正在关闭')
    return this.contextIpc.downloadResource(req)
  }
  ipcApps(): IpcAppSummary[] {
    return [...this.entries.values()]
      .filter((entry) => entry.s.identity.app)
      .map((entry) => ({
        key: entry.key,
        appId: entry.s.identity.app,
        name: entry.s.identity.name,
        ...entry.summary(),
        bots: entry.s.rules.features.map((f) => ({
          key: f.key,
          bot: f.bot,
          name: f.name,
          alias: f.alias,
          enabled: f.enabled
        }))
      }))
  }
  async sendAndBind(req: SendAndBindRequest): Promise<SendAndBindResult> {
    requireThat(!this.stopped, '插件正在关闭')
    const chatId = String(req.chatId || '').trim()
    requireThat(/^[\w-]+$/.test(chatId), '请提供有效的飞书群聊 ID（chatId）')
    const rawSession = String(req.sessionId || '')
      .trim()
      .replace(/^orca_session_id:/i, '')
    requireThat(/^[a-zA-Z0-9_-]+$/.test(rawSession), '请提供有效的 Orca Chat 会话 ID（sessionId）')
    const rawText = String(req.text || '').trim()
    requireThat(rawText.length > 0 && rawText.length <= 14000, '请提供非空消息正文（不超过 14000 字）')
    const checked = sanitizeOutbound(rawText)
    requireThat(
      checked.ok,
      '外发正文含受限内部标记（' + (checked.blocked || '未通过校验') + '），已阻止发送'
    )
    const mentions: OutboundMention[] = Array.isArray(req.mentions)
      ? req.mentions
          .filter(
            (m): m is OutboundMention =>
              !!m &&
              typeof m.openId === 'string' &&
              /^(?:all|[\w-]+)$/.test(m.openId.trim())
          )
          .slice(0, 20)
          .map((m) => ({
            openId: m.openId.trim(),
            ...(typeof m.name === 'string' && m.name.trim() ? { name: m.name.trim() } : {})
          }))
      : []

    if (typeof this.bots.verifySession === 'function') {
      await this.bots.verifySession(rawSession)
    }

    const configured = [...this.entries.values()].filter((r) => Boolean(r.s.identity.app))
    let targetRobot: Robot | undefined
    let matchedFeature: Feature | undefined
    const matchFeat = (r: Robot, query: string): Feature | undefined => {
      const nq = normalize(query)
      return r.s.rules.features.find(
        (f) =>
          f.key === query ||
          f.bot === query ||
          normalize(f.alias) === nq ||
          normalize(f.name) === nq
      )
    }

    if (req.app) {
      const q = req.app.trim()
      targetRobot = configured.find(
        (r) =>
          r.s.identity.app === q ||
          r.key === q ||
          normalize(r.s.identity.name) === normalize(q)
      )
      requireThat(targetRobot, '未找到指定的飞书机器人应用：' + q)
      if (req.bot) {
        matchedFeature = matchFeat(targetRobot, req.bot.trim())
        requireThat(matchedFeature, '在该飞书应用下未找到匹配的 Orca Bot：' + req.bot.trim())
      }
    } else if (req.bot) {
      const q = req.bot.trim()
      const hits: { robot: Robot; feature: Feature }[] = []
      for (const r of configured) {
        const hit = matchFeat(r, q)
        if (hit) hits.push({ robot: r, feature: hit })
      }
      requireThat(hits.length > 0, '未找到匹配的 Orca Bot：' + q)
      requireThat(hits.length === 1, '多个飞书应用均包含该 Bot，请同时指定 app')
      targetRobot = hits[0].robot
      matchedFeature = hits[0].feature
    } else {
      const paired = configured.filter((r) => r.paired && r.hasTransport())
      if (paired.length === 1) {
        targetRobot = paired[0]
      } else if (paired.length > 1) {
        const roomMatches = paired.filter((r) => r.allowsOutboundRoom(chatId))
        requireThat(
          roomMatches.length === 1,
          '已接入多个飞书机器人，请通过 app 或 bot 参数明确指定发送账号'
        )
        targetRobot = roomMatches[0]
      } else {
        requireThat(false, '当前没有已配对可用的飞书机器人')
      }
    }

    return targetRobot.sendAndBind({
      chatId,
      text: checked.text,
      sessionId: rawSession,
      replyInThread: req.replyInThread === true,
      mentions,
      feature: matchedFeature
    })
  }
  private make(key: string, s: State) {
    const entry = new Robot(this, key, s, this.host, this.bots, this.platform)
    this.entries.set(key, entry)
    return entry
  }
  contains(entry: Robot) {
    return this.entries.get(entry.key) === entry
  }
  managedBotIds(): ReadonlySet<string> {
    const ids = new Set<string>()
    for (const entry of this.entries.values()) {
      if (entry.s.identity.app) ids.add(entry.s.identity.app)
      if (entry.s.identity.self) ids.add(entry.s.identity.self)
    }
    return ids
  }
  managedBotIdentities(): Named[] {
    const out: Named[] = []
    for (const entry of this.entries.values()) {
      const i = entry.s.identity
      if (!i.app && !i.self) continue
      const id = i.self || i.app
      out.push({
        id,
        name: i.name || '机器人',
        kind: 'bot',
        ...(i.self ? { openId: i.self } : {}),
        ...(i.app ? { appId: i.app } : {})
      })
    }
    return out
  }
  private selected() {
    return this.entries.get(this.last) || [...this.entries.values()].find((r) => r.s.identity.app)
  }
  get s() {
    return this.selected()!.s
  }
  async init() {
    for (const [key, s] of await this.accounts.read()) this.make(key, s)
    if (this.entries.size) {
      const last = await this.host.storage.get(selectionKey)
      if (typeof last === 'string' && this.entries.has(last)) this.last = last
      await this.cardCache.load()
    }
    await Promise.all([...this.entries.values()].map((entry) => entry.init()))
    this.status()
  }
  list() {
    const all = [...this.entries.values()].filter((v) => v.s.identity.app)
    return all.map((entry) => {
      const name = entry.s.identity.name
      const duplicates = all.filter((v) => v.s.identity.name === name)
      return {
        key: entry.key,
        name: duplicates.length > 1 ? name + ' · ' + (duplicates.indexOf(entry) + 1) : name,
        avatar: entry.s.identity.avatar || '',
        ...entry.summary()
      }
    })
  }
  status() {
    void this.indicators
      .run(async () => {
        const list = this.list()
        const count = list.filter((a) => a.online).length
        const details = list.map((a) => a.name + ' · ' + a.status).join('，')
        await this.host.host.call('statusBar.update', {
          id: 'connection',
          text: 'Feishu Hub ' + count + '/' + list.length,
          icon: 'plug',
          tooltip: (details || 'Feishu Hub · 未添加飞书机器人').slice(0, 450),
          tone: list.some((a) => a.problem) ? 'warning' : count ? 'success' : 'neutral'
        })
      })
      .catch(() => {})
    this.host.panels.post('update', {})
  }
  async remove(entry: Robot) {
    return this.catalog.run(async () => {
      requireThat(this.contains(entry), '配置已更新，请刷新')
      const cleaned = await this.accounts.remove(entry.key)
      this.entries.delete(entry.key)
      if (this.last === entry.key) {
        this.last = ''
        await this.host.storage.delete(selectionKey).catch(() => {})
      }
      this.status()
      return { cleaned, view: await this.handle('snapshot') }
    })
  }
  async handle(action: string, x: any = {}): Promise<any> {
    requireThat(!this.stopped || action === 'snapshot', '插件正在关闭')
    const key = x.scope
    if (action === 'snapshot' && !key) {
      const active = this.selected()
      return active
        ? active.snapshot()
        : {
            scope: '',
            apps: [],
            app: '',
            avatar: '',
            auth: null,
            pairing: null,
            connected: false,
            paired: false,
            status: '未接入',
            rules: emptyApp().rules,
            revision: 0,
            ipc: this.ipcStatus()
          }
    }
    if (action === 'addApp')
      return this.catalog.run(async () => {
        requireThat(!key || this.entries.get(key)?.s.identity.app, '请先选择已保存的机器人')
        return this.make(uid(), emptyApp()).snapshot()
      })
    const entry = this.entries.get(key)
    requireThat(entry, '请选择飞书机器人后重试')
    if (action === 'abandon')
      return entry.queue.run(async () => {
        requireThat(!entry.s.identity.app, '接入已完成，请重新选择机器人')
        entry.cancel()
        this.entries.delete(key)
        return null
      })
    if (!entry.s.identity.app) {
      requireThat(['snapshot', 'manual', 'authorize', 'cancel'].includes(action), '请先完成授权')
    }
    if (action === 'selectApp')
      return this.catalog.run(async () => {
        requireThat(this.contains(entry) && entry.s.identity.app, '请先完成接入')
        await this.host.storage.set(selectionKey, key)
        this.last = key
        return entry.snapshot()
      })
    return entry.handle(action, x)
  }
  async shutdown() {
    this.stopped = true
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer)
      this.cleanupTimer = undefined
    }
    await this.ipc?.stop().catch(() => {})
    await Promise.allSettled([...this.entries.values()].map((e) => e.shutdown()))
    await this.contextIpc.pruneExpiredDownloads().catch(() => {})
    await this.cardCache.flush().catch(() => {})
    await this.indicators.run(async () => {})
  }
}

class Robot {
  readonly queue = new Serial()
  private stopped = false
  private pending = new Set<Promise<unknown>>()
  private track<T>(task: Promise<T>) {
    this.pending.add(task)
    return task.finally(() => this.pending.delete(task))
  }
  private db: Store
  private engine?: Engine
  private io?: Feishu
  private teardown?: () => void
  private timer?: ReturnType<typeof setInterval>
  private registration?: AbortController
  private auth?: Auth
  private problem = ''
  private status = '未接入'
  private pairing?: { code: string; expires: number }
  private groups: Named[] = []
  private people: Named[] = []
  private botScanWarning = ''
  private lastMemberFetch: {
    room: string
    roomName: string
    includeBots: boolean
    totalMembers: number
    selectableMembers: number
    selectableBots: number
    ownerIncluded: boolean
    at: number
  } | null = null
  private count = 0
  private previous = 0
  private syncedAt = 0
  constructor(
    private owner: Controller,
    readonly key: string,
    state: State,
    private host: OrcaWorkerApi,
    private bots: NativeBots,
    private platform: Platform
  ) {
    this.db = new Store(
      state,
      (s) => owner.accounts.save(key, s),
      () => this.notify()
    )
    this.groups = state.directory?.groups || []
    this.people = state.directory?.people || []
  }
  get paired() {
    return !!this.s.identity.owner && !!this.s.identity.tenant
  }
  hasTransport() {
    return !!this.io && typeof this.io.sendMessage === 'function'
  }
  contextAdapter(): ContextRobotAdapter {
    const knownRooms = new Set<string>()
    for (const g of this.groups) if (g?.id) knownRooms.add(g.id)
    for (const t of Object.values(this.s.topics)) if (t?.room) knownRooms.add(t.room)
    const aliases: string[] = []
    for (const f of this.s.rules.features) {
      if (f.alias) aliases.push(f.alias)
      if (f.name) aliases.push(f.name)
      if (f.bot) aliases.push(f.bot)
    }
    return {
      key: this.key,
      appId: this.s.identity.app,
      name: this.s.identity.name,
      tenant: this.s.identity.tenant,
      online: !this.stopped && this.status === '在线' && Boolean(this.io),
      io: this.io,
      aliases,
      knownRooms,
      knownIdentities: () => [...(this.s.directory?.people || []), ...this.people],
      onLog: (note: string) => {
        void this.db.edit((s) => log(s, note)).catch(() => {})
      }
    }
  }
  allowsOutboundRoom(chatId: string): boolean {
    const feats = this.s.rules.features
    if (!feats.length) return true
    return feats.some((f) => f.enabled && f.groupAt && (!f.groups.length || f.groups.includes(chatId)))
  }
  async sendAndBind(params: {
    chatId: string
    text: string
    sessionId: string
    replyInThread: boolean
    mentions: OutboundMention[]
    feature?: Feature
  }): Promise<SendAndBindResult> {
    requireThat(!this.stopped, '插件正在关闭')
    requireThat(this.paired, '飞书机器人尚未完成主人验证')
    requireThat(this.io && typeof this.io.sendMessage === 'function', '飞书发送通道未初始化')

    const { chatId, text, sessionId, replyInThread, mentions } = params
    let feat = params.feature
    if (!feat && this.s.rules.features.length > 0) {
      const override = this.s.rules.overrides.find((o) => o.group === chatId)
      const candidates = [
        override?.defaultKey
          ? this.s.rules.features.find((f) => f.key === override.defaultKey)
          : undefined,
        this.s.rules.fallback
          ? this.s.rules.features.find((f) => f.key === this.s.rules.fallback)
          : undefined,
        ...this.s.rules.features.filter(
          (f) => f.enabled && f.groupAt && (!f.groups.length || f.groups.includes(chatId))
        )
      ].filter((f): f is Feature => Boolean(f))
      feat = candidates.find(
        (f) => f.enabled && f.groupAt && (!f.groups.length || f.groups.includes(chatId))
      )
      if (!feat) {
        const disabledOrDenied = candidates[0]
        if (disabledOrDenied && !disabledOrDenied.enabled) {
          throw new Issue(`指定的 Bot「${disabledOrDenied.name}」已暂停`)
        }
        if (disabledOrDenied && !disabledOrDenied.groupAt) {
          throw new Issue(`Bot「${disabledOrDenied.name}」未开启群聊响应`)
        }
        throw new Issue('目标群不在允许的群白名单范围内')
      }
    } else if (feat) {
      requireThat(feat.enabled, `指定的 Bot「${feat.name}」已暂停`)
      requireThat(feat.groupAt, `Bot「${feat.name}」未开启群聊响应`)
      requireThat(
        !feat.groups.length || feat.groups.includes(chatId),
        `目标群不在 Bot「${feat.name}」允许的群白名单范围内`
      )
    }

    const reqKey = hash('ipc-send', this.s.identity.app, sessionId, chatId, uid()).slice(0, 32)
    const delivery = await this.io.sendMessage(
      chatId,
      text,
      reqKey,
      mentions.length ? { mentions } : undefined
    )
    this.owner.contextIpc.rememberChatApp(chatId, this.s.identity.app)
    const now = Date.now()
    const channel = { room: chatId, dm: false, actor: this.s.identity.owner }
    const topicKey = ref(channel, delivery.id)
    await this.db.edit((s) => {
      const t: Topic = {
        root: delivery.id,
        key: feat?.key || '',
        bot: '',
        room: chatId,
        thread: replyInThread ? delivery.thread : undefined,
        dm: false,
        person: s.identity.owner,
        chat: sessionId,
        strategy: 'new',
        version: s.revision,
        policyVersion: s.revision,
        cursor: 0,
        seen: [],
        label: '本地会话 ' + (Object.keys(s.topics).length + 1),
        replyInThread,
        targetKind: 'session',
        outboundBoundAt: now,
        outboundApp: s.identity.app,
        lastInputId: delivery.id,
        lastActiveAt: now,
        watchActive: false
      }
      s.topics[topicKey] = t
      s.refs[ref(channel, delivery.id)] = topicKey
      if (replyInThread && delivery.thread) {
        s.refs[ref(channel, delivery.thread)] = topicKey
      }
      log(s, '本地会话主动外发并预绑定回流')
    })
    return {
      ok: true,
      messageId: delivery.id,
      topicKey,
      chatId,
      sessionId,
      replyInThread,
      app: this.s.identity.app
    }
  }
  summary() {
    return {
      status: this.status,
      online: this.status === '在线',
      paired: this.paired,
      problem: !!this.problem || ['连接失败', '需要修复'].includes(this.status),
      connected: !!this.teardown || !!this.engine
    }
  }
  get s() {
    return this.db.state
  }
  private notify() {
    if (Date.now() - this.previous < 500) return
    this.previous = Date.now()
    this.host.panels.post('update', {})
  }
  private change(status: string) {
    this.status = status
    this.owner.status()
  }
  private ensurePairing() {
    if (this.paired || (!this.teardown && !this.engine)) {
      this.pairing = undefined
      return null
    }
    if (!this.pairing || this.pairing.expires <= Date.now() + 60000) {
      this.pairing = { code: makePairingCode(), expires: Date.now() + PAIR_TTL_MS }
    }
    return this.pairing
  }
  private startTick(engine: Engine) {
    if (this.timer || this.engine !== engine) return
    this.timer = setInterval(() => {
      if (this.engine !== engine) return
      if (
        !this.paired ||
        this.status === '重连中' ||
        this.status === '连接失败' ||
        this.status === '连接中'
      )
        return
      void this.track(engine.tick()).catch(() => {
        if (this.engine !== engine) return
        this.problem = '后台任务暂停，请检查存储或权限'
        this.notify()
      })
      void this.track(engine.watch()).catch(() => {})
      if (this.status === '在线') {
        void this.track(engine.pollAutoWatch()).catch(() => {})
      }
      if (++this.count % 30 === 0) void this.track(engine.maintain()).catch(() => {})
    }, 2500)
  }
  private async syncInfo(expectedEngine?: Engine) {
    if (!this.io || typeof this.io.identify !== 'function' || this.stopped) return
    const who = await this.io.identify()
    if (expectedEngine && this.engine !== expectedEngine) return
    const current = this.s.identity
    if (!who?.app || who.app !== current.app || (current.self && who.self !== current.self)) return
    const nextAvatar = who.avatar ?? current.avatar
    const nextName = who.name || current.name
    const nextTenant = current.tenant || who.tenant
    this.syncedAt = Date.now()
    if (
      nextName !== current.name ||
      nextAvatar !== current.avatar ||
      nextTenant !== current.tenant
    ) {
      await this.db.edit((s) => {
        s.identity = {
          ...s.identity,
          name: nextName,
          tenant: nextTenant,
          ...(nextAvatar ? { avatar: nextAvatar } : {})
        }
      })
      this.owner.status()
    }
  }
  async init() {
    const state = this.s
    if (!state.identity.app) return
    this.change('已断开')
    try {
      const secret = await this.host.secrets.get(credentialKey(this.key))
      requireThat(secret, '未找到应用凭据')
      this.io = this.platform.create(state.identity.app, secret)
      if (this.io instanceof Feishu) this.io.setSharedCardCache(this.owner.cardCache)
      if (state.online) {
        if (await this.host.storage.get('robots.v1.stopped.' + this.key))
          await this.db.edit((s) => {
            s.online = false
          })
        else await this.open()
      }
    } catch (e) {
      this.problem = reason(e)
      if (this.s.online && !this.teardown)
        await this.db
          .edit((s) => {
            s.online = false
          })
          .catch(() => {
            this.problem = '无法保存离线状态，请检查本机存储'
          })
      this.change('需要修复')
    }
  }
  private async secure() {
    const r = await this.host.host.call('secrets.protection')
    requireThat(r.status === 'os-keyring', '系统钥匙串不可用，未保存凭据')
  }
  private async bind(app: string, secret: string, owner = '', signal?: AbortSignal) {
    if (this.teardown) await this.close()
    requireThat(/^cli_[0-9a-zA-Z]{6,64}$/.test(app) && /^[^\s]{8,256}$/.test(secret), '请核对应用凭据')
    this.owner.accounts.unique(this.key, app)
    requireThat(
      !this.s.identity.app || app === this.s.identity.app,
      '当前机器人与应用不匹配，请使用添加机器人'
    )
    await this.secure()
    const io = this.platform.create(app, secret)
    if (io instanceof Feishu) io.setSharedCardCache(this.owner.cardCache)
    const who = await io.identify(),
      grants = await io.grants()
    requireThat(!signal?.aborted && !this.teardown, '申请失效或应用已连接')
    requireThat(who.app === app && who.self && who.name, '无法确认飞书机器人身份')
    const current = this.s.identity
    requireThat(
      (!current.self || current.self === who.self) &&
        (!owner || !current.owner || current.owner === owner) &&
        (!current.tenant || !who.tenant || current.tenant === who.tenant),
      '应用、租户或授权人不一致'
    )
    const prior = current.app ? await this.host.secrets.get(credentialKey(this.key)) : undefined
    await this.host.secrets.set(credentialKey(this.key), secret)
    const avatar = who.avatar ?? current.avatar
    await this.db
      .edit((s) => {
        s.identity = {
          app: who.app,
          self: who.self,
          name: who.name,
          owner: current.owner || owner,
          tenant: current.tenant || who.tenant,
          ...(avatar ? { avatar } : {})
        }
        s.grants = grants
        s.online = false
        s.revision++
      })
      .catch(async (error) => {
        if (prior) await this.host.secrets.set(credentialKey(this.key), prior)
        else await this.host.secrets.delete(credentialKey(this.key))
        throw error
      })
    this.io = io
    this.syncedAt = Date.now()
    this.problem = ''
    this.change('已断开')
    if (!this.stopped) {
      try {
        await this.open()
      } catch (error) {
        this.problem = reason(error)
        this.change('已断开')
      }
    }
  }
  cancel() {
    this.registration?.abort()
    this.registration = undefined
    this.auth = undefined
  }
  private async begin(rawScopeGroups?: string[]) {
    const scopeGroups = normalizeScopeGroups(rawScopeGroups)
    if (
      this.auth &&
      this.auth.expires > Date.now() &&
      JSON.stringify(this.auth.scopeGroups) === JSON.stringify(scopeGroups)
    )
      return this.auth
    await this.secure()
    this.cancel()
    this.problem = ''
    const ac = (this.registration = new AbortController())
    const app = this.s.identity.app || undefined
    return new Promise<Auth>((resolve, reject) => {
      const timeout = setTimeout(() => {
        ac.abort()
        reject(new Issue('未收到授权链接，请重新申请'))
      }, 20000)
      ac.signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timeout)
          reject(new Issue('授权已取消'))
        },
        { once: true }
      )
      this.platform
        .register(
          ac.signal,
          (url, expires) => {
            clearTimeout(timeout)
            if (ac.signal.aborted) return
            this.auth = { url, expires, scopeGroups }
            resolve(this.auth)
          },
          app,
          scopeGroups
        )
        .then((result) =>
          this.queue.run(async () => {
            if (ac.signal.aborted || this.registration !== ac) return
            requireThat(
              this.auth &&
                this.auth.expires > Date.now() &&
                result.user_info?.open_id &&
                result.user_info.tenant_brand !== 'lark' &&
                (!app || app === result.client_id),
              '授权人或应用无法确认'
            )
            this.auth = undefined
            await this.bind(result.client_id, result.client_secret, result.user_info.open_id, ac.signal)
          })
        )
        .catch((error) => {
          clearTimeout(timeout)
          if (!ac.signal.aborted) {
            this.problem =
              error instanceof Issue ? reason(error) : '授权未完成，请检查身份、审批或重新申请'
            this.auth = undefined
            this.host.panels.post('update', {})
          }
          reject(new Issue('未取得飞书授权链接'))
        })
    })
  }
  private async close() {
    this.engine?.stop()
    this.engine = undefined
    const stop = this.teardown
    this.teardown = undefined
    try {
      stop?.()
    } catch {
      this.problem = '请核实此应用的连接是否已退出'
    }
    clearInterval(this.timer)
    this.timer = undefined
    this.pairing = undefined
    this.change(this.io ? '已断开' : '未接入')
    await Promise.allSettled([...this.pending])
  }
  async shutdown() {
    this.stopped = true
    this.cancel()
    await this.close()
    await this.queue.run(async () => {
      if (this.engine || this.teardown) await this.close()
    })
  }
  private async disconnect() {
    const closing = this.close()
    try {
      if (this.s.online) {
        await this.host.storage.set('robots.v1.stopped.' + this.key, true).catch(() => {})
        await this.db.edit((s) => {
          s.online = false
        })
      }
    } catch {
      this.problem = '连接已停止，但离线状态未保存。请检查存储并再次断开。'
      this.change('需要修复')
      throw new Issue(this.problem)
    } finally {
      await closing
    }
  }
  private async open() {
    requireThat(
      !this.stopped && this.io && !this.teardown && !this.engine,
      '此应用已连接或正在连接'
    )
    this.problem = ''
    if (this.io instanceof Feishu) {
      this.io.setSharedCardCache(this.owner.cardCache)
      this.io.scopeTo(this.s.identity.self, this.s.identity.name)
      this.io.cacheGroups(this.groups)
      this.io.onLog((note) => {
        void this.db.edit((s) => log(s, note)).catch(() => {})
      })
    }
    const secret = await this.host.secrets.get(credentialKey(this.key))
    requireThat(secret, '请重新绑定凭据')
    const app = this.s.identity.app
    const initiallyPaired = this.paired
    const engine = new Engine(
      this.db,
      this.bots,
      this.io,
      undefined,
      () => this.owner.managedBotIds(),
      undefined,
      () => this.people,
      () => this.owner.managedBotIdentities(),
      {
        command: () => resolveContextCommand({ helperPath: resolveContextHelperPath() }),
        ipcDir: () => this.owner.ipcDirOverride(),
        isReady: () => this.owner.ipcReady(),
        onObserveMessage: (msg, chatId) => this.owner.contextIpc.rememberMessage(msg, app, chatId)
      }
    )
    if (initiallyPaired) await engine.recover()
    requireThat(!this.stopped, '插件正在关闭')

    const receive = async (e: any) => {
      try {
        if (this.engine !== engine || e.app_id !== app) return
        const allowAutoWatch =
          this.paired &&
          this.s.rules.features.some(
            (f) => f.enabled && Array.isArray(f.autoWatch) && f.autoWatch.some((r) => r.enabled)
          )
        const m: Incoming | undefined = message(e, this.s.identity.self, { allowAutoWatch })
        if (!m || m.app !== app) return
        this.owner.contextIpc.rememberInbound(app, m)
        if (!this.paired) {
          const pair = this.ensurePairing()
          if (
            pair &&
            m.dm &&
            m.text.trim().toUpperCase() === pair.code &&
            Math.abs(Date.now() - m.time) < 300000
          ) {
            this.pairing = undefined
            await this.db.edit((s) => {
              requireThat(
                this.engine === engine &&
                  (!s.identity.owner || s.identity.owner === m.actor) &&
                  (!s.identity.tenant || s.identity.tenant === m.tenant),
                '配对身份不一致'
              )
              s.identity.owner = m.actor
              s.identity.tenant = m.tenant
              s.online = true
              s.checks.event = Date.now()
            })
            await this.host.storage.delete('robots.v1.stopped.' + this.key).catch(() => {})
            await engine.recover()
            if (this.engine === engine && !this.stopped) {
              this.startTick(engine)
              this.change('在线')
            }
          }
          return
        }
        if (/^(?:ORCA-[A-Z0-9]{6}|配对-)/i.test(m.text.trim())) return
        await engine.receive(m)
      } catch (err) {
        const msgId = typeof e?.message?.message_id === 'string' ? e.message.message_id : undefined
        const chatId = typeof e?.message?.chat_id === 'string' ? e.message.chat_id : undefined
        const senderType =
          typeof e?.sender?.sender_type === 'string' ? e.sender.sender_type : undefined
        const note =
          senderType && senderType !== 'user'
            ? formatAutoWatchLog({
                source: 'ws',
                messageId: msgId,
                chatId,
                senderType,
                result: 'skipped:ws_error'
              })
            : reason(err)
        await this.db.edit((s) => log(s, note)).catch(() => {})
      }
    }

    const callback = async (e: any) => {
      if (this.engine !== engine || e.app_id !== app || !this.paired) return false
      const c = this.s.cards[e.action?.value?.token]
      const job = c && this.s.jobs[c.job]
      if (!job || job.input.app !== app) return false
      const x = click(e, c.targetDm ?? job.input.dm)
      if (!x) return false
      if (c.type === 'queue') {
        const outcome = await this.track(engine.submitDetailed(x)).catch(() => false)
        const ok = typeof outcome === 'boolean' ? outcome : outcome.ok
        if (ok) void this.track(engine.tick()).catch(() => {})
        return outcome
      }
      if (!engine.check(c, x) || c.state !== 'open') return false
      void this.track(engine.submit(x)).catch(() => {})
      return true
    }

    if (initiallyPaired) {
      await this.db.edit((s) => {
        s.online = true
      })
      requireThat(!this.stopped, '插件正在关闭')
      await this.host.storage.delete('robots.v1.stopped.' + this.key)
      requireThat(!this.stopped, '插件正在关闭')
    } else {
      this.pairing = { code: makePairingCode(), expires: Date.now() + PAIR_TTL_MS }
    }

    this.engine = engine
    this.cancel()
    this.change('连接中')
    const stateChange = (s: string) => {
      if (this.engine !== engine || this.stopped) return
      const mapped = s === '在线' && !this.paired ? '待验证主人' : s
      this.change(mapped)
      if (mapped === '在线') {
        void this.track(engine.pollAutoWatch()).catch(() => {})
      }
      if (s === '在线' && Date.now() - this.syncedAt > 5000) {
        void this.track(this.syncInfo(engine).catch(() => {}))
      }
      if (s === '连接失败' || s === '消息连接已断开') {
        void this.queue
          .run(async () => {
            if (this.engine !== engine) return
            await this.disconnect()
            this.problem = s + '，请检查此应用的授权和网络后重试'
            this.change('连接失败')
          })
          .catch(() => {})
      }
    }
    try {
      this.teardown = this.platform.connect(
        app,
        secret,
        dispatcher((e) => this.track(receive(e)), callback),
        stateChange
      )
    } catch (error) {
      await this.disconnect()
      throw error
    }
    if (this.paired) this.startTick(engine)
  }
  private async save(input: any) {
    const r = validate(input.rules)
    requireThat(input.revision === this.s.revision, '设置已更新，请刷新后再保存')
    const expanded =
      (this.s.rules.groups.length > 0 && !r.groups.length) ||
      r.features.some((f) => {
        const old = this.s.rules.features.find((v) => v.key === f.key)
        return !!old?.groups.length && !f.groups.length
      })
    requireThat(!expanded || input.expand === true, '删除最后一个群将扩大到所有已加入群，请确认')
    const unavailable = this.owner.accounts.unavailable(this.key)
    for (const id of reserved(r)) requireThat(!unavailable.has(id), '此会话已用于其他飞书机器人')
    const bots = await this.bots.bots()
    const activeTopicKeys = new Set(
      Object.values(this.s.jobs)
        .filter((j) => j.stage !== 'done' && j.stage !== 'review')
        .map((j) => j.topic)
        .filter(Boolean)
    )
    const verifiedChats = new Set<string>()
    const verifyBindChat = async (botId: string, chat: string, goneMessage: string) => {
      const cacheKey = botId + ':' + chat
      if (verifiedChats.has(cacheKey)) return
      try {
        await this.bots.verify(botId, chat)
      } catch (err) {
        if (isChatGoneError(err)) throw new Issue(goneMessage)
        throw err
      }
      verifiedChats.add(cacheKey)
    }
    const assertBindChatNotOccupied = (f: Feature, chat: string) => {
      requireThat(
        !Object.entries(this.s.topics).some(
          ([tk, t]) =>
            t.targetKind !== 'session' &&
            (t.source === chat ||
              (t.chat === chat &&
                (t.bot !== f.bot ||
                  t.key !== f.key ||
                  (t.strategy !== 'bind' && activeTopicKeys.has(tk)))))
        ),
        '此会话已由其他 Bot 或进行中的独立话题使用'
      )
    }
    for (const f of r.features) {
      const old = this.s.rules.features.find((v) => v.key === f.key)
      requireThat(
        (!old || old.bot === f.bot) &&
          !Object.values(this.s.topics).some(
            (t) => t.targetKind !== 'session' && t.key === f.key && t.bot !== f.bot
          ),
        '不可更换已绑定的 Bot，请单独添加'
      )
      requireThat(
        old ||
          (!this.s.rules.features.some((v) => v.bot === f.bot) &&
            r.features.filter((v) => v.bot === f.bot).length === 1),
        '此 Bot 已绑定'
      )
      requireThat(
        !f.enabled || bots.some((b) => b.id === f.bot),
        '请在本机启用「' + f.name + '」或暂停此绑定'
      )
      if (f.enabled && f.dmPolicy?.kind === 'bind') {
        const chat = f.dmPolicy.chat
        await verifyBindChat(
          f.bot,
          chat,
          '「' + f.name + '」私聊绑定的固定会话已关闭或不属于当前 Bot，请重新选择或改为自动管理'
        )
        assertBindChatNotOccupied(f, chat)
      }
      if (f.enabled && f.policy.kind === 'bind') {
        const chat = f.policy.chat
        await verifyBindChat(
          f.bot,
          chat,
          '「' + f.name + '」群聊默认绑定的固定会话已关闭或不属于当前 Bot，请重新选择或改为自动管理'
        )
        assertBindChatNotOccupied(f, chat)
      }
      if (f.enabled && f.groupPolicyOverrides) {
        for (const [roomId, gp] of Object.entries(f.groupPolicyOverrides)) {
          if (gp.kind !== 'bind') continue
          const groupName =
            this.groups.find((g) => g.id === roomId)?.name ||
            this.s.directory?.groups.find((g) => g.id === roomId)?.name ||
            '指定群聊'
          await verifyBindChat(
            f.bot,
            gp.chat,
            '群「' + groupName + '」绑定的固定会话已关闭或不属于当前 Bot，请重新选择或改为跟随默认'
          )
          assertBindChatNotOccupied(f, gp.chat)
        }
      }
    }
    for (const o of r.overrides)
      for (const { key, policy: p } of o.policies) {
        const f = r.features.find((f) => f.key === key)!
        if (!f.enabled) continue
        if (p.kind === 'branch') {
          const anchors = await this.bots.anchors(f.bot, p.source)
          requireThat(
            anchors.some(
              (x: { anchor: string; preview: string }) =>
                x.anchor === p.anchor && x.preview === p.preview
            ),
            '源回复无法核对，请重新选择'
          )
        }
        for (const chat of p.kind === 'bind' ? [p.chat] : p.kind === 'branch' ? p.branches : []) {
          await this.bots.verify(f.bot, chat)
          if (p.kind === 'branch') {
            const existing = Object.values(this.s.topics).find(
              (t) => t.targetKind !== 'session' && t.chat === chat
            )
            if (existing)
              requireThat(
                existing.source === p.source && existing.anchor === p.anchor,
                '分支已被其他起点占用'
              )
            else await this.bots.verifyBranch(f.bot, p.source, p.anchor, chat)
          }
          requireThat(
            !Object.values(this.s.topics).some(
              (t) =>
                t.targetKind !== 'session' &&
                (t.source === chat ||
                  (t.chat === chat &&
                    (t.dm ||
                      t.room !== o.group ||
                      t.bot !== f.bot ||
                      t.key !== f.key ||
                      t.strategy !== p.kind)))
            ),
            '此会话已由其他群或私聊使用'
          )
        }
      }
    await this.db.edit((s) => {
      s.rules = r
      sanitizeSessionSharedSlots(s)
      const activeInSave = new Set(
        Object.values(s.jobs)
          .filter((j) => j.stage !== 'done' && j.stage !== 'review')
          .map((j) => j.topic)
          .filter(Boolean)
      )
      const boundChatsByFeature = new Map<string, Set<string>>()
      for (const f of r.features) {
        const set = new Set<string>()
        if (f.policy.kind === 'bind') set.add(f.policy.chat)
        if (f.dmPolicy?.kind === 'bind') set.add(f.dmPolicy.chat)
        for (const gp of Object.values(f.groupPolicyOverrides || {})) {
          if (gp.kind === 'bind') set.add(gp.chat)
        }
        boundChatsByFeature.set(f.key, set)
      }
      if (s.dmSessions) {
        for (const [slot, topicKey] of Object.entries(s.dmSessions)) {
          if (activeInSave.has(topicKey)) continue
          const t = s.topics[topicKey]
          if (!t || t.targetKind === 'session') continue
          const feat = r.features.find((f) => f.key === t.key && f.bot === t.bot)
          if (!feat) continue
          const eff = effectiveFeaturePolicy(s, feat, undefined, true).policy
          if (eff.kind === 'bind') {
            delete s.dmSessions[slot]
            bumpSlotGeneration(s, slot)
          }
        }
      }
      if (s.groupSessions) {
        for (const [slot, topicKey] of Object.entries(s.groupSessions)) {
          if (activeInSave.has(topicKey)) continue
          const t = s.topics[topicKey]
          if (!t || t.targetKind === 'session') continue
          const feat = r.features.find((f) => f.key === t.key && f.bot === t.bot)
          if (!feat) continue
          const eff = effectiveFeaturePolicy(s, feat, t.room, false).policy
          if (eff.kind === 'bind') {
            delete s.groupSessions[slot]
            bumpSlotGeneration(s, slot)
          }
        }
      }
      for (const [topicKey, t] of Object.entries(s.topics)) {
        if (
          t.targetKind === 'session' ||
          !t.chat ||
          !t.watchActive ||
          t.forcedThread ||
          t.autoWatchRuleId ||
          activeInSave.has(topicKey)
        ) {
          continue
        }
        const feat = r.features.find((f) => f.key === t.key && f.bot === t.bot)
        if (!feat) {
          t.watchActive = false
          continue
        }
        if (t.strategy === 'bind') {
          const eff = effectiveFeaturePolicy(s, feat, t.room, t.dm).policy
          if (eff.kind !== 'bind' || eff.chat !== t.chat) {
            t.watchActive = false
          }
        } else if (boundChatsByFeature.get(feat.key)?.has(t.chat)) {
          t.watchActive = false
        }
      }
      const groupIds = new Set([
        ...r.groups,
        ...r.features.flatMap((f) => f.groups),
        ...r.features.flatMap((f) => Object.keys(f.groupReplyModeOverrides || {})),
        ...r.features.flatMap((f) => Object.keys(f.groupPolicyOverrides || {})),
        ...r.features.flatMap((f) => (f.autoWatch || []).flatMap((w) => w.chatIds)),
        ...r.overrides.map((o) => o.group)
      ])
      const memberIds = new Set([
        ...r.people,
        ...r.features.flatMap((f) => f.members),
        ...r.features.flatMap((f) => (f.autoWatch || []).flatMap((w) => w.senderIds))
      ])
      s.directory = {
        groups: this.groups.filter((g) => groupIds.has(g.id)),
        people: this.people.filter((p) => namedIds(p).some((id) => memberIds.has(id)))
      }
      s.revision++
      for (const c of Object.values(s.cards)) {
        if (c.state !== 'open') continue
        const j = s.jobs[c.job],
          t = s.topics[j.topic]
        if (t?.targetKind === 'session') continue
        const f = t && r.features.find((f) => f.key === t.key)
        const stillValid = t?.autoWatchRuleId
          ? !!f?.enabled &&
            !!f.autoWatch?.some(
              (w) => w.id === t.autoWatchRuleId && w.enabled && w.chatIds.includes(t.room)
            )
          : !!f?.enabled &&
            (j.input.dm
              ? f.dm
              : f.groupAt && (!f.groups.length || f.groups.includes(j.input.room)))
        if (c.type === 'ask' && !stillValid) {
          c.state = 'closed'
          j.stage = 'running'
        }
      }
    })
    if (this.engine && this.paired && this.status === '在线') {
      void this.track(this.engine.pollAutoWatch()).catch(() => {})
    }
  }
  private async removeFeature(input: any) {
    const key = typeof input?.key === 'string' ? input.key : ''
    requireThat(input?.confirm === true && key, '请确认移除此 Bot 绑定')
    await this.db.edit((s) => {
      const target = s.rules.features.find((f) => f.key === key)
      requireThat(target, '该 Bot 绑定不存在或已移除')
      const removedTopics = new Set<string>()
      const removedChats = new Set<string>()
      for (const [topicKey, t] of Object.entries(s.topics)) {
        if (t.key === key && t.targetKind !== 'session') {
          removedTopics.add(topicKey)
          if (t.chat) removedChats.add(t.chat)
        }
      }
      requireThat(
        Object.values(s.jobs).every(
          (j) => !removedTopics.has(j.topic) || j.stage === 'done' || j.stage === 'review'
        ),
        '该 Bot 有进行中的消息，请稍后再移除绑定'
      )
      s.rules = {
        ...s.rules,
        fallback: s.rules.fallback === key ? '' : s.rules.fallback,
        features: s.rules.features.filter((f) => f.key !== key),
        overrides: s.rules.overrides
          .map((o) => ({
            ...o,
            defaultKey: o.defaultKey === key ? '' : o.defaultKey,
            policies: o.policies.filter((p) => p.key !== key)
          }))
          .filter((o) => o.defaultKey || o.policies.length)
      }
      for (const topicKey of removedTopics) delete s.topics[topicKey]
      for (const t of Object.values(s.topics)) {
        if (t.targetKind === 'session' && t.key === key) {
          t.key = ''
        }
      }
      for (const [refKey, topicKey] of Object.entries(s.refs)) {
        if (removedTopics.has(topicKey)) delete s.refs[refKey]
      }
      if (s.dmSessions) {
        for (const [slot, topicKey] of Object.entries(s.dmSessions)) {
          if (removedTopics.has(topicKey)) delete s.dmSessions[slot]
        }
      }
      if (s.groupSessions) {
        for (const [slot, topicKey] of Object.entries(s.groupSessions)) {
          if (removedTopics.has(topicKey)) delete s.groupSessions[slot]
        }
      }
      if (s.queueFallbackThreads) {
        for (const [fbKey, fb] of Object.entries(s.queueFallbackThreads)) {
          if (fb.featureKey === key || removedTopics.has(fb.topicKey)) {
            delete s.queueFallbackThreads[fbKey]
          }
        }
      }
      sanitizeSessionSharedSlots(s)
      if (s.chatRules && removedChats.size) {
        const stillUsed = new Set(
          Object.values(s.topics)
            .map((t) => t.chat)
            .filter(Boolean)
        )
        for (const chatId of removedChats) {
          if (!stillUsed.has(chatId)) delete s.chatRules[chatId]
        }
      }
      for (const j of Object.values(s.jobs)) {
        if (removedTopics.has(j.topic) && j.stage === 'review') {
          j.stage = 'done'
          j.input.text = ''
          j.input.files = []
          delete j.reply
          delete j.policy
          delete j.replay
        }
      }
      for (const c of Object.values(s.cards)) {
        const j = s.jobs[c.job]
        if (c.state === 'open' && j && removedTopics.has(j.topic)) {
          c.state = 'closed'
        }
      }
      const groupIds = new Set([
        ...s.rules.groups,
        ...s.rules.features.flatMap((f) => f.groups),
        ...s.rules.features.flatMap((f) => Object.keys(f.groupReplyModeOverrides || {})),
        ...s.rules.features.flatMap((f) => Object.keys(f.groupPolicyOverrides || {})),
        ...s.rules.features.flatMap((f) => (f.autoWatch || []).flatMap((w) => w.chatIds)),
        ...s.rules.overrides.map((o) => o.group)
      ])
      const memberIds = new Set([
        ...s.rules.people,
        ...s.rules.features.flatMap((f) => f.members),
        ...s.rules.features.flatMap((f) => (f.autoWatch || []).flatMap((w) => w.senderIds))
      ])
      s.directory = {
        groups: this.groups.filter((g) => groupIds.has(g.id)),
        people: this.people.filter((p) => namedIds(p).some((id) => memberIds.has(id)))
      }
      s.revision++
      log(s, '已移除 Bot 绑定：' + target.name)
    })
  }
  snapshot() {
    const s = this.s,
      i = s.identity
    return {
      scope: this.key,
      apps: this.owner.list(),
      sender: 'plugin:feishu-topics',
      connected: !!this.teardown,
      status: this.status,
      app: i.name,
      avatar: i.avatar || '',
      paired: this.paired,
      registered: !!i.owner,
      pairing: this.ensurePairing(),
      problem: this.problem,
      revision: s.revision,
      rules: s.rules,
      groups: this.groups,
      people: this.people,
      botScanWarning: this.botScanWarning,
      lastMemberFetch: this.lastMemberFetch,
      checks: s.checks,
      logs: s.logs.map((x) => ({ ...x, note: diagnostic(x.note) })),
      diff: scopeDiff(s.grants, s.checks),
      ipc: this.owner.ipcStatus(),
      auth: this.auth && this.auth.expires > Date.now() ? this.auth : null,
      jobs: Object.values(s.jobs)
        .slice(-60)
        .reverse()
        .map((j) => ({
          id: j.id,
          label: s.topics[j.topic]?.label || '选择与核验',
          feature: s.rules.features.find((f) => f.key === s.topics[j.topic]?.key)?.name || '—',
          time: j.start,
          stage: j.stage,
          error: diagnostic(j.error),
          shared: j.shared,
          canRetry: !!j.reply
        })),
      topics: Object.values(s.topics)
        .slice(-100)
        .reverse()
        .map((t) => ({
          label: t.label,
          room: t.dm ? '独立私聊' : this.groups.find((g) => g.id === t.room)?.name || '原群话题',
          chat: t.chat ? hash(t.chat).slice(0, 8) : '待核验',
          strategy: t.strategy,
          version: t.version,
          feature: s.rules.features.find((f) => f.key === t.key)?.name || '已暂停'
        }))
    }
  }
  async handle(action: string, x: any = {}): Promise<any> {
    if (action === 'snapshot') return this.snapshot()
    if (action === 'bots') return this.bots.roster ? this.bots.roster() : this.bots.bots()
    if (action === 'chats') {
      const blocked = this.owner.accounts.unavailable(this.key)
      return (await this.bots.chats(x.bot)).filter((c) => !c.closed && !blocked.has(c.id))
    }
    if (action === 'anchors') {
      const blocked = this.owner.accounts.unavailable(this.key)
      requireThat(!blocked.has(x.chat), '会话已用于其他飞书机器人')
      return this.bots.anchors(x.bot, x.chat)
    }
    if (action === 'cancel') {
      this.cancel()
      return null
    }
    return this.queue.run(async () => {
      requireThat(!this.stopped && this.owner.contains(this), '接入申请已取消，请重新添加')
      switch (action) {
        case 'authorize':
          return this.begin(Array.isArray(x.scopeGroups) ? x.scopeGroups : undefined)
        case 'manual':
          this.cancel()
          await this.bind(x.app, x.secret)
          break
        case 'open':
          requireThat(!this.teardown && !this.engine, '此应用已连接或正在连接')
          try {
            await this.open()
          } catch (error) {
            this.problem = reason(error)
            this.change('需要修复')
            throw error
          }
          break
        case 'close':
          await this.disconnect()
          break
        case 'remove':
          requireThat(
            x.confirm === true && !this.teardown && !this.engine && !this.s.online,
            '请先断开此应用并确认移除'
          )
          requireThat(
            Object.values(this.s.jobs).every((j) => j.stage === 'done'),
            '有未完成的消息，请先处理'
          )
          this.cancel()
          return this.owner.remove(this)
        case 'refreshPair':
          requireThat(this.teardown && !this.paired, '当前无需刷新配对码')
          this.pairing = { code: makePairingCode(), expires: Date.now() + PAIR_TTL_MS }
          break
        case 'refreshInfo': {
          requireThat(this.io, '请先绑定应用')
          const who = await this.io.identify()
          requireThat(
            who.app === this.s.identity.app && who.self === this.s.identity.self && who.name,
            '无法确认飞书机器人身份'
          )
          const grants = await this.io.grants()
          await this.db.edit((s) => {
            s.identity = {
              ...s.identity,
              name: who.name,
              tenant: s.identity.tenant || who.tenant,
              ...(who.avatar ? { avatar: who.avatar } : s.identity.avatar ? { avatar: s.identity.avatar } : {})
            }
            s.grants = grants
          })
          this.syncedAt = Date.now()
          this.owner.status()
          break
        }
        case 'groups':
          requireThat(this.io, '请先绑定应用')
          this.groups = await this.io.list()
          if (this.io instanceof Feishu) this.io.cacheGroups(this.groups)
          break
        case 'members': {
          requireThat(this.io, '请先绑定应用')
          const targetRoom = typeof x.room === 'string' ? x.room.trim() : ''
          const roomEntry = this.groups.find((v) => v.id === targetRoom)
          requireThat(roomEntry, '请先选择群聊（若列表为空请先点击「读取群聊」）')
          let members: Named[]
          try {
            members = await this.io.list(targetRoom)
          } catch (error) {
            if (error instanceof FeishuApiError) {
              if (error.code === 99991672) {
                throw new Issue(
                  '读取群成员失败：缺少飞书群成员读取权限，请在主页面点击「重新授权」开启「群与成员列表」权限后重试'
                )
              }
              if (error.code === 232001 || error.code === 230002) {
                throw new Issue('读取群成员失败：当前机器人不在该群聊中或群聊已解散')
              }
              throw new Issue('读取群成员失败（飞书错误码 ' + error.code + '）')
            }
            if (error instanceof Issue) throw error
            throw new Issue('读取群成员失败：网络连接超时或服务暂不可用，请稍后重试')
          }
          if (this.io instanceof Feishu) this.io.cacheMembers(targetRoom, members)
          const ownerIncluded = Boolean(
            this.s.identity.owner && members.some((v) => v.id === this.s.identity.owner)
          )
          const ownerEntry = this.s.identity.owner
            ? members.find((v) => v.id === this.s.identity.owner && v.name && v.name !== '未命名')
            : undefined
          if (ownerEntry && ownerEntry.name !== this.s.identity.ownerName) {
            await this.db.edit((s) => {
              s.identity.ownerName = ownerEntry.name
            })
          }
          const managed = this.owner.managedBotIds()
          const excluded = new Set<string>(managed)
          if (this.s.identity.owner) excluded.add(this.s.identity.owner)
          if (this.s.identity.self) excluded.add(this.s.identity.self)
          if (this.s.identity.app) excluded.add(this.s.identity.app)
          let botEntries: Named[] = []
          if (x.includeBots) {
            this.botScanWarning = ''
            if (typeof (this.io as any).listRoomBots === 'function') {
              const scanned = await (this.io as any).listRoomBots(targetRoom, managed)
              botEntries = (scanned?.bots || [])
                .filter((v: Named) => v?.id && !isExcludedNamed(v, excluded))
                .map((v: Named) => ({
                  id: v.id,
                  name: v.name || '外部机器人',
                  kind: 'bot' as const,
                  ...(v.openId ? { openId: v.openId } : {}),
                  ...(v.appId ? { appId: v.appId } : {})
                }))
              if (scanned?.warning) this.botScanWarning = scanned.warning
            }
          }
          const selectableRoomMembers = members.filter((v) => !isExcludedNamed(v, excluded))
          const selectableRoomBots = botEntries.filter((v) => !isExcludedNamed(v, excluded))
          this.people = mergeNamedPeople(
            this.people,
            [...selectableRoomMembers, ...selectableRoomBots],
            excluded
          )
          this.lastMemberFetch = {
            room: targetRoom,
            roomName: roomEntry.name,
            includeBots: Boolean(x.includeBots),
            totalMembers: members.length,
            selectableMembers: selectableRoomMembers.length,
            selectableBots: selectableRoomBots.length,
            ownerIncluded,
            at: Date.now()
          }
          break
        }
        case 'grants': {
          requireThat(this.io, '请先绑定应用')
          const grants = await this.io.grants()
          await this.db.edit((s) => {
            s.grants = grants
          })
          break
        }
        case 'save':
          await this.save(x)
          break
        case 'removeFeature':
          await this.removeFeature(x)
          break
        case 'resetTopics': {
          requireThat(x.confirm === true, '请确认重置话题会话绑定')
          requireThat(
            Object.values(this.s.jobs).every((j) => j.stage === 'done' || j.stage === 'review'),
            '有进行中的消息，请稍后再重置'
          )
          await this.db.edit((s) => {
            s.topics = {}
            s.refs = {}
            s.chatRules = {}
            s.dmSessions = {}
            s.groupSessions = {}
            s.slotGenerations = {}
            s.queueFallbackThreads = {}
            for (const j of Object.values(s.jobs)) {
              if (j.stage === 'review') j.stage = 'done'
            }
            for (const c of Object.values(s.cards)) {
              if (c.state === 'open') c.state = 'closed'
            }
            s.revision++
            log(s, '已重置话题会话绑定')
          })
          break
        }
        case 'resolve':
          requireThat(
            this.engine &&
              this.s.online &&
              x.confirm === true &&
              ['discard', 'redeliver'].includes(x.mode),
            '请确认操作并启动连接'
          )
          await this.engine.resolve(x.id, x.mode)
          break
        default:
          throw new Issue('未知操作')
      }
      return this.snapshot()
    })
  }
}

let worker: Controller | undefined
export default async function activate(host: OrcaWorkerApi) {
  const instance = (worker = new Controller(host))
  await instance.init()
  await instance.startIpc().catch(() => {})
  host.panels.handle('topics', async (input: any) => {
    try {
      return JSON.parse(
        JSON.stringify({ ok: true, data: await instance.handle(input?.action, input?.data) })
      )
    } catch (e) {
      return { ok: false, error: reason(e) }
    }
  })
}
export async function deactivate() {
  const active = worker
  worker = undefined
  await active?.shutdown()
}
