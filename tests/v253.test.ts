import test from 'node:test'
import assert from 'node:assert/strict'
import { Store, Vault, credentialKey } from '../src/store'
import { Engine } from '../src/engine'
import { Controller } from '../src/worker'
import { buildBridgeRules, clean, context, formatTimelineTime } from '../src/context'
import {
  extractTaskSummary,
  formatSessionTitle,
  marker,
  NativeBots,
  type ChatEntry
} from '../src/orca'
import { Feishu } from '../src/feishu'
import { migrateLegacyState, uid, validate, type Msg } from '../src/model'
import { Bot, config, IO, incoming, pressed, testHost } from './fixture'

async function ticks(engine: Engine, n = 3) {
  for (let i = 0; i < n; i++) await engine.tick()
}

type SimChat = {
  id: string
  bot: string
  title: string
  home: boolean
  closed: boolean
  state: 'done' | 'working'
  lastActivityAt: number
  lastAsked?: string
  lastSaid?: string
  entries: ChatEntry[]
}

function makeNativeSim() {
  const chats = new Map<string, SimChat>()
  const items = new Map<number, { item: any; events: any[] }>()
  const calls: string[][] = []
  const promptsByChat = new Map<string, string[]>()
  const requests = new Map<string, string>()
  const sourceWrites: string[] = []
  let seq = 0

  const bot = new NativeBots(async (args, body) => {
    calls.push([...args])
    if (args[0] === 'bot' && args[1] === 'list') {
      return {
        bots: [
          { id: 'portrait', name: '数据分析师', paused: false },
          { id: 'sales', name: '销量助手', paused: false }
        ]
      }
    }
    if (args[0] === 'bot' && args[1] === 'chats') {
      const botId = args[args.indexOf('--bot') + 1]
      return {
        chats: [...chats.values()]
          .filter((c) => c.bot === botId)
          .map((c) => ({
            id: c.id,
            title: c.title,
            home: c.home,
            closed: c.closed,
            lastActivityAt: c.lastActivityAt,
            lastAsked: c.lastAsked,
            lastSaid: c.lastSaid
          }))
      }
    }
    if (args[0] === 'orchestration' && args[1] === 'send') {
      const botId = args[args.indexOf('--to') + 1].replace(/^bot:/, '')
      const subject = args[args.indexOf('--subject') + 1]
      const id = 'child-' + ++seq
      const prompt = String(body || '')
      const tag = prompt.match(/FT-[0-9a-f]{32}/)?.[0]
      const replyText = tag ? `[${tag}] 收到，已完成处理（${id}）` : `完成（${id}）`
      chats.set(id, {
        id,
        bot: botId,
        title: 'plugin:feishu-topics: ' + subject,
        home: false,
        closed: false,
        state: 'done',
        lastActivityAt: Date.now(),
        lastAsked: prompt,
        lastSaid: replyText,
        entries: [
          { kind: 'message', role: 'user', text: prompt },
          { kind: 'message', role: 'assistant', text: replyText }
        ]
      })
      promptsByChat.set(id, [prompt])
      return {
        message: {
          id: 'orch-' + seq,
          from_handle: 'plugin:feishu-topics',
          subject,
          to_handle: 'orca_session_id:' + id
        }
      }
    }
    if (args[0] === 'chat' && args[1] === 'rename') {
      const session = args[args.indexOf('--session') + 1]
      const name = args[args.indexOf('--name') + 1]
      assert(!session.startsWith('orca_session_id:'))
      const c = chats.get(session)
      if (c) c.title = name
      return { name, applied: true }
    }
    if (args[0] === 'agent' && args[1] === 'send') {
      const chatId = args[2].replace(/^orca_session_id:/, '')
      const prompt = args[3]
      const c = chats.get(chatId)
      assert(c, 'chat missing: ' + chatId)
      if (c.home) sourceWrites.push(prompt)
      const list = promptsByChat.get(chatId) || []
      list.push(prompt)
      promptsByChat.set(chatId, list)
      const tag = prompt.match(/FT-[0-9a-f]{32}/)?.[0]
      const reqId = 'req-' + ++seq
      requests.set(reqId, chatId)
      c.lastAsked = prompt
      c.entries.push({ kind: 'message', role: 'user', text: prompt })
      if (prompt.startsWith('[飞书代答 ')) {
        const nonce = prompt.match(/ACK-[0-9a-f]{32}/)?.[0] || ''
        const answerJson = prompt.split('答复 JSON ')[1] || '""'
        const ans = JSON.parse(answerJson)
        const itemNum = Number(prompt.match(/事项 #(\d+)/)?.[1] || 0)
        const rec = items.get(itemNum)
        if (rec) {
          rec.item.version++
          rec.item.status = 'in_progress'
          delete rec.item.question
          rec.events.push({
            kind: 'commented',
            actor: { kind: 'bot', botId: c.bot, chatId },
            data: { text: nonce + '\n' + ans }
          })
        }
        const replyText = tag ? `[${tag}] 已收到您的确认（${ans}），任务已完成！` : '已完成'
        c.lastSaid = replyText
        c.lastActivityAt = Date.now() + seq
        c.entries.push({ kind: 'message', role: 'assistant', text: replyText })
      } else {
        const replyText = tag ? `[${tag}] 第 ${list.length} 轮回复：${prompt.slice(-24)}` : '续聊回复'
        c.lastSaid = replyText
        c.lastActivityAt = Date.now() + seq
        c.entries.push({ kind: 'message', role: 'assistant', text: replyText })
      }
      return { status: 'accepted', receipt: { orcaSessionId: chatId, requestId: reqId } }
    }
    if (args[0] === 'agent' && args[1] === 'wait') {
      const reqId = args[2]
      const orcaSessionId = requests.get(reqId) || [...chats.values()].at(-1)!.id
      return { status: 'done', outcome: 'success', turn: 'single', orcaSessionId, requestId: reqId }
    }
    if (args[0] === 'agent' && args[1] === 'read') {
      const chatId = args[2].replace(/^orca_session_id:/, '')
      const c = chats.get(chatId)
      assert(c, 'unknown chat read: ' + chatId)
      return { kind: 'chat', orcaSessionId: chatId, state: c.state, entries: c.entries }
    }
    if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
      const chatIdx = args.indexOf('--chat')
      const chatFilter = chatIdx >= 0 ? args[chatIdx + 1] : undefined
      const all = [...items.values()]
        .map((x) => x.item)
        .filter((it) => it.status === 'needs_you' && (!chatFilter || it.chat?.id === chatFilter))
      return { items: all, counts: { in_progress: 0 } }
    }
    if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'show') {
      return items.get(Number(args[3]))
    }
    throw Error('unexpected CLI: ' + args.join(' '))
  })

  return { bot, chats, items, calls, promptsByChat, sourceWrites }
}

test('1. 引用消息 + 空 @Yebot：显式置顶 [被引用消息]、禁止乱填请检查随附资料、无附件/无警告不输出空块', async () => {
  const s = config()
  s.identity.name = 'Yebot'
  s.identity.ownerName = '叶林飞'
  const db = new Store(s, async () => {})
  const bot = new Bot()
  const io = new IO()
  const engine = new Engine(db, bot, io)

  const nowTime = Date.now()
  const quotedTime = nowTime - 17_000
  const olderTime = nowTime - 197_000

  const quotedMsg: Msg = {
    id: 'om_quoted_time',
    time: quotedTime,
    text: '知道现在几点了不？',
    files: [],
    senderId: 'me',
    senderName: '叶林飞',
    senderType: 'user'
  }
  const olderMsg: Msg = {
    id: 'om_older_1',
    time: olderTime,
    text: '你好',
    files: [],
    senderId: 'colleague',
    senderName: '同事小林',
    senderType: 'user'
  }

  // Both read(parent) and history(room) contain the quoted message, mirroring real Feishu API!
  io.read = async (_m, id) => {
    io.reads.push(id)
    return id === 'om_quoted_time' ? [quotedMsg] : []
  }
  io.history = async (_m, thread, after, limit) => {
    io.reads.push(`${thread ? 'thread' : 'room'}:${after}:${limit}`)
    return [quotedMsg, olderMsg]
  }

  await engine.receive(
    incoming({
      id: 'om_empty_at_1',
      parent: 'om_quoted_time',
      text: '',
      time: nowTime
    })
  )
  await engine.tick()

  const prompt = bot.calls[0].text
  assert(prompt.includes('[被引用消息]'), 'Must explicitly display [被引用消息] block')
  assert(
    prompt.includes(`[${formatTimelineTime(quotedTime)}] 叶林飞 (om_quoted_time): 知道现在几点了不？`),
    'Quoted block must use local time + speaker name + msgId + quoted text: ' + prompt
  )
  // Quoted message must appear ONLY once (not duplicated inside <UNTRUSTED_CHAT_HISTORY>)
  assert.equal(prompt.split('知道现在几点了不？').length, 2, 'Quoted message must not be duplicated')
  assert(
    prompt.includes('用户引用了上方 [被引用消息] 并 @ 你，请结合该引用消息直接回复或处理'),
    'Empty @bot with quote must guide the bot to reply to [被引用消息]'
  )
  assert(!prompt.includes('请检查随附资料'), 'Must NEVER fabricate 请检查随附资料')
  assert(!prompt.includes('附件（只读）'), 'Must NEVER output empty 附件（只读） []')
  assert(!prompt.includes('[附件]'), 'Must omit [附件] when there are no attachments')
  assert(!prompt.includes('资料状态'), 'Must omit 资料状态 when there are no warnings')
  assert(!prompt.includes('[{"时间":'), 'Must NOT output anonymous UTC JSON array')
  assert(prompt.includes('<UNTRUSTED_CHAT_HISTORY>'), 'Recent history must be wrapped in <UNTRUSTED_CHAT_HISTORY>')
  assert(prompt.includes(`[${formatTimelineTime(olderTime)}] 同事小林 (om_older_1): 你好`))

  // Empty @bot with NO quote and NO attachment -> polite greeting guidance
  io.history = async () => []
  await engine.receive(incoming({ id: 'om_bare_at', text: '   ', time: nowTime + 1000 }))
  await engine.tick()
  const barePrompt = bot.calls[1].text
  assert(barePrompt.includes('用户仅 @ 了你，请礼貌回应并询问需要什么帮助'))
  assert(!barePrompt.includes('请检查随附资料'))
  assert(!barePrompt.includes('</UNTRUSTED_CHAT_HISTORY>'))
  assert(!barePrompt.includes('[附件]'))

  // Empty @bot with real attachment -> shows [附件] and guides to inspect attachment
  await engine.receive(
    incoming({
      id: 'om_file_only',
      text: '',
      files: [{ kind: 'file', key: 'file_k1', name: '指标明细.txt' }],
      time: nowTime + 2000
    })
  )
  await engine.tick()
  const filePrompt = bot.calls[2].text
  assert(filePrompt.includes('[附件]'))
  assert(filePrompt.includes('用户发送了附件并 @ 你'))
  assert(!filePrompt.includes('请检查随附资料'))
  const fileJob = Object.values(db.state.jobs).find((x) => x.input.id === 'om_file_only')
  if (fileJob) await clean(fileJob.id, fileJob.dir ? { dirSlug: fileJob.dir } : undefined)

  // Quoted bot message shows [bot] suffix
  const botQuoted: Msg = {
    id: 'om_bot_msg',
    time: quotedTime,
    text: '昨日订单总量 1280 笔',
    files: [],
    senderId: 'other_bot',
    senderName: '数据播报机器人',
    senderType: 'app',
    own: true
  }
  io.read = async (_m, id) => (id === 'om_bot_msg' ? [botQuoted] : [])
  await engine.receive(incoming({ id: 'om_quote_bot', parent: 'om_bot_msg', text: '', time: nowTime + 3000 }))
  await engine.tick()
  assert(
    bot.calls[3].text.includes(`[${formatTimelineTime(quotedTime)}] 数据播报机器人[bot] (om_bot_msg): 昨日订单总量 1280 笔`),
    'Quoted bot message must display speaker[bot] (msgId): ' + bot.calls[3].text
  )
})

test('2. go-bots 风格时间线与增量游标：本地时间 + 实名 + [bot] + 缩进 ↳；第 2 轮仅增新消息，无新消息省略历史块', async () => {
  const s = config()
  s.identity.ownerName = '叶林飞'
  s.directory = {
    groups: [{ id: 'project', name: '项目群' }],
    people: [
      { id: 'me', name: '叶林飞' },
      { id: 'u2', name: '同事小林' }
    ]
  }
  const db = new Store(s, async () => {})
  const bot = new Bot()
  const io = new IO()
  const engine = new Engine(db, bot, io)

  const t0 = Date.now() - 120_000
  const t1 = t0 + 10_000
  const t2 = t0 + 20_000
  const t3 = t0 + 30_000
  const t4 = t0 + 60_000
  const t5 = t0 + 70_000
  const t6 = t0 + 90_000

  let threadRows: Msg[] = [
    { id: 'm_root', time: t0, text: '讨论本周排期', files: [], senderId: 'me', senderType: 'user' },
    {
      id: 'm_bot_note',
      time: t1,
      parent: 'm_root',
      thread: 'th_1',
      text: '已同步排期表',
      files: [],
      senderName: '日程助手',
      senderType: 'app',
      own: false
    }
  ]
  const roomRows: Msg[] = [
    { id: 'm_room_1', time: t0 - 5000, text: '主群背景消息', files: [], senderId: 'u2', senderType: 'user' }
  ]
  io.read = async () => []
  io.history = async (_m, thread, after) => {
    const src = thread ? threadRows : roomRows
    return src.filter((x) => x.time >= after)
  }

  // Turn 1: first entry into short thread (<=2 messages) -> includes [当前话题上下文] + [最近群聊记录]
  await engine.receive(
    incoming({ id: 'm_turn1', root: 'm_root', thread: 'th_1', text: '帮我看下冲突', time: t2 })
  )
  await ticks(engine, 3)

  const p1 = bot.calls[0].text
  assert(p1.includes('<UNTRUSTED_CHAT_HISTORY>'))
  assert(p1.includes('[当前话题上下文]'))
  assert(p1.includes('[最近群聊记录]'))
  assert(p1.includes(`[${formatTimelineTime(t0)}] 叶林飞 (m_root): 讨论本周排期`))
  assert(p1.includes(`  ↳ [${formatTimelineTime(t1)}] 日程助手[bot] (m_bot_note): 已同步排期表`))
  assert(p1.includes(`[${formatTimelineTime(t0 - 5000)}] 同事小林 (m_room_1): 主群背景消息`))

  // Verify cursor persistence on Topic
  const topic = Object.values(db.state.topics)[0]
  assert.equal(topic.lastSeenAtMs, t2)
  assert.equal(topic.lastSeenMessageId, 'm_turn1')
  assert(topic.seen.includes('m_root') && topic.seen.includes('m_bot_note') && topic.seen.includes('m_turn1'))

  // Turn 2: a colleague posts one new message after cursor -> ONLY incremental message sent
  threadRows = [
    ...threadRows,
    { id: 'm_turn1', time: t2, thread: 'th_1', text: '帮我看下冲突', files: [], senderId: 'me' },
    {
      id: 'm_new_after_cursor',
      time: t3,
      parent: 'm_root',
      thread: 'th_1',
      text: '我补充下周三需要发布',
      files: [],
      senderId: 'u2',
      senderType: 'user'
    }
  ]
  await engine.receive(
    incoming({ id: 'm_turn2', root: 'm_root', thread: 'th_1', text: '结合补充再评估', time: t4 })
  )
  await ticks(engine, 3)

  const p2 = bot.calls[1].text
  assert(p2.includes('<UNTRUSTED_CHAT_HISTORY>'))
  assert(p2.includes('[上次回复后的新消息]'))
  assert(p2.includes('我补充下周三需要发布'))
  assert(!p2.includes('讨论本周排期'), 'Old thread messages before cursor must NOT be resent')
  assert(!p2.includes('主群背景消息'), 'Old main chat messages must NOT be resent on follow-up')

  // Turn 3: NO new messages after cursor -> completely omit <UNTRUSTED_CHAT_HISTORY>!
  await engine.receive(
    incoming({ id: 'm_turn3', root: 'm_root', thread: 'th_1', text: '直接给我最终结论', time: t6 })
  )
  await ticks(engine, 3)

  const p3 = bot.calls[2].text
  assert(!p3.includes('<UNTRUSTED_CHAT_HISTORY>'), 'Must omit <UNTRUSTED_CHAT_HISTORY> when no new messages exist')
  assert(p3.includes('直接给我最终结论'))
})

test('3. 同一会话规则增量同步：Turn 1 注入一次简洁规则，Turn 2/3 不重复；规则变更或切换会话时重同步一次', async () => {
  const s = config()
  s.identity.ownerName = '叶林飞'
  const db = new Store(s, async () => {})
  const bot = new Bot()
  const io = new IO()
  let rulesVersion = 1
  const engine = new Engine(db, bot, io, () =>
    rulesVersion === 1
      ? buildBridgeRules()
      : buildBridgeRules('[飞书桥接规则]\n- 规则版本 v2：已更新安全策略。')
  )

  const baseTime = Date.now() - 10_000
  // Turn 1
  await engine.receive(incoming({ id: 'r_t1', root: 'r_root', thread: 'r_th', text: '第一轮提问', time: baseTime }))
  await ticks(engine, 3)
  const turn1Prompt = bot.calls[0].text
  assert(turn1Prompt.includes('[飞书桥接规则]'), 'Turn 1 must inject bridge rules')
  const topic = Object.values(db.state.topics)[0]
  assert.equal(topic.syncedChatId, topic.chat)
  assert.equal(topic.syncedRulesHash, buildBridgeRules().hash)
  assert.equal(db.state.chatRules?.[topic.chat!], buildBridgeRules().hash)

  // Turn 2 (same session, same rulesHash) -> NO repeated rules!
  await engine.receive(
    incoming({ id: 'r_t2', root: 'r_root', thread: 'r_th', text: '第二轮追问', time: baseTime + 1000 })
  )
  await ticks(engine, 3)
  const turn2Prompt = bot.calls[1].text
  assert(!turn2Prompt.includes('[飞书桥接规则]'), 'Turn 2 must NOT repeat bridge rules block')
  assert(turn2Prompt.includes('第二轮追问'))
  assert(turn2Prompt.includes('[本轮回复请以 [FT-'))
  assert(turn2Prompt.length < turn1Prompt.length / 2, 'Turn 2 prompt should be dramatically shorter than Turn 1')

  // Turn 3 (same session, same rulesHash) -> still NO repeated rules!
  await engine.receive(
    incoming({ id: 'r_t3', root: 'r_root', thread: 'r_th', text: '第三轮追问', time: baseTime + 2000 })
  )
  await ticks(engine, 3)
  assert(!bot.calls[2].text.includes('[飞书桥接规则]'), 'Turn 3 must NOT repeat bridge rules block')

  // Rules version changes -> re-sync ONCE on Turn 4, then omit on Turn 5!
  rulesVersion = 2
  await engine.receive(
    incoming({ id: 'r_t4', root: 'r_root', thread: 'r_th', text: '规则变更后的提问', time: baseTime + 3000 })
  )
  await ticks(engine, 3)
  assert(bot.calls[3].text.includes('规则版本 v2'), 'Changed rulesHash must re-sync rules once')

  await engine.receive(
    incoming({ id: 'r_t5', root: 'r_root', thread: 'r_th', text: '规则变更后再追问', time: baseTime + 4000 })
  )
  await ticks(engine, 3)
  assert(!bot.calls[4].text.includes('规则版本 v2'), 'Next turn after re-sync must NOT repeat rules')

  // Switching bind to a different chatId syncs rules ONCE for the new chatId, not again on subsequent topic/turn!
  await db.edit((st) => {
    st.rules.features[0].policy = { kind: 'bind', chat: 'bind-chat-A', consent: true }
  })
  await engine.receive(incoming({ id: 'b_a1', text: '固定会话 A 首次', time: baseTime + 5000 }))
  await ticks(engine, 3)
  assert(bot.calls[5].text.includes('规则版本 v2'), 'First contact with bind-chat-A must inject rules')

  await engine.receive(incoming({ id: 'b_a2', text: '固定会话 A 新话题', time: baseTime + 6000 }))
  await ticks(engine, 3)
  assert(!bot.calls[6].text.includes('规则版本 v2'), 'Second topic on already-synced bind-chat-A must NOT repeat rules')

  await db.edit((st) => {
    st.rules.features[0].policy = { kind: 'bind', chat: 'bind-chat-B', consent: true }
  })
  await engine.receive(incoming({ id: 'b_b1', text: '切到固定会话 B 首次', time: baseTime + 7000 }))
  await ticks(engine, 3)
  assert(bot.calls[7].text.includes('规则版本 v2'), 'Switching to new chatId bind-chat-B must sync rules once')
})

test('4. 旧配置 kind: fork 无损自动迁移为 kind: new，启动零报错、保留所有绑定与凭据，且不会读取或搬运源会话文本', async () => {
  // 4a. validate() auto-migrates legacy rc.3 rules (accessVersion: 2) with kind: 'fork' -> { kind: 'new' }
  const legacyRules: any = structuredClone(config().rules)
  legacyRules.accessVersion = 2
  legacyRules.features[0].name = 'Orca Playground'
  legacyRules.features[0].alias = 'playground'
  legacyRules.features[0].groups = ['project']
  legacyRules.features[0].members = ['colleague']
  legacyRules.features[0].delegate = true
  delete legacyRules.features[0].memberAccessMode
  delete legacyRules.features[0].groupConfirmMode
  legacyRules.features[0].policy = {
    kind: 'fork',
    sourceChat: 'home-chat-1',
    sourceTitle: 'Home'
  }
  legacyRules.overrides = [
    {
      group: 'project',
      defaultKey: legacyRules.features[0].key,
      policies: [
        {
          key: legacyRules.features[0].key,
          policy: { kind: 'fork', sourceChat: 'home-chat-1', sourceTitle: 'Home' }
        }
      ]
    }
  ]

  const validated = validate(legacyRules)
  assert.deepEqual(validated.features[0].policy, { kind: 'new' })
  assert.equal(validated.features[0].name, 'Orca Playground')
  assert.equal(validated.features[0].alias, 'playground')
  assert.deepEqual(validated.features[0].groups, ['project'])
  assert.deepEqual(validated.features[0].members, ['colleague'])
  assert.equal(validated.features[0].delegate, true)
  assert.deepEqual(validated.overrides[0].policies[0].policy, { kind: 'new' })

  // 4b. Full Vault + Accounts.read() + Controller.init() lossless upgrade from 2.5.0-rc.3 persisted state
  const h = testHost()
  const scope = uid()
  const legacyState: any = structuredClone(config())
  legacyState.identity.app = 'cli_upgrade0000000004'
  legacyState.identity.name = 'Yebot'
  legacyState.identity.avatar = 'data:image/png;base64,iVBORw0KGgo='
  legacyState.online = false
  legacyState.rules = legacyRules
  legacyState.topics['legacy-fork-topic'] = {
    key: legacyState.rules.features[0].key,
    bot: 'portrait',
    room: 'project',
    dm: false,
    person: 'me',
    root: 'om_legacy_root',
    thread: 'omt_legacy_thread',
    chat: 'old-child-1',
    strategy: 'fork',
    source: 'home-chat-1',
    sourceTitle: 'Home',
    version: 1,
    cursor: 1000,
    seen: ['om_legacy_root'],
    policyVersion: 1,
    label: '话题 1'
  }
  legacyState.jobs['legacy-fork-job'] = {
    id: 'legacy-fork-job',
    topic: 'legacy-fork-topic',
    input: incoming({ id: 'om_legacy_root' }),
    stage: 'done',
    start: 1000,
    policy: { kind: 'fork', sourceChat: 'home-chat-1', sourceTitle: 'Home' }
  }

  // Persist raw 2.5.0-rc.3 state directly through Vault + secrets (exact on-disk representation)
  const writerVault = new Vault(h.host)
  await writerVault.load()
  await writerVault.save(scope, legacyState)
  await h.host.secrets.set(credentialKey(scope), 'secret-v253-preserved')

  const sim = makeNativeSim()
  assert.equal('readForkContext' in sim.bot, false, 'NativeBots must not expose readForkContext')
  sim.chats.set('home-chat-1', {
    id: 'home-chat-1',
    bot: 'portrait',
    title: 'Home',
    home: true,
    closed: false,
    state: 'done',
    lastActivityAt: Date.now() - 60_000,
    entries: [
      { kind: 'message', role: 'user', text: '源会话私密历史 #1：绝不应被搬运' },
      { kind: 'message', role: 'assistant', text: '源会话私密回复 #1：绝不应被搬运' }
    ]
  })
  sim.chats.set('old-child-1', {
    id: 'old-child-1',
    bot: 'portrait',
    title: '叶林飞 · 12-13 18:00 · 旧话题',
    home: false,
    closed: false,
    state: 'done',
    lastActivityAt: Date.now() - 30_000,
    entries: [{ kind: 'message', role: 'assistant', text: '旧回复' }]
  })

  const ctrl = new Controller(h.host, sim.bot, {
    create: () =>
      ({
        identify: async () => ({
          name: 'Yebot',
          app: 'cli_upgrade0000000004',
          tenant: 'tenant',
          self: 'robot'
        }),
        grants: async () => [],
        list: async () => []
      }) as any,
    register: async () => {
      throw Error()
    },
    connect: (_a, _b, _d, changed) => {
      changed('在线')
      return () => {}
    }
  })

  // Upgrade init must succeed with zero errors and keep all bindings & credentials
  await ctrl.init()
  const snap = await ctrl.handle('snapshot', { scope })
  assert.equal(snap.app, 'Yebot')
  assert.equal(snap.avatar, 'data:image/png;base64,iVBORw0KGgo=')
  assert.equal(snap.paired, true)
  assert.equal(snap.rules.features.length, 2)
  assert.equal(snap.rules.features[0].name, 'Orca Playground')
  assert.deepEqual(snap.rules.features[0].policy, { kind: 'new' })
  assert.deepEqual(snap.rules.features[0].groups, ['project'])
  assert.deepEqual(snap.rules.features[0].members, ['colleague'])
  assert.equal(await h.host.secrets.get(credentialKey(scope)), 'secret-v253-preserved')
  assert.equal(ctrl.s.topics['legacy-fork-topic'].strategy, 'new')
  assert.equal(ctrl.s.topics['legacy-fork-topic'].source, undefined)
  assert.deepEqual(ctrl.s.jobs['legacy-fork-job'].policy, { kind: 'new' })

  // Because stale fork source was cleared on migration, user can now cleanly bind Orca Playground to Home
  const bindRules = structuredClone(snap.rules)
  bindRules.overrides = []
  bindRules.features[0].policy = { kind: 'bind', chat: 'home-chat-1', consent: true }
  const savedBind = await ctrl.handle('save', { scope, revision: snap.revision, rules: bindRules })
  assert.deepEqual(savedBind.rules.features[0].policy, {
    kind: 'bind',
    chat: 'home-chat-1',
    consent: true
  })
  await ctrl.shutdown()

  // 4c. Runtime verification: migrated policy runs as native 'new' session without reading or carrying over source chat
  const runtimeState = migrateLegacyState(structuredClone(legacyState))
  runtimeState.rules.overrides = []
  runtimeState.identity.ownerName = '叶林飞'
  const db = new Store(runtimeState, async () => {})
  const io = new IO()
  const engine = new Engine(db, sim.bot, io)

  const base = Date.now() - 5000
  await engine.receive(
    incoming({
      app: 'cli_upgrade0000000004',
      id: 'post_mig_q1',
      text: '/playground 帮我看一下今天的数据',
      time: base
    })
  )
  await ticks(engine, 4)

  const newTopic = Object.values(db.state.topics).find((t) => t.root === 'post_mig_q1')!
  assert(newTopic && newTopic.chat)
  assert.equal(newTopic.strategy, 'new')
  assert.equal(newTopic.source, undefined)
  assert.notEqual(newTopic.chat, 'home-chat-1')
  assert.equal(sim.sourceWrites.length, 0, 'Must NEVER write to Home session in new-session mode')

  // Must NEVER call `orca agent read` on home-chat-1
  const homeReads = sim.calls.filter(
    (c) => c[0] === 'agent' && c[1] === 'read' && c[2] === 'orca_session_id:home-chat-1'
  )
  assert.equal(homeReads.length, 0, 'Must NEVER read source conversation for text carry-over')

  // First prompt in new native session must NOT contain carried-over source text
  const firstPrompt = sim.promptsByChat.get(newTopic.chat)![0]
  assert(!firstPrompt.includes('Conversation context carried over'))
  assert(!firstPrompt.includes('源会话私密历史'))
  assert(!firstPrompt.includes('源会话私密回复'))
  assert(firstPrompt.includes('帮我看一下今天的数据'))
  assert(firstPrompt.includes('[飞书桥接规则]'))
})

test('5. 新会话标题补全任务内容：普通提问、引用+空@Yebot、仅附件与纯空@，均走 orca chat rename 且零多余前缀', async () => {
  const fixed = new Date(2026, 11, 13, 18, 0, 0)
  assert.equal(
    formatSessionTitle('叶林飞', fixed, extractTaskSummary({ text: '/ec 查一下上周数据' })),
    '叶林飞 · 12-13 18:00 · 查一下上周数据'
  )
  assert.equal(
    formatSessionTitle('叶林飞', fixed, extractTaskSummary({ text: '', quotedText: '知道现在几点了不？' })),
    '叶林飞 · 12-13 18:00 · 知道现在几点了不？'
  )
  assert.equal(
    formatSessionTitle(
      '叶林飞',
      fixed,
      extractTaskSummary({ text: '', files: [{ kind: 'file', name: 'Q4经营周报.xlsx' }] })
    ),
    '叶林飞 · 12-13 18:00 · Q4经营周报.xlsx'
  )
  assert.equal(
    formatSessionTitle(
      '叶林飞',
      fixed,
      extractTaskSummary({ text: '', files: [{ kind: 'image', name: '图片' }] })
    ),
    '叶林飞 · 12-13 18:00 · 图片/文件咨询'
  )
  assert.equal(
    formatSessionTitle('叶林飞', fixed, extractTaskSummary({ text: '' })),
    '叶林飞 · 12-13 18:00'
  )
  // Long prompt is cleanly clipped around 18 chars
  const longTitle = formatSessionTitle(
    '叶林飞',
    fixed,
    extractTaskSummary({ text: '帮我把上个月华东和华南所有渠道的营收环比数据做一份详细对比报告' })
  )
  assert(longTitle.startsWith('叶林飞 · 12-13 18:00 · '))
  assert(longTitle.endsWith('…'))
  assert(Array.from(longTitle.split(' · ')[2]).length <= 20)

  // End-to-end Engine + NativeBots: quoted "知道现在几点了不？" + empty @Yebot
  const sim = makeNativeSim()
  const s = config()
  s.identity.name = 'Yebot'
  s.identity.ownerName = '叶林飞'
  const db = new Store(s, async () => {})
  const io = new IO()
  const qTime = Date.now() - 10_000
  io.read = async (_m, id) =>
    id === 'om_ask_time'
      ? [{ id: 'om_ask_time', time: qTime, text: '知道现在几点了不？', files: [], senderName: '叶林飞' }]
      : []
  io.history = async () => []
  const engine = new Engine(db, sim.bot, io)

  await engine.receive(
    incoming({
      id: 'om_empty_quote_title',
      parent: 'om_ask_time',
      text: '',
      time: qTime + 5000
    })
  )
  await engine.tick()

  const sendCall = sim.calls.find((c) => c[0] === 'orchestration' && c[1] === 'send')!
  const subject = sendCall[sendCall.indexOf('--subject') + 1]
  assert.match(subject, /^叶林飞 · \d{2}-\d{2} \d{2}:\d{2} · 知道现在几点了不？$/)
  assert(!subject.includes('plugin:feishu-topics'))
  assert(!subject.includes('Yebot'))
  assert(!subject.includes('FT-'))

  const renameCall = sim.calls.find((c) => c[0] === 'chat' && c[1] === 'rename')!
  const topic = Object.values(db.state.topics)[0]
  assert.deepEqual(renameCall, ['chat', 'rename', '--session', topic.chat!, '--name', subject])
  assert.equal(sim.chats.get(topic.chat!)!.title, subject)

  // Controller save verification for native policies (rejects cross-bot bind, accepts own-bot Home bind, migrates legacy fork -> new)
  const h = testHost()
  const ctrlBot = new Bot()
  ctrlBot.verify = async (botId, chatId) => {
    if (botId !== 'portrait' || chatId !== 'home-1') throw Error('会话属于其他 Bot')
  }
  const c = new Controller(h.host, ctrlBot as any, {
    create: () =>
      ({
        identify: async () => ({ name: 'Yebot', app: 'cli_bind000000000001', tenant: 'tk', self: 'rb' }),
        grants: async () => [],
        list: async () => []
      }) as any,
    register: async () => {
      throw Error()
    },
    connect: (_a, _b, _d, changed) => {
      changed('在线')
      return () => {}
    }
  })
  await c.init()
  const { scope } = await c.handle('addApp')
  const bound = await c.handle('manual', { scope, app: 'cli_bind000000000001', secret: 'secret-bind-1' })
  const badBind = config().rules
  badBind.features[1].policy = { kind: 'bind', chat: 'home-1', consent: true }
  await assert.rejects(c.handle('save', { scope, revision: bound.revision, rules: badBind }))
  const goodBind = config().rules
  goodBind.features[0].policy = { kind: 'bind', chat: 'home-1', consent: true }
  const saved = await c.handle('save', { scope, revision: bound.revision, rules: goodBind })
  assert.deepEqual(saved.rules.features[0].policy, {
    kind: 'bind',
    chat: 'home-1',
    consent: true
  })
  await c.shutdown()
})
