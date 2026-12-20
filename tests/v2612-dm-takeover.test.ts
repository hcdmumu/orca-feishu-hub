import test from 'node:test'
import assert from 'node:assert/strict'
import { config, fixture, incoming, IO } from './fixture'
import { Engine } from '../src/engine'
import { Store } from '../src/store'
import { message } from '../src/feishu'
import { NativeBots, marker } from '../src/orca'
import {
  Issue,
  uid,
  type AutoWatchRule,
  type Click,
  type Question
} from '../src/model'

function makeAutoWatchRule(overrides: Partial<AutoWatchRule> = {}): AutoWatchRule {
  return {
    id: 'r_v2612_takeover',
    name: '线上告警接管规则',
    enabled: true,
    chatIds: ['oc_alert_group'],
    senderMode: 'any_external_bot',
    senderIds: [],
    includePatterns: [],
    excludePatterns: [],
    debounceSec: 0,
    cooldownMin: 0,
    escalatePatterns: [],
    maxConcurrent: 2,
    maxPerHour: 60,
    instructionPrompt: '',
    allowLowNoiseReaction: true,
    needsYouToOwnerDm: true,
    ...overrides
  }
}

function rawAlertBotEvent(opts: { chatId?: string; messageId?: string; text: string; time?: number }) {
  return {
    app_id: 'demo',
    tenant_key: 'tenant',
    event_id: 'ev_' + uid(),
    sender: {
      sender_id: { open_id: 'ou_alert_bot' },
      sender_type: 'app',
      tenant_key: 'tenant'
    },
    message: {
      message_id: opts.messageId || 'om_' + uid(),
      chat_id: opts.chatId || 'oc_alert_group',
      chat_type: 'group',
      message_type: 'text',
      content: JSON.stringify({ text: opts.text }),
      create_time: String(opts.time ?? Date.now())
    }
  }
}

test('1. 告警初判（未接管前）正常发往告警群、不发私聊；接管后 deliver() 与 bot-to-bot deliverAsyncReply() 全部只发主人私聊（告警群追加 = 0）', async () => {
  let now = Date.now()
  const s = config()
  s.directory = { groups: [{ id: 'oc_alert_group', name: '生产告警群' }], people: [] }
  s.rules.features[0].mode = '简洁文本'
  s.rules.features[0].autoWatch = [makeAutoWatchRule()]
  const f = fixture(s, { clock: () => now })

  // 1a. Pure triage alert with NO Needs you -> goes ONLY to alert group, NEVER to owner DM
  f.bot.status = { answer: '初判完成：偶发抖动已自动恢复，无需人工介入。', activityAt: now + 500 }
  const benign = message(
    rawAlertBotEvent({ text: '【WARN】瞬时超时抖动', messageId: 'om_benign_1', time: now }),
    'robot',
    { allowAutoWatch: true }
  )!
  await f.engine.receive(benign)
  await f.ticks(3)
  assert.equal(f.io.sends.length, 1, 'Pre-takeover triage must be posted to alert group')
  assert.equal(f.io.sends[0].m.room, 'oc_alert_group')
  assert.equal(f.io.directSends.length, 0, 'Pre-takeover triage must NOT push to owner DM')

  // 1b. Alert with Stage 1 initial triage + DM Needs you card -> Stage 1 goes to group; after owner replies, Turn 2 deliver() & async closure go ONLY to DM!
  now += 5000
  const q: Question = {
    number: 901,
    uid: 'u_901',
    event: 'ev_901',
    version: 1,
    title: 'ClickHouse 写入积压需转交修复',
    body: '【排障简报】ods_orders_rt 写入延迟 18 分钟，建议转交叶小码-数基定位修复。',
    decisions: [{ prompt: '是否立即转交？', options: ['立即转交叶小码-数基', '暂缓处理'], multi: false }]
  }
  f.bot.status = {
    answer: '【初判结论】ods_orders_rt 消费积压 18 分钟，疑似批次过大触发 OOM，已通知负责人决策。',
    question: q,
    activityAt: now + 1000
  }

  const alert2 = message(
    rawAlertBotEvent({ text: '【CRITICAL】ClickHouse 写入积压', messageId: 'om_alert_901', time: now }),
    'robot',
    { allowAutoWatch: true }
  )!
  const jobId = await f.engine.receive(alert2)
  assert(typeof jobId === 'string' && jobId.length > 0)
  await f.ticks(2)

  // Stage 1: alert group received initial triage (sends: 1 -> 2), owner DM received ONLY Needs you card (directSends: 1)
  assert.equal(f.io.sends.length, 2, 'Stage 1 initial triage must be delivered to alert group')
  assert(String(f.io.sends[1].body).includes('ods_orders_rt 消费积压 18 分钟'))
  assert.equal(f.io.directSends.length, 1, 'Owner DM receives ONLY the Needs you decision card before reply')
  const topicKey = f.state().jobs[jobId].topic
  assert.equal(f.state().topics[topicKey].ownerDmMirror, undefined)
  assert.equal(f.state().jobs[jobId].ownerDmOnly, undefined)

  // Owner replies via quote reply in DM to take over
  const askTicket = f.cards().find((c) => c.job === jobId)!
  assert.equal(askTicket.targetDm, true)
  await f.engine.receive(
    incoming({
      id: 'om_owner_quote_901',
      room: f.io.directSends[0].room,
      dm: true,
      actor: 'me',
      parent: askTicket.card!,
      text: '按方案一立即转交叶小码-数基修复',
      time: now + 2000
    })
  )

  // Turn 2: transfer receipt -> ONLY owner DM, alert group sends stays 2 (+0)!
  now += 4000
  f.bot.status = {
    answer: '已转交回执：已派发叶小码-数基修复 ods_orders_rt 写入积压，完成后立即回报。',
    activityAt: now
  }
  await f.ticks(2)

  assert.equal(f.state().jobs[jobId].stage, 'done')
  assert.equal(f.state().jobs[jobId].ownerDmOnly, true)
  assert.equal(f.state().topics[topicKey].ownerDmMirror?.active, true)
  assert.equal(f.io.sends.length, 2, 'deliver() after DM takeover MUST NOT post to alert group')
  assert.equal(f.io.directSends.length, 2, 'deliver() after DM takeover goes ONLY to owner DM')
  assert(String(f.io.directSends[1].body).startsWith('来源群：生产告警群 · [查看原群消息]('))
  assert(String(f.io.directSends[1].body).includes('已转交回执：已派发叶小码-数基修复'))

  // Async bot-to-bot agent mail wake -> deliverAsyncReply() goes ONLY to owner DM, alert group sends stays 2 (+0)!
  const chatId = f.state().topics[topicKey].chat!
  now += 10 * 60_000
  const closureReply = '闭环完成：叶小码-数基已合并修复分支 fix/ch-batch-oom，评审通过，积压已清零。'
  f.bot.chats = async () => [
    {
      id: chatId,
      name: '告警排障会话',
      home: false,
      closed: false,
      lastActivityAt: now,
      lastAsked: '──── From: 叶小码-数基 (worker_done) ────\n已修复并验证通过',
      lastSaid: closureReply
    }
  ]
  f.bot.inspectChat = async () => ({
    state: 'done',
    entries: [
      { kind: 'message', role: 'user', text: '──── From: 叶小码-数基 (worker_done) ────\n已修复并验证通过' },
      { kind: 'message', role: 'assistant', text: closureReply }
    ]
  })

  await f.engine.watch(now + 1000, true)
  assert.equal(f.io.sends.length, 2, 'deliverAsyncReply() after DM takeover MUST NOT post to alert group')
  assert.equal(f.io.directSends.length, 3, 'deliverAsyncReply() after DM takeover goes ONLY to owner DM')
  assert(String(f.io.directSends[2].body).startsWith('来源群：生产告警群 · [查看原群消息]('))
  assert(String(f.io.directSends[2].body).includes('fix/ch-batch-oom'))
})

test('2. 私聊接管中的 job 若发生异常，错误提示只发主人私聊，严禁把「⚠️ 暂时无法处理」贴进告警群', async () => {
  for (const replyMode of ['简洁文本', '分步折叠'] as const) {
    let now = Date.now()
    const s = config()
    s.directory = { groups: [{ id: 'oc_alert_group', name: '核心告警群' }], people: [] }
    s.rules.features[0].mode = replyMode
    s.rules.features[0].autoWatch = [makeAutoWatchRule({ allowLowNoiseReaction: false })]
    const f = fixture(s, { clock: () => now })

    const q: Question = {
      number: 902,
      uid: 'u_902',
      event: 'ev_902',
      version: 1,
      title: '异常路由测试确认',
      decisions: [{ prompt: '继续执行吗？', options: ['执行'], multi: false }]
    }
    f.bot.status = { question: q }

    const trigger = message(
      rawAlertBotEvent({ text: '【P1】触发异常兜底测试', messageId: 'om_err_' + replyMode, time: now }),
      'robot',
      { allowAutoWatch: true }
    )!
    const jobId = await f.engine.receive(trigger)
    assert(typeof jobId === 'string' && jobId.length > 0)
    await f.ticks(2)

    const groupSendsBeforeTakeover = f.io.sends.length
    const groupEditsBeforeTakeover = f.io.edits.length
    const askTicket = f.cards()[0]
    assert.equal(askTicket.targetDm, true)

    assert.equal(
      await f.engine.submit({
        app: 'demo',
        tenant: 'tenant',
        event: uid(),
        actor: 'me',
        room: f.io.directSends[0].room,
        card: askTicket.card!,
        token: askTicket.token,
        dm: true,
        pick: 0,
        form: {}
      }),
      true
    )

    // Tick 1: answering -> confirmed -> running (ownerDmOnly = true)
    await f.ticks(1)
    assert.equal(f.state().jobs[jobId].stage, 'running')
    assert.equal(f.state().jobs[jobId].ownerDmOnly, true)

    // Simulate non-retryable Issue during running
    f.bot.poll = async () => {
      throw new Issue('目标服务超时，请在本机检查')
    }
    await f.ticks(1)

    assert.equal(f.state().jobs[jobId].stage, 'review')
    assert.equal(
      f.io.sends.length,
      groupSendsBeforeTakeover,
      `[${replyMode}] Alert group MUST receive ZERO error messages after DM takeover`
    )
    // Only the DM Needs you card patch is allowed in edits; NO group progress card patch with error!
    const groupErrorEdits = f.io.edits
      .slice(groupEditsBeforeTakeover)
      .filter((e) => e.id !== askTicket.card)
    assert.equal(groupErrorEdits.length, 0, `[${replyMode}] Alert group progress card must NOT be patched with DM-takeover error`)

    assert.equal(f.io.directSends.length, 2, `[${replyMode}] Error notice must be sent to owner DM`)
    const errPayload = JSON.stringify(f.io.directSends[1].body)
    assert(errPayload.includes('核心告警群'))
    assert(errPayload.includes('⚠️ 暂时无法处理：目标服务超时，请在本机检查'))
  }
})

test('3. 复现并修复 wait.turn === "shared" 与陈旧 j.request 误报：答复 Needs you 后可靠等到 Turn 2 新回复并只发主人私聊，同时保持防串话边界', async () => {
  // 3a. Full end-to-end reproduction with real NativeBots:
  // Stage 1 outputs interim triage + opens Needs you -> owner quote-replies DM card ->
  // relay() gets req_relay -> agent wait returns turn: "shared" (AND also test status: "shared") ->
  // first tick still sees Turn 1's old interim text -> MUST skip old text and wait ->
  // next tick sees Turn 2's new [FT-...] reply -> delivers ONLY to owner DM, ZERO group error!
  for (const sharedWaitPayload of [
    { status: 'done', outcome: 'success', turn: 'shared', orcaSessionId: 'chat_shared_903' },
    { status: 'shared', orcaSessionId: 'chat_shared_903' }
  ] as const) {
    let now = Date.now()
    const chatId = 'chat_shared_903'
    let lastJobTag = ''
    let itemVersion = 1
    let itemStatus: 'needs_you' | 'in_progress' = 'needs_you'
    let commentEvents: any[] = []
    let turn2Ready = false
    let waitCalls: string[] = []

    const nativeBot = new NativeBots(async (args, _body) => {
      if (args[0] === 'bot' && args[1] === 'list') {
        return { bots: [{ id: 'portrait', name: '数基运维小助手', paused: false }] }
      }
      if (args[0] === 'bot' && args[1] === 'chats') {
        return {
          chats: [
            {
              id: chatId,
              title: '告警排查会话',
              home: false,
              closed: false,
              lastActivityAt: now
            }
          ]
        }
      }
      if (args[0] === 'orchestration' && args[1] === 'send') {
        return {
          message: {
            id: 'orch_msg_1',
            from_handle: 'plugin:feishu-topics',
            to_handle: 'orca_session_id:' + chatId
          }
        }
      }
      if (args[0] === 'chat' && args[1] === 'rename') return { applied: true }
      if (args[0] === 'agent' && args[1] === 'send') {
        const text = args[3]
        const nonceMatch = text.match(/ACK-[a-f0-9]+/i)
        const ansMatch = text.match(/答复 JSON\s+(.+)$/)
        if (text.includes('[飞书代答') && nonceMatch && ansMatch) {
          const parsedAns = JSON.parse(ansMatch[1])
          itemVersion = 2
          itemStatus = 'in_progress'
          commentEvents = [
            {
              kind: 'commented',
              actor: { kind: 'bot', botId: 'portrait', chatId },
              data: { text: `${nonceMatch[0]}\n${parsedAns}` }
            }
          ]
          return {
            status: 'accepted',
            receipt: { orcaSessionId: chatId, requestId: 'req_relay_shared' }
          }
        }
        return {
          status: 'accepted',
          receipt: { orcaSessionId: chatId, requestId: 'req_other' }
        }
      }
      if (args[0] === 'agent' && args[1] === 'wait') {
        waitCalls.push(args[2])
        return { ...sharedWaitPayload }
      }
      if (args[0] === 'agent' && args[1] === 'read') {
        return {
          kind: 'chat',
          orcaSessionId: chatId,
          state: 'done',
          entries: [
            {
              kind: 'message',
              role: 'assistant',
              text: turn2Ready
                ? `[${lastJobTag}] 已收到指令，已转交叶小码-数基处理，进度将私聊同步。`
                : `[${lastJobTag}] 初判结论：网关 502 异常，疑似上游连接池耗尽。`
            }
          ]
        }
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
        if (itemStatus !== 'needs_you') return { items: [] }
        return {
          items: [
            {
              number: 903,
              uid: 'u_903',
              version: itemVersion,
              status: 'needs_you',
              title: '网关 502 处理确认',
              chat: { id: chatId, kind: 'chat' },
              owner: { botId: 'portrait' },
              question: {
                eventId: 'ev_903',
                text: '请选择处理方案',
                decisions: [{ question: '是否转交修复？', replies: [{ label: '转交叶小码-数基' }] }]
              }
            }
          ]
        }
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'show') {
        return {
          item: {
            number: 903,
            uid: 'u_903',
            version: itemVersion,
            status: itemStatus,
            title: '网关 502 处理确认',
            chat: { id: chatId, kind: 'chat' },
            owner: { botId: 'portrait' },
            question:
              itemStatus === 'needs_you'
                ? {
                    eventId: 'ev_903',
                    text: '请选择处理方案',
                    decisions: [{ question: '是否转交修复？', replies: [{ label: '转交叶小码-数基' }] }]
                  }
                : undefined
          },
          events: commentEvents
        }
      }
      throw new Error('unexpected cli: ' + args.join(' '))
    })

    const s = config()
    s.directory = { groups: [{ id: 'oc_alert_group', name: '网关告警群' }], people: [] }
    s.rules.features[0].mode = '简洁文本'
    s.rules.features[0].autoWatch = [makeAutoWatchRule()]
    const db = new Store(s, async () => {})
    const io = new IO()
    const engine = new Engine(db, nativeBot, io, undefined, undefined, () => now)

    const trigger = message(
      rawAlertBotEvent({ text: '【CRITICAL】网关 502 告警', messageId: 'om_gw_502', time: now }),
      'robot',
      { allowAutoWatch: true }
    )!
    const jobId = await engine.receive(trigger)
    assert(typeof jobId === 'string' && jobId.length > 0)
    lastJobTag = marker(jobId)

    // Tick 1: queued -> creating -> verifying -> running
    await engine.tick()
    // Tick 2: running -> delivers Stage 1 interim to alert group + sends Needs you card to owner DM -> stage: asking
    await engine.tick()
    assert.equal(db.state.jobs[jobId].stage, 'asking')
    assert.equal(io.sends.length, 1, 'Stage 1 triage goes to alert group')
    assert(String(io.sends[0].body).includes('初判结论：网关 502 异常'))
    assert.equal(io.directSends.length, 1, 'Needs you card pushed to owner DM')

    const askTicket = Object.values(db.state.cards).find((c) => c.job === jobId)!
    // Owner quote-replies DM Needs you card (reproducing the 22:21:31 live scenario)
    await engine.receive(
      incoming({
        id: 'om_dm_quote_222131',
        room: io.directSends[0].room,
        dm: true,
        actor: 'me',
        parent: askTicket.card!,
        text: '转交叶小码-数基修复',
        time: now + 1000
      })
    )
    assert.equal(db.state.jobs[jobId].stage, 'answering')
    assert.equal(db.state.jobs[jobId].request, 'req_relay_shared')

    // Tick 3: answering -> confirmed -> running (ownerDmOnly = true, interimHash PRESERVED!)
    await engine.tick()
    assert.equal(db.state.jobs[jobId].stage, 'running')
    assert.equal(db.state.jobs[jobId].answerBy, 'me')
    assert.equal(db.state.jobs[jobId].ownerDmOnly, true)
    assert(db.state.jobs[jobId].interimHash, 'interimHash must be preserved across answering -> running')

    // Tick 4: wait returns shared, agent read still shows Turn 1 interim text -> MUST NOT error and MUST NOT re-send Turn 1!
    await engine.tick()
    assert.equal(db.state.jobs[jobId].stage, 'running', 'Must stay running waiting for Turn 2 new reply')
    assert.equal(io.sends.length, 1, 'MUST NOT emit any error or duplicate message to alert group')
    assert.equal(io.directSends.length, 1, 'MUST NOT prematurely send Turn 1 text to owner DM')
    assert(waitCalls.includes('req_relay_shared'))

    // Tick 5: Turn 2 finishes with genuinely new [FT-...] reply -> wait still returns shared -> delivers ONLY to owner DM!
    turn2Ready = true
    await engine.tick()
    assert.equal(db.state.jobs[jobId].stage, 'done')
    assert.equal(io.sends.length, 1, 'Alert group stays clean with ONLY Stage 1 triage')
    assert.equal(io.directSends.length, 2, 'Owner DM receives Turn 2 transfer receipt')
    assert(String(io.directSends[1].body).startsWith('来源群：网关告警群 · [查看原群消息]('))
    assert(String(io.directSends[1].body).includes('已收到指令，已转交叶小码-数基处理'))
  }

  // 3b. Stale j.request from Turn 1 is cleared when transitioning through asking -> running (e.g. desktop answer / !current)
  //     and before forward() writes relay request, so poll() NEVER fails on a stale pre-Needs-you request!
  {
    let now = Date.now()
    const chatId = 'chat_stale_req_904'
    let reqCounter = 0
    let questionActive = true
    const waitedReqIds: string[] = []
    let lastJobTag = ''

    const nativeBot = new NativeBots(async (args) => {
      if (args[0] === 'bot' && args[1] === 'list') {
        return { bots: [{ id: 'portrait', name: '商品画像', paused: false }] }
      }
      if (args[0] === 'bot' && args[1] === 'chats') {
        return { chats: [{ id: chatId, title: '固定会话', home: false, closed: false, lastActivityAt: now }] }
      }
      if (args[0] === 'agent' && args[1] === 'send') {
        return { status: 'accepted', receipt: { orcaSessionId: chatId, requestId: 'req_' + ++reqCounter } }
      }
      if (args[0] === 'agent' && args[1] === 'wait') {
        waitedReqIds.push(args[2])
        // Stale req_1 would fail if ever waited after desktop answer!
        if (args[2] === 'req_1') {
          return { status: 'done', outcome: 'success', turn: 'shared', orcaSessionId: chatId }
        }
        return { status: 'done', outcome: 'success', turn: 'single', orcaSessionId: chatId }
      }
      if (args[0] === 'agent' && args[1] === 'read') {
        return {
          kind: 'chat',
          orcaSessionId: chatId,
          state: 'done',
          entries: [
            {
              kind: 'message',
              role: 'assistant',
              text: questionActive
                ? `[${lastJobTag}] 等待桌面确认中…`
                : `[${lastJobTag}] 桌面确认后已继续完成处理。`
            }
          ]
        }
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
        if (!questionActive) return { items: [] }
        return {
          items: [
            {
              number: 904,
              uid: 'u_904',
              version: 1,
              status: 'needs_you',
              title: '桌面确认测试',
              chat: { id: chatId, kind: 'chat' },
              owner: { botId: 'portrait' },
              question: {
                eventId: 'ev_904',
                text: '是否继续？',
                decisions: [{ question: '是否继续？', replies: [{ label: '继续' }] }]
              }
            }
          ]
        }
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'show') {
        return {
          item: {
            number: 904,
            uid: 'u_904',
            version: questionActive ? 1 : 2,
            status: questionActive ? 'needs_you' : 'in_progress',
            title: '桌面确认测试',
            chat: { id: chatId, kind: 'chat' },
            owner: { botId: 'portrait' },
            question: questionActive
              ? {
                  eventId: 'ev_904',
                  text: '是否继续？',
                  decisions: [{ question: '是否继续？', replies: [{ label: '继续' }] }]
                }
              : undefined
          },
          events: []
        }
      }
      throw new Error('unexpected cli: ' + args.join(' '))
    })

    const s = config()
    s.rules.features[0].mode = '简洁文本'
    s.rules.features[0].policy = { kind: 'bind', chat: chatId, consent: true }
    const db = new Store(s, async () => {})
    const io = new IO()
    const engine = new Engine(db, nativeBot, io, undefined, undefined, () => now)

    const jobId = await engine.receive(incoming({ id: 'om_stale_1', room: 'project', text: '处理任务', time: now }))
    assert(typeof jobId === 'string' && jobId.length > 0)
    lastJobTag = marker(jobId)

    // Override first wait during running to be single so job enters asking cleanly with j.request = 'req_1'
    let firstTurnDone = false
    const origCall = (nativeBot as any).call
    ;(nativeBot as any).call = async (args: string[], body?: string) => {
      if (args[0] === 'agent' && args[1] === 'wait' && args[2] === 'req_1' && !firstTurnDone) {
        firstTurnDone = true
        return { status: 'done', outcome: 'success', turn: 'single', orcaSessionId: chatId }
      }
      return origCall(args, body)
    }

    await engine.tick() // queued -> creating -> verifying -> running (j.request = 'req_1')
    await engine.tick() // running -> asking
    assert.equal(db.state.jobs[jobId].stage, 'asking')
    assert.equal(db.state.jobs[jobId].request, 'req_1')

    // User answers directly in Orca desktop -> question no longer active -> asking -> running MUST clear stale j.request!
    questionActive = false
    await engine.tick() // asking -> running (clears stale j.request!)
    assert.equal(db.state.jobs[jobId].stage, 'running')
    assert.equal(db.state.jobs[jobId].request, undefined, 'Stale pre-Needs-you j.request must be cleared')

    await engine.tick() // running -> delivers new Turn 2 reply without calling wait on stale req_1!
    assert.equal(db.state.jobs[jobId].stage, 'done')
    assert.equal(waitedReqIds.length, 0, 'Must NOT call agent wait on stale req_1 after asking -> running')
    assert(io.sends.some((x) => x.body === '桌面确认后已继续完成处理。'))
  }

  // 3c. Security anti-crosstalk guardrails MUST remain intact:
  //     - Wrong orcaSessionId is STILL rejected even with answerBy
  //     - Failed outcome is STILL rejected even with answerBy
  //     - Normal follow-up (!answerBy) with turn: "shared" is STILL rejected
  {
    const topic: any = { chat: 'chat_sec', bot: 'portrait', dm: false, seen: [], cursor: 0, room: 'project' }
    const makeBot = (waitRes: any) =>
      new NativeBots(async (args) => {
        if (args[0] === 'bot' && args[1] === 'list')
          return { bots: [{ id: 'portrait', name: '商品画像', paused: false }] }
        if (args[0] === 'bot' && args[1] === 'chats')
          return { chats: [{ id: 'chat_sec', title: 'C', home: false, closed: false }] }
        if (args[0] === 'agent' && args[1] === 'wait') return waitRes
        throw new Error('should reject before agent read')
      })

    const answeredJob: any = {
      id: uid(),
      topic: 't1',
      input: incoming(),
      stage: 'running',
      start: Date.now(),
      request: 'req_1',
      answerBy: 'me'
    }
    await assert.rejects(
      makeBot({ status: 'done', outcome: 'success', turn: 'shared', orcaSessionId: 'WRONG_CHAT' }).poll(
        topic,
        answeredJob
      ),
      /该轮归属或状态未确认/
    )
    await assert.rejects(
      makeBot({ status: 'done', outcome: 'error', turn: 'shared', orcaSessionId: 'chat_sec' }).poll(
        topic,
        answeredJob
      ),
      /该轮归属或状态未确认/
    )
    await assert.rejects(
      makeBot({ status: 'shared', outcome: 'error', orcaSessionId: 'chat_sec' }).poll(
        topic,
        answeredJob
      ),
      /该轮归属或状态未确认/
    )

    const normalJob: any = { ...answeredJob, answerBy: undefined }
    await assert.rejects(
      makeBot({ status: 'done', outcome: 'success', turn: 'shared', orcaSessionId: 'chat_sec' }).poll(
        topic,
        normalJob
      ),
      /该轮归属或状态未确认/
    )
  }
})

test('4. 边界保护：私聊接管后，若原告警群有人主动 @Bot 追问同话题，新任务回原群并关闭 ownerDmMirror，再次触发私聊 Needs you 后可重新接管', async () => {
  let now = Date.now()
  const s = config()
  s.directory = { groups: [{ id: 'oc_alert_group', name: '线上告警群' }], people: [] }
  s.rules.features[0].mode = '简洁文本'
  s.rules.features[0].groups = [] // allow group @ in oc_alert_group too
  s.rules.features[0].memberAccessMode = 'owner_and_group_members'
  s.rules.features[0].autoWatch = [makeAutoWatchRule()]
  const f = fixture(s, { clock: () => now })

  // Step 1: Alert triggers Needs you -> owner replies in DM -> DM takeover active
  const q1: Question = {
    number: 910,
    uid: 'u_910',
    event: 'ev_910',
    version: 1,
    title: '初轮告警确认',
    decisions: [{ prompt: '处理方案', options: ['转交修复'], multi: false }]
  }
  f.bot.status = {
    answer: '初判结论：数据库连接数打满。',
    question: q1,
    activityAt: now + 500
  }
  const trigger = message(
    rawAlertBotEvent({ text: '【CRITICAL】DB 连接打满', messageId: 'om_db_root', time: now }),
    'robot',
    { allowAutoWatch: true }
  )!
  const job1 = await f.engine.receive(trigger)
  assert(typeof job1 === 'string' && job1.length > 0)
  await f.ticks(2)

  assert.equal(f.io.sends.length, 1, 'Stage 1 initial triage sent to alert group')
  const topicKey = f.state().jobs[job1].topic
  const threadId = f.io.sends[0].m.thread || f.state().topics[topicKey].thread
  const ask1 = f.cards().find((c) => c.job === job1)!

  assert.equal(
    await f.engine.submit({
      app: 'demo',
      tenant: 'tenant',
      event: uid(),
      actor: 'me',
      room: f.io.directSends[0].room,
      card: ask1.card!,
      token: ask1.token,
      dm: true,
      pick: 0,
      form: {}
    }),
    true
  )
  now += 2000
  f.bot.status = { answer: '已转交数据库值班处理。', activityAt: now }
  await f.ticks(2)

  assert.equal(f.state().topics[topicKey].ownerDmMirror?.active, true)
  assert.equal(f.io.sends.length, 1, 'Transfer receipt stays in DM only')
  assert.equal(f.io.directSends.length, 2)

  // Step 2: A human colleague explicitly @Bot in the SAME alert group topic -> resets ownerDmMirror.active = false & job2.ownerDmOnly = false
  now += 10_000
  f.bot.status = { answer: '当前主库连接数已回落至 42%，业务已恢复正常。', activityAt: now + 1000 }
  const job2 = await f.engine.receive(
    incoming({
      id: 'om_group_human_followup',
      room: 'oc_alert_group',
      dm: false,
      actor: 'colleague_1',
      at: true,
      root: 'om_db_root',
      thread: threadId,
      text: '现在主库连接数降下来了吗？',
      time: now
    })
  )
  assert(typeof job2 === 'string' && job2.length > 0)
  assert.equal(f.state().jobs[job2].topic, topicKey, 'Follow-up reuses the same topic')
  assert.equal(f.state().jobs[job2].ownerDmOnly, false, 'New human @Bot job must have ownerDmOnly=false')
  assert.equal(
    f.state().topics[topicKey].ownerDmMirror?.active,
    false,
    'New human @Bot in group must deactivate ownerDmMirror'
  )

  await f.ticks(3)
  assert.equal(f.state().jobs[job2].stage, 'done')
  assert.equal(f.io.sends.length, 2, 'Human @Bot follow-up reply MUST go back to the group')
  assert.equal(f.io.sends[1].m.room, 'oc_alert_group')
  assert.equal(f.io.sends[1].body, '当前主库连接数已回落至 42%，业务已恢复正常。')
  assert.equal(f.io.directSends.length, 2, 'Human @Bot follow-up reply MUST NOT go to owner DM')

  // Subsequent async reply after human @Bot follow-up also goes to group (not DM) while ownerDmMirror is inactive
  const chatId = f.state().topics[topicKey].chat!
  now += 60_000
  f.bot.chats = async () => [
    {
      id: chatId,
      name: 'DB 告警会话',
      home: false,
      closed: false,
      lastActivityAt: now,
      lastSaid: '复核通知：慢查询告警已全部解除。'
    }
  ]
  f.bot.inspectChat = async () => ({
    state: 'done',
    entries: [{ kind: 'message', role: 'assistant', text: '复核通知：慢查询告警已全部解除。' }]
  })
  await f.engine.watch(now + 1000, true)
  assert.equal(f.io.sends.length, 3, 'Async reply after human @Bot stays in group')
  assert.equal(f.io.sends[2].body, '复核通知：慢查询告警已全部解除。')
  assert.equal(f.io.directSends.length, 2, 'Owner DM not disturbed after group human took conversation back')

  // Step 3: Another human @Bot triggers a NEW targetDm Needs you -> owner replies -> smoothly re-enters DM takeover!
  now += 60_000
  const q2: Question = {
    number: 911,
    uid: 'u_911',
    event: 'ev_911',
    version: 1,
    title: '二次扩容确认',
    decisions: [{ prompt: '是否调大连接池上限？', options: ['调大至 500'], multi: false }]
  }
  f.bot.status = { question: q2 }
  const job3 = await f.engine.receive(
    incoming({
      id: 'om_group_human_followup_2',
      room: 'oc_alert_group',
      dm: false,
      actor: 'me',
      at: true,
      root: 'om_db_root',
      thread: threadId,
      text: '顺便评估下要不要把连接池调大',
      time: now
    })
  )
  assert(typeof job3 === 'string' && job3.length > 0)
  await f.ticks(2)

  assert.equal(f.io.directSends.length, 3, 'New targetDm Needs you pushed to owner DM')
  const ask2 = f.cards().find((c) => c.job === job3)!
  assert.equal(
    await f.engine.submit({
      app: 'demo',
      tenant: 'tenant',
      event: uid(),
      actor: 'me',
      room: f.io.directSends[2].room,
      card: ask2.card!,
      token: ask2.token,
      dm: true,
      pick: 0,
      form: {}
    }),
    true
  )
  now += 2000
  f.bot.status = { answer: '已提交连接池上限调大至 500 的变更单。', activityAt: now }
  await f.ticks(2)

  assert.equal(f.state().jobs[job3].ownerDmOnly, true)
  assert.equal(f.state().topics[topicKey].ownerDmMirror?.active, true)
  assert.equal(f.io.sends.length, 3, 'Re-activated DM takeover keeps alert group silent')
  assert.equal(f.io.directSends.length, 4, 'Re-activated DM takeover delivers reply to owner DM')
  assert(String(f.io.directSends[3].body).includes('连接池上限调大至 500'))
})
