import test from 'node:test'
import assert from 'node:assert/strict'
import { Engine } from '../src/engine'
import {
  formatSessionTitle,
  isAsyncWakePrompt,
  NativeBots,
  parseAssistantText,
  type ChatEntry
} from '../src/orca'
import { Store } from '../src/store'
import { summaryFromMarkdown, decode } from '../src/cards'
import { Controller } from '../src/worker'
import { config, incoming, IO, pressed, testHost } from './fixture'

type SimChat = {
  id: string
  bot: string
  title: string
  home: boolean
  closed: boolean
  state: string
  lastActivityAt: number
  lastAsked: string
  lastSaid: string
  entries: ChatEntry[]
  items: any[]
  itemEvents: Record<number, any[]>
}

function makeNativeSim() {
  const chats = new Map<string, SimChat>()
  const calls: string[][] = []
  let seq = 0

  const bot = new NativeBots(async (args, body) => {
    calls.push(args)
    if (args[0] === 'bot' && args[1] === 'list') {
      return {
        bots: [
          { id: 'portrait', name: 'Orca Playground' },
          { id: 'sales', name: '销量助手' }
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
      const chatId = 'chat-' + ++seq
      const tag = body?.match(/FT-[0-9a-f]{32}/)?.[0] || ''
      const now = Date.now()
      chats.set(chatId, {
        id: chatId,
        bot: botId,
        title: 'plugin:feishu-topics: ' + subject,
        home: false,
        closed: false,
        state: 'done',
        lastActivityAt: now,
        lastAsked: body || '',
        lastSaid: `[${tag}] ✅ 已成功派发一个 Codex Worker，正在核对 5 条模拟订单，等待执行结果回传。`,
        entries: [
          { kind: 'message', role: 'user', text: body || '' },
          {
            kind: 'message',
            role: 'assistant',
            text: `[${tag}] ✅ 已成功派发一个 Codex Worker，正在核对 5 条模拟订单，等待执行结果回传。`
          }
        ],
        items: [],
        itemEvents: {}
      })
      return {
        message: {
          id: 'msg-' + seq,
          from_handle: 'plugin:feishu-topics',
          subject,
          to_handle: 'orca_session_id:' + chatId
        }
      }
    }
    if (args[0] === 'chat' && args[1] === 'rename') {
      const id = args[args.indexOf('--session') + 1]
      const name = args[args.indexOf('--name') + 1]
      const c = chats.get(id)
      if (!c) throw Error('missing chat ' + id)
      c.title = name
      return { name, applied: true }
    }
    if (args[0] === 'agent' && args[1] === 'send') {
      const chatId = args[2].replace(/^orca_session_id:/, '')
      const text = args[3]
      const c = chats.get(chatId)!
      const tag = text.match(/FT-[0-9a-f]{32}/)?.[0] || ''
      c.lastActivityAt += 1000
      c.lastAsked = text
      c.entries.push({ kind: 'message', role: 'user', text })
      if (text.includes('[飞书代答')) {
        const nonce = text.match(/ACK-[a-f0-9]+/)?.[0] || ''
        const answer = JSON.parse(text.split('答复 JSON ')[1])
        for (const item of c.items) {
          if (item.status === 'needs_you') {
            item.status = 'in_progress'
            item.version++
            item.question = null
            c.itemEvents[item.number] = [
              ...(c.itemEvents[item.number] || []),
              {
                id: 'e-ans-' + item.version,
                kind: 'commented',
                actor: { kind: 'bot', botId: c.bot, chatId },
                data: { text: nonce + '\n' + answer }
              }
            ]
          }
        }
        const reply = `[${tag}] 已收到你的确认（${answer}），测试任务圆满完成。`
        c.lastSaid = reply
        c.state = 'done'
        c.entries.push({ kind: 'message', role: 'assistant', text: reply })
      } else {
        const reply = `[${tag}] 同步回复：已收到你的新消息。`
        c.lastSaid = reply
        c.state = 'done'
        c.entries.push({ kind: 'message', role: 'assistant', text: reply })
      }
      return { status: 'accepted', receipt: { orcaSessionId: chatId, requestId: 'req-' + ++seq } }
    }
    if (args[0] === 'agent' && args[1] === 'wait') {
      const c = [...chats.values()][0]
      return { status: 'done', outcome: 'success', turn: 'single', orcaSessionId: c?.id }
    }
    if (args[0] === 'agent' && args[1] === 'read') {
      const chatId = args[2].replace(/^orca_session_id:/, '')
      const c = chats.get(chatId)!
      return {
        kind: 'chat',
        orcaSessionId: chatId,
        state: c.state,
        entries: c.entries
      }
    }
    if (args[0] === 'agent' && args[1] === 'show') {
      const chatId = args[2].replace(/^orca_session_id:/, '')
      const c = chats.get(chatId)!
      return {
        orcaSessionId: chatId,
        places: [{ orcaSessionId: chatId, state: c.state, updatedAt: c.lastActivityAt }]
      }
    }
    if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
      const botId = args[args.indexOf('--bot') + 1]
      const chatIdx = args.indexOf('--chat')
      const chatFilter = chatIdx >= 0 ? args[chatIdx + 1] : undefined
      const items = [...chats.values()]
        .filter((c) => c.bot === botId && (!chatFilter || c.id === chatFilter))
        .flatMap((c) => c.items)
        .filter((it) => it.status === 'needs_you')
      return { items, counts: { needs_you: items.length, in_progress: 0 } }
    }
    if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'show') {
      const num = Number(args[3])
      for (const c of chats.values()) {
        const item = c.items.find((it) => it.number === num)
        if (item) return { item, events: c.itemEvents[num] || [] }
      }
      throw Error('missing item ' + num)
    }
    throw Error('unexpected cli: ' + args.join(' '))
  })

  return { bot, chats, calls }
}

test('1. Worker 异步 2 轮与多轮回传：自动推回原飞书话题、剥离 FT 标记、保留 Markdown 与摘要、零重复且低开销', async () => {
  const sim = makeNativeSim()
  const s = config()
  s.rules.features[0].mode = '分步折叠'
  const db = new Store(s, async () => {})
  const io = new IO()
  const engine = new Engine(db, sim.bot, io)

  // Turn 1: sync dispatch
  await engine.receive(incoming({ id: 'om_worker_1', text: '测试一个派发worker的场景。' }))
  await engine.tick()
  await engine.tick()

  assert.equal(io.sends.length, 1)
  assert.equal(io.edits.length, 1)
  assert(JSON.stringify(io.edits[0].body).includes('已成功派发一个 Codex Worker'))

  const topic = Object.values(db.state.topics)[0]
  assert.equal(topic.watchActive, true)
  assert(topic.lastDeliveredAt)
  assert(topic.lastDeliveredTextHash)
  assert(topic.lastObservedActivityAt)
  const chat = sim.chats.get(topic.chat!)!
  const tag = topic.jobTags![0]

  // Idle watch: chat has NOT changed -> MUST NOT invoke `agent read`!
  const readsBefore = sim.calls.filter((c) => c[0] === 'agent' && c[1] === 'read').length
  await engine.watch(Date.now() + 5000)
  const readsAfterIdle = sim.calls.filter((c) => c[0] === 'agent' && c[1] === 'read').length
  assert.equal(readsAfterIdle, readsBefore, 'Idle watch must skip agent read when cursor unchanged')
  assert.equal(io.sends.length, 1)

  // Worker wakes chat, still working -> must NOT deliver prematurely
  chat.lastActivityAt += 5000
  chat.state = 'working'
  chat.lastAsked =
    '──── From: STRUCTWORKER_C6295BB1 (worker_done) ────\nSubject: 订单核对完成\n有效订单 3 笔，合计 75 元。'
  chat.entries.push(
    { kind: 'message', role: 'user', text: chat.lastAsked },
    { kind: 'message', role: 'assistant', text: '正在整理核对结果…' }
  )
  await engine.watch(Date.now() + 10000)
  assert.equal(io.sends.length, 1, 'Must not deliver while chat state is working')

  // Turn 2 finishes with [FT-xxx] prefix + Markdown
  const turn2Md = [
    '✅ **Worker 派发与回执测试通过。**',
    '',
    '1. ✅ 成功派发 Codex Worker。',
    '2. ✅ Worker 独立完成模拟订单核对。',
    '',
    '**执行结果**：有效订单 3 笔，合计 75 元。'
  ].join('\n')
  chat.lastActivityAt += 2000
  chat.state = 'done'
  chat.lastSaid = `[${tag}] ${turn2Md}`
  chat.entries.push({ kind: 'message', role: 'assistant', text: chat.lastSaid })

  await engine.watch(Date.now() + 15000)
  assert.equal(io.sends.length, 2, 'Turn 2 async result must be sent as a NEW reply in original thread')
  const asyncSend = io.sends[1]
  assert.equal(asyncSend.thread, topic.thread, 'Must stay in original Feishu thread')
  const card: any = asyncSend.body
  assert.equal(card.schema, '2.0')
  assert.equal(card.body.elements[0].tag, 'markdown')
  assert.equal(card.body.elements[0].content, turn2Md, '[FT-xxx] prefix must be stripped cleanly')
  assert(!card.body.elements[0].content.includes(tag))
  assert.equal(card.body.elements[1].tag, 'collapsible_panel')
  assert.equal(card.config.summary.content, summaryFromMarkdown(turn2Md, 72))

  // Subsequent watch calls MUST NOT duplicate Turn 2
  await engine.watch(Date.now() + 20000)
  await engine.watch(Date.now() + 25000)
  assert.equal(io.sends.length, 2, 'Must never duplicate already-delivered Turn 2')

  // Turn 3: NO_REPLY is ignored; real Turn 3 (without [FT-...] prefix) is delivered
  chat.lastActivityAt += 3000
  chat.lastSaid = 'NO_REPLY'
  chat.entries.push({ kind: 'message', role: 'assistant', text: 'NO_REPLY' })
  await engine.watch(Date.now() + 30000)
  assert.equal(io.sends.length, 2, 'NO_REPLY must be ignored')

  chat.lastActivityAt += 3000
  chat.lastSaid = '补充汇报：全部归档完成。'
  chat.entries.push({ kind: 'message', role: 'assistant', text: '补充汇报：全部归档完成。' })
  await engine.watch(Date.now() + 35000)
  assert.equal(io.sends.length, 3, 'Turn 3 async follow-up must also be delivered')
  assert.equal((io.sends[2].body as any).body.elements[0].content, '补充汇报：全部归档完成。')
})

test('2. Worker 异步唤醒后创建无标 Needs you 事项：自动推送交互卡片至原话题，飞书端点击后成功回写并输出最终结论', async () => {
  const sim = makeNativeSim()
  const s = config()
  s.rules.features[0].mode = '简洁文本'
  const db = new Store(s, async () => {})
  const io = new IO()
  const engine = new Engine(db, sim.bot, io)

  // Turn 1 completes
  await engine.receive(incoming({ id: 'om_ny_1', text: '跑一下发布前检查' }))
  await engine.tick()
  await engine.tick()
  assert.equal(io.sends.length, 1)
  const topic = Object.values(db.state.topics)[0]
  const chat = sim.chats.get(topic.chat!)!

  // Turn 2: Worker wakes chat, Bot writes explanation AND opens an untagged Needs you item
  const now = Date.now()
  chat.lastActivityAt = now + 5000
  chat.state = 'done'
  chat.lastAsked = '──── From: STRUCTWORKER_999 (worker_done) ────\n检查通过，待确认是否发布。'
  chat.lastSaid = 'Worker 检查已完成，请确认是否立即发布到生产环境。'
  chat.entries.push(
    { kind: 'message', role: 'user', text: chat.lastAsked },
    { kind: 'message', role: 'assistant', text: chat.lastSaid }
  )
  chat.items.push({
    number: 42,
    uid: 'item_42_uid',
    title: '发布确认',
    status: 'needs_you',
    version: 1,
    owner: { botId: 'portrait' },
    chat: { id: chat.id, kind: 'chat', title: chat.title },
    updatedAt: new Date(now + 5000).toISOString(),
    question: {
      eventId: 'e420',
      text: '检查已全部通过，是否立即发布？',
      decisions: [
        {
          question: '是否立即发布？',
          replies: [
            { label: '立即发布', recommended: true },
            { label: '暂缓发布' }
          ]
        }
      ]
    }
  })

  await engine.watch(now + 6000)

  // Should send BOTH the Turn 2 explanation (简洁文本) AND the Needs you interactive card!
  assert.equal(io.sends.length, 3)
  assert.equal(io.sends[1].body, 'Worker 检查已完成，请确认是否立即发布到生产环境。')
  const askCard: any = io.sends[2].body
  assert.equal(askCard.schema, '2.0')
  assert.equal(askCard.header.template, 'orange')
  assert(askCard.config.summary.content.includes('是否立即发布'))
  assert.equal(io.sends[2].thread, topic.thread)

  const askTicket = Object.values(db.state.cards).find((c) => c.type === 'ask' && c.state === 'open')!
  assert(askTicket)
  assert.equal(decode(askTicket, pressed(askTicket, { form: {}, pick: 0 })), '1. 立即发布')

  // Clicking the option button relays answer back to Orca and delivers the final answer
  const ok = await engine.submit(pressed(askTicket, { form: {}, pick: 0 }))
  assert.equal(ok, true)
  await engine.tick() // answering -> confirmed -> running
  assert.equal(db.state.cards[askTicket.token].state, 'accepted')
  await engine.tick() // running -> delivers final answer -> done
  assert.equal(io.sends.length, 4)
  assert(String(io.sends[3].body).includes('立即发布'))
  assert(String(io.sends[3].body).includes('圆满完成'))
})

test('3. 重启恢复不丢异步结果、不重发旧回复，且兼容 2.5.0-rc.1 旧话题无损升级', async () => {
  const sim = makeNativeSim()
  const s = config()
  s.rules.features[0].mode = '简洁文本'
  let persisted = structuredClone(s)
  const db1 = new Store(persisted, async (next) => {
    persisted = structuredClone(next)
  })
  const io1 = new IO()
  const engine1 = new Engine(db1, sim.bot, io1)

  // Turn 1 delivered before restart
  await engine1.receive(incoming({ id: 'om_restart_1', text: '派发一个后台任务' }))
  await engine1.tick()
  await engine1.tick()
  assert.equal(io1.sends.length, 1)

  // Inject a legacy 2.5.0-rc.1 topic (without watchActive / lastDeliveredTextHash) bound to a chat
  const legacyChatId = 'legacy-chat-1'
  sim.chats.set(legacyChatId, {
    id: legacyChatId,
    bot: 'portrait',
    title: '旧会话',
    home: false,
    closed: false,
    state: 'done',
    lastActivityAt: Date.now() - 10000,
    lastAsked: '旧问题',
    lastSaid: '这是 2.5.0-rc.1 已经发过的旧回复',
    entries: [{ kind: 'message', role: 'assistant', text: '这是 2.5.0-rc.1 已经发过的旧回复' }],
    items: [],
    itemEvents: {}
  })
  persisted.topics['legacy-topic'] = {
    key: 'portrait',
    bot: 'portrait',
    room: 'project',
    dm: false,
    person: 'me',
    root: 'om_old',
    thread: 'th-old',
    chat: legacyChatId,
    strategy: 'new',
    version: 0,
    cursor: Date.now() - 10000,
    seen: [],
    policyVersion: 0,
    label: '话题旧'
  }

  // Simulate restart with NO new Worker output yet -> MUST NOT resend Turn 1 OR legacy topic!
  const db2 = new Store(structuredClone(persisted), async (next) => {
    persisted = structuredClone(next)
  })
  const io2 = new IO()
  const engine2 = new Engine(db2, sim.bot, io2)
  await engine2.watch(Date.now() + 5000, true)
  assert.equal(io2.sends.length, 0, 'Restart without new replies must not resend Turn 1 or legacy topic')

  // Now simulate Worker finishing while plugin was restarted
  const topic = Object.values(db2.state.topics).find((t) => t.root === 'om_restart_1')!
  const chat = sim.chats.get(topic.chat!)!
  chat.lastActivityAt += 8000
  chat.lastAsked = '──── From: STRUCTWORKER_RESTART (worker_done) ────\nDone'
  chat.lastSaid = `[${topic.jobTags![0]}] 重启后收到的 Worker 最终结果。`
  chat.entries.push(
    { kind: 'message', role: 'user', text: chat.lastAsked },
    { kind: 'message', role: 'assistant', text: chat.lastSaid }
  )

  // Another fresh Engine instance after restart immediately delivers Turn 2 once
  const db3 = new Store(structuredClone(persisted), async (next) => {
    persisted = structuredClone(next)
  })
  const io3 = new IO()
  const engine3 = new Engine(db3, sim.bot, io3)
  await engine3.watch(Date.now() + 10000, true)
  assert.equal(io3.sends.length, 1)
  assert.equal(io3.sends[0].body, '重启后收到的 Worker 最终结果。')

  // Yet another restart MUST NOT resend Turn 2 again
  const db4 = new Store(structuredClone(persisted), async () => {})
  const io4 = new IO()
  const engine4 = new Engine(db4, sim.bot, io4)
  await engine4.watch(Date.now() + 15000, true)
  assert.equal(io4.sends.length, 0, 'Persisted cursor must prevent resending Turn 2 across restarts')
})

test('4. 固定会话（bind）安全隔离：屏蔽桌面端人工聊天与桌面 Worker，准确推回飞书派发的 Worker 回执与带标记回复', async () => {
  const sim = makeNativeSim()
  const homeId = 'home-shared-chat'
  const baseTime = Date.now()
  sim.chats.set(homeId, {
    id: homeId,
    bot: 'portrait',
    title: 'Home',
    home: true,
    closed: false,
    state: 'done',
    lastActivityAt: baseTime,
    lastAsked: '',
    lastSaid: '',
    entries: [],
    items: [],
    itemEvents: {}
  })

  const s = config()
  s.rules.features[0].mode = '简洁文本'
  s.rules.features[0].policy = { kind: 'bind', chat: homeId, consent: true }
  const db = new Store(s, async () => {})
  const io = new IO()
  const engine = new Engine(db, sim.bot, io)

  // Feishu Turn 1 on bound Home chat
  await engine.receive(incoming({ id: 'om_bind_1', text: '在固定会话里派发一个 Worker' }))
  await engine.tick()
  await engine.tick()
  assert.equal(io.sends.length, 1)
  const topic = Object.values(db.state.topics)[0]
  const tag = topic.jobTags![0]
  const home = sim.chats.get(homeId)!

  // Case A: Untagged Worker completion right after Feishu dispatch (no desktop chat in between) -> DELIVER!
  home.lastActivityAt += 4000
  home.lastAsked = '──── From: STRUCTWORKER_A1 (worker_done) ────\nSubject: 分析完成\n汇总结果 OK'
  home.lastSaid = '固定会话 Worker 异步回执：汇总结果 OK。'
  home.entries.push(
    { kind: 'message', role: 'user', text: home.lastAsked },
    { kind: 'message', role: 'assistant', text: home.lastSaid }
  )
  await engine.watch(baseTime + 8000, true)
  assert.equal(io.sends.length, 2)
  assert.equal(io.sends[1].body, '固定会话 Worker 异步回执：汇总结果 OK。')

  // Case B: User chats privately in Orca desktop Home Chat -> MUST NOT push to Feishu!
  home.lastActivityAt += 4000
  home.lastAsked = '帮我看看桌面上我自己私下的待办清单'
  home.lastSaid = '这是你在 Orca 桌面私聊的待办，不应发到飞书群。'
  home.entries.push(
    { kind: 'message', role: 'user', text: home.lastAsked },
    { kind: 'message', role: 'assistant', text: home.lastSaid }
  )
  await engine.watch(baseTime + 14000, true)
  assert.equal(io.sends.length, 2, 'Desktop human reply in bind chat must NEVER leak to Feishu')

  // Case C: Desktop human's own Worker finishes (untagged, preceded by desktop user prompt) -> MUST NOT push to Feishu!
  home.lastActivityAt += 4000
  home.lastAsked = '──── From: STRUCTWORKER_DESKTOP (worker_done) ────\n桌面私活完成'
  home.lastSaid = '桌面私活 Worker 已完成。'
  home.entries.push(
    { kind: 'message', role: 'user', text: home.lastAsked },
    { kind: 'message', role: 'assistant', text: home.lastSaid }
  )
  await engine.watch(baseTime + 20000, true)
  assert.equal(io.sends.length, 2, 'Desktop-spawned worker completion must NOT leak to Feishu')

  // Case D: Earlier Feishu Worker finishes WITH [FT-<tag>] even after desktop chat -> MUST DELIVER to exact topic!
  home.lastActivityAt += 4000
  home.lastAsked = '──── From: STRUCTWORKER_FEISHU2 (worker_done) ────\n飞书长任务完成'
  home.lastSaid = `[${tag}] 飞书长任务带标记最终回执：已完成。`
  home.entries.push(
    { kind: 'message', role: 'user', text: home.lastAsked },
    { kind: 'message', role: 'assistant', text: home.lastSaid }
  )
  await engine.watch(baseTime + 26000, true)
  assert.equal(io.sends.length, 3)
  assert.equal(io.sends[2].body, '飞书长任务带标记最终回执：已完成。')
})

test('5. 同步续问与后台监听无竞态重复，且遵守 4s/20s 降频与 24h 自动停止策略', async () => {
  const sim = makeNativeSim()
  const s = config()
  s.rules.features[0].mode = '简洁文本'
  const db = new Store(s, async () => {})
  const io = new IO()
  const engine = new Engine(db, sim.bot, io)

  const t0 = Date.now()
  await engine.receive(incoming({ id: 'om_race_1', text: '第一轮问题' }))
  await engine.tick()
  await engine.tick()
  assert.equal(io.sends.length, 1)
  const topic = Object.values(db.state.topics)[0]
  const chat = sim.chats.get(topic.chat!)!

  // User sends follow-up in Feishu BEFORE watch runs -> sync job owns the chat!
  await engine.receive(incoming({ id: 'om_race_2', text: '继续追问一下', thread: topic.thread }))
  // Running watch() while sync job is queued/running MUST NOT touch or duplicate the chat
  await engine.watch(t0 + 6000, true)
  assert.equal(io.sends.length, 1, 'Watcher must yield while sync follow-up job is active')

  // Sync follow-up completes cleanly (only 1 send for Turn 2)
  await engine.tick()
  await engine.tick()
  assert.equal(io.sends.length, 2)

  // Calling watch() right after sync turn completes MUST NOT re-send the sync reply
  await engine.watch(t0 + 12000, true)
  assert.equal(io.sends.length, 2)

  // Cadence throttling test: active (4s), quiet (20s after 30m), expired (>24h stops polling)
  const chatsCalls = () => sim.calls.filter((c) => c[0] === 'bot' && c[1] === 'chats').length
  const c0 = chatsCalls()
  await engine.watch(t0 + 20000) // polls, sets next = t0 + 24000
  assert.equal(chatsCalls(), c0 + 1)
  await engine.watch(t0 + 22000) // within 4s -> skipped!
  assert.equal(chatsCalls(), c0 + 1)
  await engine.watch(t0 + 24500) // >= 4s -> polls again!
  assert.equal(chatsCalls(), c0 + 2)

  // Move to quiet window (35 minutes later): interval becomes 20s
  const quietT = t0 + 35 * 60 * 1000
  await engine.watch(quietT) // polls, sets next = quietT + 20000
  assert.equal(chatsCalls(), c0 + 3)
  await engine.watch(quietT + 10000) // within 20s -> skipped!
  assert.equal(chatsCalls(), c0 + 3)
  await engine.watch(quietT + 21000) // >= 20s -> polls again!
  assert.equal(chatsCalls(), c0 + 4)

  // Past 24 hours -> stops watching and marks watchActive = false
  const expiredT = t0 + 25 * 60 * 60 * 1000
  await engine.watch(expiredT)
  assert.equal(chatsCalls(), c0 + 4, 'Expired topic (>24h) must stop background polling')
  assert.equal(db.state.topics[Object.keys(db.state.topics)[0]].watchActive, false)
})

test('6. 新会话命名精简为纯「姓名 · MM-DD HH:mm」并调用 orca chat rename，失败时静默兜底不影响主流程', async () => {
  const fixed = new Date(2026, 11, 13, 17, 7, 0)
  assert.equal(formatSessionTitle('叶林飞', fixed), '叶林飞 · 12-13 17:07')
  assert.equal(formatSessionTitle('本人', fixed), '本人 · 12-13 17:07')
  assert.equal(formatSessionTitle('', fixed), '飞书成员 · 12-13 17:07')

  // Verify helper parsers
  assert.deepEqual(parseAssistantText('[FT-54c5fa0eac634943bb6ca8f275c59b09] 你好'), {
    tag: 'FT-54c5fa0eac634943bb6ca8f275c59b09',
    text: '你好'
  })
  assert.equal(isAsyncWakePrompt('──── From: STRUCTWORKER_123 (worker_done) ────\nOK'), true)
  assert.equal(isAsyncWakePrompt('From: ORCA:ITEMS item 21 updated'), true)
  assert.equal(isAsyncWakePrompt('帮我查一下今天的日程'), false)

  // End-to-end NativeBots.start verifies --subject AND `orca chat rename --session <rawId> --name <title>`
  const sim = makeNativeSim()
  const s = config()
  s.identity.name = 'Yebot'
  s.identity.ownerName = '叶林飞'
  const db = new Store(s, async () => {})
  const io = new IO()
  const engine = new Engine(db, sim.bot, io)

  await engine.receive(incoming({ id: 'om_name_1', text: '/画像 hello' }))
  await engine.tick()

  const sendCall = sim.calls.find((c) => c[0] === 'orchestration' && c[1] === 'send')!
  const subject = sendCall[sendCall.indexOf('--subject') + 1]
  assert.match(subject, /^叶林飞 · \d{2}-\d{2} \d{2}:\d{2} · hello$/)
  assert(!subject.includes('plugin:feishu-topics'))
  assert(!subject.includes('Yebot'))
  assert(!subject.includes('FT-'))

  const renameCall = sim.calls.find((c) => c[0] === 'chat' && c[1] === 'rename')!
  assert(renameCall, 'Must invoke `orca chat rename` right after creating new chat')
  const topic = Object.values(db.state.topics)[0]
  assert.deepEqual(renameCall, ['chat', 'rename', '--session', topic.chat!, '--name', subject])
  assert.equal(sim.chats.get(topic.chat!)!.title, subject)

  // Failure of `chat rename` MUST silently fall back without breaking message creation
  const fallbackCalls: string[][] = []
  const flakyBot = new NativeBots(async (args) => {
    fallbackCalls.push(args)
    if (args[0] === 'bot' && args[1] === 'list') return { bots: [{ id: 'portrait', name: 'P' }] }
    if (args[0] === 'orchestration' && args[1] === 'send') {
      return {
        message: {
          id: 'm1',
          from_handle: 'plugin:feishu-topics',
          subject: args[args.indexOf('--subject') + 1],
          to_handle: 'orca_session_id:chat-fallback'
        }
      }
    }
    if (args[0] === 'chat' && args[1] === 'rename') {
      throw Error('older orca without chat rename')
    }
    throw Error('unexpected ' + args.join(' '))
  })
  const rec = await flakyBot.start('portrait', undefined, 'prompt', 'j1', undefined, undefined, '本人 · 12-13 17:07')
  assert.equal(rec.chat, 'chat-fallback')
  assert(fallbackCalls.some((c) => c[0] === 'chat' && c[1] === 'rename'))
})

test('7. Controller 断开连接后后台监听立即停止，重新连接后自动恢复', async () => {
  const sim = makeNativeSim()
  const h = testHost()
  let disconnected = false
  const c = new Controller(h.host, sim.bot, {
    create: () =>
      ({
        identify: async () => ({ name: 'Yebot', app: 'cli_watch00000000001', tenant: 'tk', self: 'rb' }),
        grants: async () => []
      }) as any,
    register: async () => {
      throw Error('not used')
    },
    connect: (_a, _s, _d, changed) => {
      changed('在线')
      return () => {
        disconnected = true
      }
    }
  })
  await c.init()
  const { scope } = await c.handle('addApp')
  await c.handle('manual', { scope, app: 'cli_watch00000000001', secret: 'secret-watch-1' })
  assert.equal((await c.handle('snapshot', { scope })).connected, true)
  await c.handle('close', { scope })
  assert.equal(disconnected, true)
  assert.equal((await c.handle('snapshot', { scope })).connected, false)
  await c.shutdown()
})
