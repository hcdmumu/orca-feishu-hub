import {
  fresh,
  uid,
  type State,
  type Incoming,
  type Feature,
  type Topic,
  type Job,
  type Click,
  type Ticket,
  type Question,
  type Resource,
  type Msg
} from '../src/model'
import { Store } from '../src/store'
import { Engine } from '../src/engine'
import type { BotPort, Poll } from '../src/orca'
import type { Transport, Attachment } from '../src/feishu'
import type { Card } from '../src/cards'
export function config() {
  const s = fresh({ app: 'demo', tenant: 'tenant', owner: 'me', self: 'robot', name: '话题小助手' })
  const f = (key: string, name: string, alias: string): Feature => ({
    key,
    bot: key,
    name,
    alias,
    enabled: true,
    public: true,
    dm: true,
    dmSessionMode: 'reuse',
    groupAt: true,
    groupReplyMode: 'thread',
    groupReplyModeOverrides: {},
    groupPolicyOverrides: {},
    groups: [],
    members: [],
    memberAccessMode: 'owner_only',
    groupConfirmMode: 'group_owner_and_requester',
    delegate: false,
    needsYouToOwnerDm: false,
    autoWatch: [],
    mode: '流式卡片',
    policy: { kind: 'new' }
  })
  s.rules.features = [f('portrait', '商品画像', '画像'), f('sales', '销量预测', '销量')]
  s.rules.fallback = 'portrait'
  return s
}
export const incoming = (x: Partial<Incoming> = {}): Incoming => ({
  app: 'demo',
  tenant: 'tenant',
  event: uid(),
  room: 'project',
  actor: 'me',
  id: uid(),
  text: '请核对本周指标',
  time: Date.now(),
  at: true,
  dm: false,
  files: [],
  ...x
})
export function pressed(c: Ticket, x: Partial<Click> = {}): Click {
  return {
    app: 'demo',
    tenant: 'tenant',
    event: uid(),
    actor: 'me',
    room: 'project',
    card: c.card!,
    token: c.token,
    dm: false,
    form: { pick0: '0' },
    ...x
  }
}
export const question: Question = {
  number: 17,
  uid: 'item',
  event: 'e4',
  version: 2,
  decisions: [{ prompt: '使用哪个周期？', options: ['上周', '本周'], multi: false }]
}
export class Bot implements BotPort {
  calls: { bot: string; chat?: string; text: string; id: string; subject?: string }[] = []
  answers: string[] = []
  status: Poll = { answer: '已核对，口径一致。' }
  valid = true
  done = true
  async bots() {
    return [
      { id: 'portrait', name: '商品分析助手' },
      { id: 'sales', name: '销量助手' }
    ]
  }
  async chats(bot: string) {
    return ['base', 'a', 'b'].map((id, i) => ({
      id,
      name: i ? '独立分支 ' + i : '项目范围讨论',
      home: false,
      closed: false
    }))
  }
  async anchors(bot: string, chat: string) {
    return [{ anchor: 'demo', preview: '每周按自然周统计，以周一为起点。', date: '2026-12-01' }]
  }
  async verify(bot: string, chat: string, _opts?: { targetKind?: 'bot' | 'session' }) {}
  async verifySession(chat: string) {
    return { id: chat, state: 'idle' }
  }
  async verifyBranch(bot: string, source: string, anchor: string, child: string) {
    if (source !== 'base' || !['a', 'b'].includes(child)) throw Error('fixture mismatch')
    return { entries: 2, matched: true }
  }
  async start(
    bot: string,
    chat: string | undefined,
    text: string,
    id: string,
    _guard?: () => void,
    _replay?: Job['replay'],
    subject?: string
  ) {
    this.calls.push({ bot, chat, text, id, subject })
    return { chat: chat || uid(), request: uid() }
  }
  async poll(t: Topic, j: Job) {
    return this.status
  }
  async current(t: Topic, q: Question) {
    return this.valid
  }
  async relay(t: Topic, q: Question, answer: string, nonce: string, job: string) {
    this.answers.push(answer)
    return { chat: t.chat!, request: uid() }
  }
  async confirmed(t: Topic, q: Question, nonce: string) {
    return this.done
  }
  inspectChat?: BotPort['inspectChat']
  listNeedsYou?: BotPort['listNeedsYou']
  showItem?: BotPort['showItem']
}
export class IO implements Transport {
  reads: string[] = []
  sends: {
    m: Incoming
    body: Card | string | Attachment
    key: string
    id: string
    thread?: string
    replyInThread?: boolean
  }[] = []
  chatSends: {
    chatId: string
    body: Card | string | Attachment
    key: string
    id: string
    mentions?: { openId: string; name?: string }[]
  }[] = []
  directSends: { openId: string; body: Card | string | Attachment; key: string; id: string; room: string }[] = []
  edits: { id: string; body: Card }[] = []
  reactions: string[] = []
  rows: Msg[] = []
  cardkit?: Transport['cardkit']
  roomName?: (room: string) => Promise<string | undefined>
  resolveBotName?: Transport['resolveBotName']
  pollRoomBotMessages?: Transport['pollRoomBotMessages']
  fetchMessage?: Transport['fetchMessage']
  upload?: Transport['upload']
  async react(m: Incoming, emoji: string) {
    this.reactions.push(emoji)
  }
  async reply(
    m: Incoming,
    body: Card | string | Attachment,
    key: string,
    opts?: { replyInThread?: boolean }
  ) {
    const id = uid()
    const replyInThread = opts?.replyInThread !== false
    const parentThread = m.parent ? this.sends.find((x) => x.id === m.parent)?.thread : undefined
    const thread = replyInThread ? m.thread || parentThread || 'th-' + (m.root || m.id) : undefined
    this.sends.push({ m, body, key, id, thread, replyInThread })
    return { id, thread }
  }
  async sendMessage(
    chatId: string,
    body: Card | string | Attachment,
    key: string,
    opts?: { mentions?: { openId: string; name?: string }[] }
  ) {
    const id = uid()
    this.chatSends.push({ chatId, body, key, id, ...(opts?.mentions ? { mentions: opts.mentions } : {}) })
    return { id, room: chatId }
  }
  async sendDirect(openId: string, body: Card | string | Attachment, key: string) {
    const id = uid()
    const room = 'dm-' + openId
    this.directSends.push({ openId, body, key, id, room })
    return { id, room }
  }
  async patch(id: string, body: Card) {
    this.edits.push({ id, body })
  }
  async history(m: Incoming, thread: boolean, after: number, limit: number) {
    this.reads.push([thread ? 'thread' : 'room', after, limit].join(':'))
    return this.rows
  }
  async read(m: Incoming, id: string) {
    this.reads.push(id)
    return this.rows
  }
  async file(id: string, r: Resource) {
    return Buffer.from('report')
  }
}
export function fixture(
  s = config(),
  opts?: { managedIds?: () => ReadonlySet<string>; clock?: () => number }
) {
  const db = new Store(s, async () => {}),
    bot = new Bot(),
    io = new IO(),
    engine = new Engine(db, bot, io, undefined, opts?.managedIds, opts?.clock)
  const ticks = async (n = 1) => {
    for (let i = 0; i < n; i++) await engine.tick()
  }
  return {
    engine,
    db,
    bot,
    io,
    ticks,
    state: () => db.state,
    jobs: () => Object.values(db.state.jobs),
    cards: () => Object.values(db.state.cards)
  }
}
export function testHost() {
  const storage = new Map<string, any>(),
    secrets = new Map<string, string>()
  const store = (m: Map<string, any>) => ({
    get: async (k: string) => m.get(k) ?? null,
    set: async (k: string, v: any) => {
      m.set(k, v)
    },
    delete: async (k: string) => {
      m.delete(k)
    }
  })
  return {
    storage,
    secrets,
    host: {
      storage: store(storage),
      secrets: store(secrets),
      host: { call: async () => ({ status: 'os-keyring' }) },
      panels: { post() {} }
    } as any
  }
}
