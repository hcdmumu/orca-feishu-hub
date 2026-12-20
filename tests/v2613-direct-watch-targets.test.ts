import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  collectPollableAutoWatchChatIds,
  diagnoseAutoWatchMatch,
  matchAutoWatchRule,
  matchesSender
} from '../src/autowatch'
import { Feishu } from '../src/feishu'
import {
  senderModes,
  uid,
  validate,
  type AutoWatchRule,
  type Incoming,
  type Named
} from '../src/model'
import { config, fixture, incoming } from './fixture'

function makeWatchRule(overrides: Partial<AutoWatchRule> = {}): AutoWatchRule {
  return {
    id: 'aw_v2613_' + uid().slice(0, 6),
    name: '告警群直接勾选监听',
    enabled: true,
    chatIds: ['oc_ops_alert'],
    senderMode: 'any_sender',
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

test('1. model.ts：senderModes 包含 any_sender，默认值为 any_sender，旧持久化配置无损兼容', () => {
  assert(senderModes.includes('any_sender'))
  assert(senderModes.includes('specific_senders'))
  assert(senderModes.includes('any_external_bot'))
  assert(senderModes.includes('specific_or_external_bot'))

  const base = config()
  const rawRules: any = structuredClone(base.rules)
  rawRules.features[0].autoWatch = [
    // New/legacy rule with senderMode omitted and empty senderIds -> any_sender
    {
      id: 'r_omit_empty',
      name: '默认未勾选规则',
      enabled: true,
      chatIds: ['oc_ops_alert'],
      senderIds: []
    },
    // Legacy rule with senderMode omitted and non-empty senderIds -> specific_senders
    {
      id: 'r_omit_selected',
      name: '历史已选对象无模式字段',
      enabled: true,
      chatIds: ['oc_ops_alert'],
      senderIds: ['ou_manolo_bot']
    },
    // Legacy explicit any_external_bot preserved losslessly
    {
      id: 'r_legacy_ext',
      name: '旧版仅外部机器人',
      enabled: true,
      chatIds: ['oc_ops_alert'],
      senderMode: 'any_external_bot',
      senderIds: []
    },
    // Legacy explicit specific_or_external_bot preserved losslessly
    {
      id: 'r_legacy_combo',
      name: '旧版指定加外部机器人',
      enabled: true,
      chatIds: ['oc_ops_alert'],
      senderMode: 'specific_or_external_bot',
      senderIds: ['ou_colleague']
    },
    // Explicit specific_senders preserved losslessly
    {
      id: 'r_explicit_specific',
      name: '精确指定对象',
      enabled: true,
      chatIds: ['oc_ops_alert'],
      senderMode: 'specific_senders',
      senderIds: ['cli_manolo_app']
    }
  ]

  const validated = validate(rawRules)
  const rules = validated.features[0].autoWatch
  assert.equal(rules.find((r) => r.id === 'r_omit_empty')?.senderMode, 'any_sender')
  assert.equal(rules.find((r) => r.id === 'r_omit_selected')?.senderMode, 'specific_senders')
  assert.equal(rules.find((r) => r.id === 'r_legacy_ext')?.senderMode, 'any_external_bot')
  assert.equal(rules.find((r) => r.id === 'r_legacy_combo')?.senderMode, 'specific_or_external_bot')
  assert.equal(rules.find((r) => r.id === 'r_explicit_specific')?.senderMode, 'specific_senders')
})

test('2. senderIds 非空走 specific_senders 精确匹配（含双 ID open_id / app_id 互认），并始终排除托管机器人', async () => {
  const managed = new Set(['demo', 'robot', 'cli_hub_peer', 'ou_hub_peer'])
  const directoryPeople: Named[] = [
    {
      id: 'ou_manolo_bot',
      openId: 'ou_manolo_bot',
      appId: 'cli_manolo_app',
      name: 'Manolo Bot',
      kind: 'bot'
    },
    {
      id: 'ou_colleague',
      openId: 'ou_colleague',
      name: '同事小林',
      kind: 'user'
    }
  ]

  // Rule stores open_id for Manolo Bot + open_id for 同事小林
  const rule = makeWatchRule({
    senderMode: 'specific_senders',
    senderIds: ['ou_manolo_bot', 'ou_colleague']
  })

  // 2a. External bot arrives with only app_id (matched via dual-ID directory entry)
  const botByAppId: Incoming = incoming({
    id: 'om_app_only',
    dm: false,
    room: 'oc_ops_alert',
    at: false,
    actor: 'cli_manolo_app',
    senderAppId: 'cli_manolo_app',
    senderType: 'app',
    isBotSender: true,
    text: '[P1] 网关 502 异常'
  })
  assert.equal(matchesSender(botByAppId, rule, managed, directoryPeople), true)

  // 2b. External bot arrives with only open_id while rule stores app_id (reverse dual-ID)
  const legacyAppIdRule = makeWatchRule({
    senderMode: 'specific_senders',
    senderIds: ['cli_manolo_app']
  })
  const botByOpenId: Incoming = incoming({
    id: 'om_open_only',
    dm: false,
    room: 'oc_ops_alert',
    at: false,
    actor: 'ou_manolo_bot',
    senderId: 'ou_manolo_bot',
    senderType: 'app',
    isBotSender: true,
    text: '[P1] 数据库连接池耗尽'
  })
  assert.equal(matchesSender(botByOpenId, legacyAppIdRule, managed, directoryPeople), true)

  // 2c. Selected human member matches
  const selectedHuman: Incoming = incoming({
    id: 'om_colleague',
    dm: false,
    room: 'oc_ops_alert',
    at: false,
    actor: 'ou_colleague',
    senderType: 'user',
    text: '线上接口报错帮忙查一下'
  })
  assert.equal(matchesSender(selectedHuman, rule, managed, directoryPeople), true)

  // 2d. Unselected human and unselected external bot are rejected
  const otherHuman: Incoming = incoming({
    id: 'om_stranger',
    dm: false,
    room: 'oc_ops_alert',
    at: false,
    actor: 'ou_unlisted_user',
    senderType: 'user',
    text: '随便聊聊'
  })
  const otherExtBot: Incoming = incoming({
    id: 'om_other_bot',
    dm: false,
    room: 'oc_ops_alert',
    at: false,
    actor: 'cli_unlisted_bot',
    senderType: 'app',
    isBotSender: true,
    text: '其他机器人通知'
  })
  assert.equal(matchesSender(otherHuman, rule, managed, directoryPeople), false)
  assert.equal(matchesSender(otherExtBot, rule, managed, directoryPeople), false)

  // 2e. Managed Hub peer bot is NEVER matched even if mistakenly listed in senderIds
  const sneakyRule = makeWatchRule({
    senderMode: 'specific_senders',
    senderIds: ['cli_hub_peer', 'ou_hub_peer']
  })
  const peerMsg: Incoming = incoming({
    id: 'om_peer',
    dm: false,
    room: 'oc_ops_alert',
    at: false,
    actor: 'ou_hub_peer',
    senderAppId: 'cli_hub_peer',
    senderType: 'app',
    isBotSender: true,
    text: '本插件内另一机器人回复'
  })
  assert.equal(matchesSender(peerMsg, sneakyRule, managed, directoryPeople), false)
})

test('3. senderIds 为空走 any_sender：匹配群内任意成员与外部机器人、始终排除托管机器人、并开启 10s 外部机器人轮询', async () => {
  const t0 = 1_760_000_000_000
  let now = t0
  const managed = new Set(['demo', 'robot', 'cli_hub_peer', 'ou_hub_peer'])

  const s = config()
  s.rules.features[0].autoWatch = [
    makeWatchRule({
      id: 'r_any_all',
      name: '全员与外部机器人免@监听',
      enabled: true,
      chatIds: ['oc_ops_alert'],
      senderMode: 'any_sender',
      senderIds: [],
      debounceSec: 0,
      cooldownMin: 0
    }),
    makeWatchRule({
      id: 'r_any_disabled',
      name: '已关闭规则',
      enabled: false,
      chatIds: ['oc_disabled_room'],
      senderMode: 'any_sender',
      senderIds: []
    })
  ]

  // 3a. Polling list MUST include enabled any_sender room and exclude disabled room
  assert.deepEqual(collectPollableAutoWatchChatIds(s), ['oc_ops_alert'])

  // 3b. Matches arbitrary human member
  const humanMsg: Incoming = incoming({
    id: 'om_any_human',
    dm: false,
    room: 'oc_ops_alert',
    at: false,
    actor: 'ou_random_member',
    senderType: 'user',
    text: '有人看下生产监控吗'
  })
  assert.equal(matchAutoWatchRule(s, humanMsg, managed)?.rule.id, 'r_any_all')

  // 3c. Matches arbitrary external app bot & webhook bot
  const extAppBot: Incoming = incoming({
    id: 'om_any_ext_app',
    dm: false,
    room: 'oc_ops_alert',
    at: false,
    actor: 'cli_ext_monitor',
    senderAppId: 'cli_ext_monitor',
    senderType: 'app',
    isBotSender: true,
    text: '[ALERT] CPU 98%'
  })
  const extWebhookBot: Incoming = incoming({
    id: 'om_any_webhook',
    dm: false,
    room: 'oc_ops_alert',
    at: false,
    actor: 'external_bot',
    senderType: 'bot',
    isBotSender: true,
    text: '[Webhook] 发布完成'
  })
  assert.equal(matchAutoWatchRule(s, extAppBot, managed)?.rule.id, 'r_any_all')
  assert.equal(matchAutoWatchRule(s, extWebhookBot, managed)?.rule.id, 'r_any_all')

  // 3d. Strictly excludes self and Hub-managed peer bots (anti-loop redline)
  const selfMsg: Incoming = incoming({
    id: 'om_self',
    dm: false,
    room: 'oc_ops_alert',
    at: false,
    actor: 'robot',
    senderType: 'app',
    isBotSender: true,
    text: '自己回复'
  })
  const ownFlagMsg: Incoming = incoming({
    id: 'om_own',
    dm: false,
    room: 'oc_ops_alert',
    at: false,
    actor: 'ou_unknown',
    own: true,
    text: 'own flag'
  })
  const peerMsg: Incoming = incoming({
    id: 'om_hub_peer',
    dm: false,
    room: 'oc_ops_alert',
    at: false,
    actor: 'ou_hub_peer',
    senderAppId: 'cli_hub_peer',
    senderType: 'app',
    isBotSender: true,
    text: '同 Hub 托管机器人回复'
  })
  const dSelf = diagnoseAutoWatchMatch(s, selfMsg, managed)
  const dOwn = diagnoseAutoWatchMatch(s, ownFlagMsg, managed)
  const dPeer = diagnoseAutoWatchMatch(s, peerMsg, managed)
  assert(!dSelf.matched && dSelf.reason === 'managed_bot')
  assert(!dOwn.matched && dOwn.reason === 'managed_bot')
  assert(!dPeer.matched && dPeer.reason === 'managed_bot')

  // 3e. End-to-end 10s incremental poll triggers external bot message for any_sender rule
  let mockItems: any[] = []
  const feishu = new Feishu('demo', 'secret', (async (rawUrl: string) => {
    const u = new URL(rawUrl)
    if (u.pathname.includes('tenant_access_token')) {
      return Response.json({ code: 0, tenant_access_token: 'tok', expire: 7200 })
    }
    if (u.pathname.endsWith('/open-apis/im/v1/messages')) {
      return Response.json({ code: 0, data: { items: mockItems, has_more: false } })
    }
    return Response.json({ code: 0, data: {} })
  }) as typeof fetch)
  feishu.scopeTo('robot')

  const f = fixture(s, { managedIds: () => managed, clock: () => now })
  f.io.pollRoomBotMessages = (room, startTimeSec, opts) =>
    feishu.pollRoomBotMessages(room, startTimeSec, opts)

  // Baseline poll establishes watermark
  await f.engine.pollAutoWatch(now)
  assert.equal(f.bot.calls.length, 0)

  // Advance 10s and emit an external bot message + a managed peer bot message
  now += 10_000
  mockItems = [
    {
      message_id: 'om_poll_peer_1',
      chat_id: 'oc_ops_alert',
      create_time: String(now - 500),
      msg_type: 'text',
      sender: { id: 'ou_hub_peer', id_type: 'open_id', sender_type: 'app', tenant_key: 'tenant' },
      body: { content: JSON.stringify({ text: '本插件托管机器人回复，必须忽略' }) }
    },
    {
      message_id: 'om_poll_ext_1',
      chat_id: 'oc_ops_alert',
      create_time: String(now - 100),
      msg_type: 'text',
      sender: { id: 'cli_external_alert', id_type: 'app_id', sender_type: 'app', tenant_key: 'tenant' },
      body: { content: JSON.stringify({ text: '[ALERT] Redis 延迟超过 500ms' }) }
    }
  ]
  await f.engine.pollAutoWatch(now)
  await f.ticks(3)
  assert.equal(f.bot.calls.length, 1, 'any_sender poll must dispatch external bot message and ignore managed peer')
  assert(f.bot.calls[0].text.includes('Redis 延迟超过 500ms'))
})

test('4. 旧持久化 any_external_bot / specific_or_external_bot 运行时与轮询保持无损兼容', () => {
  const managed = new Set(['demo', 'robot', 'cli_hub_peer'])
  const s = config()
  const extOnlyRule = makeWatchRule({
    id: 'r_old_ext_only',
    chatIds: ['oc_room_ext'],
    senderMode: 'any_external_bot',
    senderIds: []
  })
  const comboRule = makeWatchRule({
    id: 'r_old_combo',
    chatIds: ['oc_room_combo'],
    senderMode: 'specific_or_external_bot',
    senderIds: ['ou_vip_human']
  })
  s.rules.features[0].autoWatch = [extOnlyRule, comboRule]

  // Both legacy modes remain pollable
  assert.deepEqual(collectPollableAutoWatchChatIds(s).sort(), ['oc_room_combo', 'oc_room_ext'])

  const humanVip = incoming({
    id: 'om_vip',
    dm: false,
    room: 'oc_room_combo',
    at: false,
    actor: 'ou_vip_human',
    senderType: 'user',
    text: '请排查'
  })
  const humanOther = incoming({
    id: 'om_other',
    dm: false,
    room: 'oc_room_combo',
    at: false,
    actor: 'ou_random',
    senderType: 'user',
    text: '普通消息'
  })
  const extBotInExtRoom = incoming({
    id: 'om_ext_1',
    dm: false,
    room: 'oc_room_ext',
    at: false,
    actor: 'cli_ext_bot',
    senderType: 'app',
    isBotSender: true,
    text: '告警触发'
  })
  const humanInExtRoom = incoming({
    id: 'om_human_ext',
    dm: false,
    room: 'oc_room_ext',
    at: false,
    actor: 'ou_vip_human',
    senderType: 'user',
    text: '人工发言'
  })

  // any_external_bot matches external bot, rejects humans
  assert.equal(matchesSender(extBotInExtRoom, extOnlyRule, managed), true)
  assert.equal(matchesSender(humanInExtRoom, extOnlyRule, managed), false)

  // specific_or_external_bot matches VIP human and external bots, rejects unlisted humans
  assert.equal(matchesSender(humanVip, comboRule, managed), true)
  assert.equal(matchesSender(humanOther, comboRule, managed), false)
  assert.equal(matchesSender({ ...extBotInExtRoom, room: 'oc_room_combo' }, comboRule, managed), true)
})

test('5. panel.ts 源码契约：完全移除监听人员范围下拉框与空勾选报错，常显监听对象勾选器并自动同步 senderMode', () => {
  const panelSrc = readFileSync('src/panel.ts', 'utf8')
  assert(!panelSrc.includes('data-watch-field="senderMode"'), 'senderMode dropdown must be completely removed')
  assert(!panelSrc.includes('监听人员范围'), '监听人员范围 label must be completely removed')
  assert(!panelSrc.includes('已设为仅指定人员或机器人，请至少勾选一个发送者'), 'Empty senderIds validation error must be removed')
  assert(panelSrc.includes("senderMode: 'any_sender'"), 'New watch rule must default to any_sender')
  assert(
    panelSrc.includes("rule.senderMode = rule.senderIds.length > 0 ? 'specific_senders' : 'any_sender'"),
    'Save must automatically derive senderMode from senderIds length'
  )
  assert(
    panelSrc.includes(
      '勾选需要免 @ 监听的成员或外部机器人；未勾选时默认监听所选群内所有成员与外部机器人（始终自动排除本插件内已绑定机器人防回环）。'
    ),
    'Watch target picker must display the clear explanation'
  )
  assert(panelSrc.includes('群内全部成员与外部机器人'), 'Collapsed summary must show 群内全部成员与外部机器人 when empty')
  assert(panelSrc.includes('等 ${rule.senderIds.length} 个对象'), 'Collapsed summary must show <name> 等 N 个对象 for multiple targets')
})
