import test from 'node:test'
import assert from 'node:assert/strict'
import { config, fixture, incoming, IO } from './fixture'
import { Engine } from '../src/engine'
import { Store } from '../src/store'
import { FeishuApiError, message } from '../src/feishu'
import { marker, NativeBots, readQuestion } from '../src/orca'
import { ticketCard } from '../src/cards'
import { uid, type AutoWatchRule, type Click, type Question, type Ticket, type Topic } from '../src/model'

function makeRule(overrides: Partial<AutoWatchRule> = {}): AutoWatchRule {
  return {
    id: 'r_watch_1',
    name: '告警排障监听',
    enabled: true,
    chatIds: ['oc_watch_1'],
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

function rawBotEvent(opts: { chatId?: string; messageId?: string; text: string; time?: number }) {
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
      chat_id: opts.chatId || 'oc_watch_1',
      chat_type: 'group',
      message_type: 'text',
      content: JSON.stringify({ text: opts.text }),
      create_time: String(opts.time ?? Date.now())
    }
  }
}

test('1. stage === asking 期间 Bot 才输出 [FT-...] 终答：原群立即收到结论、零重复投递、私聊卡片保持待确认且后续回写闭环', async () => {
  const now = Date.now()
  const chatId = 'chat_race_1'
  let turn = 1
  let turn1Finished = false
  let itemAnswered = false
  let lastJobTag = ''
  let relayPrompt = ''

  const itemShowPayload = () => ({
    item: {
      number: 101,
      uid: 'item_101',
      title: '订单接口 500 排障确认',
      status: itemAnswered ? 'in_progress' : 'needs_you',
      version: itemAnswered ? 3 : 2,
      owner: { botId: 'portrait' },
      chat: { id: chatId, kind: 'chat', title: '告警排障' },
      updatedAt: new Date(now).toISOString(),
      question: itemAnswered
        ? null
        : {
            eventId: 'ev_ask_101',
            gist: '【排障简报】订单接口 500 飙升至 12%',
            text: '【排障简报】订单接口 500 飙升至 12%\n- 影响范围：华东区\n- 建议：立即限流降级\n\n请选择处理方案\n- 立即派发修复\n- 仅开启降级',
            decisions: [
              {
                question: '请选择处理方案',
                replies: [
                  { label: '立即派发修复', recommended: true },
                  { label: '仅开启降级' }
                ]
              }
            ]
          }
    },
    events: [
      {
        id: 'ev_ask_101',
        kind: 'commented',
        data: {
          ask: {
            context:
              '【排障简报】订单接口 500 飙升至 12%\n- 影响服务：order-api (ali-sz)\n- 根因定位：Redis 连接池耗尽',
            questions: [
              {
                prompt: '请选择处理方案',
                options: ['立即派发修复', '仅开启降级']
              }
            ]
          }
        }
      },
      ...(itemAnswered
        ? [
            {
              id: 'ev_ack_101',
              kind: 'commented',
              actor: { kind: 'bot', botId: 'portrait', chatId },
              data: { text: relayPrompt.match(/ACK-[a-f0-9]+/)![0] + '\n1. 立即派发修复' }
            }
          ]
        : [])
    ]
  })

  const nativeBot = new NativeBots(async (args) => {
    if (args[0] === 'bot' && args[1] === 'list') return { bots: [{ id: 'portrait', name: '排障助手' }] }
    if (args[0] === 'bot' && args[1] === 'chats') {
      return {
        chats: [
          {
            id: chatId,
            title: '告警排障',
            home: false,
            closed: false,
            lastActivityAt: now + (turn1Finished ? 5000 : 1000),
            lastSaid: turn === 2 ? '修复已派发完成。' : '已定位根因：Redis 连接池耗尽，正在等待主人确认下一步动作。'
          }
        ]
      }
    }
    if (args[0] === 'orchestration' && args[1] === 'send') {
      return {
        message: {
          id: 'msg_1',
          from_handle: 'plugin:feishu-topics',
          to_handle: 'orca_session_id:' + chatId
        }
      }
    }
    if (args[0] === 'chat' && args[1] === 'rename') return { applied: true }
    if (args[0] === 'agent' && args[1] === 'send') {
      const text = args[3]
      if (text.includes('[飞书代答')) {
        relayPrompt = text
        itemAnswered = true
        turn = 2
      }
      return { status: 'accepted', receipt: { orcaSessionId: chatId, requestId: 'req_' + turn } }
    }
    if (args[0] === 'agent' && args[1] === 'wait') {
      return { status: 'done', outcome: 'success', turn: 'single', orcaSessionId: chatId }
    }
    if (args[0] === 'agent' && args[1] === 'read') {
      if (turn === 1 && !turn1Finished) {
        return { kind: 'chat', orcaSessionId: chatId, state: 'working', entries: [] }
      }
      return {
        kind: 'chat',
        orcaSessionId: chatId,
        state: 'done',
        entries: [
          {
            kind: 'message',
            role: 'assistant',
            text:
              turn === 1
                ? `[${lastJobTag}] 已完成初查：Redis 连接池打满导致订单接口 500，已同步关键指标供排查。`
                : `[${lastJobTag}] 已按主人指令派发修复任务，预计 5 分钟内恢复。`
          }
        ]
      }
    }
    if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
      return { items: itemAnswered ? [] : [itemShowPayload().item] }
    }
    if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'show') {
      return itemShowPayload()
    }
    throw Error('unexpected cli ' + args.join(' '))
  })

  const s = config()
  s.directory = { groups: [{ id: 'oc_watch_1', name: '核心告警群' }], people: [] }
  s.rules.features[0].mode = '流式卡片'
  s.rules.features[0].autoWatch = [makeRule()]
  const db = new Store(s, async () => {})
  const io = new IO()
  const engine = new Engine(db, nativeBot, io, undefined, undefined, () => now)

  const triggerMsg = message(
    rawBotEvent({ text: '【P1】订单接口 500 告警', messageId: 'om_race_origin', time: now }),
    'robot',
    { allowAutoWatch: true }
  )!
  const jobId = await engine.receive(triggerMsg)
  assert(typeof jobId === 'string' && jobId.length > 0)
  lastJobTag = marker(jobId)

  // Tick 1: queued -> creating -> verifying -> running
  await engine.tick()
  // Tick 2: running -> bot is still working (no [FT-...] answer yet), but already set needs_you!
  await engine.tick()

  assert.equal(db.state.jobs[jobId].stage, 'asking', 'Job enters asking while bot turn is still working')
  assert.equal(io.directSends.length, 1, 'Needs you card pushed to owner DM')
  assert.equal(io.sends.length, 0, 'No group conclusion yet while bot is still working')

  // Verify DM card extracted multi-line ask.context, NOT just single-line gist
  const dmCardJson = JSON.stringify(io.directSends[0].body)
  assert(dmCardJson.includes('影响服务：order-api (ali-sz)'), 'DM card must contain full ask.context lines')
  assert(dmCardJson.includes('根因定位：Redis 连接池耗尽'))

  // A few seconds later: bot finishes Turn 1 and outputs [FT-...] group conclusion!
  turn1Finished = true
  await engine.tick()

  assert.equal(io.sends.length, 1, 'Group MUST receive [FT-...] conclusion immediately during asking')
  assert.equal(io.sends[0].m.room, 'oc_watch_1')
  assert.equal(io.sends[0].m.id, 'om_race_origin')
  const groupCard: any = io.sends[0].body
  assert.equal(groupCard.schema, '2.0')
  assert(
    groupCard.header.title.content.includes('已完成') && !groupCard.header.title.content.includes('等待确认'),
    'In owner DM redirect mode, group conclusion card status must be 「已完成」 rather than 「等待确认」'
  )
  assert(JSON.stringify(groupCard).includes('Redis 连接池打满导致订单接口 500'))

  const topic = Object.values(db.state.topics)[0]
  assert.equal(topic.watchActive, true, 'watchActive must be enabled after interim delivery')
  assert(db.state.jobs[jobId].interimHash, 'interimHash must be recorded for dedup')
  assert.equal(db.state.jobs[jobId].stage, 'asking', 'Job remains asking waiting for owner confirmation')
  const askTicket = Object.values(db.state.cards).find((c) => c.type === 'ask')!
  assert.equal(askTicket.state, 'open', 'Owner DM card stays open waiting for click')

  // Subsequent ticks while still asking MUST NOT duplicate delivery!
  await engine.tick()
  await engine.tick()
  assert.equal(io.sends.length, 1, 'Repeated ticks during asking must NOT re-deliver the same conclusion')

  // Owner clicks DM card -> relays -> confirms -> delivers Turn 2 final reply ONLY to owner DM -> done
  const ownerClick: Click = {
    app: 'demo',
    tenant: 'tenant',
    event: uid(),
    actor: 'me',
    room: io.directSends[0].room,
    card: askTicket.card!,
    token: askTicket.token,
    dm: true,
    pick: 0,
    form: {}
  }
  assert.equal(await engine.submit(ownerClick), true)
  await engine.tick() // answering -> confirmed -> running
  await engine.tick() // running -> delivers Turn 2 final reply ONLY to owner DM -> done
  assert.equal(db.state.jobs[jobId].stage, 'done')
  assert.equal(db.state.jobs[jobId].ownerDmOnly, true)
  assert.equal(io.sends.length, 1, 'Group keeps ONLY Stage 1 initial triage; Turn 2 must NOT spam alert group')
  assert.equal(io.directSends.length, 2, 'Owner DM receives Turn 2 transfer receipt')
  assert(JSON.stringify(io.directSends[1].body).includes('已按主人指令派发修复任务'))
})

test('2. deliverInterim 补齐三缺口：低扰表情回传、超 3000 字分段、FeishuApiError 回退文本与原群状态文案', async () => {
  const q: Question = {
    number: 201,
    uid: 'item_201',
    event: 'ev_201',
    version: 1,
    title: '待主人确认',
    decisions: [{ prompt: '是否继续？', options: ['继续', '取消'], multi: false }]
  }

  // 2a. Low-noise reaction [FEISHU_REACT:EYES] during asking -> react only, zero group message, no duplicates
  {
    const now = Date.now()
    const s = config()
    s.rules.features[0].autoWatch = [
      makeRule({ allowLowNoiseReaction: true, needsYouToOwnerDm: true })
    ]
    const f = fixture(s, { clock: () => now })
    f.bot.status = { question: q }

    const triggerMsg = message(
      rawBotEvent({ text: '【INFO】轻度抖动告警', time: now }),
      'robot',
      { allowAutoWatch: true }
    )!
    await f.engine.receive(triggerMsg)
    await f.ticks(2)
    assert.equal(f.jobs()[0].stage, 'asking')
    assert.equal(f.io.directSends.length, 1)
    assert.equal(f.io.sends.length, 0)
    assert.deepEqual(f.io.reactions, [])

    f.bot.status = { answer: '[FEISHU_REACT:EYES]', question: q }
    await f.ticks(3)
    assert.deepEqual(f.io.reactions, ['EYES'], 'Low-noise interim reply must react once with EYES')
    assert.equal(f.io.sends.length, 0, 'Low-noise interim reaction must send zero group messages')
    assert.equal(Object.values(f.state().topics)[0].watchActive, true)
    assert.equal(f.jobs()[0].stage, 'asking')
  }

  // 2b. Over-3000 chars chunking + FeishuApiError fallback to plain text during asking
  {
    const now = Date.now()
    const s = config()
    s.rules.features[0].mode = '分步折叠'
    s.rules.features[0].autoWatch = [
      makeRule({ allowLowNoiseReaction: true, needsYouToOwnerDm: true })
    ]
    const f = fixture(s, { clock: () => now })
    f.bot.status = { question: q }

    const triggerMsg = message(
      rawBotEvent({ text: '【CRITICAL】超长排障报告触发', time: now }),
      'robot',
      { allowAutoWatch: true }
    )!
    await f.engine.receive(triggerMsg)
    await f.ticks(2)
    assert.equal(f.jobs()[0].stage, 'asking')

    // Inject FeishuApiError on card reply to verify fallback to plain text on chunk 0
    const origReply = f.io.reply.bind(f.io)
    let cardAttempted = 0
    f.io.reply = async (m, body, key) => {
      if (typeof body === 'object' && 'schema' in body) {
        cardAttempted++
        throw new FeishuApiError(230099, 'card payload rejected')
      }
      return origReply(m, body, key)
    }

    const longAnswer = '甲'.repeat(3000) + '乙'.repeat(3000) + '丙'.repeat(500)
    f.bot.status = { answer: longAnswer, question: q }
    await f.ticks(2)

    assert.equal(cardAttempted, 1, 'Chunk 0 should attempt statusCard first before falling back')
    assert.equal(f.io.sends.length, 3, '6500-char interim answer must be split into 3 chunks')
    assert.equal(f.io.sends[0].body, '甲'.repeat(3000))
    assert.equal(f.io.sends[1].body, '乙'.repeat(3000))
    assert.equal(f.io.sends[2].body, '丙'.repeat(500))
    assert.equal(f.jobs()[0].stage, 'asking')
  }

  // 2c. Regular group @ with owner_dm redirect (existing progress card patched to 「已完成」) vs in-group confirm (「等待确认」)
  {
    const now = Date.now()
    const s = config()
    s.rules.features[0].mode = '分步折叠'
    s.rules.features[0].groupConfirmMode = 'owner_dm'
    s.rules.features[0].needsYouToOwnerDm = true
    const f = fixture(s, { clock: () => now })
    f.bot.status = { question: q }

    await f.engine.receive(incoming({ id: 'om_grp_owner_dm', text: '帮忙分析下', time: now }))
    await f.ticks(2)
    assert.equal(f.jobs()[0].stage, 'asking')
    assert.equal(f.io.directSends.length, 1)

    f.bot.status = { answer: '已完成初步分析，关键结论如下。', question: q }
    await f.ticks(1)
    assert.equal(f.io.edits.length, 1, 'Existing group progress card must be patched with interim conclusion')
    const patched: any = f.io.edits[0].body
    assert(
      patched.header.title.content.includes('已完成') && !patched.header.title.content.includes('等待确认'),
      'Patched group card in owner_dm mode must display 「已完成」'
    )
  }

  {
    const now = Date.now()
    const s = config()
    s.rules.features[0].mode = '分步折叠'
    s.rules.features[0].groupConfirmMode = 'group_owner_and_requester'
    s.rules.features[0].needsYouToOwnerDm = false
    const f = fixture(s, { clock: () => now })
    f.bot.status = { question: q }

    await f.engine.receive(incoming({ id: 'om_grp_normal', text: '普通群提问', time: now }))
    await f.ticks(2)
    assert.equal(f.jobs()[0].stage, 'asking')

    f.bot.status = { answer: '第一阶段结论已完成。', question: q }
    await f.ticks(1)
    const lastEdit: any = f.io.edits.at(-1)!.body
    assert(
      lastEdit.header.title.content.includes('等待确认'),
      'In-group confirmation mode keeps 「等待确认」 status on group card'
    )
  }

  // 2d. asyncFollowUp job in asking must NOT invoke bot.poll()
  {
    const now = Date.now()
    const s = config()
    const f = fixture(s, { clock: () => now })
    let pollCalled = 0
    f.bot.poll = async () => {
      pollCalled++
      return { answer: '不应被触发' }
    }
    await f.db.edit((st) => {
      st.topics['tp1'] = {
        root: 'om_r1',
        key: 'portrait',
        bot: 'portrait',
        room: 'project',
        dm: false,
        person: 'me',
        strategy: 'new',
        version: 0,
        policyVersion: 0,
        cursor: 0,
        seen: [],
        label: '话题 1',
        chat: 'chat_async_1'
      }
      st.jobs['j_async'] = {
        id: 'j_async',
        topic: 'tp1',
        input: incoming({ id: 'om_r1', room: 'project', time: now }),
        stage: 'asking',
        start: now,
        asyncFollowUp: true
      }
      st.cards['tok_async'] = {
        token: 'tok_async',
        job: 'j_async',
        type: 'ask',
        card: 'om_card_async',
        expires: now + 600_000,
        q,
        state: 'open'
      }
    })
    await f.ticks(2)
    assert.equal(pollCalled, 0, 'asyncFollowUp asking job must not call bot.poll()')
  }
})

test('3. readQuestion 正确提取 askEvent.data.ask.context 多行正文、剥离重复选项、脱敏不整段丢弃并按边界限长截断', () => {
  const topic = { bot: 'portrait', chat: 'chat_1' } as Topic

  // 3a. Priority 1: askEvent.data.ask.context wins over truncated single-line gist even when item.question.decisions is already populated!
  const itemWithContext = {
    number: 301,
    uid: 'u301',
    title: '支付回调超时排障',
    status: 'needs_you',
    version: 2,
    owner: { botId: 'portrait' },
    chat: { id: 'chat_1', kind: 'chat' },
    question: {
      eventId: 'ev_301',
      gist: '【排障简报】支付回调 504 异常',
      text: '【排障简报】支付回调 504 异常\n\n请选择处理方式\n- 立即切换备用链路\n- 继续观察',
      decisions: [
        {
          question: '请选择处理方式',
          replies: [{ label: '立即切换备用链路', recommended: true }, { label: '继续观察' }]
        }
      ]
    }
  }
  const eventsWithContext = [
    {
      id: 'ev_301',
      kind: 'commented',
      data: {
        ask: {
          context: [
            '【排障简报】支付回调 504 异常',
            '- 影响范围：华南支付网关 18% 请求',
            '- 错误日志：Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9_REAL_SECRET_VALUE',
            '- 建议动作：切换至华东备用通道并保留现场日志'
          ].join('\n'),
          questions: [{ prompt: '请选择处理方式', options: ['立即切换备用链路', '继续观察'] }]
        }
      }
    }
  ]
  const parsed1 = readQuestion(itemWithContext, topic, undefined, {
    allowUntagged: true,
    events: eventsWithContext
  })
  assert(parsed1)
  assert(parsed1.body, 'Must extract multi-line ask.context')
  assert(parsed1.body.includes('影响范围：华南支付网关 18% 请求'))
  assert(parsed1.body.includes('建议动作：切换至华东备用通道'))
  assert(parsed1.body.includes('Bearer [已脱敏]'), 'Redactable secret must be sanitized without discarding whole body')
  assert(!parsed1.body.includes('REAL_SECRET_VALUE'))

  // 3b. Priority 2: No ask.context -> strip trailing question/options from multi-line q.text rather than falling back to 1-line gist
  const itemWithoutContext = {
    ...itemWithContext,
    question: {
      ...itemWithContext.question,
      text: [
        '【排障简报】支付回调 504 异常',
        '- 异常节点：gw-sz-03',
        '- 持续时长：8 分钟',
        '',
        '请选择处理方式',
        '- 立即切换备用链路（推荐）',
        '- 继续观察'
      ].join('\n')
    }
  }
  const parsed2 = readQuestion(itemWithoutContext, topic, undefined, {
    allowUntagged: true,
    events: []
  })
  assert(parsed2?.body)
  assert.equal(
    parsed2.body,
    '【排障简报】支付回调 504 异常\n- 异常节点：gw-sz-03\n- 持续时长：8 分钟'
  )

  // 3c. Body equal to first decision prompt -> omitted
  const itemPromptOnly = {
    number: 302,
    uid: 'u302',
    status: 'needs_you',
    version: 1,
    owner: { botId: 'portrait' },
    chat: { id: 'chat_1', kind: 'chat' },
    question: {
      eventId: 'ev_302',
      gist: '是否立即发布？',
      text: '是否立即发布？\n- 发布\n- 取消',
      decisions: [{ question: '是否立即发布？', replies: [{ label: '发布' }, { label: '取消' }] }]
    }
  }
  const parsed3 = readQuestion(itemPromptOnly, topic, undefined, { allowUntagged: true, events: [] })
  assert(parsed3)
  assert.equal(parsed3.body, undefined, 'Body equal to first prompt must be empty/omitted')

  // 3d. Very long ask.context (> 1800 chars) -> truncated on paragraph/line boundary with hint suffix
  const paragraphs = Array.from({ length: 25 }, (_, i) => `第 ${i + 1} 段排查详情：` + '详'.repeat(100))
  const eventsLong = [
    {
      id: 'ev_301',
      kind: 'commented',
      data: {
        ask: {
          context: paragraphs.join('\n\n'),
          questions: [{ prompt: '请选择处理方式', options: ['立即切换备用链路', '继续观察'] }]
        }
      }
    }
  ]
  const parsedLong = readQuestion(itemWithContext, topic, undefined, {
    allowUntagged: true,
    events: eventsLong
  })
  assert(parsedLong?.body)
  assert(Array.from(parsedLong.body).length <= 1805, 'Truncated body must stay within ~1800 char budget')
  assert(parsedLong.body.endsWith('…（完整内容请在 Orca 事项查看）'))
  assert(parsedLong.body.includes('第 1 段排查详情'))
  assert(!parsedLong.body.includes('第 25 段排查详情'))
})

test('4. ticketCard 长正文首屏核心摘要 + 折叠完整正文，短正文直接展示', () => {
  const baseTicket = (body: string): Ticket => ({
    token: 'tok_card_test',
    job: 'job_1',
    type: 'ask',
    expires: Date.now() + 600_000,
    state: 'open',
    targetDm: true,
    sourceGroupName: '线上告警群',
    sourceRoom: 'oc_watch_1',
    sourceUrl: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_watch_1&openMessageId=om_1',
    q: {
      number: 401,
      uid: 'u401',
      event: 'ev_401',
      version: 2,
      title: '数据库连接池告警决策',
      body,
      decisions: [
        {
          prompt: '请选择处理方案',
          options: ['扩容连接池', '暂不处理'],
          multi: false,
          recommended: 0
        }
      ]
    }
  })

  // 4a. Short body (<= 600 chars & <= 10 lines): rendered directly without collapsible_panel
  const shortCard: any = ticketCard(
    baseTicket('【排障简报】连接池使用率 92%\n- 影响：轻微延迟\n- 建议：扩容'),
    '等待确认'
  )
  assert.equal(
    shortCard.body.elements.some((e: any) => e.tag === 'collapsible_panel'),
    false,
    'Short body should not create a collapsible_panel'
  )

  // 4b. Long body (> 10 lines): core preview markdown + default-collapsed collapsible_panel + decision buttons below
  const longMultiLineBody = Array.from(
    { length: 14 },
    (_, i) => `- 明细第 ${i + 1} 行：节点 db-0${(i % 3) + 1} 连接等待超时 120ms`
  ).join('\n')
  const longCard: any = ticketCard(baseTicket(longMultiLineBody), '等待确认')
  const elements: any[] = longCard.body.elements
  const panelIdx = elements.findIndex((e) => e.tag === 'collapsible_panel')
  assert(panelIdx > 1, 'Long body card must include collapsible_panel after source & preview')
  const previewEl = elements[panelIdx - 1]
  assert.equal(previewEl.tag, 'markdown')
  assert(previewEl.content.includes('明细第 1 行'), 'Preview must show top core lines')
  assert(!previewEl.content.includes('明细第 14 行'), 'Preview must trim tail lines to keep buttons in first screen')
  assert(previewEl.content.endsWith('…'))

  const panel = elements[panelIdx]
  assert.equal(panel.expanded, false, 'Full body collapsible_panel must be collapsed by default')
  assert.equal(panel.elements[0].tag, 'markdown')
  assert.equal(panel.elements[0].content, longMultiLineBody, 'Collapsible panel must hold the complete body')

  const firstButtonIdx = elements.findIndex((e) => e.tag === 'button')
  assert(firstButtonIdx > panelIdx, 'Decision buttons must remain intact right below the collapsible panel')

  // 4c. Long body (> 600 chars even with few lines): also uses preview + collapsible_panel
  const longCharsBody = '排查摘要：' + '长'.repeat(650)
  const longCharsCard: any = ticketCard(baseTicket(longCharsBody), '等待确认')
  const charPanel = longCharsCard.body.elements.find((e: any) => e.tag === 'collapsible_panel')
  assert(charPanel && charPanel.expanded === false)
  assert.equal(charPanel.elements[0].content, longCharsBody)
})
