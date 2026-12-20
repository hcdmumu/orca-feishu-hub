import test from 'node:test'
import assert from 'node:assert/strict'
import {
  extractFingerprint,
  normalizeForFingerprint,
  parseLowNoiseReaction
} from '../src/autowatch'
import { Feishu, message, parseMessage } from '../src/feishu'
import { Controller } from '../src/worker'
import {
  migrateLegacyState,
  uid,
  validate,
  type AutoWatchRule,
  type Click,
  type Incoming,
  type Question
} from '../src/model'
import { config, fixture, incoming, testHost } from './fixture'

function makeRule(overrides: Partial<AutoWatchRule> = {}): AutoWatchRule {
  return {
    id: 'aw_rule_1',
    name: '群异常监控',
    enabled: true,
    chatIds: ['oc_watch_1'],
    senderMode: 'specific_or_external_bot',
    senderIds: [],
    includePatterns: [],
    excludePatterns: [],
    debounceSec: 30,
    cooldownMin: 20,
    escalatePatterns: ['CRITICAL|P0|严重'],
    maxConcurrent: 2,
    maxPerHour: 60,
    instructionPrompt: '',
    allowLowNoiseReaction: true,
    needsYouToOwnerDm: true,
    ...overrides
  }
}

function rawEvent(opts: {
  senderType?: string
  openId?: string
  userId?: string
  appId?: string
  chatId?: string
  msgType?: string
  content?: any
  mentions?: any[]
  messageId?: string
  time?: number
}) {
  return {
    app_id: 'demo',
    tenant_key: 'tenant',
    event_id: uid(),
    sender: {
      sender_type: opts.senderType ?? 'app',
      tenant_key: 'tenant',
      sender_id: {
        ...(opts.openId ? { open_id: opts.openId } : {}),
        ...(opts.userId ? { user_id: opts.userId } : {}),
        ...(opts.appId ? { app_id: opts.appId } : {})
      }
    },
    message: {
      message_id: opts.messageId || 'om_' + uid().slice(0, 8),
      chat_id: opts.chatId || 'oc_watch_1',
      chat_type: 'group',
      message_type: opts.msgType || 'text',
      create_time: String(opts.time ?? Date.now()),
      content: JSON.stringify(opts.content ?? { text: '服务异常 502' }),
      ...(opts.mentions ? { mentions: opts.mentions } : {})
    }
  }
}

test('1. 泛化发送者匹配（普通人 / 指定机器人 / 任意外部机器人）与不可关闭的防回环红线', async () => {
  let now = Date.now()
  const managed = new Set(['demo', 'robot', 'cli_hub_peer', 'ou_hub_peer'])
  const s = config()
  s.rules.features[0].autoWatch = [
    makeRule({
      id: 'r_specific',
      senderMode: 'specific_senders',
      senderIds: ['ou_vip_user', 'uid_ops_1', 'cli_ext_monitor'],
      debounceSec: 0,
      cooldownMin: 0
    })
  ]
  const f = fixture(s, { managedIds: () => managed, clock: () => now })

  // 1a. specific_senders matches human by open_id
  const mHumanOpen = message(
    rawEvent({ senderType: 'user', openId: 'ou_vip_user', content: { text: '接口超时需要跟进' }, time: now }),
    'robot',
    { allowAutoWatch: true }
  )!
  assert(mHumanOpen)
  await f.engine.receive(mHumanOpen)
  await f.ticks(3)
  assert.equal(f.bot.calls.length, 1)

  // 1b. specific_senders matches human by user_id
  const mHumanUid = message(
    rawEvent({
      senderType: 'user',
      openId: 'ou_other',
      userId: 'uid_ops_1',
      content: { text: '数据库延迟升高' },
      time: now + 100
    }),
    'robot',
    { allowAutoWatch: true }
  )!
  await f.engine.receive(mHumanUid)
  await f.ticks(3)
  assert.equal(f.bot.calls.length, 2)

  // 1c. specific_senders matches external bot by app_id even when mentioning someone else
  const mExtBot = message(
    rawEvent({
      senderType: 'app',
      appId: 'cli_ext_monitor',
      content: { text: '@_user_1 上游网关 503' },
      mentions: [{ key: '@_user_1', id: { open_id: 'ou_someone_else' }, name: '值班人' }],
      time: now + 200
    }),
    'robot',
    { allowAutoWatch: true }
  )!
  assert.equal(mExtBot.isBotSender, true)
  assert.equal(mExtBot.mentionsOther, true)
  await f.engine.receive(mExtBot)
  await f.ticks(3)
  assert.equal(f.bot.calls.length, 3)

  // 1d. specific_senders rejects unlisted user and unlisted external bot
  const mUnlistedUser = message(
    rawEvent({ senderType: 'user', openId: 'ou_stranger', content: { text: '闲聊一句' }, time: now + 300 }),
    'robot',
    { allowAutoWatch: true }
  )!
  const mUnlistedBot = message(
    rawEvent({ senderType: 'app', appId: 'cli_random_bot', content: { text: '随机播报' }, time: now + 310 }),
    'robot',
    { allowAutoWatch: true }
  )!
  await f.engine.receive(mUnlistedUser)
  await f.engine.receive(mUnlistedBot)
  await f.ticks(3)
  assert.equal(f.bot.calls.length, 3)

  // 1e. any_external_bot matches arbitrary external bot, rejects humans, NEVER triggers on self or managed peer
  s.rules.features[0].autoWatch = [
    makeRule({
      id: 'r_any_bot',
      senderMode: 'any_external_bot',
      senderIds: ['robot', 'ou_hub_peer', 'cli_hub_peer'], // even if mistakenly configured!
      debounceSec: 0,
      cooldownMin: 0
    })
  ]
  const mSelf = message(
    rawEvent({ senderType: 'app', openId: 'robot', content: { text: '己方发出' }, time: now + 400 }),
    'robot',
    { allowAutoWatch: true }
  )!
  assert.equal(mSelf.own, true)
  const mManagedPeer = message(
    rawEvent({
      senderType: 'app',
      openId: 'ou_hub_peer',
      appId: 'cli_hub_peer',
      content: { text: '同 Hub 另一机器人发出' },
      time: now + 410
    }),
    'robot',
    { allowAutoWatch: true }
  )!
  const mHumanIgnored = message(
    rawEvent({ senderType: 'user', openId: 'ou_vip_user', content: { text: '普通人消息' }, time: now + 420 }),
    'robot',
    { allowAutoWatch: true }
  )!
  const mWebhookBot = message(
    rawEvent({
      senderType: 'bot',
      content: { text: '外部 Webhook 机器人告警' },
      time: now + 430
    }),
    'robot',
    { allowAutoWatch: true }
  )!
  await f.engine.receive(mSelf)
  await f.engine.receive(mManagedPeer)
  await f.engine.receive(mHumanIgnored)
  assert.equal(f.bot.calls.length, 3, 'Self, managed peer, and human must not trigger any_external_bot')

  await f.engine.receive(mWebhookBot)
  await f.ticks(3)
  assert.equal(f.bot.calls.length, 4, 'External webhook bot must trigger any_external_bot')

  // Default message() without allowAutoWatch still rejects sender_type='app' (backward compatibility)
  assert.equal(
    message(rawEvent({ senderType: 'app', openId: 'ou_ext', time: now + 440 }), 'robot'),
    undefined
  )
})

test('2. 卡片正文提取（含 Card 1.0 i18n / Card 2.0）与包含/排除正则 0-Token 预筛 + 场景附加指令', async () => {
  const now = Date.now()
  const s = config()
  s.rules.features[0].autoWatch = [
    makeRule({
      id: 'r_filter',
      senderMode: 'any_external_bot',
      includePatterns: ['5\\d\\d|timeout|超时', '异常率'],
      excludePatterns: ['已恢复|RESOLVED'],
      debounceSec: 0,
      cooldownMin: 0,
      instructionPrompt: '优先核查上游状态码与近期变更，非严重故障仅贴表情。'
    })
  ]
  const f = fixture(s, { clock: () => now })

  // Interactive Card 2.0 matching excludePatterns -> dropped at 0 token
  const recoveredCard = message(
    rawEvent({
      senderType: 'app',
      openId: 'ou_alert_bot',
      msgType: 'interactive',
      content: {
        schema: '2.0',
        header: { title: { tag: 'plain_text', content: '【已恢复】网关 502 告警' } },
        body: { elements: [{ tag: 'markdown', content: '服务 checkout-api 已恢复正常' }] }
      },
      time: now
    }),
    'robot',
    { allowAutoWatch: true }
  )!
  assert(recoveredCard.text.includes('【已恢复】网关 502 告警'))
  await f.engine.receive(recoveredCard)
  await f.ticks(2)
  assert.equal(f.bot.calls.length, 0, 'Excluded recovery notification must be dropped')

  // Interactive Card 1.0 i18n not matching includePatterns -> dropped at 0 token
  const unrelatedCard = parseMessage(
    {
      message_id: 'om_i18n_1',
      msg_type: 'interactive',
      create_time: String(now),
      body: {
        content: JSON.stringify({
          i18n_header: { zh_cn: { title: { tag: 'plain_text', content: '每日巡检日报' } } },
          i18n_elements: { zh_cn: [{ tag: 'markdown', content: '所有节点健康度 100%' }] }
        })
      }
    },
    'robot',
    'demo'
  )
  assert(unrelatedCard.text.includes('每日巡检日报'))
  assert(unrelatedCard.text.includes('所有节点健康度 100%'))

  const mUnrelated = message(
    rawEvent({
      senderType: 'app',
      openId: 'ou_alert_bot',
      msgType: 'interactive',
      content: {
        i18n_header: { zh_cn: { title: { tag: 'plain_text', content: '每日巡检日报' } } },
        i18n_elements: { zh_cn: [{ tag: 'markdown', content: '所有节点健康度 100%' }] }
      },
      time: now + 100
    }),
    'robot',
    { allowAutoWatch: true }
  )!
  await f.engine.receive(mUnrelated)
  await f.ticks(2)
  assert.equal(f.bot.calls.length, 0, 'Non-matching message must be dropped')

  // Interactive Card matching includePatterns -> triggers with instructionPrompt injected
  const alertCard = message(
    rawEvent({
      senderType: 'app',
      openId: 'ou_alert_bot',
      msgType: 'interactive',
      content: {
        schema: '2.0',
        header: { title: { tag: 'plain_text', content: '【WARN】接口异常率升高' } },
        body: { elements: [{ tag: 'markdown', content: '服务: pay-gw 端点: POST /v1/charge 错误码 502' }] }
      },
      time: now + 200
    }),
    'robot',
    { allowAutoWatch: true }
  )!
  await f.engine.receive(alertCard)
  await f.ticks(3)
  assert.equal(f.bot.calls.length, 1)
  assert(f.bot.calls[0].text.includes('[群消息监听触发信息]'))
  assert(f.bot.calls[0].text.includes('[场景附加指令]'))
  assert(f.bot.calls[0].text.includes('优先核查上游状态码与近期变更'))
  assert(f.bot.calls[0].text.includes('POST /v1/charge'))
})

test('3. 防风暴三件套：指纹归一化、防抖合并、冷却静默累加、升级破冷却与并发/每小时限流', async () => {
  // 3a. Fingerprint stability across volatile timestamps, UUIDs, TraceIDs, query params, numbers
  const msgA =
    '【WARN】服务: order-srv 端点: POST /v2/submit 错误率 12.4% (18次) 耗时 1320ms requestId: 3281d948-d8d5-4d25-be51-8c7949a419c8 链接: https://o2.example.com/logs?traceId=abc123&t=1 时间: 2026-12-19 20:01:05'
  const msgB =
    '【WARN】服务: order-srv 端点: POST /v2/submit 错误率 19.8% (42次) 耗时 2410ms requestId: aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee 链接: https://o2.example.com/logs?traceId=xyz999&t=2 时间: 2026-12-19 20:01:28'
  const msgOtherEndpoint =
    '【WARN】服务: user-srv 端点: GET /v2/profile 错误率 12.4% (18次) 耗时 1320ms'

  assert.equal(normalizeForFingerprint(msgA), normalizeForFingerprint(msgB))
  assert.equal(extractFingerprint('oc_watch_1', msgA), extractFingerprint('oc_watch_1', msgB))
  assert.notEqual(
    extractFingerprint('oc_watch_1', msgA),
    extractFingerprint('oc_watch_1', msgOtherEndpoint)
  )
  assert.notEqual(extractFingerprint('oc_watch_1', msgA), extractFingerprint('oc_watch_2', msgA))

  // 3b. Debounce merging (30s window): 3 burst messages collapse into 1 trigger with merged count
  let now = Date.now()
  const s = config()
  s.rules.features[0].autoWatch = [
    makeRule({
      id: 'r_storm',
      senderMode: 'any_external_bot',
      debounceSec: 30,
      cooldownMin: 20,
      escalatePatterns: ['CRITICAL|P0|严重'],
      maxConcurrent: 2,
      maxPerHour: 60
    })
  ]
  const f = fixture(s, { clock: () => now })

  await f.engine.receive(
    message(rawEvent({ senderType: 'app', openId: 'ou_bot', content: { text: msgA }, time: now }), 'robot', {
      allowAutoWatch: true
    })!
  )
  now += 5_000
  await f.engine.receive(
    message(rawEvent({ senderType: 'app', openId: 'ou_bot', content: { text: msgB }, time: now }), 'robot', {
      allowAutoWatch: true
    })!
  )
  now += 10_000
  await f.engine.receive(
    message(
      rawEvent({
        senderType: 'app',
        openId: 'ou_bot',
        content: { text: msgB.replace('19.8%', '24.1%') },
        time: now
      }),
      'robot',
      { allowAutoWatch: true }
    )!
  )

  // Before 30s window elapses -> 0 LLM calls
  await f.ticks(2)
  assert.equal(f.bot.calls.length, 0, 'Must not trigger before debounce window elapses')

  // Advance past 30s -> triggers ONCE with mergedCount = 3
  now += 20_000
  await f.ticks(3)
  assert.equal(f.bot.calls.length, 1, '3 burst messages must merge into exactly 1 trigger')
  assert(f.bot.calls[0].text.includes('共合并 3 条同类消息'), f.bot.calls[0].text)

  // 3c. Cooldown (20m): 2 more WARN messages with same fingerprint are silently suppressed & counted
  now += 60_000
  for (let i = 0; i < 2; i++) {
    await f.engine.receive(
      message(
        rawEvent({
          senderType: 'app',
          openId: 'ou_bot',
          content: { text: msgA.replace('12.4%', `${25 + i}%`) },
          time: now + i * 1000
        }),
        'robot',
        { allowAutoWatch: true }
      )!
    )
  }
  now += 40_000
  await f.ticks(3)
  assert.equal(f.bot.calls.length, 1, 'Same fingerprint during cooldown must NOT trigger LLM')
  const cdEntry = Object.values(f.state().autoWatchState!.cooldowns)[0]
  assert.equal(cdEntry.suppressedCount, 2, 'Cooldown must accumulate suppressed count silently')

  // 3d. Escalation (WARN -> CRITICAL on same service/endpoint) shares fingerprint and breaks cooldown ONCE!
  const escalatedMsg = msgA.replace('【WARN】', '【CRITICAL】').replace('12.4%', '60.5%')
  assert.equal(
    extractFingerprint('oc_watch_1', escalatedMsg),
    extractFingerprint('oc_watch_1', msgA),
    'WARN and CRITICAL on the same service/endpoint must share one stable fingerprint'
  )
  now += 60_000
  await f.engine.receive(
    message(
      rawEvent({
        senderType: 'app',
        openId: 'ou_bot',
        content: { text: escalatedMsg },
        time: now
      }),
      'robot',
      { allowAutoWatch: true }
    )!
  )
  now += 35_000
  await f.ticks(3)
  assert.equal(f.bot.calls.length, 2, 'CRITICAL escalation must break cooldown')
  assert(f.bot.calls[1].text.includes('破冷却升级'))
  assert(f.bot.calls[1].text.includes('此前冷却期已静默累加 2 条'))

  // Repeated CRITICAL immediately after stays inside escalated cooldown (no storm!)
  now += 15_000
  await f.engine.receive(
    message(
      rawEvent({
        senderType: 'app',
        openId: 'ou_bot',
        content: { text: escalatedMsg.replace('60.5%', '71.2%') },
        time: now
      }),
      'robot',
      { allowAutoWatch: true }
    )!
  )
  now += 35_000
  await f.ticks(3)
  assert.equal(f.bot.calls.length, 2, 'Repeated CRITICAL alert must stay in cooldown')

  // 3e. Concurrency limit (maxConcurrent = 1) & Hourly limit (maxPerHour = 2)
  let tLim = Date.now()
  const sLim = config()
  sLim.rules.features[0].autoWatch = [
    makeRule({
      id: 'r_lim',
      senderMode: 'any_external_bot',
      debounceSec: 0,
      cooldownMin: 0,
      maxConcurrent: 1,
      maxPerHour: 2
    })
  ]
  const fLim = fixture(sLim, { clock: () => tLim })
  fLim.bot.status = { phase: 'working' } // keep job #1 active

  await fLim.engine.receive(
    message(rawEvent({ senderType: 'app', openId: 'ou_bot', content: { text: '告警一 alpha' }, time: tLim }), 'robot', {
      allowAutoWatch: true
    })!
  )
  await fLim.ticks(1)
  // Second distinct alert while #1 is active -> blocked by maxConcurrent = 1
  await fLim.engine.receive(
    message(rawEvent({ senderType: 'app', openId: 'ou_bot', content: { text: '告警二 beta' }, time: tLim + 100 }), 'robot', {
      allowAutoWatch: true
    })!
  )
  await fLim.ticks(1)
  assert.equal(fLim.bot.calls.length, 1, 'Concurrency limit must block 2nd simultaneous auto-watch job')
  assert(fLim.state().logs.some((l) => l.note.includes('单群并发上限')))

  // Finish job #1 -> now job #2 can run (hourly count becomes 2)
  fLim.bot.status = { answer: '[FEISHU_REACT:OK]' }
  await fLim.ticks(3)
  await fLim.engine.receive(
    message(rawEvent({ senderType: 'app', openId: 'ou_bot', content: { text: '告警三 gamma' }, time: tLim + 200 }), 'robot', {
      allowAutoWatch: true
    })!
  )
  await fLim.ticks(3)
  assert.equal(fLim.bot.calls.length, 2)

  // 3rd trigger in the same hour -> blocked by maxPerHour = 2
  await fLim.engine.receive(
    message(rawEvent({ senderType: 'app', openId: 'ou_bot', content: { text: '告警四 delta' }, time: tLim + 300 }), 'robot', {
      allowAutoWatch: true
    })!
  )
  await fLim.ticks(3)
  assert.equal(fLim.bot.calls.length, 2, 'Hourly quota must block 3rd trigger within 1 hour')
  assert(fLim.state().logs.some((l) => l.note.includes('每小时上限')))
})

test('4. 群内低扰协议：[FEISHU_REACT:<emoji>] 仅贴表情零刷屏，正常回复仍走原话题', async () => {
  assert.equal(parseLowNoiseReaction('[FEISHU_REACT:EYES]'), 'EYES')
  assert.equal(parseLowNoiseReaction('  [FEISHU_REACT:thumbsup]  '), 'THUMBSUP')
  assert.equal(parseLowNoiseReaction('[FEISHU_REACT:OK] 附带正文'), undefined)

  const now = Date.now()
  const s = config()
  s.rules.features[0].autoWatch = [
    makeRule({
      id: 'r_low_noise',
      senderMode: 'any_external_bot',
      debounceSec: 0,
      cooldownMin: 0,
      allowLowNoiseReaction: true
    })
  ]
  const f = fixture(s, { clock: () => now })
  f.bot.status = { answer: '[FEISHU_REACT:EYES]' }

  const m1 = message(
    rawEvent({ senderType: 'app', openId: 'ou_bot', content: { text: '低优抖动告警' }, time: now }),
    'robot',
    { allowAutoWatch: true }
  )!
  await f.engine.receive(m1)
  await f.ticks(3)

  assert.equal(f.io.sends.length, 0, 'Low-noise reaction must send ZERO message cards to the group')
  assert.equal(f.io.edits.length, 0, 'Low-noise rule must send ZERO progress cards')
  assert.deepEqual(f.io.reactions, ['EYES'], 'Must react with exact parsed emoji type')

  // Normal reply on the same rule delivers in thread as usual
  f.bot.status = { answer: '已定位到核心报错原因：上游配额耗尽，建议扩容。' }
  const m2 = message(
    rawEvent({ senderType: 'app', openId: 'ou_bot', content: { text: '严重错误：配额耗尽' }, time: now + 1000 }),
    'robot',
    { allowAutoWatch: true }
  )!
  await f.engine.receive(m2)
  await f.ticks(3)
  assert.equal(f.io.sends.length, 1, 'Normal reply must still be sent to original group thread')
  assert.equal(f.io.sends[0].m.id, m2.id)
  assert(JSON.stringify(f.io.sends[0].body).includes('上游配额耗尽'))
})

test('5. 群会话 Needs you 定向推送主人私聊 + 多轮状态流转（待决策 → in_progress → 修复待审）+ 原群话题保留', async () => {
  const now = Date.now()
  const s = config()
  s.directory = { groups: [{ id: 'oc_watch_1', name: '线上告警群' }], people: [] }
  // Even with feature.dm = false, owner DM redirect & callback MUST work!
  s.rules.features[0].dm = false
  s.rules.features[0].autoWatch = [
    makeRule({
      id: 'r_dm_ny',
      senderMode: 'any_external_bot',
      debounceSec: 0,
      cooldownMin: 0,
      allowLowNoiseReaction: true,
      needsYouToOwnerDm: true
    })
  ]
  const f = fixture(s, { clock: () => now })

  // Round 1 Needs you (decision with 3 dynamic options)
  const q1: Question = {
    number: 88,
    uid: 'item-88',
    event: 'ev_round1',
    version: 2,
    title: '发现高错率接口',
    body: '建议创建修复任务并限流降级。',
    decisions: [
      {
        prompt: '请选择处理方式',
        options: ['立即派发修复', '仅开启降级', '忽略本次'],
        multi: false,
        recommended: 0
      }
    ]
  }
  f.bot.status = { question: q1 }

  const triggerMsg = message(
    rawEvent({
      senderType: 'app',
      openId: 'ou_alert',
      chatId: 'oc_watch_1',
      messageId: 'om_alert_origin',
      content: { text: '【CRITICAL】订单接口 500 飙升' },
      time: now
    }),
    'robot',
    { allowAutoWatch: true }
  )!
  await f.engine.receive(triggerMsg)
  await f.ticks(3)

  // Verify card went ONLY to owner DM, NEVER to public group!
  assert.equal(f.io.sends.length, 0, 'Needs you card must NOT be posted to the public group')
  assert.equal(f.io.directSends.length, 1, 'Round 1 Needs you card must be pushed to owner DM')
  assert.equal(f.io.directSends[0].openId, 'me')
  const card1Json = JSON.stringify(f.io.directSends[0].body)
  assert(card1Json.includes('线上告警群'), 'DM card must display source group name')
  assert(
    card1Json.includes('https://applink.feishu.cn/client/chat/open?openChatId=oc_watch_1&openMessageId=om_alert_origin'),
    'DM card must include jump link to original group message'
  )
  assert(card1Json.includes('立即派发修复') && card1Json.includes('仅开启降级') && card1Json.includes('忽略本次'))

  // Non-owner trying to click DM card is rejected
  const ticket1 = f.cards()[0]
  assert.equal(ticket1.targetDm, true)
  const strangerClick: Click = {
    app: 'demo',
    tenant: 'tenant',
    event: uid(),
    actor: 'stranger',
    room: f.io.directSends[0].room,
    card: ticket1.card!,
    token: ticket1.token,
    dm: true,
    pick: 0,
    form: {}
  }
  assert.equal(await f.engine.submit(strangerClick), false, 'Non-owner must be rejected')

  // Owner clicks option 0 in DM -> relays to Orca Item -> patches DM card #1 to green receipt
  const ownerClick1: Click = {
    app: 'demo',
    tenant: 'tenant',
    event: uid(),
    actor: 'me',
    room: f.io.directSends[0].room,
    card: ticket1.card!,
    token: ticket1.token,
    dm: true,
    pick: 0,
    form: {}
  }
  assert.equal(await f.engine.submit(ownerClick1), true, 'Owner click in DM must succeed even when feature.dm=false')
  assert.deepEqual(f.bot.answers, ['1. 立即派发修复'])

  // Next tick confirms Round 1 write-back & patches DM card #1
  f.bot.status = { phase: '正在执行修复…' }
  await f.ticks(1)
  assert.equal(f.state().cards[ticket1.token].state, 'accepted')
  assert.equal(f.io.edits.filter((e) => e.id === ticket1.card).length, 1, 'Old DM card #1 must be patched to receipt')
  assert(JSON.stringify(f.io.edits[0].body).includes('线上告警群'), 'Patched receipt keeps group provenance')

  // Round 2 Needs you on the SAME Item #88 (version 4, ev_round2: fix ready for review)
  const q2: Question = {
    number: 88,
    uid: 'item-88',
    event: 'ev_round2',
    version: 4,
    title: '修复已完成待审核',
    body: '单元测试已通过，是否合并发布？',
    decisions: [
      {
        prompt: '审核结论',
        options: ['批准发布', '退回修改'],
        multi: false,
        recommended: 0
      }
    ]
  }
  f.bot.status = { question: q2 }
  await f.ticks(2)

  assert.equal(f.io.sends.length, 0, 'Round 2 Needs you card must still NOT leak into public group')
  assert.equal(f.io.directSends.length, 2, 'Round 2 Needs you card must be pushed to owner DM')
  const card2Json = JSON.stringify(f.io.directSends[1].body)
  assert(card2Json.includes('修复已完成待审核'))
  assert(card2Json.includes('批准发布') && card2Json.includes('退回修改'))

  const ticket2 = f.cards().find((c) => c.q?.event === 'ev_round2')!
  assert(ticket2 && ticket2.token !== ticket1.token)

  // Owner clicks Round 2 button in DM
  const ownerClick2: Click = {
    app: 'demo',
    tenant: 'tenant',
    event: uid(),
    actor: 'me',
    room: f.io.directSends[1].room,
    card: ticket2.card!,
    token: ticket2.token,
    dm: true,
    pick: 0,
    form: {}
  }
  assert.equal(await f.engine.submit(ownerClick2), true)
  assert.deepEqual(f.bot.answers, ['1. 立即派发修复', '1. 批准发布'])

  // Bot finishes and sends final summary -> under rc.12 DM-only takeover, delivered ONLY to owner DM (zero group spam)!
  f.bot.status = { answer: '修复已发布，线上错误率已恢复正常。' }
  await f.ticks(3)
  assert.equal(f.io.edits.filter((e) => e.id === ticket2.card).length, 1, 'DM card #2 must be patched to receipt')
  assert.equal(f.io.sends.length, 0, 'After owner DM takeover, final summary must NOT spam original alert group')
  assert.equal(f.io.directSends.length, 3, 'Owner DM receives final summary after 2 Needs you cards')
  assert(JSON.stringify(f.io.directSends[2].body).includes('修复已发布，线上错误率已恢复正常。'))
  assert(JSON.stringify(f.io.directSends[2].body).includes('线上告警群'))

  // Original topic binding preserved intact!
  const topic = Object.values(f.state().topics)[0]
  assert.equal(topic.room, 'oc_watch_1')
  assert.equal(topic.root, 'om_alert_origin')
  assert.equal(topic.dm, false)
})

test('6. Feishu.sendDirect HTTP 契约与异步 watch 多轮 Needs you 定向推私聊', async () => {
  // 6a. Verify Feishu.sendDirect calls POST im/v1/messages?receive_id_type=open_id
  const requests: { url: string; method: string; body: any }[] = []
  const feishu = new Feishu('demo', 'secret', async (u, init) => {
    const url = String(u)
    if (url.includes('tenant_access_token')) {
      return Response.json({ code: 0, tenant_access_token: 'tok', expire: 3600 })
    }
    requests.push({
      url,
      method: init?.method || 'GET',
      body: init?.body ? JSON.parse(String(init.body)) : undefined
    })
    return Response.json({
      code: 0,
      data: { message_id: 'om_dm_card_1', chat_id: 'oc_dm_owner' }
    })
  })
  const delivery = await feishu.sendDirect('ou_owner_1', { schema: '2.0' } as any, 'uuid-dm-1')
  assert.equal(delivery.id, 'om_dm_card_1')
  assert.equal(delivery.room, 'oc_dm_owner')
  assert.equal(requests.length, 1)
  assert(requests[0].url.endsWith('/open-apis/im/v1/messages?receive_id_type=open_id'))
  assert.equal(requests[0].method, 'POST')
  assert.equal(requests[0].body.receive_id, 'ou_owner_1')
  assert.equal(requests[0].body.msg_type, 'interactive')
  assert.equal(requests[0].body.uuid, 'uuid-dm-1')

  // 6b. Async watch() Round 2 Needs you after Round 1 job finished
  const now = Date.now()
  const s = config()
  s.rules.features[0].groupConfirmMode = 'owner_dm'
  s.rules.features[0].needsYouToOwnerDm = true // Bot-level switch works for regular group @ too!
  const f = fixture(s, { clock: () => now })
  f.bot.status = { answer: '已派发后台修复任务，完成后通知。' }

  await f.engine.receive(incoming({ id: 'om_group_q1', room: 'oc_ops', text: '帮忙排查下这个问题', time: now }))
  await f.ticks(3)
  assert.equal(f.jobs()[0].stage, 'done')
  const topic = Object.values(f.state().topics)[0]
  assert(topic.chat && topic.watchActive)

  // Later, watch() discovers a new needs_you item on that chat
  f.bot.chats = async () => [{ id: topic.chat!, name: '排查会话', home: false, closed: false, lastActivityAt: now + 60_000 }]
  f.bot.inspectChat = async () => ({ state: 'idle', entries: [] })
  f.bot.listNeedsYou = async () => ({
    items: [
      {
        number: 99,
        uid: 'item-99',
        version: 3,
        status: 'needs_you',
        chat: { id: topic.chat! },
        question: { eventId: 'ev_async_2', text: '后台修复完成，请确认发布' },
        updatedAt: now + 60_000
      }
    ],
    inProgressCount: 0
  })
  f.bot.showItem = async () => ({
    item: {
      number: 99,
      uid: 'item-99',
      version: 3,
      status: 'needs_you',
      title: '后台修复待审核',
      chat: { id: topic.chat! },
      owner: { botId: 'portrait' },
      question: {
        eventId: 'ev_async_2',
        text: '后台修复完成，请确认发布',
        decisions: [{ question: '是否合并发布？', options: ['确认合并', '暂不合并'], multi: false }]
      }
    },
    events: []
  })

  await f.engine.watch(now + 65_000, true)
  assert.equal(f.io.directSends.length, 1, 'Async watch() Needs you must push to owner DM')
  const asyncCard = JSON.stringify(f.io.directSends[0].body)
  assert(asyncCard.includes('oc_ops'), 'Fallback group ID displayed when group name not cached')
  assert(asyncCard.includes('确认合并') && asyncCard.includes('暂不合并'))
})

test('7. 旧配置无损向后兼容与正则校验', async () => {
  // Legacy 2.5.0-rc.4 state without autoWatch / needsYouToOwnerDm / autoWatchState
  const legacy: any = config()
  for (const feat of legacy.rules.features) {
    delete feat.autoWatch
    delete feat.needsYouToOwnerDm
    delete feat.memberAccessMode
    delete feat.groupConfirmMode
  }
  const migrated = migrateLegacyState(legacy)
  assert.deepEqual(migrated.rules.features[0].autoWatch, [])
  assert.equal(migrated.rules.features[0].needsYouToOwnerDm, false)
  assert.equal(migrated.rules.features[0].memberAccessMode, 'owner_and_group_members')
  assert.equal(migrated.rules.features[0].groupConfirmMode, 'group_owner_and_requester')

  // Default maxPerHour is 60 when omitted; explicit saved values (including 20 or 100) are preserved
  const withDefaultMaxPerHour: any = structuredClone(migrated.rules)
  withDefaultMaxPerHour.features[0].autoWatch = [
    { id: 'aw_default_mph', name: '默认每小时上限' },
    { id: 'aw_explicit_20', name: '显式保留20', maxPerHour: 20 },
    { id: 'aw_explicit_100', name: '显式保留100', maxPerHour: 100 }
  ]
  const validatedMph = validate(withDefaultMaxPerHour)
  assert.equal(validatedMph.features[0].autoWatch[0].maxPerHour, 60)
  assert.equal(validatedMph.features[0].autoWatch[1].maxPerHour, 20)
  assert.equal(validatedMph.features[0].autoWatch[2].maxPerHour, 100)

  // Invalid regex pattern rejected on validate()
  const bad = structuredClone(migrated.rules)
  bad.features[0].autoWatch = [makeRule({ includePatterns: ['[invalid-regex'] })]
  assert.throws(() => validate(bad), /无效正则表达式/)

  // Duplicate autoWatch rule IDs rejected on validate()
  const dup = structuredClone(migrated.rules)
  dup.features[0].autoWatch = [makeRule({ id: 'same_id' }), makeRule({ id: 'same_id', name: '规则 2' })]
  assert.throws(() => validate(dup), /群消息监听规则 ID 不能重复/)

  // Controller.managedBotIds collects all managed Feishu apps
  const h = testHost()
  const c = new Controller(h.host)
  assert.equal(c.managedBotIds().size, 0)
})
