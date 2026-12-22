import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  collectPollableAutoWatchChatIds,
  matchAutoWatchRule,
  matchesSender
} from '../src/autowatch'
import { Feishu, FeishuApiError, message, parseMessage } from '../src/feishu'
import {
  addons,
  diagnostic,
  scopeGroups,
  scopes,
  uid,
  type AutoWatchRule,
  type Incoming
} from '../src/model'
import { config, fixture, incoming } from './fixture'

function makeWatchRule(overrides: Partial<AutoWatchRule> = {}): AutoWatchRule {
  return {
    id: 'aw_v266_' + uid().slice(0, 6),
    name: '监控告警监听',
    enabled: true,
    chatIds: ['oc_ops_alert'],
    senderMode: 'specific_senders',
    senderIds: ['cli_ab8c27b313b99cfb'],
    includePatterns: [],
    excludePatterns: [],
    debounceSec: 15,
    cooldownMin: 10,
    escalatePatterns: ['CRITICAL|P0'],
    maxConcurrent: 2,
    maxPerHour: 60,
    instructionPrompt: '仅分析告警根因。',
    allowLowNoiseReaction: true,
    needsYouToOwnerDm: true,
    ...overrides
  }
}

test('1. listRoomMembersV2 / listRoomBots / message() 完整提取 open_bot_id 且不再丢弃', async () => {
  const client = new Feishu('cli_self0000000001', 'secret', (async (url: string) => {
    if (url.includes('tenant_access_token')) {
      return Response.json({ code: 0, tenant_access_token: 'tok', expire: 7200 })
    }
    if (url.includes('/im/v1/chats/oc_openbot/members/list')) {
      return Response.json({
        code: 0,
        data: {
          users: [{ member_id: 'ou_owner', name: '主人' }],
          bots: [
            // Only open_bot_id + app_id (no member_id / open_id)
            { open_bot_id: 'ou_manolo_open_bot', app_id: 'cli_ab8c27b313b99cfb', name: 'Manolo Bot' }
          ],
          has_more: false
        }
      })
    }
    if (url.includes('/im/v1/messages?')) {
      return Response.json({
        code: 0,
        data: {
          items: [
            // Message sender carrying app_id as id AND open_bot_id on sender
            {
              message_id: 'om_bot_msg_1',
              sender: {
                id: 'cli_webhook_alert_01',
                id_type: 'app_id',
                open_bot_id: 'ou_webhook_open_bot',
                sender_type: 'app',
                name: 'Prometheus Bot'
              }
            },
            // Message sender with id_type = open_bot_id
            {
              message_id: 'om_bot_msg_2',
              sender: {
                id: 'ou_only_open_bot_id',
                id_type: 'open_bot_id',
                sender_type: 'bot',
                name: '巡检机器人'
              }
            }
          ],
          has_more: false
        }
      })
    }
    throw new Error('Unexpected URL: ' + url)
  }) as typeof fetch)
  client.scopeTo('ou_self_bot')

  const users = await client.list('oc_openbot')
  assert.deepEqual(users, [{ id: 'ou_owner', name: '主人' }])

  const { bots } = await client.listRoomBots('oc_openbot', new Set(['cli_self0000000001', 'ou_self_bot']))
  assert.deepEqual(bots, [
    {
      id: 'ou_manolo_open_bot',
      name: 'Manolo Bot',
      kind: 'bot',
      openId: 'ou_manolo_open_bot',
      appId: 'cli_ab8c27b313b99cfb'
    },
    {
      id: 'ou_webhook_open_bot',
      name: 'Prometheus Bot',
      kind: 'bot',
      openId: 'ou_webhook_open_bot',
      appId: 'cli_webhook_alert_01'
    },
    {
      id: 'ou_only_open_bot_id',
      name: '巡检机器人',
      kind: 'bot',
      openId: 'ou_only_open_bot_id'
    }
  ])

  // message() extracts sender.sender_id.open_bot_id and sender.open_bot_id
  const evNested = message(
    {
      app_id: 'demo',
      tenant_key: 'tenant',
      event_id: 'ev_open_bot_nested',
      sender: {
        sender_type: 'app',
        tenant_key: 'tenant',
        sender_id: { open_bot_id: 'ou_manolo_open_bot', app_id: 'cli_ab8c27b313b99cfb' }
      },
      message: {
        message_id: 'om_ev_1',
        chat_id: 'oc_openbot',
        chat_type: 'group',
        message_type: 'text',
        create_time: String(Date.now()),
        content: JSON.stringify({ text: '告警测试' })
      }
    },
    'ou_self_bot',
    { allowAutoWatch: true }
  )
  assert(evNested)
  assert.equal(evNested.source, 'ws')
  assert.equal(evNested.actor, 'ou_manolo_open_bot')
  assert(evNested.senderIds?.includes('ou_manolo_open_bot'))
  assert(evNested.senderIds?.includes('cli_ab8c27b313b99cfb'))

  const evTop = message(
    {
      app_id: 'demo',
      tenant_key: 'tenant',
      event_id: 'ev_open_bot_top',
      sender: {
        sender_type: 'app',
        tenant_key: 'tenant',
        open_bot_id: 'ou_top_open_bot'
      },
      message: {
        message_id: 'om_ev_2',
        chat_id: 'oc_openbot',
        chat_type: 'group',
        message_type: 'text',
        create_time: String(Date.now()),
        content: JSON.stringify({ text: '告警测试 2' })
      }
    },
    'ou_self_bot',
    { allowAutoWatch: true }
  )
  assert(evTop)
  assert.equal(evTop.actor, 'ou_top_open_bot')
  assert(evTop.senderIds?.includes('ou_top_open_bot'))
})

test('2. 仅存 app_id 的旧规则升级后无需重选即可匹配仅带 open_id/open_bot_id 或双 ID 的 Manolo Bot 消息', async () => {
  const now = Date.now()
  const s = config()
  // Legacy rule saved BEFORE upgrade: only contains cli_ab8c27b313b99cfb
  const legacyRule = makeWatchRule({
    id: 'r_legacy_manolo',
    name: 'Manolo 告警监听',
    chatIds: ['oc_ops_alert'],
    senderMode: 'specific_senders',
    senderIds: ['cli_ab8c27b313b99cfb'],
    debounceSec: 0,
    cooldownMin: 0
  })
  s.rules.features[0].autoWatch = [legacyRule]
  s.directory = {
    groups: [{ id: 'oc_ops_alert', name: '线上告警群' }],
    people: [
      {
        id: 'ou_manolo_bot',
        name: 'Manolo Bot',
        kind: 'bot',
        openId: 'ou_manolo_bot',
        appId: 'cli_ab8c27b313b99cfb'
      }
    ]
  }
  const managed = new Set(['demo', 'robot'])

  // 2a. Incoming message with ONLY open_bot_id -> matches via directory alias!
  const msgOnlyOpenId = message(
    {
      app_id: 'demo',
      tenant_key: 'tenant',
      event_id: 'ev_only_open',
      sender: { sender_type: 'app', sender_id: { open_bot_id: 'ou_manolo_bot' } },
      message: {
        message_id: 'om_only_open',
        chat_id: 'oc_ops_alert',
        chat_type: 'group',
        message_type: 'text',
        create_time: String(now),
        content: JSON.stringify({ text: '告警 A：延迟飙升' })
      }
    },
    'robot',
    { allowAutoWatch: true }
  )!
  assert.equal(matchesSender(msgOnlyOpenId, legacyRule, managed, s.directory.people), true)
  assert.equal(matchAutoWatchRule(s, msgOnlyOpenId, managed)?.rule.id, 'r_legacy_manolo')

  // 2b. Incoming message with dual IDs [app_id, open_bot_id] -> matches EVEN IF directory has NO openId yet!
  const msgDualIds = message(
    {
      app_id: 'demo',
      tenant_key: 'tenant',
      event_id: 'ev_dual_ids',
      sender: {
        sender_type: 'app',
        sender_id: { open_bot_id: 'ou_manolo_bot', app_id: 'cli_ab8c27b313b99cfb' }
      },
      message: {
        message_id: 'om_dual_ids',
        chat_id: 'oc_ops_alert',
        chat_type: 'group',
        message_type: 'text',
        create_time: String(now + 100),
        content: JSON.stringify({ text: '告警 B：502 错误' })
      }
    },
    'robot',
    { allowAutoWatch: true }
  )!
  assert.equal(matchesSender(msgDualIds, legacyRule, managed, []), true)

  // 2c. Engine end-to-end dispatches immediately AND uses real bot name "Manolo Bot" in session title!
  const f = fixture(s, { managedIds: () => managed, clock: () => now })
  await f.engine.receive(msgOnlyOpenId)
  await f.ticks(3)
  assert.equal(f.bot.calls.length, 1)
  assert(
    f.bot.calls[0].subject?.startsWith('Manolo Bot · '),
    'Session title should display resolved external bot name: ' + f.bot.calls[0].subject
  )
})

test('3. 增量轮询兜底：启动基线不回放历史、新消息按时间正序触发防抖与派发、与 WS 共用 s.seen 零重复、排除托管机器人、报错退避与防重入', async () => {
  const t0 = 1_760_000_000_000
  let now = t0
  const managed = new Set(['demo', 'robot', 'cli_hub_peer', 'ou_hub_peer'])

  const s = config()
  s.directory = {
    groups: [{ id: 'oc_ops_alert', name: '线上告警群' }],
    people: [
      {
        id: 'ou_manolo_bot',
        name: 'Manolo Bot',
        kind: 'bot',
        openId: 'ou_manolo_bot',
        appId: 'cli_ab8c27b313b99cfb'
      }
    ]
  }
  s.rules.features[0].autoWatch = [
    makeWatchRule({
      id: 'r_poll_1',
      name: '告警轮询规则',
      chatIds: ['oc_ops_alert'],
      senderMode: 'specific_senders',
      senderIds: ['cli_ab8c27b313b99cfb'],
      debounceSec: 10,
      cooldownMin: 0
    }),
    makeWatchRule({
      id: 'r_poll_disabled',
      name: '禁用规则',
      enabled: false,
      chatIds: ['oc_disabled_room'],
      senderMode: 'any_external_bot'
    })
  ]

  // Only active enabled rule chatIds are pollable
  assert.deepEqual(collectPollableAutoWatchChatIds(s), ['oc_ops_alert'])

  const apiCalls: { url: URL; startTime: string; pageSize: string; sortType: string }[] = []
  let mockItems: any[] = []
  let nextError: Error | null = null
  let holdFirstPoll: (() => void) | null = null
  let firstPollStarted: (() => void) | null = null

  const feishu = new Feishu('demo', 'secret', (async (rawUrl: string) => {
    const u = new URL(rawUrl)
    if (u.pathname.includes('tenant_access_token')) {
      return Response.json({ code: 0, tenant_access_token: 'tok', expire: 7200 })
    }
    if (u.pathname.endsWith('/open-apis/im/v1/messages')) {
      apiCalls.push({
        url: u,
        startTime: u.searchParams.get('start_time') || '',
        pageSize: u.searchParams.get('page_size') || '',
        sortType: u.searchParams.get('sort_type') || ''
      })
      if (firstPollStarted) {
        const notify = firstPollStarted
        firstPollStarted = null
        notify()
      }
      if (holdFirstPoll) {
        await new Promise<void>((resolve) => {
          const release = holdFirstPoll
          holdFirstPoll = null
          ;(globalThis as any).__releasePoll = resolve
          void release
        })
      }
      if (nextError) {
        const err = nextError
        nextError = null
        if (err instanceof FeishuApiError) {
          return Response.json({ code: err.code, msg: err.apiMsg })
        }
        throw err
      }
      return Response.json({ code: 0, data: { items: mockItems, has_more: false } })
    }
    throw new Error('Unexpected URL: ' + rawUrl)
  }) as typeof fetch)
  feishu.scopeTo('robot')

  const f = fixture(s, { managedIds: () => managed, clock: () => now })
  // Wire real Feishu.pollRoomBotMessages into fixture IO
  f.io.pollRoomBotMessages = (room, startTimeSec, opts) =>
    feishu.pollRoomBotMessages(room, startTimeSec, opts)

  // Step 3a: First call at t0 establishes startup baseline ONLY (0 HTTP requests, no history replay!)
  await f.engine.pollAutoWatch(now)
  assert.equal(apiCalls.length, 0, 'Baseline initialization must not fetch history')

  // Before 10s throttle interval -> still 0 HTTP requests
  now = t0 + 9_000
  await f.engine.pollAutoWatch(now)
  assert.equal(apiCalls.length, 0, 'Must respect 10s poll throttle')

  // Step 3b: At t0 + 10s, API returns:
  //   - pre-existing historical bot message (t0 - 2000) -> MUST be ignored!
  //   - managed peer bot message (t0 + 1000) -> MUST be skipped!
  //   - self bot message (t0 + 1500) -> MUST be skipped!
  //   - 2 NEW Manolo Bot messages (t0 + 3000 card, t0 + 2000 text, returned out-of-order desc) -> sorted asc, merged/dispatched!
  mockItems = [
    {
      message_id: 'om_new_2',
      msg_type: 'interactive',
      chat_id: 'oc_ops_alert',
      create_time: String(t0 + 3000),
      sender: { id: 'cli_ab8c27b313b99cfb', id_type: 'app_id', sender_type: 'app', tenant_key: 'tenant' },
      body: {
        content: JSON.stringify({
          schema: '2.0',
          header: { title: { tag: 'plain_text', content: '【WARN】支付网关 502 告警' } },
          body: { elements: [{ tag: 'markdown', content: '服务: pay-gw 端点: POST /v1/pay 错误率 18%' }] }
        })
      }
    },
    {
      message_id: 'om_new_1',
      msg_type: 'text',
      chat_id: 'oc_ops_alert',
      create_time: String(t0 + 2000),
      sender: { id: 'cli_ab8c27b313b99cfb', id_type: 'app_id', sender_type: 'app', tenant_key: 'tenant' },
      body: { content: JSON.stringify({ text: '【WARN】支付网关 502 告警 服务: pay-gw 端点: POST /v1/pay 错误率 12%' }) }
    },
    {
      message_id: 'om_managed_peer',
      msg_type: 'text',
      chat_id: 'oc_ops_alert',
      create_time: String(t0 + 1500),
      sender: { id: 'cli_hub_peer', id_type: 'app_id', sender_type: 'app', tenant_key: 'tenant' },
      body: { content: JSON.stringify({ text: '本插件另一机器人回复' }) }
    },
    {
      message_id: 'om_self_reply',
      msg_type: 'text',
      chat_id: 'oc_ops_alert',
      create_time: String(t0 + 1200),
      sender: { id: 'demo', id_type: 'app_id', sender_type: 'app', tenant_key: 'tenant' },
      body: { content: JSON.stringify({ text: '自己发的消息' }) }
    },
    {
      message_id: 'om_old_history',
      msg_type: 'text',
      chat_id: 'oc_ops_alert',
      create_time: String(t0 - 2000),
      sender: { id: 'cli_ab8c27b313b99cfb', id_type: 'app_id', sender_type: 'app', tenant_key: 'tenant' },
      body: { content: JSON.stringify({ text: '启动前的历史告警（绝不能重放）' }) }
    }
  ]

  now = t0 + 10_000
  await f.engine.pollAutoWatch(now)
  assert.equal(apiCalls.length, 1)
  assert.equal(apiCalls[0].url.searchParams.get('container_id_type'), 'chat')
  assert.equal(apiCalls[0].url.searchParams.get('container_id'), 'oc_ops_alert')
  assert.equal(apiCalls[0].startTime, String(Math.floor(t0 / 1000) - 5))
  assert.equal(apiCalls[0].sortType, 'ByCreateTimeDesc')
  assert.equal(apiCalls[0].pageSize, '20')

  // Debounce = 10s -> not dispatched yet!
  await f.ticks(1)
  assert.equal(f.bot.calls.length, 0)

  // Advance past debounce (10s) -> dispatches!
  now += 11_000
  await f.ticks(3)
  assert.equal(f.bot.calls.length, 1, 'New polled external bot alert must dispatch after debounce')
  assert(f.bot.calls[0].text.includes('支付网关 502 告警'))
  assert(!f.bot.calls[0].text.includes('启动前的历史告警'), 'Historical message must NEVER replay')
  assert(f.bot.calls[0].subject?.startsWith('Manolo Bot · '), 'Polled message must resolve real bot name')

  // Step 3c: WS delivers an already-polled message (om_new_1) -> MUST NOT re-trigger (shared s.seen)!
  const wsLateDup = message(
    {
      app_id: 'demo',
      tenant_key: 'tenant',
      event_id: 'ev_ws_late_dup',
      sender: {
        sender_type: 'app',
        sender_id: { open_bot_id: 'ou_manolo_bot', app_id: 'cli_ab8c27b313b99cfb' }
      },
      message: {
        message_id: 'om_new_1',
        chat_id: 'oc_ops_alert',
        chat_type: 'group',
        message_type: 'text',
        create_time: String(t0 + 2000),
        content: JSON.stringify({ text: '【WARN】支付网关 502 告警 服务: pay-gw 端点: POST /v1/pay 错误率 12%' })
      }
    },
    'robot',
    { allowAutoWatch: true }
  )!
  await f.engine.receive(wsLateDup)
  now += 12_000
  await f.ticks(3)
  assert.equal(f.bot.calls.length, 1, 'WS duplicate of already-polled message must NOT re-trigger')

  // Step 3d: Reverse direction! WS receives om_ws_first FIRST, then Poll fetches om_ws_first -> ZERO duplicate!
  const wsFirstTime = now + 500
  const wsFirst = message(
    {
      app_id: 'demo',
      tenant_key: 'tenant',
      event_id: 'ev_ws_first',
      sender: {
        sender_type: 'app',
        sender_id: { open_bot_id: 'ou_manolo_bot', app_id: 'cli_ab8c27b313b99cfb' }
      },
      message: {
        message_id: 'om_ws_first',
        chat_id: 'oc_ops_alert',
        chat_type: 'group',
        message_type: 'text',
        create_time: String(wsFirstTime),
        content: JSON.stringify({ text: '【WARN】库存服务连接池耗尽' })
      }
    },
    'robot',
    { allowAutoWatch: true }
  )!
  await f.engine.receive(wsFirst)

  // Poll sees the exact same message om_ws_first
  mockItems = [
    {
      message_id: 'om_ws_first',
      msg_type: 'text',
      chat_id: 'oc_ops_alert',
      create_time: String(wsFirstTime),
      sender: { id: 'cli_ab8c27b313b99cfb', id_type: 'app_id', sender_type: 'app', tenant_key: 'tenant' },
      body: { content: JSON.stringify({ text: '【WARN】库存服务连接池耗尽' }) }
    }
  ]
  now += 10_000
  await f.engine.pollAutoWatch(now)
  now += 12_000
  await f.ticks(3)
  assert.equal(f.bot.calls.length, 2, 'WS + Poll on same message must trigger exactly ONCE')
  assert(
    f.state().logs.some(
      (l) =>
        l.note.includes('source=poll') &&
        l.note.includes('message_id=om_ws_first') &&
        l.note.includes('result=skipped:duplicate')
    ),
    'Poll must log skipped:duplicate when WS already recorded message in s.seen'
  )

  // Step 3e: API error backoff (30s on 1st error, 60s on 2nd error) & smooth recovery
  const callsBeforeErr = apiCalls.length
  nextError = new FeishuApiError(99991672, 'no im:message.group_msg')
  now += 10_000
  await f.engine.pollAutoWatch(now)
  assert.equal(apiCalls.length, callsBeforeErr + 1)
  assert(
    f.state().logs.some(
      (l) =>
        l.note.includes('source=poll') &&
        l.note.includes('chat_id=oc_ops_alert') &&
        l.note.includes('result=poll_error') &&
        l.note.includes('code=99991672')
    ),
    'API error must log sanitized poll_error with error code'
  )

  // At +20s (< 30s backoff) -> MUST NOT poll yet!
  now += 20_000
  await f.engine.pollAutoWatch(now)
  assert.equal(apiCalls.length, callsBeforeErr + 1, 'Must stay backed off for 30s after 1st error')

  // At +31s -> retries, hits 2nd error -> backs off 60s
  nextError = new Error('ECONNRESET')
  now += 11_000
  await f.engine.pollAutoWatch(now)
  assert.equal(apiCalls.length, callsBeforeErr + 2)

  // At +45s (< 60s backoff) -> MUST NOT poll yet!
  now += 45_000
  await f.engine.pollAutoWatch(now)
  assert.equal(apiCalls.length, callsBeforeErr + 2, 'Must back off 60s after repeated errors')

  // Step 3f: In-flight concurrency guard prevents overlapping polls on same chatId
  now += 20_000
  mockItems = []
  let startedResolve!: () => void
  const startedPromise = new Promise<void>((r) => (startedResolve = r))
  firstPollStarted = startedResolve
  holdFirstPoll = () => {}
  const inflightCallsBefore = apiCalls.length
  const p1 = f.engine.pollAutoWatch(now)
  await startedPromise
  // Overlapping poll while p1 is still in-flight must return immediately without issuing a 2nd request!
  await f.engine.pollAutoWatch(now + 100)
  assert.equal(apiCalls.length, inflightCallsBefore + 1, 'In-flight guard must block overlapping poll')
  ;(globalThis as any).__releasePoll()
  await p1
})

test('4. parseMessage 仅将自身 self/app 标为 own:true，Feishu.history() 保留外部机器人历史上下文；resolveSenderName 展示真实名或兜底外部机器人', async () => {
  // 4a. parseMessage own判定
  const extMsg = parseMessage(
    {
      message_id: 'om_ext_1',
      msg_type: 'text',
      create_time: '5000',
      sender: { id: 'cli_ab8c27b313b99cfb', id_type: 'app_id', sender_type: 'app' },
      body: { content: JSON.stringify({ text: '外部告警：Redis 延迟升高' }) }
    },
    'ou_self_open',
    'cli_self_app'
  )
  assert.equal(extMsg.own, false, 'External app bot message must NOT be marked own:true')

  const ownByApp = parseMessage(
    {
      message_id: 'om_own_app',
      msg_type: 'text',
      create_time: '5100',
      sender: { id: 'cli_self_app', id_type: 'app_id', sender_type: 'app' },
      body: { content: JSON.stringify({ text: '自己的回复' }) }
    },
    'ou_self_open',
    'cli_self_app'
  )
  assert.equal(ownByApp.own, true)

  const ownByOpenId = parseMessage(
    {
      message_id: 'om_own_open',
      msg_type: 'text',
      create_time: '5200',
      sender: { open_bot_id: 'ou_self_open', sender_type: 'app' },
      body: { content: JSON.stringify({ text: '自己的回复 2' }) }
    },
    'ou_self_open',
    'cli_self_app'
  )
  assert.equal(ownByOpenId.own, true)

  // 4b. Feishu.history() preserves external bot context and own valid main-room replies while filtering own transient progress cards
  const feishu = new Feishu('cli_self_app', 'secret', (async (url: string) => {
    if (url.includes('tenant_access_token')) {
      return Response.json({ code: 0, tenant_access_token: 'tok', expire: 7200 })
    }
    return Response.json({
      code: 0,
      data: {
        items: [
          {
            message_id: 'om_own_progress',
            msg_type: 'text',
            chat_id: 'oc_hist',
            create_time: '4600',
            sender: { id: 'cli_self_app', sender_type: 'app', tenant_key: 'tenant' },
            body: { content: JSON.stringify({ text: '正在思考…' }) }
          },
          {
            message_id: 'om_own_hist',
            msg_type: 'text',
            chat_id: 'oc_hist',
            create_time: '4500',
            sender: { id: 'cli_self_app', sender_type: 'app', tenant_key: 'tenant' },
            body: { content: JSON.stringify({ text: '本机器人之前回复' }) }
          },
          {
            message_id: 'om_ext_hist',
            msg_type: 'text',
            chat_id: 'oc_hist',
            create_time: '4000',
            sender: { id: 'cli_ab8c27b313b99cfb', sender_type: 'app', tenant_key: 'tenant' },
            body: { content: JSON.stringify({ text: 'Manolo 历史告警：上游 503' }) }
          }
        ],
        has_more: false
      }
    })
  }) as typeof fetch)
  feishu.scopeTo('ou_self_open')

  const cur = incoming({ app: 'cli_self_app', room: 'oc_hist', time: 6000 })
  const hist = await feishu.history(cur, false, 1000, 10)
  assert.equal(hist.length, 2)
  assert.equal(hist[0].id, 'om_own_hist')
  assert.equal(hist[0].own, true)
  assert.equal(hist[1].id, 'om_ext_hist')
  assert.equal(hist[1].own, false)
  assert.equal(hist[1].text, 'Manolo 历史告警：上游 503')

  // 4c. resolveSenderName fallback when bot is unknown -> '外部机器人'
  const now = Date.now()
  const s = config()
  s.rules.features[0].autoWatch = [
    makeWatchRule({
      id: 'r_unknown_bot',
      chatIds: ['oc_ops_alert'],
      senderMode: 'any_external_bot',
      senderIds: [],
      debounceSec: 0,
      cooldownMin: 0
    })
  ]
  const f = fixture(s, { clock: () => now })
  const unknownBotMsg: Incoming = {
    app: 'demo',
    tenant: 'tenant',
    event: 'ev_unknown_bot',
    room: 'oc_ops_alert',
    dm: false,
    actor: 'cli_unknown_999',
    id: 'om_unknown_bot',
    time: now,
    text: '未知机器人告警',
    files: [],
    at: false,
    senderType: 'bot',
    isBotSender: true,
    senderIds: ['cli_unknown_999']
  }
  await f.engine.receive(unknownBotMsg)
  await f.ticks(3)
  assert.equal(f.bot.calls.length, 1)
  assert(
    f.bot.calls[0].subject?.startsWith('外部机器人 · '),
    'Unknown external bot should fall back to 外部机器人: ' + f.bot.calls[0].subject
  )
})

test('5. 脱敏诊断日志记录 enqueued / merged / dispatched / skipped:* 且严禁泄露正文或密钥；可选权限含 include_bot 且面板不重加提示', async () => {
  // 5a. Scope & panel contract check
  assert(scopes.includes('im:message.group_msg.include_bot:read'))
  assert.deepEqual(addons.scopes.tenant, scopes)
  const botGroup = scopeGroups.find((g) => g.scopes.includes('im:message.group_msg.include_bot:read'))
  assert(botGroup && botGroup.required === false, 'include_bot scope must be optional')
  const panelSrc = readFileSync('src/panel.ts', 'utf8')
  assert(!panelSrc.includes('im:message.group_msg'), 'Panel must NOT add group_msg / include_bot hint copy')

  // 5b. Diagnostic logs for enqueued, merged, dispatched, skipped:cooldown, skipped:sender_mismatch, skipped:content_mismatch
  let now = Date.now()
  const secretBody = '绝密正文内容 app_secret=superSecretValue1234567890 sk-proj-aBcDeFgHiJkLmNoPqRsTuVwXyZ123456'
  const s = config()
  s.rules.features[0].autoWatch = [
    makeWatchRule({
      id: 'r_log_test',
      name: '日志验证规则',
      chatIds: ['oc_log_room'],
      senderMode: 'specific_senders',
      senderIds: ['cli_alert_bot'],
      includePatterns: ['告警'],
      debounceSec: 10,
      cooldownMin: 5
    })
  ]
  const f = fixture(s, { clock: () => now })

  const mkBot = (id: string, senderId: string, text: string, time: number, source: 'ws' | 'poll' = 'ws'): Incoming => ({
    app: 'demo',
    tenant: 'tenant',
    event: 'ev_' + id,
    room: 'oc_log_room',
    dm: false,
    actor: senderId,
    id,
    time,
    text,
    files: [],
    at: false,
    senderType: 'app',
    isBotSender: true,
    senderIds: [senderId],
    source
  })

  // Unmatched sender -> skipped:sender_mismatch
  await f.engine.receive(mkBot('om_skip_sender', 'cli_other_bot', '告警 ' + secretBody, now))
  // Matched sender, unmatched content -> skipped:content_mismatch
  await f.engine.receive(mkBot('om_skip_content', 'cli_alert_bot', '普通播报 ' + secretBody, now + 10))
  // First matched -> enqueued
  await f.engine.receive(mkBot('om_hit_1', 'cli_alert_bot', '告警：接口超时 ' + secretBody, now + 20, 'poll'))
  // Second matched within debounce -> merged
  await f.engine.receive(mkBot('om_hit_2', 'cli_alert_bot', '告警：接口超时 ' + secretBody, now + 30, 'poll'))
  // Flush -> dispatched
  now += 15_000
  await f.ticks(2)
  // Third matched during cooldown -> skipped:cooldown
  await f.engine.receive(mkBot('om_hit_3', 'cli_alert_bot', '告警：接口超时 ' + secretBody, now + 100, 'ws'))

  const notes = f.state().logs.map((l) => l.note)
  assert(notes.some((n) => n.includes('source=ws') && n.includes('message_id=om_skip_sender') && n.includes('result=skipped:sender_mismatch')))
  assert(notes.some((n) => n.includes('source=ws') && n.includes('message_id=om_skip_content') && n.includes('result=skipped:content_mismatch')))
  assert(notes.some((n) => n.includes('source=poll') && n.includes('message_id=om_hit_1') && n.includes('chat_id=oc_log_room') && n.includes('senderType=app') && n.includes('ruleName=日志验证规则') && n.includes('result=enqueued')))
  assert(notes.some((n) => n.includes('source=poll') && n.includes('message_id=om_hit_2') && n.includes('result=merged')))
  assert(notes.some((n) => n.includes('source=poll') && n.includes('message_id=om_hit_1') && n.includes('result=dispatched')))
  assert(notes.some((n) => n.includes('source=ws') && n.includes('message_id=om_hit_3') && n.includes('result=skipped:cooldown')))

  for (const n of notes) {
    assert(!n.includes('绝密正文内容'), 'Log must NEVER contain message body text: ' + n)
    assert(!n.includes('superSecretValue1234567890'), 'Log must NEVER contain app_secret: ' + n)
    assert(!n.includes('sk-proj-'), 'Log must NEVER contain API keys: ' + n)
    assert.equal(diagnostic(n), n, 'Sanitized auto-watch log must remain visible through diagnostic(): ' + n)
  }
})
