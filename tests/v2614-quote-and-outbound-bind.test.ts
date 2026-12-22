import test from 'node:test'
import assert from 'node:assert/strict'
import { createConnection } from 'node:net'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import {
  validate,
  effectiveGroupReplyMode,
  uid,
  ref,
  type State,
  type Topic,
  type Job
} from '../src/model'
import { Engine, resolveGroupReplyInThread } from '../src/engine'
import { Feishu } from '../src/feishu'
import { NativeBots, marker, type Run } from '../src/orca'
import { Controller } from '../src/worker'
import { IpcServer, PLUGIN_VERSION } from '../src/ipc'
import { Accounts } from '../src/accounts'
import { credentialKey } from '../src/store'
import { config, fixture, incoming, testHost, Bot } from './fixture'

const execFileAsync = promisify(execFile)

function sendRawIpc(sockPath: string, payload: string): Promise<any> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(sockPath)
    let buf = ''
    socket.on('error', reject)
    socket.on('connect', () => {
      socket.write(payload)
    })
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      const nl = buf.indexOf('\n')
      if (nl !== -1) {
        socket.destroy()
        resolve(JSON.parse(buf.slice(0, nl)))
      }
    })
  })
}

test('1. 数据模型：groupReplyMode 默认 thread、支持 quote 与按群覆盖，旧配置 100% 无损反序列化', () => {
  const s = config()
  const raw: any = structuredClone(s.rules)
  delete raw.features[0].groupReplyMode
  delete raw.features[0].groupReplyModeOverrides

  const parsed = validate(raw)
  assert.equal(parsed.features[0].groupReplyMode, 'thread')
  assert.deepEqual(parsed.features[0].groupReplyModeOverrides, {})
  assert.equal(effectiveGroupReplyMode(parsed.features[0], 'room-a'), 'thread')
  assert.equal(resolveGroupReplyInThread(parsed.features[0], 'room-a'), true)

  raw.features[0].groupReplyMode = 'quote'
  raw.features[0].groupReplyModeOverrides = { 'room-thread': 'thread', 'room-quote': 'quote' }
  const parsed2 = validate(raw)
  assert.equal(parsed2.features[0].groupReplyMode, 'quote')
  assert.equal(resolveGroupReplyInThread(parsed2.features[0], 'room-default'), false)
  assert.equal(resolveGroupReplyInThread(parsed2.features[0], 'room-thread'), true)
  assert.equal(resolveGroupReplyInThread(parsed2.features[0], 'room-quote'), false)
})

test('2. groupReplyMode=quote 与按群覆盖：非话题引用链多轮续接（reply_in_thread=false、t.thread=undefined、s.refs 连续追踪）', async () => {
  const s = config()
  s.rules.features[0].mode = '简洁文本'
  s.rules.features[0].groupReplyMode = 'quote'
  s.rules.features[0].groupReplyModeOverrides = { 'room-thread-override': 'thread' }

  const f = fixture(s)

  // Round 1 in quote-mode group: fresh @Bot -> reply_in_thread: false, t.thread === undefined
  const m1 = incoming({ id: 'om_q1', room: 'room-quote', text: '今天构建状态怎么样？', at: true })
  await f.engine.receive(m1)
  await f.ticks(3)

  assert.equal(f.io.sends.length, 1)
  assert.equal(f.io.sends[0].replyInThread, false)
  assert.equal(f.io.sends[0].thread, undefined)

  const topics = Object.values(f.state().topics)
  assert.equal(topics.length, 1)
  const t1 = topics[0]
  assert.equal(t1.replyInThread, false)
  assert.equal(t1.thread, undefined)
  assert.ok(t1.chat)
  const firstChatId = t1.chat!
  const botReply1Id = f.io.sends[0].id
  const groupTopicKey = f.state().refs[ref(m1, m1.id)]
  assert.ok(groupTopicKey)
  assert.equal(f.state().refs[ref(m1, botReply1Id)], groupTopicKey)

  // Round 2: user Replies to Bot's reply with @Bot -> continues same session, still reply_in_thread: false
  const m2 = incoming({
    id: 'om_q2',
    room: 'room-quote',
    parent: botReply1Id,
    root: m1.id,
    text: '再看下测试覆盖率',
    at: true
  })
  f.bot.status = { answer: '第二轮回复：覆盖率 95%。' }
  await f.engine.receive(m2)
  await f.ticks(3)

  assert.equal(f.io.sends.length, 2)
  assert.equal(f.io.sends[1].replyInThread, false)
  assert.equal(f.io.sends[1].thread, undefined)
  assert.equal(f.bot.calls.length, 2)
  assert.equal(f.bot.calls[1].chat, firstChatId, '引用链第二轮必须续接同一个 Orca Chat')
  const botReply2Id = f.io.sends[1].id
  assert.equal(f.state().refs[ref(m2, botReply2Id)], groupTopicKey)
  assert.equal(f.state().topics[groupTopicKey].thread, undefined)

  // Round 3: user Replies to round-2 Bot reply (only parent set, no root) with @Bot -> still continues!
  const m3 = incoming({
    id: 'om_q3',
    room: 'room-quote',
    parent: botReply2Id,
    text: '把失败用例列一下',
    at: true
  })
  f.bot.status = { answer: '第三轮回复：全部通过。' }
  await f.engine.receive(m3)
  await f.ticks(3)

  assert.equal(f.io.sends.length, 3)
  assert.equal(f.io.sends[2].replyInThread, false)
  assert.equal(f.bot.calls.length, 3)
  assert.equal(f.bot.calls[2].chat, firstChatId, '引用链第三轮仅凭 parent 仍精准续接同一 Chat')

  // Overridden group -> room-thread-override uses reply_in_thread: true
  const mOv = incoming({ id: 'om_ov1', room: 'room-thread-override', text: '这个群用话题', at: true })
  f.bot.status = { answer: '话题模式回复。' }
  await f.engine.receive(mOv)
  await f.ticks(3)

  assert.equal(f.io.sends.length, 4)
  assert.equal(f.io.sends[3].replyInThread, true)
  assert.ok(f.io.sends[3].thread)
  const tOv = f.state().topics[ref(mOv, mOv.id)]
  assert.equal(tOv.replyInThread, true)
  assert.equal(tOv.thread, f.io.sends[3].thread)

  // Existing Feishu thread inside quote-mode group (Rule ①: m.thread non-empty -> replyInThread = true)
  const mInThread = incoming({
    id: 'om_in_th',
    room: 'room-quote',
    thread: 'omt_existing_1',
    root: 'om_th_root',
    text: '我在已有话题框里 @ 你',
    at: true
  })
  f.bot.status = { answer: '保持话题内回复。' }
  await f.engine.receive(mInThread)
  await f.ticks(3)

  assert.equal(f.io.sends.length, 5)
  assert.equal(f.io.sends[4].replyInThread, true)
  assert.equal(f.state().topics[ref(mInThread, 'om_th_root')].replyInThread, true)
})

test('3. 非话题显式 @Bot 门禁：Reply Bot 消息但未 @Bot 严格不触发，加上 @Bot 精准触发；无时间窗热续接', async () => {
  const s = config()
  s.rules.features[0].mode = '简洁文本'
  s.rules.features[0].groupReplyMode = 'quote'
  s.rules.features[0].memberAccessMode = 'owner_and_group_members'

  const f = fixture(s)

  // Establish a quote-mode conversation
  const m1 = incoming({ id: 'om_gate_1', room: 'project', actor: 'me', text: '启动分析', at: true })
  await f.engine.receive(m1)
  await f.ticks(3)
  assert.equal(f.bot.calls.length, 1)
  const chat1 = f.bot.calls[0].chat || Object.values(f.state().topics)[0].chat!
  const botMsgId = f.io.sends[0].id

  // Colleague clicks Reply on Bot's message WITHOUT @Bot -> MUST NOT trigger!
  const noAtColleague = incoming({
    id: 'om_gate_no_at_1',
    room: 'project',
    actor: 'colleague',
    parent: botMsgId,
    root: m1.id,
    text: '我只点了回复没 @ 机器人',
    at: false
  })
  await f.engine.receive(noAtColleague)
  await f.ticks(3)
  assert.equal(f.bot.calls.length, 1, '群友非话题 Reply 未 @Bot 必须静默忽略')
  assert.equal(f.io.sends.length, 1, '未 @Bot 不得发送任何回复或拒绝提示')

  // Owner clicks Reply on Bot's message WITHOUT @Bot -> ALSO MUST NOT trigger!
  const noAtOwner = incoming({
    id: 'om_gate_no_at_2',
    room: 'project',
    actor: 'me',
    parent: botMsgId,
    root: m1.id,
    text: '主人点了回复但没 @ 机器人',
    at: false
  })
  await f.engine.receive(noAtOwner)
  await f.ticks(3)
  assert.equal(f.bot.calls.length, 1, '主人非话题 Reply 未 @Bot 同样不得触发')
  assert.equal(f.io.sends.length, 1)

  // Unauthorized outsider clicks Reply WITHOUT @Bot -> MUST stay silent (no denial hint!)
  s.rules.features[0].memberAccessMode = 'owner_only'
  const noAtOutsider = incoming({
    id: 'om_gate_no_at_3',
    room: 'project',
    actor: 'outsider',
    parent: botMsgId,
    root: m1.id,
    text: '外部人员 Reply 未 @',
    at: false
  })
  await f.engine.receive(noAtOutsider)
  await f.ticks(3)
  assert.equal(f.io.sends.length, 1, '未授权人员非话题 Reply 未 @Bot 不得刷屏拒绝提示')

  // Restore group members access: Colleague clicks Reply WITH @Bot -> triggers and continues chat1!
  s.rules.features[0].memberAccessMode = 'owner_and_group_members'
  const withAt = incoming({
    id: 'om_gate_with_at',
    room: 'project',
    actor: 'colleague',
    parent: botMsgId,
    root: m1.id,
    text: '现在加上了 @Bot',
    at: true
  })
  f.bot.status = { answer: '已收到群友引用追问。' }
  await f.engine.receive(withAt)
  await f.ticks(3)
  assert.equal(f.bot.calls.length, 2)
  assert.equal(f.bot.calls[1].chat, chat1)
  assert.equal(f.io.sends.length, 2)
  assert.equal(f.io.sends[1].replyInThread, false)

  // v2.6.0-rc.20: In group direct-quote mode, directly @Bot without clicking Reply seamlessly continues
  // the per-group shared Orca session (while a different group remains strictly isolated).
  const directFollowup = incoming({
    id: 'om_direct_at_followup',
    room: 'project',
    actor: 'me',
    time: m1.time + 1000,
    text: '不点 Reply 直接 @Bot 续聊',
    at: true
  })
  f.bot.status = { answer: '继续同群共享会话的回复。' }
  await f.engine.receive(directFollowup)
  await f.ticks(3)
  assert.equal(f.bot.calls.length, 3)
  assert.equal(f.bot.calls[2].chat, chat1, '群直接引用模式下群底直接 @Bot 应续接本群专属会话')
  assert.equal(Object.keys(f.state().topics).length, 1)

  const otherGroupMsg = incoming({
    id: 'om_other_group_msg',
    room: 'project-b',
    actor: 'me',
    time: m1.time + 2000,
    text: '另一个群的 @Bot',
    at: true
  })
  f.bot.status = { answer: 'B 群独立会话回复。' }
  await f.engine.receive(otherGroupMsg)
  await f.ticks(3)
  assert.equal(f.bot.calls.length, 4)
  assert.equal(f.bot.calls[3].chat, undefined, '不同群必须严格隔离，新建 B 群专属会话')
  assert.equal(Object.keys(f.state().topics).length, 2)
})

test('4. autoWatch 免 @ 自动监听在 groupReplyMode=quote 下仍强制 reply_in_thread=true', async () => {
  const s = config()
  s.rules.features[0].mode = '简洁文本'
  s.rules.features[0].groupReplyMode = 'quote'
  s.rules.features[0].autoWatch = [
    {
      id: 'aw_alert',
      name: '线上告警监听',
      enabled: true,
      chatIds: ['ops-room'],
      senderMode: 'any_sender',
      senderIds: [],
      includePatterns: ['ERROR'],
      excludePatterns: [],
      debounceSec: 0,
      cooldownMin: 0,
      escalatePatterns: [],
      maxConcurrent: 2,
      maxPerHour: 60,
      instructionPrompt: '',
      allowLowNoiseReaction: false,
      needsYouToOwnerDm: false
    }
  ]

  const f = fixture(s)
  const alertMsg = incoming({
    id: 'om_alert_1',
    room: 'ops-room',
    actor: 'ext_alert_bot',
    isBotSender: true,
    senderType: 'app',
    at: false,
    text: '[ERROR] 支付服务超时'
  })
  await f.engine.receive(alertMsg)
  await f.ticks(3)

  assert.equal(f.io.sends.length, 1)
  assert.equal(f.io.sends[0].replyInThread, true, 'autoWatch 必须始终保持 reply_in_thread=true')
  const awTopic = Object.values(f.state().topics)[0]
  assert.equal(awTopic.replyInThread, true)
  assert.ok(awTopic.thread)
})

test('5. Feishu.reply(replyInThread=false) / CardKit.attach / sendMessage(mentions) 与 sendCard 文案契约', async () => {
  const requests: { url: string; method: string; body: any }[] = []
  const fetcher: typeof fetch = (async (input: any, init?: any) => {
    const url = String(input)
    const method = init?.method || 'GET'
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    requests.push({ url, method, body })
    if (url.includes('tenant_access_token')) {
      return new Response(JSON.stringify({ code: 0, tenant_access_token: 'tok', expire: 7200 }))
    }
    if (url.includes('cardkit/v1/cards')) {
      return new Response(JSON.stringify({ code: 0, data: { card_id: 'card_123' } }))
    }
    if (url.includes('/reply')) {
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            message_id: 'om_reply_' + requests.length,
            chat_id: 'oc_group_1',
            thread_id: body?.reply_in_thread ? 'omt_th_1' : ''
          }
        })
      )
    }
    if (url.includes('im/v1/messages?receive_id_type=chat_id')) {
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            message_id: 'om_send_' + requests.length,
            chat_id: 'oc_group_1'
          }
        })
      )
    }
    return new Response(JSON.stringify({ code: 0, data: {} }))
  }) as any

  const feishu = new Feishu('cli_test0000000001', 'secret', fetcher)
  const m = incoming({ app: 'cli_test0000000001', room: 'oc_group_1', id: 'om_src_1' })

  // reply with replyInThread: false -> sends reply_in_thread: false directly
  const d1 = await feishu.reply(m, '直接引用回复内容', 'key_q1', { replyInThread: false })
  assert.equal(d1.thread, undefined)
  const replyReq1 = requests.find((r) => r.url.includes('/reply'))!
  assert.equal(replyReq1.body.reply_in_thread, false)

  // CardKit attach with replyInThread: false -> sends reply_in_thread: false
  await feishu.cardkit.attach(m, 'card_123', 'key_ck1', { replyInThread: false })
  const replyReqs = requests.filter((r) => r.url.includes('/reply'))
  assert.equal(replyReqs.at(-1)!.body.reply_in_thread, false)

  // sendMessage with mentions -> sends post with at tag (and supports raw <at user_id=...> as text)
  await feishu.sendMessage('oc_group_1', '请帮忙看下 PR #42', 'key_m1', {
    mentions: [{ openId: 'ou_zhangsan', name: '张三' }]
  })
  const sendReq1 = requests.filter((r) => r.url.includes('receive_id_type=chat_id')).at(-1)!
  assert.equal(sendReq1.body.msg_type, 'post')
  const postContent = JSON.parse(sendReq1.body.content)
  assert.equal(postContent.zh_cn.content[0][0].tag, 'at')
  assert.equal(postContent.zh_cn.content[0][0].user_id, 'ou_zhangsan')

  // sendMessage with raw <at user_id="..."> -> sends text directly so Feishu renders mention
  await feishu.sendMessage('oc_group_1', '<at user_id="ou_lisi">李四</at> 请确认发布', 'key_m2')
  const sendReq2 = requests.filter((r) => r.url.includes('receive_id_type=chat_id')).at(-1)!
  assert.equal(sendReq2.body.msg_type, 'text')
  assert.match(JSON.parse(sendReq2.body.content).text, /<at user_id="ou_lisi">李四<\/at>/)

  // sendCard in quote mode shows 「引用回复」 instead of 「原话题」
  const s = config()
  s.rules.fallback = ''
  s.rules.features[0].groupReplyMode = 'quote'
  s.rules.features[1].groupReplyMode = 'quote'
  const f = fixture(s)
  await f.engine.receive(incoming({ id: 'om_choose_q', room: 'project', text: '帮我选一下', at: true }))
  assert.equal(f.io.sends.length, 1)
  assert.equal(f.io.sends[0].replyInThread, false)
  const chooseCardJson = JSON.stringify(f.io.sends[0].body)
  assert.match(chooseCardJson, /引用回复/)
  assert.doesNotMatch(chooseCardJson, /在本话题回复/)
})

test('6. NativeBots 非 Bot 本地会话：verifySession 拒绝纯 terminal、接受 chat；start/poll 跳过 bot chats 与 bot item list', async () => {
  const cliCalls: string[][] = []
  const runStub: Run = async (args) => {
    cliCalls.push(args)
    if (args[0] === 'agent' && args[1] === 'show') {
      const target = args[2]
      if (target === 'orca_session_id:term-only-1') {
        return {
          orcaSessionId: 'term-only-1',
          kind: 'terminal',
          places: [{ orcaSessionId: 'term-only-1', kind: 'terminal', state: 'running' }]
        }
      }
      if (target === 'orca_session_id:local-chat-1') {
        return {
          orcaSessionId: 'local-chat-1',
          kind: 'chat',
          places: [
            {
              orcaSessionId: 'local-chat-1',
              kind: 'chat',
              state: 'idle',
              title: '主仓库开发会话',
              updatedAt: Date.now()
            }
          ]
        }
      }
    }
    if (args[0] === 'agent' && args[1] === 'send') {
      return {
        status: 'accepted',
        receipt: { orcaSessionId: 'local-chat-1', requestId: 'req-local-1' }
      }
    }
    if (args[0] === 'agent' && args[1] === 'wait') {
      return {
        status: 'done',
        outcome: 'success',
        turn: 'single',
        orcaSessionId: 'local-chat-1'
      }
    }
    if (args[0] === 'agent' && args[1] === 'read') {
      return {
        kind: 'chat',
        orcaSessionId: 'local-chat-1',
        state: 'done',
        entries: [
          {
            kind: 'message',
            role: 'assistant',
            text: `[${marker('job-local-1')}] 已查明原因：缓存过期导致。`
          }
        ]
      }
    }
    throw new Error('unexpected CLI call: ' + args.join(' '))
  }

  const bots = new NativeBots(runStub)

  // Pure terminal MUST be rejected with clear message
  await assert.rejects(
    () => bots.verifySession('term-only-1'),
    /仅支持 Chat 模式会话，不支持纯 terminal/
  )

  // Valid local chat session succeeds without calling bot chats
  const info = await bots.verifySession('local-chat-1')
  assert.equal(info.id, 'local-chat-1')
  assert.equal(info.title, '主仓库开发会话')

  // start() & poll() for targetKind === 'session' MUST skip bot chats and bot item list
  const rec = await bots.start(
    '',
    'local-chat-1',
    '测试回流',
    'job-local-1',
    () => {},
    undefined,
    undefined,
    { targetKind: 'session' }
  )
  assert.equal(rec.chat, 'local-chat-1')
  assert.equal(rec.request, 'req-local-1')

  const topic: Topic = {
    key: '',
    bot: '',
    room: 'oc_dev_group',
    dm: false,
    person: 'me',
    root: 'om_out_1',
    chat: 'local-chat-1',
    strategy: 'new',
    version: 1,
    policyVersion: 1,
    cursor: 0,
    seen: [],
    label: '本地会话 1',
    targetKind: 'session',
    replyInThread: false
  }
  const job: Job = {
    id: 'job-local-1',
    topic: 'tk',
    input: incoming({ room: 'oc_dev_group' }),
    stage: 'running',
    start: Date.now(),
    request: 'req-local-1'
  }
  const polled = await bots.poll(topic, job)
  assert.equal(polled.answer, '已查明原因：缓存过期导致。')
  assert.equal(polled.question, undefined)

  assert.equal(
    cliCalls.some((c) => c[0] === 'bot' && c[1] === 'chats'),
    false,
    'targetKind=session 不得调用 bot chats'
  )
  assert.equal(
    cliCalls.some((c) => c[0] === 'bot' && c[1] === 'item'),
    false,
    'targetKind=session 不得调用 bot item list'
  )
})

test('7. Unix Socket IPC 全闭环：鉴权、status、拒绝 terminal、send_and_bind 原子预绑定、群友 Reply+@Bot 精准回流本地会话与只读安全边界、以及 feishu-hub-send.mjs 脚本', async () => {
  const ipcDir = mkdtempSync('/tmp/fh-test-ipc-')
  const { host, secrets } = testHost()
  const scope = uid()
  const s = config()
  s.identity = {
    app: 'cli_ipc0000000000001',
    tenant: 'tenant',
    owner: 'ou_owner',
    self: 'ou_robot',
    name: '研发协作机器人'
  }
  s.directory = {
    groups: [{ id: 'oc_dev_group', name: '核心研发群' }],
    people: [
      { id: 'ou_owner', name: '主人' },
      { id: 'ou_colleague', name: '王工程师' }
    ]
  }
  s.rules.features[0].mode = '简洁文本'
  s.rules.features[0].memberAccessMode = 'owner_and_group_members'
  s.rules.features.forEach((feat) => {
    feat.groups = ['oc_dev_group']
    feat.groupAt = true
  })

  const accounts = new Accounts(host)
  await accounts.read()
  await accounts.save(scope, s)
  await secrets.set(credentialKey(scope), 'test-secret-ipc')

  const sentMessages: { chatId: string; body: any; key: string; opts?: any; id: string }[] = []
  const replyCalls: { m: any; body: any; key: string; opts?: any; id: string }[] = []
  const cliCalls: string[][] = []
  const sentPrompts: string[] = []
  let lastJobTag = ''

  const runStub: Run = async (args) => {
    cliCalls.push(args)
    if (args[0] === 'agent' && args[1] === 'show') {
      const target = args[2]
      if (target === 'orca_session_id:term-bad-99') {
        return {
          orcaSessionId: 'term-bad-99',
          kind: 'terminal',
          places: [{ orcaSessionId: 'term-bad-99', kind: 'terminal', state: 'running' }]
        }
      }
      if (target === 'orca_session_id:sess-dev-42') {
        return {
          orcaSessionId: 'sess-dev-42',
          kind: 'chat',
          places: [
            {
              orcaSessionId: 'sess-dev-42',
              kind: 'chat',
              state: 'idle',
              title: '订单重构开发会话',
              updatedAt: Date.now()
            }
          ]
        }
      }
    }
    if (args[0] === 'agent' && args[1] === 'send') {
      const prompt = args[3]
      sentPrompts.push(prompt)
      const tagMatch = prompt.match(/\[(FT-[0-9a-f]{32})\]/i)
      lastJobTag = tagMatch?.[1] || ''
      return {
        status: 'accepted',
        receipt: { orcaSessionId: 'sess-dev-42', requestId: 'req-dev-1' }
      }
    }
    if (args[0] === 'agent' && args[1] === 'wait') {
      return { status: 'done', outcome: 'success', turn: 'single', orcaSessionId: 'sess-dev-42' }
    }
    if (args[0] === 'agent' && args[1] === 'read') {
      return {
        kind: 'chat',
        orcaSessionId: 'sess-dev-42',
        state: 'done',
        entries: [
          {
            kind: 'message',
            role: 'assistant',
            text: `[${lastJobTag}] 已核对接口文档：新字段默认兼容旧客户端，无需修改现有代码。`
          }
        ]
      }
    }
    if (args[0] === 'bot' && args[1] === 'list') {
      return { bots: [{ id: 'portrait', name: '商品画像' }] }
    }
    throw new Error('unexpected CLI call: ' + args.join(' '))
  }

  let capturedOnMsg: ((e: any) => Promise<void>) | undefined
  const fakeIo: any = {
    identify: async () => ({
      app: 'cli_ipc0000000000001',
      self: 'ou_robot',
      name: '研发协作机器人',
      tenant: 'tenant'
    }),
    grants: async () => null,
    scopeTo() {},
    cacheGroups() {},
    onLog() {},
    roomName: async (room: string) => (room === 'oc_dev_group' ? '核心研发群' : undefined),
    resolveName: async (_r: string, _d: boolean, id: string) =>
      id === 'ou_colleague' ? '王工程师' : undefined,
    senderName: async (m: any) => (m.actor === 'ou_colleague' ? '王工程师' : '主人'),
    react: async () => {},
    history: async () => [],
    read: async (_m: any, id: string) => {
      const found = sentMessages.find((x) => x.id === id)
      return found
        ? [{ id, time: Date.now() - 5000, text: String(found.body), files: [], own: true }]
        : []
    },
    file: async () => Buffer.from(''),
    patch: async () => {},
    sendMessage: async (chatId: string, body: any, key: string, opts?: any) => {
      const id = 'om_outbound_' + (sentMessages.length + 1)
      sentMessages.push({ chatId, body, key, opts, id })
      return { id, room: chatId }
    },
    reply: async (m: any, body: any, key: string, opts?: any) => {
      const id = 'om_reply_' + (replyCalls.length + 1)
      replyCalls.push({ m, body, key, opts, id })
      return { id, thread: opts?.replyInThread === false ? undefined : 'omt_th' }
    }
  }

  const controller = new Controller(host, new NativeBots(runStub), {
    create: () => fakeIo,
    register: async () => {
      throw new Error('unused')
    },
    connect: (_app, _sec, events, changed) => {
      // Intercept dispatcher handler via invoke on raw event later
      capturedOnMsg = async (rawEvent: any) => {
        await (events as any).invoke(rawEvent, { needCheck: false })
      }
      changed('在线')
      return () => {}
    }
  })

  try {
    await controller.init()
    await controller.handle('open', { scope })

    // Pre-create a stale dead socket file to verify safe stale cleanup
    const sockPath = join(ipcDir, 'ipc.sock')
    const tokenPath = join(ipcDir, 'ipc.token')
    writeFileSync(sockPath, 'stale')

    const started = await controller.startIpc(ipcDir)
    assert.equal(started, true)
    assert.equal(controller.ipcStatus().ready, true)

    // Verify permissions: dir 0700, token 0600, sock 0600
    assert.equal(statSync(ipcDir).mode & 0o777, 0o700)
    assert.equal(statSync(tokenPath).mode & 0o777, 0o600)
    assert.equal(statSync(sockPath).mode & 0o777, 0o600)

    const token = readFileSync(tokenPath, 'utf8').trim()
    assert.match(token, /^[0-9a-f]{64}$/)

    // 7a. Wrong token MUST be rejected
    const badAuth = await sendRawIpc(sockPath, JSON.stringify({ token: 'wrong', action: 'status' }) + '\n')
    assert.equal(badAuth.ok, false)
    assert.match(badAuth.error, /鉴权失败/)

    // 7b. status via feishu-hub-send.mjs thin CLI script
    const statusRun = await execFileAsync(
      process.execPath,
      ['scripts/feishu-hub-send.mjs', '--status', '--ipc-dir', ipcDir],
      { timeout: 10000 }
    )
    const statusJson = JSON.parse(statusRun.stdout)
    assert.equal(statusJson.ok, true)
    assert.equal(statusJson.version, PLUGIN_VERSION)
    assert.equal(statusJson.ipcReady, true)
    assert.equal(statusJson.apps.length, 1)
    assert.equal(statusJson.apps[0].appId, 'cli_ipc0000000000001')

    // 7c. send_and_bind rejects pure terminal session
    const badTerm = await sendRawIpc(
      sockPath,
      JSON.stringify({
        token,
        action: 'send_and_bind',
        chatId: 'oc_dev_group',
        sessionId: 'term-bad-99',
        text: '测试纯终端拒绝'
      }) + '\n'
    )
    assert.equal(badTerm.ok, false)
    assert.match(badTerm.error, /仅支持 Chat 模式会话，不支持纯 terminal/)
    assert.equal(sentMessages.length, 0, '拒绝 terminal 时不得发出飞书消息')

    // 7d. send_and_bind rejects unauthorized group outside whitelist
    const badGroup = await sendRawIpc(
      sockPath,
      JSON.stringify({
        token,
        action: 'send_and_bind',
        chatId: 'oc_forbidden_group',
        sessionId: 'sess-dev-42',
        text: '发到未授权群'
      }) + '\n'
    )
    assert.equal(badGroup.ok, false)
    assert.match(badGroup.error, /白名单/)
    assert.equal(sentMessages.length, 0)

    // 7e. send_and_bind via feishu-hub-send.mjs CLI script succeeds & atomically pre-binds Topic
    const sendRun = await execFileAsync(
      process.execPath,
      [
        'scripts/feishu-hub-send.mjs',
        '--ipc-dir',
        ipcDir,
        '--chat',
        'oc_dev_group',
        '--session',
        'orca_session_id:sess-dev-42',
        '--text',
        '订单接口重构 PR 已提测，欢迎评审！',
        '--mention',
        'ou_colleague:王工程师'
      ],
      { timeout: 10000 }
    )
    const sendJson = JSON.parse(sendRun.stdout)
    assert.equal(sendJson.ok, true)
    assert.equal(sendJson.messageId, 'om_outbound_1')
    assert.equal(sendJson.sessionId, 'sess-dev-42')
    assert.equal(sendJson.chatId, 'oc_dev_group')
    assert.equal(sendJson.replyInThread, false)
    assert.equal(sentMessages.length, 1)
    assert.deepEqual(sentMessages[0].opts?.mentions, [{ openId: 'ou_colleague', name: '王工程师' }])

    // Verify atomic Topic & refs state
    const boundTopic = controller.s.topics[sendJson.topicKey]
    assert.ok(boundTopic)
    assert.equal(boundTopic.targetKind, 'session')
    assert.equal(boundTopic.chat, 'sess-dev-42')
    assert.equal(boundTopic.root, 'om_outbound_1')
    assert.equal(boundTopic.thread, undefined)
    assert.equal(boundTopic.replyInThread, false)
    assert.ok(boundTopic.outboundBoundAt)
    assert.equal(boundTopic.outboundApp, 'cli_ipc0000000000001')

    // 7f. Colleague Replies to outbound message WITHOUT @Bot -> MUST NOT trigger!
    const mkFeishuEvent = (id: string, text: string, withAt: boolean) => ({
      schema: '2.0',
      header: {
        event_id: 'ev_' + id,
        app_id: 'cli_ipc0000000000001',
        tenant_key: 'tenant',
        event_type: 'im.message.receive_v1'
      },
      event: {
        sender: {
          sender_type: 'user',
          sender_id: { open_id: 'ou_colleague' },
          tenant_key: 'tenant'
        },
        message: {
          message_id: id,
          chat_id: 'oc_dev_group',
          chat_type: 'group',
          parent_id: 'om_outbound_1',
          root_id: 'om_outbound_1',
          message_type: 'text',
          create_time: String(Date.now()),
          ...(withAt
            ? {
                mentions: [{ id: { open_id: 'ou_robot' }, key: '@_user_1', name: '研发协作机器人' }],
                content: JSON.stringify({ text: '@_user_1 ' + text })
              }
            : {
                content: JSON.stringify({ text })
              })
        }
      }
    })

    await capturedOnMsg!(mkFeishuEvent('om_colleague_no_at', '我没 @ 机器人', false))
    assert.equal(Object.keys(controller.s.jobs).length, 0, '非话题预绑定消息未 @Bot 严禁触发回流')

    // 7g. Colleague Replies WITH @Bot -> routes straight back to sess-dev-42 with <UNTRUSTED_CHAT_HISTORY> & read-only boundary, replies with reply_in_thread: false!
    await capturedOnMsg!(mkFeishuEvent('om_colleague_at', '请问这个字段兼容旧客户端吗？', true))
    assert.equal(Object.keys(controller.s.jobs).length, 1)

    // Drive engine ticks directly via internal engine on the robot entry
    const robotEntry = (controller as any).entries.get(scope)
    await robotEntry.engine.tick()
    await robotEntry.engine.tick()
    await robotEntry.engine.tick()

    assert.equal(sentPrompts.length, 1)
    const reflowPrompt = sentPrompts[0]
    assert.match(reflowPrompt, /\[飞书群回流只读安全边界\]/, '必须包含只读安全边界提示')
    assert.match(reflowPrompt, /核心研发群/, '必须标明来源群名')
    assert.match(reflowPrompt, /王工程师/, '必须标明发信人姓名')
    assert.match(reflowPrompt, /严禁未经主人确认直接修改代码/, '必须严禁未确认改代码/提交/推送')
    assert.match(reflowPrompt, /UNTRUSTED_CHAT_HISTORY/, '必须保留 UNTRUSTED_CHAT_HISTORY 沙箱包装')

    assert.equal(replyCalls.length, 1)
    assert.equal(replyCalls[0].opts?.replyInThread, false, '回流回复必须保持 reply_in_thread: false')
    assert.match(String(replyCalls[0].body), /新字段默认兼容旧客户端/)

    assert.equal(
      cliCalls.some((c) => c[0] === 'bot' && c[1] === 'chats'),
      false,
      '本地会话回流全程跳过 bot chats'
    )
    assert.equal(
      cliCalls.some((c) => c[0] === 'bot' && c[1] === 'item'),
      false,
      '本地会话回流全程跳过 bot item list'
    )

    // 7h. Engine.watch() for targetKind='session' uses inspectChat without bot.chats AND does NOT leak private desktop coding turns!
    const leakedBefore = replyCalls.length
    const sessionTopic = controller.s.topics[sendJson.topicKey]
    sessionTopic.watchActive = true
    let inspectedChat = ''
    const origInspect = robotEntry.bots.inspectChat.bind(robotEntry.bots)
    robotEntry.bots.inspectChat = async (_b: string, chatId: string) => {
      inspectedChat = chatId
      return {
        state: 'done',
        entries: [
          { kind: 'message', role: 'user', text: '帮我把本地私密配置文件重构一下' },
          { kind: 'message', role: 'assistant', text: '这是本地开发的私人回复，绝不能泄露到飞书群' }
        ]
      }
    }
    await robotEntry.engine.watch(Date.now(), true)
    robotEntry.bots.inspectChat = origInspect
    assert.equal(inspectedChat, 'sess-dev-42', 'watch() 对 session 类型走 inspectChat')
    assert.equal(replyCalls.length, leakedBefore, '本地桌面私密对话绝不可外泄到飞书群')

    // 7i. Shutdown cleans up ipc.sock
    await controller.shutdown()
    assert.equal(existsSync(sockPath), false, 'deactivate/shutdown 必须清理 ipc.sock')
  } finally {
    await controller.shutdown().catch(() => {})
    rmSync(ipcDir, { recursive: true, force: true })
  }
})
