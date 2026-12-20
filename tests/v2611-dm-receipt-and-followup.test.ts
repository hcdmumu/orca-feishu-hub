import test from 'node:test'
import assert from 'node:assert/strict'
import { config, fixture, incoming, IO } from './fixture'
import { Engine } from '../src/engine'
import { Store } from '../src/store'
import { Feishu, FeishuApiError, message } from '../src/feishu'
import { isAsyncWakePrompt, marker } from '../src/orca'
import { ticketCard } from '../src/cards'
import {
  uid,
  type AutoWatchRule,
  type Click,
  type Question,
  type Ticket
} from '../src/model'

function makeAutoWatchRule(overrides: Partial<AutoWatchRule> = {}): AutoWatchRule {
  return {
    id: 'r_dm_followup_1',
    name: '数基告警监听',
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

function hasInteractiveControls(card: any): boolean {
  const walk = (node: any): boolean => {
    if (!node || typeof node !== 'object') return false
    if (Array.isArray(node)) return node.some(walk)
    if (['button', 'form', 'input', 'select_static', 'multi_select_static'].includes(node.tag)) {
      return true
    }
    return Object.values(node).some(walk)
  }
  return walk(card?.body?.elements)
}

test('1. ticketCard 回执保留完整上下文：标题、来源群、默认折叠原排查正文、原问题、已提交答复且无交互控件（含按钮/自定义/引用/多决策/probe/choose）', async () => {
  const sourceUrl =
    'https://applink.feishu.cn/client/chat/open?openChatId=oc_alert_group&openMessageId=om_origin_1'
  const baseAskTicket = (overrides: Partial<Ticket> = {}): Ticket => ({
    token: 'tok_rc11_1',
    job: 'job_rc11_1',
    type: 'ask',
    card: 'om_dm_card_1',
    expires: Date.now() + 600_000,
    state: 'accepted',
    targetDm: true,
    sourceGroupName: '数基线上告警群',
    sourceRoom: 'oc_alert_group',
    sourceMessageId: 'om_origin_1',
    sourceUrl,
    receipt: '已答复 · 成员 a1b2c3 · 2026/12/20 22:00:00',
    answerSummary: '立即转交叶小码-数基修复',
    q: {
      number: 501,
      uid: 'u_501',
      event: 'ev_501',
      version: 2,
      title: 'ClickHouse 写入积压告警确认',
      body: '【排障简报】写入队列持续堆积 15 分钟\n- 影响表：ods_orders_rt\n- 根因：消费批次过大触发 OOM',
      decisions: [
        {
          prompt: '请选择下一步处理方案',
          options: ['立即转交叶小码-数基修复', '先临时降级限流', '忽略本次'],
          multi: false,
          recommended: 0
        }
      ]
    },
    ...overrides
  })

  // 1a. Single-decision option click receipt
  const card1: any = ticketCard(baseAskTicket(), '处理回执')
  assert.equal(card1.header.template, 'green')
  assert.equal(card1.header.title.content, '已处理 · ClickHouse 写入积压告警确认')
  assert.equal(hasInteractiveControls(card1), false, 'Receipt card must strip all buttons/forms/inputs')

  const els1: any[] = card1.body.elements
  assert(els1[0].tag === 'markdown' && els1[0].content.includes('数基线上告警群') && els1[0].content.includes(sourceUrl))
  const panel = els1.find((e) => e.tag === 'collapsible_panel')
  assert(panel, 'Original investigation body must be wrapped in a collapsible_panel')
  assert.equal(panel.expanded, false, 'Original body collapsible_panel must be collapsed by default')
  assert.equal(panel.header.title.content, '**展开查看原排查正文**')
  assert(panel.elements[0].content.includes('消费批次过大触发 OOM'))

  const mdContents = els1.filter((e) => e.tag === 'markdown').map((e) => e.content)
  assert(mdContents.some((t) => t === '**原问题**：请选择下一步处理方案'))
  assert(mdContents.some((t) => t === '**已提交答复**：立即转交叶小码-数基修复'))
  assert.equal(mdContents.at(-1), '已答复 · 成员 a1b2c3 · 2026/12/20 22:00:00')

  // 1b. No q.title fallback + multi-decision + body omitted when equal to prompt
  const multiCard: any = ticketCard(
    baseAskTicket({
      answerSummary: '1. 批准发布\n2. 灰度 20%',
      q: {
        number: 502,
        uid: 'u_502',
        event: 'ev_502',
        version: 3,
        body: '是否允许立即发布？',
        decisions: [
          { prompt: '是否允许立即发布？', options: ['批准发布', '暂缓'], multi: false },
          { prompt: '灰度比例？', options: ['灰度 20%', '全量'], multi: false }
        ]
      }
    }),
    '处理回执'
  )
  assert.equal(multiCard.header.template, 'green')
  assert.equal(multiCard.header.title.content, '已处理 · 处理回执')
  assert.equal(
    multiCard.body.elements.some((e: any) => e.tag === 'collapsible_panel'),
    false,
    'Body identical to first decision prompt should not create duplicate collapsible panel'
  )
  const multiText = JSON.stringify(multiCard.body.elements)
  assert(multiText.includes('**原问题**：\\n1. 是否允许立即发布？\\n2. 灰度比例？'))
  assert(multiText.includes('**已提交答复**：\\n1. 批准发布\\n2. 灰度 20%'))
  assert.equal(hasInteractiveControls(multiCard), false)

  // 1c. probe & choose receipts stay compatible (choose can show selected bot name)
  const probeCard: any = ticketCard(
    {
      token: 'tok_probe',
      job: 'job_p',
      type: 'probe',
      expires: Date.now() + 60_000,
      state: 'accepted',
      receipt: '已收到本人点击 · 卡片回传正常'
    },
    '处理回执'
  )
  assert.equal(probeCard.header.template, 'green')
  assert.equal(probeCard.header.title.content, '处理回执')
  assert.equal(hasInteractiveControls(probeCard), false)

  const chooseCard: any = ticketCard(
    {
      token: 'tok_choose',
      job: 'job_c',
      type: 'choose',
      expires: Date.now() + 60_000,
      state: 'accepted',
      receipt: '已选择 · 商品画像',
      answerSummary: '商品画像'
    },
    '处理回执'
  )
  assert.equal(chooseCard.header.template, 'green')
  assert(JSON.stringify(chooseCard).includes('已选择 · 商品画像'))
  assert.equal(hasInteractiveControls(chooseCard), false)

  // 1d. End-to-end Engine submit via custom form answer AND quote reply persists answerSummary into patched receipt card
  for (const mode of ['custom', 'quote'] as const) {
    const now = Date.now()
    const s = config()
    s.directory = { groups: [{ id: 'oc_alert_group', name: '数基线上告警群' }], people: [] }
    s.rules.features[0].mode = '简洁文本'
    s.rules.features[0].autoWatch = [makeAutoWatchRule()]
    const f = fixture(s, { clock: () => now })
    const q: Question = {
      number: 510,
      uid: 'u_510',
      event: 'ev_510',
      version: 1,
      title: '缓存穿透处理确认',
      body: '热点 Key 命中率跌破 40%，建议先开启空值缓存并转交研发。',
      decisions: [{ prompt: '请确认处理指令', options: ['开启空值缓存', '暂不处理'], multi: false }]
    }
    f.bot.status = { question: q }

    const trigger = message(
      rawAlertBotEvent({ text: '【CRITICAL】缓存穿透告警', messageId: 'om_cache_' + mode, time: now }),
      'robot',
      { allowAutoWatch: true }
    )!
    await f.engine.receive(trigger)
    await f.ticks(2)

    const askTicket = f.cards()[0]
    assert.equal(askTicket.targetDm, true)

    if (mode === 'custom') {
      const customClick: Click = {
        app: 'demo',
        tenant: 'tenant',
        event: uid(),
        actor: 'me',
        room: f.io.directSends[0].room,
        card: askTicket.card!,
        token: askTicket.token,
        dm: true,
        form: { custom0: '先限流 30%，再转交叶小码-数基定位根因' }
      }
      assert.equal(await f.engine.submit(customClick), true)
    } else {
      // Quote reply in owner DM to the Needs you card
      await f.engine.receive(
        incoming({
          id: 'om_quote_reply_dm',
          room: f.io.directSends[0].room,
          dm: true,
          actor: 'me',
          parent: askTicket.card!,
          text: '同意先降级，10 分钟后复查指标',
          time: now + 1000
        })
      )
    }

    f.bot.status = { phase: '正在转交…' }
    await f.ticks(1)

    const updatedTicket = f.state().cards[askTicket.token]
    const expectedAns =
      mode === 'custom'
        ? '先限流 30%，再转交叶小码-数基定位根因'
        : '同意先降级，10 分钟后复查指标'
    assert.equal(updatedTicket.state, 'accepted')
    assert.equal(updatedTicket.answerSummary, expectedAns)

    const patched: any = f.io.edits.find((e) => e.id === askTicket.card)?.body
    assert(patched, 'DM Needs you card must be patched with receipt')
    assert.equal(patched.header.template, 'green')
    assert.equal(patched.header.title.content, '已处理 · 缓存穿透处理确认')
    assert.equal(hasInteractiveControls(patched), false)
    const patchedStr = JSON.stringify(patched)
    assert(patchedStr.includes('数基线上告警群'))
    assert(patchedStr.includes('展开查看原排查正文'))
    assert(patchedStr.includes('热点 Key 命中率跌破 40%'))
    assert(patchedStr.includes('**原问题**：请确认处理指令'))
    assert(patchedStr.includes('**已提交答复**：' + expectedAns))
  }
})

test('2. 群话题经私聊 Needs you 答复接管后：deliver() 立即回执与后续异步唤醒（带/不带 [FT-...]）全部只发主人私聊（不回刷告警群），重试与重启严格幂等', async () => {
  let now = Date.now()
  const s = config()
  s.directory = { groups: [{ id: 'oc_alert_group', name: '数基告警值班群' }], people: [] }
  s.rules.features[0].mode = '简洁文本'
  s.rules.features[0].autoWatch = [makeAutoWatchRule()]
  const f = fixture(s, { clock: () => now })

  const q: Question = {
    number: 601,
    uid: 'u_601',
    event: 'ev_601',
    version: 2,
    title: '数仓同步延迟告警处理',
    body: '同步任务 lag 超过 25 分钟，需要确认是否转交叶小码-数基修复。',
    decisions: [
      { prompt: '是否立即转交修复？', options: ['立即转交叶小码-数基', '暂不处理'], multi: false }
    ]
  }
  f.bot.status = { question: q }

  const trigger = message(
    rawAlertBotEvent({ text: '【P1】数仓同步延迟告警', messageId: 'om_lag_origin', time: now }),
    'robot',
    { allowAutoWatch: true }
  )!
  const jobId = await f.engine.receive(trigger)
  assert(typeof jobId === 'string' && jobId.length > 0)
  await f.ticks(2)

  // Before owner clicks DM card: ownerDmMirror is NOT active
  const topicKey = Object.keys(f.state().topics)[0]
  assert.equal(f.state().topics[topicKey].ownerDmMirror?.active, undefined)
  assert.equal(f.io.directSends.length, 1, 'Only the Needs you card was sent to owner DM')

  // Owner clicks option 0 in DM
  const askTicket = f.cards()[0]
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

  // Tick confirms click -> activates ownerDmMirror
  now += 2000
  f.bot.status = {
    answer: '已确认，已将告警任务转交叶小码-数基排查，修复完成后第一时间同步。',
    activityAt: now
  }
  await f.ticks(2)

  const topicAfterDeliver = f.state().topics[topicKey]
  assert.equal(f.state().jobs[jobId].stage, 'done')
  assert.equal(topicAfterDeliver.ownerDmMirror?.active, true)
  assert.equal(topicAfterDeliver.ownerDmMirror?.sourceGroupName, '数基告警值班群')
  assert(
    topicAfterDeliver.ownerDmMirror?.sourceUrl?.includes('openChatId=oc_alert_group') &&
      topicAfterDeliver.ownerDmMirror?.sourceUrl?.includes('openMessageId=om_lag_origin')
  )
  assert.equal(topicAfterDeliver.watchActive, true)

  // Under rc.12 DM-only takeover: original alert group gets ZERO messages after owner takeover, ONLY owner DM receives transfer receipt!
  assert.equal(f.state().jobs[jobId].ownerDmOnly, true)
  assert.equal(f.io.sends.length, 0, 'Original alert group must NOT receive transfer receipt after owner DM takeover')
  assert.equal(f.io.directSends.length, 2, 'Owner DM receives immediate deliver() receipt')
  assert.equal(f.io.directSends[1].openId, 'me')
  assert.equal(typeof f.io.directSends[1].body, 'string', '简洁文本 mode sends lightweight text to DM')
  const dmReceipt1 = String(f.io.directSends[1].body)
  assert(dmReceipt1.startsWith('来源群：数基告警值班群 · [查看原群消息]('))
  assert(dmReceipt1.includes('已将告警任务转交叶小码-数基排查'))

  // Watch right after deliver() MUST NOT duplicate either group or DM!
  const chatId = topicAfterDeliver.chat!
  const jobTag = marker(jobId)
  let chatState: { state: string; lastActivityAt: number; lastAsked?: string; lastSaid?: string; entries: any[] } = {
    state: 'done',
    lastActivityAt: now,
    lastSaid: `[${jobTag}] 已确认，已将告警任务转交叶小码-数基排查，修复完成后第一时间同步。`,
    entries: [
      {
        kind: 'message',
        role: 'assistant',
        text: `[${jobTag}] 已确认，已将告警任务转交叶小码-数基排查，修复完成后第一时间同步。`
      }
    ]
  }
  f.bot.chats = async () => [
    {
      id: chatId,
      name: '告警排障会话',
      home: false,
      closed: false,
      lastActivityAt: chatState.lastActivityAt,
      lastAsked: chatState.lastAsked,
      lastSaid: chatState.lastSaid
    }
  ]
  f.bot.inspectChat = async () => ({ state: chatState.state, entries: [...chatState.entries] })

  now += 5000
  await f.engine.watch(now, true)
  assert.equal(f.io.sends.length, 0, 'Immediate watch must keep group silent')
  assert.equal(f.io.directSends.length, 2, 'Immediate watch must not duplicate DM delivery')

  // 15 minutes later: async wake WITH [FT-...] prefix (e.g. 叶小码-数基 finished intermediate progress)
  now += 15 * 60_000
  chatState.lastActivityAt = now
  chatState.lastAsked = '──── From: 叶小码-数基 (reply) ────\n已提交修复 PR 并完成灰度验证。'
  chatState.lastSaid = `[${jobTag}] 进展同步：叶小码-数基已定位并提交修复补丁，正在回归验证。`
  chatState.entries.push(
    { kind: 'message', role: 'user', text: chatState.lastAsked },
    { kind: 'message', role: 'assistant', text: chatState.lastSaid }
  )

  await f.engine.watch(now + 1000, true)
  assert.equal(f.io.sends.length, 0, 'Alert group must stay silent on async progress after DM takeover')
  assert.equal(f.io.directSends.length, 3, 'Owner DM receives async reply (with [FT-...] stripped)')
  const dmAsync1 = String(f.io.directSends[2].body)
  assert(dmAsync1.startsWith('来源群：数基告警值班群 · [查看原群消息]('))
  assert(dmAsync1.includes('进展同步：叶小码-数基已定位并提交修复补丁'))
  assert(!dmAsync1.includes(jobTag), '[FT-...] tag must be stripped before sending')

  // Another 5 minutes later: final closure reply WITHOUT [FT-...] prefix!
  now += 5 * 60_000
  chatState.lastActivityAt = now
  chatState.lastAsked = '──── From: 叶小码-数基 (worker_done) ────\n回归通过，写入积压已清零。'
  chatState.lastSaid = '闭环完成：叶小码-数基已修复写入积压，线上指标恢复正常。'
  chatState.entries.push(
    { kind: 'message', role: 'user', text: chatState.lastAsked },
    { kind: 'message', role: 'assistant', text: chatState.lastSaid }
  )

  await f.engine.watch(now + 1000, true)
  assert.equal(f.io.sends.length, 0, 'Alert group must stay silent on final closure after DM takeover')
  assert.equal(f.io.directSends.length, 4, 'Owner DM receives final closure reply (without [FT-...])')
  const dmAsync2 = String(f.io.directSends[3].body)
  assert(dmAsync2.startsWith('来源群：数基告警值班群 · [查看原群消息]('))
  assert(dmAsync2.includes('闭环完成：叶小码-数基已修复写入积压'))

  // Repeated watch() AND simulated process restart MUST NOT duplicate anything!
  await f.engine.watch(now + 10_000, true)
  await f.engine.watch(now + 20_000, true)
  assert.equal(f.io.sends.length, 0)
  assert.equal(f.io.directSends.length, 4)

  const persistedCopy = structuredClone(f.state())
  const restartedDb = new Store(persistedCopy, async () => {})
  const restartedIo = new IO()
  const restartedEngine = new Engine(restartedDb, f.bot, restartedIo, undefined, undefined, () => now + 30_000)
  await restartedEngine.watch(now + 30_000, true)
  assert.equal(restartedIo.sends.length, 0, 'Restarted engine must not re-send to group')
  assert.equal(restartedIo.directSends.length, 0, 'Restarted engine must not re-send to owner DM')

  // Transient DM failure on async reply retries ONLY DM (never sends to group) with identical idempotency key!
  now += 60_000
  chatState.lastActivityAt = now
  chatState.lastSaid = '事后复盘：已补充监控阈值与自动限流规则。'
  chatState.entries.push({ kind: 'message', role: 'assistant', text: chatState.lastSaid })

  const origDirect = f.io.sendDirect.bind(f.io)
  const attemptedKeys: string[] = []
  let failOnce = true
  f.io.sendDirect = async (openId, body, key) => {
    attemptedKeys.push(key)
    if (failOnce) {
      failOnce = false
      throw new Error('transient network error')
    }
    return origDirect(openId, body, key)
  }

  await f.engine.watch(now + 1000, true)
  assert.equal(f.io.sends.length, 0, 'Alert group stays silent even when DM fails transiently')
  assert.equal(f.io.directSends.length, 4, 'DM failed transiently on attempt 1')

  // Retry watch(): group stays silent, DM succeeds with same uuid key
  await f.engine.watch(now + 6000, true)
  assert.equal(f.io.sends.length, 0, 'Retry must keep alert group silent')
  assert.equal(f.io.directSends.length, 5, 'Retry delivers pending DM message')
  assert.equal(attemptedKeys.length, 2)
  assert.equal(attemptedKeys[0], attemptedKeys[1], 'DM retry must reuse deterministic uuid key')
  assert(String(f.io.directSends[4].body).includes('事后复盘：已补充监控阈值'))

  // Past 24 hours: watch stops polling and deactivates ownerDmMirror
  const expiredNow = now + 25 * 60 * 60_000
  await f.engine.watch(expiredNow, true)
  assert.equal(f.state().topics[topicKey].watchActive, false)
  assert.equal(f.state().topics[topicKey].ownerDmMirror?.active, false)
})

test('3. 严格边界：普通群聊与群内确认不误推主人私聊；原群低扰表情策略不受破坏；NO_REPLY 绝不推送', async () => {
  let now = Date.now()

  // 3a. Regular group @ topic (no DM Needs you) -> deliver() & deliverAsyncReply() NEVER call sendDirect
  {
    const s = config()
    s.rules.features[0].mode = '简洁文本'
    s.rules.features[0].groupConfirmMode = 'group_owner_and_requester'
    s.rules.features[0].needsYouToOwnerDm = false
    const f = fixture(s, { clock: () => now })
    const q: Question = {
      number: 701,
      uid: 'u_701',
      event: 'ev_701',
      version: 1,
      title: '普通群内确认',
      decisions: [{ prompt: '继续吗？', options: ['继续', '取消'], multi: false }]
    }
    f.bot.status = { question: q }

    await f.engine.receive(incoming({ id: 'om_normal_grp', room: 'project', text: '帮忙核对报表', time: now }))
    await f.ticks(2)
    assert.equal(f.io.directSends.length, 0, 'Normal group Needs you stays in group')

    const groupTicket = f.cards()[0]
    assert.equal(groupTicket.targetDm, undefined)
    assert.equal(
      await f.engine.submit({
        app: 'demo',
        tenant: 'tenant',
        event: uid(),
        actor: 'me',
        room: 'project',
        card: groupTicket.card!,
        token: groupTicket.token,
        dm: false,
        pick: 0,
        form: {}
      }),
      true
    )

    f.bot.status = { answer: '报表已核对完成。', activityAt: now + 1000 }
    await f.ticks(2)
    assert.equal(f.io.directSends.length, 0, 'In-group confirmed topic must NEVER mirror deliver() to owner DM')

    const topic = Object.values(f.state().topics)[0]
    assert.equal(topic.ownerDmMirror, undefined)
    const chatId = topic.chat!

    // Subsequent async reply on normal group topic -> group ONLY, NEVER owner DM
    f.bot.chats = async () => [
      {
        id: chatId,
        name: '普通群会话',
        home: false,
        closed: false,
        lastActivityAt: now + 60_000,
        lastSaid: '后续补充：次日数据也已同步。'
      }
    ]
    f.bot.inspectChat = async () => ({
      state: 'done',
      entries: [{ kind: 'message', role: 'assistant', text: '后续补充：次日数据也已同步。' }]
    })
    await f.engine.watch(now + 61_000, true)
    assert.equal(f.io.directSends.length, 0, 'Normal group async reply must NEVER push to owner DM')
    assert(f.io.sends.some((x) => x.body === '后续补充：次日数据也已同步。'))
  }

  // 3b. NO_REPLY (bare & with [FT-...]) is NEVER delivered to group or owner DM, and low-noise reaction stays intact in group
  {
    const s = config()
    s.directory = { groups: [{ id: 'oc_alert_group', name: '低扰告警群' }], people: [] }
    s.rules.features[0].mode = '简洁文本'
    s.rules.features[0].autoWatch = [makeAutoWatchRule({ allowLowNoiseReaction: true })]
    const f = fixture(s, { clock: () => now })
    const q: Question = {
      number: 702,
      uid: 'u_702',
      event: 'ev_702',
      version: 1,
      title: '低扰告警确认',
      decisions: [{ prompt: '处理方式', options: ['仅标记确认'], multi: false }]
    }
    f.bot.status = { question: q }

    const trigger = message(
      rawAlertBotEvent({ text: '【WARN】轻度抖动', messageId: 'om_low_noise_1', time: now }),
      'robot',
      { allowAutoWatch: true }
    )!
    const jobId = await f.engine.receive(trigger)
    assert(typeof jobId === 'string' && jobId.length > 0)
    await f.ticks(2)

    const askTicket = f.cards()[0]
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

    // Bot returns low-noise reaction [FEISHU_REACT:THUMBSUP]:
    // Under rc.12 DM-only takeover, alert group receives ZERO text or reaction spam; owner DM gets clean human confirmation (no raw tag)
    f.bot.status = { answer: '[FEISHU_REACT:THUMBSUP]', activityAt: now + 2000 }
    await f.ticks(2)
    assert.equal(f.io.sends.length, 0, 'Alert group must stay silent after DM takeover')
    assert.deepEqual(f.io.reactions, [])
    assert.equal(f.io.directSends.length, 2)
    assert(!String(f.io.directSends[1].body).includes('[FEISHU_REACT:'))
    assert(String(f.io.directSends[1].body).includes('THUMBSUP'))

    const topic = Object.values(f.state().topics)[0]
    const chatId = topic.chat!
    const tag = marker(jobId)

    // Async wake outputs bare NO_REPLY -> ignored
    f.bot.chats = async () => [
      { id: chatId, name: '低扰会话', home: false, closed: false, lastActivityAt: now + 30_000, lastSaid: 'NO_REPLY' }
    ]
    f.bot.inspectChat = async () => ({
      state: 'done',
      entries: [{ kind: 'message', role: 'assistant', text: 'NO_REPLY' }]
    })
    await f.engine.watch(now + 31_000, true)
    assert.equal(f.io.sends.length, 0, 'Bare NO_REPLY must not post to group')
    assert.equal(f.io.directSends.length, 2, 'Bare NO_REPLY must not push to owner DM')

    // Async wake outputs [FT-...] NO_REPLY -> also ignored
    f.bot.chats = async () => [
      {
        id: chatId,
        name: '低扰会话',
        home: false,
        closed: false,
        lastActivityAt: now + 40_000,
        lastSaid: `[${tag}] NO_REPLY`
      }
    ]
    f.bot.inspectChat = async () => ({
      state: 'done',
      entries: [{ kind: 'message', role: 'assistant', text: `[${tag}] NO_REPLY` }]
    })
    await f.engine.watch(now + 41_000, true)
    assert.equal(f.io.sends.length, 0, 'Tagged NO_REPLY must not post to group')
    assert.equal(f.io.directSends.length, 2, 'Tagged NO_REPLY must not push to owner DM')
  }
})

test('4. 私聊镜像遵守脱敏、>3000 字切片、>24KB reply.md 附件兜底、卡片模式与 bot-to-bot agent mail 唤醒识别', async () => {
  // 4a. isAsyncWakePrompt recognizes bot-to-bot agent mail without false positives on normal user prompts
  assert.equal(isAsyncWakePrompt('──── From: 叶小码-数基 (reply) ────\n已修复完成'), true)
  assert.equal(isAsyncWakePrompt('From: bot:yexiaoma\nSubject: 修复完成'), true)
  assert.equal(isAsyncWakePrompt('From: orca_session_id:sess_123\nSubject: 闭环汇报'), true)
  assert.equal(isAsyncWakePrompt('帮我查一下今天的订单量'), false)

  // 4b. Over 3000 chars in 简洁文本 mode -> chunked via sendDirect; over 24KB -> reply.md attachment via sendDirect
  {
    const now = Date.now()
    const s = config()
    s.directory = { groups: [{ id: 'oc_alert_group', name: '超长报告群' }], people: [] }
    s.rules.features[0].mode = '简洁文本'
    s.rules.features[0].autoWatch = [makeAutoWatchRule()]
    const f = fixture(s, { clock: () => now })
    const uploadedFiles: { fileName?: string; size: number }[] = []
    f.io.upload = async (buf, _ext, _img, fileName) => {
      uploadedFiles.push({ fileName, size: buf.length })
      return { type: 'file', content: { file_key: 'fk_dm_reply_md' } }
    }

    const q: Question = {
      number: 801,
      uid: 'u_801',
      event: 'ev_801',
      version: 1,
      title: '长报告确认',
      decisions: [{ prompt: '生成详细报告？', options: ['生成'], multi: false }]
    }
    f.bot.status = { question: q }
    const trigger = message(
      rawAlertBotEvent({ text: '【CRITICAL】触发长报告', messageId: 'om_long_1', time: now }),
      'robot',
      { allowAutoWatch: true }
    )!
    await f.engine.receive(trigger)
    await f.ticks(2)

    const askTicket = f.cards()[0]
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
    })

    // Deliver 3500-char answer (<= 24 KB UTF-8, > 3000 chars) with secret that must be redacted
    const chunkedAnswer = '诊断凭据：Bearer sk_live_secret_token_abcdef1234567890\n' + '报'.repeat(3500)
    f.bot.status = { answer: chunkedAnswer, activityAt: now + 1000 }
    await f.ticks(2)
    // directSends[0] = Needs you card, directSends[1..2] = 2 text chunks
    assert.equal(f.io.directSends.length, 3, '3500+ char mirrored DM reply must be split into 2 chunks')
    assert(String(f.io.directSends[1].body).includes('Bearer [已脱敏]'))
    assert(!String(f.io.directSends[1].body).includes('sk_live_secret_token'))

    // Async follow-up > 24 KB -> uploads reply.md and sends preview + attachment via sendDirect
    const topic = Object.values(f.state().topics)[0]
    const chatId = topic.chat!
    const hugeReport = '# 最终闭环报告\n\n' + '详'.repeat(10000)
    f.bot.chats = async () => [
      { id: chatId, name: '长报告会话', home: false, closed: false, lastActivityAt: now + 10_000, lastSaid: hugeReport }
    ]
    f.bot.inspectChat = async () => ({
      state: 'done',
      entries: [{ kind: 'message', role: 'assistant', text: hugeReport }]
    })
    await f.engine.watch(now + 11_000, true)

    assert(uploadedFiles.some((u) => u.fileName === 'reply.md' && u.size > 24 * 1024))
    const lastTwo = f.io.directSends.slice(-2)
    assert(String(lastTwo[0].body).includes('reply.md'), 'DM overflow preview must reference reply.md')
    assert.deepEqual(lastTwo[1].body, { type: 'file', content: { file_key: 'fk_dm_reply_md' } })
  }

  // 4c. Feishu.sendDirect HTTP contract supports Attachment (file) in addition to text and card
  {
    const requests: { url: string; body: any }[] = []
    const feishu = new Feishu('demo', 'secret', async (u, init) => {
      const url = String(u)
      if (url.includes('tenant_access_token')) {
        return Response.json({ code: 0, tenant_access_token: 'tok', expire: 3600 })
      }
      requests.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined })
      return Response.json({ code: 0, data: { message_id: 'om_dm_file_1', chat_id: 'oc_dm_1' } })
    })
    const res = await feishu.sendDirect(
      'ou_owner_1',
      { type: 'file', content: { file_key: 'fk_123' } },
      'uuid-file-1'
    )
    assert.equal(res.id, 'om_dm_file_1')
    assert.equal(requests.length, 1)
    assert.equal(requests[0].body.msg_type, 'file')
    assert.equal(requests[0].body.content, JSON.stringify({ file_key: 'fk_123' }))
  }

  // 4d. Card mode (分步折叠) sends Card 2.0 via sendDirect and falls back to text on FeishuApiError
  {
    const now = Date.now()
    const s = config()
    s.directory = { groups: [{ id: 'oc_alert_group', name: '卡片模式群' }], people: [] }
    s.rules.features[0].mode = '分步折叠'
    s.rules.features[0].autoWatch = [makeAutoWatchRule()]
    const f = fixture(s, { clock: () => now })
    const q: Question = {
      number: 802,
      uid: 'u_802',
      event: 'ev_802',
      version: 1,
      title: '卡片模式确认',
      decisions: [{ prompt: '是否继续？', options: ['继续'], multi: false }]
    }
    f.bot.status = { question: q }
    const trigger = message(
      rawAlertBotEvent({ text: '【P1】卡片模式触发', messageId: 'om_card_mode_1', time: now }),
      'robot',
      { allowAutoWatch: true }
    )!
    await f.engine.receive(trigger)
    await f.ticks(2)

    const askTicket = f.cards()[0]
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
    })

    // First deliver(): succeeds with Card 2.0
    f.bot.status = { answer: '已按卡片模式转交处理。', activityAt: now + 1000 }
    await f.ticks(2)
    const dmCard: any = f.io.directSends[1].body
    assert.equal(dmCard.schema, '2.0')
    assert(JSON.stringify(dmCard).includes('来源群：卡片模式群 · [查看原群消息]('))
    assert(JSON.stringify(dmCard).includes('已按卡片模式转交处理。'))

    // Async reply when Feishu rejects interactive card -> automatically falls back to text via sendDirect
    const origDirect = f.io.sendDirect.bind(f.io)
    f.io.sendDirect = async (openId, body, key) => {
      if (typeof body === 'object' && 'schema' in body) {
        throw new FeishuApiError(230099, 'card rejected')
      }
      return origDirect(openId, body, key)
    }
    const topic = Object.values(f.state().topics)[0]
    f.bot.chats = async () => [
      {
        id: topic.chat!,
        name: '卡片会话',
        home: false,
        closed: false,
        lastActivityAt: now + 10_000,
        lastSaid: '最终闭环：已降级纯文本兜底送达。'
      }
    ]
    f.bot.inspectChat = async () => ({
      state: 'done',
      entries: [{ kind: 'message', role: 'assistant', text: '最终闭环：已降级纯文本兜底送达。' }]
    })
    await f.engine.watch(now + 11_000, true)
    assert.equal(typeof f.io.directSends[2].body, 'string')
    assert(String(f.io.directSends[2].body).includes('最终闭环：已降级纯文本兜底送达。'))
  }
})
