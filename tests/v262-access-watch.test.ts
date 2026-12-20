import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  allowed,
  featureAllowed,
  migrateLegacyState,
  permitted,
  route,
  uid,
  validate,
  type AutoWatchRule
} from '../src/model'
import { matchAutoWatchRule, matchesSender } from '../src/autowatch'
import { Feishu, FeishuApiError, message } from '../src/feishu'
import { Controller } from '../src/worker'
import { Accounts } from '../src/accounts'
import { credentialKey } from '../src/store'
import { config, fixture, incoming, pressed, question, testHost, Bot } from './fixture'

function makeWatchRule(overrides: Partial<AutoWatchRule> = {}): AutoWatchRule {
  return {
    id: 'watch_' + uid().slice(0, 8),
    name: '群消息监听规则 1',
    enabled: true,
    chatIds: ['oc_alert'],
    senderMode: 'specific_senders',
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

test('1. memberAccessMode 三种模式鉴权矩阵：本人及群内全员放行群内@但严守私聊仅主人边界', () => {
  const s = config()
  const f = s.rules.features[0]
  f.dm = true
  f.groupAt = true
  f.groups = ['oc_allowed']
  f.members = ['ou_listed']

  // 1a. owner_and_group_members: 群内允许所有成员，但私聊仅允许已配对主人（即使 members 里有旧人员也不能私聊）
  f.memberAccessMode = 'owner_and_group_members'
  assert.equal(featureAllowed(s, { room: 'oc_allowed', dm: false, actor: 'me' }, f), true)
  assert.equal(featureAllowed(s, { room: 'oc_allowed', dm: false, actor: 'ou_random_member' }, f), true)
  assert.equal(featureAllowed(s, { room: 'oc_other', dm: false, actor: 'ou_random_member' }, f), false)
  assert.equal(featureAllowed(s, { room: 'oc_dm', dm: true, actor: 'me' }, f), true)
  assert.equal(
    featureAllowed(s, { room: 'oc_dm', dm: true, actor: 'ou_random_member' }, f),
    false,
    'Non-owner MUST NOT DM under owner_and_group_members'
  )
  assert.equal(
    featureAllowed(s, { room: 'oc_dm', dm: true, actor: 'ou_listed' }, f),
    false,
    'Even previously listed member MUST NOT DM under owner_and_group_members'
  )

  // Verify route() end-to-end under owner_and_group_members
  const groupHit = route(s, incoming({ room: 'oc_allowed', dm: false, actor: 'ou_random_member', at: true }))
  assert.equal(groupHit.feature?.key, f.key)
  const dmBlocked = route(s, incoming({ room: 'oc_dm', dm: true, actor: 'ou_random_member', at: false }))
  assert(dmBlocked.stop, 'Random member DM must be rejected by route()')

  // 1b. owner_only: 群内与私聊均仅允许已配对主人（即使 members 非空也不放行他人）
  f.memberAccessMode = 'owner_only'
  assert.equal(featureAllowed(s, { room: 'oc_allowed', dm: false, actor: 'me' }, f), true)
  assert.equal(featureAllowed(s, { room: 'oc_dm', dm: true, actor: 'me' }, f), true)
  assert.equal(featureAllowed(s, { room: 'oc_allowed', dm: false, actor: 'ou_listed' }, f), false)
  assert.equal(featureAllowed(s, { room: 'oc_dm', dm: true, actor: 'ou_listed' }, f), false)
  assert.equal(featureAllowed(s, { room: 'oc_allowed', dm: false, actor: 'ou_random_member' }, f), false)

  // 1c. selected: 主人 + f.members 在群内和私聊均放行，未勾选人员拦截
  f.memberAccessMode = 'selected'
  assert.equal(featureAllowed(s, { room: 'oc_allowed', dm: false, actor: 'me' }, f), true)
  assert.equal(featureAllowed(s, { room: 'oc_allowed', dm: false, actor: 'ou_listed' }, f), true)
  assert.equal(featureAllowed(s, { room: 'oc_dm', dm: true, actor: 'ou_listed' }, f), true)
  assert.equal(featureAllowed(s, { room: 'oc_allowed', dm: false, actor: 'ou_random_member' }, f), false)
  assert.equal(featureAllowed(s, { room: 'oc_dm', dm: true, actor: 'ou_random_member' }, f), false)
})

test('2. 旧配置无损迁移：无 memberAccessMode 时空名单默认 owner_and_group_members、非空名单迁 selected、显式 owner_only 保持不变；groupConfirmMode 双向兼容且消除互斥冲突', () => {
  const raw: any = structuredClone(config().rules)
  // Legacy bot 0: missing memberAccessMode & empty members -> owner_and_group_members + group_owner_and_requester
  raw.features[0].members = []
  raw.features[0].delegate = false
  raw.features[0].needsYouToOwnerDm = false
  delete raw.features[0].memberAccessMode
  delete raw.features[0].groupConfirmMode

  // Legacy bot 1: non-empty members, delegate=true, needsYouToOwnerDm=false -> selected + group_authorized
  raw.features[1].members = ['ou_alice', 'ou_bob']
  raw.features[1].delegate = true
  raw.features[1].needsYouToOwnerDm = false
  delete raw.features[1].memberAccessMode
  delete raw.features[1].groupConfirmMode

  // Legacy bot 2: both delegate=true & needsYouToOwnerDm=true (conflicting old switches) -> owner_dm wins & clears delegate
  raw.features.push({
    ...structuredClone(raw.features[0]),
    key: 'bot3',
    bot: 'bot3',
    name: '监控助手',
    alias: 'ops',
    members: ['ou_ops'],
    delegate: true,
    needsYouToOwnerDm: true
  })
  delete raw.features[2].memberAccessMode
  delete raw.features[2].groupConfirmMode

  // Bot 3: explicitly saved as owner_only -> MUST respect owner_only
  raw.features.push({
    ...structuredClone(raw.features[0]),
    key: 'bot4',
    bot: 'bot4',
    name: '私人总管',
    alias: 'private',
    members: [],
    memberAccessMode: 'owner_only',
    delegate: false,
    needsYouToOwnerDm: false
  })
  delete raw.features[3].groupConfirmMode

  const migrated = validate(raw)
  assert.equal(
    migrated.features[0].memberAccessMode,
    'owner_and_group_members',
    'Missing memberAccessMode with empty whitelist defaults to owner_and_group_members'
  )
  assert.equal(migrated.features[0].groupConfirmMode, 'group_owner_and_requester')
  assert.equal(migrated.features[0].delegate, false)
  assert.equal(migrated.features[0].needsYouToOwnerDm, false)

  assert.equal(migrated.features[1].memberAccessMode, 'selected')
  assert.deepEqual(migrated.features[1].members, ['ou_alice', 'ou_bob'])
  assert.equal(migrated.features[1].groupConfirmMode, 'group_authorized')
  assert.equal(migrated.features[1].delegate, true)
  assert.equal(migrated.features[1].needsYouToOwnerDm, false)

  assert.equal(migrated.features[2].memberAccessMode, 'selected')
  assert.equal(migrated.features[2].groupConfirmMode, 'owner_dm')
  assert.equal(migrated.features[2].delegate, false)
  assert.equal(migrated.features[2].needsYouToOwnerDm, true)

  assert.equal(
    migrated.features[3].memberAccessMode,
    'owner_only',
    'Explicitly saved owner_only must be respected'
  )

  // Explicit groupConfirmMode synchronizes legacy booleans on validate()
  const edited = structuredClone(migrated)
  edited.features[0].memberAccessMode = 'owner_and_group_members'
  edited.features[0].groupConfirmMode = 'group_authorized'
  edited.features[0].delegate = false
  edited.features[0].needsYouToOwnerDm = true
  const synced = validate(edited)
  assert.equal(synced.features[0].memberAccessMode, 'owner_and_group_members')
  assert.equal(synced.features[0].groupConfirmMode, 'group_authorized')
  assert.equal(synced.features[0].delegate, true)
  assert.equal(synced.features[0].needsYouToOwnerDm, false)

  // migrateLegacyState preserves migrated fields cleanly
  const legacyState: any = config()
  legacyState.rules = raw
  const migratedState = migrateLegacyState(legacyState)
  assert.equal(migratedState.rules.features[0].memberAccessMode, 'owner_and_group_members')
  assert.equal(migratedState.rules.features[1].memberAccessMode, 'selected')
  assert.equal(migratedState.rules.features[2].groupConfirmMode, 'owner_dm')
  assert.equal(migratedState.rules.features[3].memberAccessMode, 'owner_only')
})

test('3. 群内待确认卡片三选一行为：仅主人与发起人 / 同群已授权成员（配合群内全员）/ 仅私发主人', async () => {
  // 3a. group_owner_and_requester + owner_and_group_members:
  // Alice asks in group -> card posted in group -> Bob (same group) CANNOT confirm -> Alice or Owner CAN confirm
  {
    const s = config()
    s.rules.features[0].memberAccessMode = 'owner_and_group_members'
    s.rules.features[0].groupConfirmMode = 'group_owner_and_requester'
    s.rules.features[0].groups = ['oc_team']
    const f = fixture(s)
    f.bot.status = { question }
    await f.engine.receive(incoming({ room: 'oc_team', actor: 'ou_alice', text: '帮我看一下数据' }))
    await f.ticks(2)
    const c = f.cards()[0]
    assert(c && !c.targetDm, 'Card must stay in original group')
    assert.equal(f.io.directSends.length, 0)
    assert.equal(
      await f.engine.submit(pressed(c, { room: 'oc_team', actor: 'ou_bob' })),
      false,
      'Third-party member must be rejected under group_owner_and_requester'
    )
    assert.equal(
      await f.engine.submit(pressed(c, { room: 'oc_team', actor: 'ou_alice' })),
      true,
      'Original requester must be able to confirm'
    )
    assert.equal(f.bot.answers.length, 1)
  }

  // 3b. group_authorized + owner_and_group_members:
  // Alice asks in group -> card posted in group -> Bob (same allowed group, NOT in f.members) CAN confirm!
  {
    const s = config()
    s.rules.features[0].memberAccessMode = 'owner_and_group_members'
    s.rules.features[0].groupConfirmMode = 'group_authorized'
    s.rules.features[0].delegate = true
    s.rules.features[0].groups = ['oc_team']
    s.rules.features[0].members = []
    const f = fixture(s)
    f.bot.status = { question }
    await f.engine.receive(incoming({ room: 'oc_team', actor: 'ou_alice', text: '帮忙核对报表' }))
    await f.ticks(2)
    const c = f.cards()[0]
    assert(c && !c.targetDm)
    assert.equal(
      await f.engine.submit(pressed(c, { room: 'oc_other', actor: 'ou_bob' })),
      false,
      'Wrong room must still be rejected'
    )
    assert.equal(
      await f.engine.submit(pressed(c, { room: 'oc_team', actor: 'ou_bob' })),
      true,
      'Authorized same-group member must be able to confirm under group_authorized + owner_and_group_members'
    )
    assert.equal(f.bot.answers.length, 1)
  }

  // 3c. owner_dm: card sent ONLY to owner DM, NOT to group; only owner DM click succeeds
  {
    const s = config()
    s.rules.features[0].memberAccessMode = 'owner_and_group_members'
    s.rules.features[0].groupConfirmMode = 'owner_dm'
    s.rules.features[0].needsYouToOwnerDm = true
    s.rules.features[0].groups = ['oc_team']
    const f = fixture(s)
    f.io.roomName = async () => '研发讨论群'
    f.bot.status = { question }
    await f.engine.receive(incoming({ room: 'oc_team', actor: 'ou_alice', text: '发版前核对' }))
    await f.ticks(2)
    const c = f.cards()[0]
    assert(c && c.targetDm === true)
    assert.equal(f.io.directSends.length, 1)
    assert.equal(f.io.directSends[0].openId, 'me')
    assert(JSON.stringify(f.io.directSends[0].body).includes('研发讨论群'))
    assert.equal(
      await f.engine.submit(pressed(c, { room: 'oc_team', dm: false, actor: 'ou_alice' })),
      false
    )
    assert.equal(
      await f.engine.submit(pressed(c, { room: c.targetRoom!, dm: true, actor: 'me' })),
      true
    )
    assert.equal(f.bot.answers.length, 1)
  }
})

test('4. Feishu.listRoomBots 扫描群内外部机器人并过滤己方与所有托管机器人；缺权时优雅降级不阻断成员列表', async () => {
  // 4a. Normal scan: discovers external bots from /members(app) & /messages, filters self + other managed Feishu Hub bots
  const client = new Feishu('cli_self0000000001', 'secret', (async (url: string) => {
    if (url.includes('tenant_access_token')) {
      return new Response(JSON.stringify({ code: 0, tenant_access_token: 'tok', expire: 7200 }))
    }
    if (url.includes('/im/v1/chats/oc_ops/members')) {
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            items: [
              { member_id: 'ou_alice', member_id_type: 'open_id', name: '林小美' },
              { member_id: 'cli_ext_app', member_id_type: 'app', name: '发布审批机器人' },
              { member_id: 'cli_other_hub', member_id_type: 'app', name: '本插件二号机器人' }
            ],
            has_more: false
          }
        })
      )
    }
    if (url.includes('/im/v1/messages?')) {
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            items: [
              {
                message_id: 'om_1',
                sender: { id: 'ou_alice', sender_type: 'user', name: '林小美' }
              },
              {
                message_id: 'om_2',
                sender: { id: 'cli_alert_9988', sender_type: 'app', name: 'Prometheus 告警机器人' }
              },
              {
                message_id: 'om_3',
                sender: { id: 'cli_webhook_abc123', sender_type: 'app' }
              },
              {
                message_id: 'om_4',
                sender: { id: 'cli_self0000000001', sender_type: 'app', name: '自己' }
              },
              {
                message_id: 'om_5',
                sender: { id: 'ou_other_hub_self', sender_type: 'app', name: '本插件二号' }
              },
              {
                message_id: 'om_6',
                sender: { id: 'cli_ext_app', sender_type: 'app' }
              }
            ],
            has_more: false
          }
        })
      )
    }
    throw new Error('Unexpected URL: ' + url)
  }) as typeof fetch)
  client.scopeTo('ou_self_bot')

  const humans = await client.list('oc_ops')
  assert.deepEqual(humans, [{ id: 'ou_alice', name: '林小美' }])

  const managed = new Set(['cli_self0000000001', 'ou_self_bot', 'cli_other_hub', 'ou_other_hub_self'])
  const { bots, warning } = await client.listRoomBots('oc_ops', managed)
  assert.equal(warning, undefined)
  assert.deepEqual(
    bots.map((b) => ({ id: b.id, name: b.name, kind: b.kind })),
    [
      { id: 'cli_ext_app', name: '发布审批机器人', kind: 'bot' },
      { id: 'cli_alert_9988', name: 'Prometheus 告警机器人', kind: 'bot' },
      { id: 'cli_webhook_abc123', name: '外部机器人 · abc123', kind: 'bot' }
    ]
  )

  // 4b. Graceful degradation when im:message.group_msg is missing (messages endpoint returns error)
  const limited = new Feishu('cli_self0000000001', 'secret', (async (url: string) => {
    if (url.includes('tenant_access_token')) {
      return new Response(JSON.stringify({ code: 0, tenant_access_token: 'tok', expire: 7200 }))
    }
    if (url.includes('/im/v1/chats/oc_ops/members')) {
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            items: [{ member_id: 'ou_alice', member_id_type: 'open_id', name: '林小美' }],
            has_more: false
          }
        })
      )
    }
    if (url.includes('/im/v1/messages?')) {
      return new Response(JSON.stringify({ code: 99991672, msg: 'no im:message.group_msg permission' }))
    }
    throw new Error('Unexpected URL: ' + url)
  }) as typeof fetch)

  const membersOk = await limited.list('oc_ops')
  assert.deepEqual(membersOk, [{ id: 'ou_alice', name: '林小美' }])
  const degraded = await limited.listRoomBots('oc_ops', managed)
  assert.deepEqual(degraded.bots, [])
  assert(degraded.warning && degraded.warning.includes('读取群聊历史与群消息'))
})

test('5. Controller 读取成员与机器人持久化目录缓存，并与群消息监听规则匹配联动', async () => {
  const h = testHost()
  const accounts = new Accounts(h.host)
  await accounts.read()
  const scope = uid()
  const st = config()
  st.identity.app = 'cli_hub00000000001'
  st.identity.self = 'ou_hub_self_1'
  await accounts.save(scope, st)
  await h.secrets.set(credentialKey(scope), 'secret-hub-1')

  const botPort = new Bot()
  const makePlatform = () => ({
    create: () =>
      ({
        identify: async () => ({
          app: 'cli_hub00000000001',
          self: 'ou_hub_self_1',
          name: '云帆助手',
          tenant: 'tenant'
        }),
        grants: async () => [],
        list: async (room?: string) =>
          room
            ? [
                { id: 'me', name: '主人' },
                { id: 'ou_colleague', name: '同事小林' }
              ]
            : [{ id: 'oc_alert', name: '监控告警群' }],
        listRoomBots: async () => ({
          bots: [
            { id: 'cli_alert_bot', name: '告警机器人', kind: 'bot' as const },
            { id: 'cli_hub00000000001', name: '己方机器人', kind: 'bot' as const }
          ]
        })
      }) as any,
    register: async () => {
      throw new Error('unused')
    },
    connect: () => () => {}
  })

  const c = new Controller(h.host, botPort as any, makePlatform())
  await c.init()
  await c.handle('groups', { scope })
  const afterMembers = await c.handle('members', { scope, room: 'oc_alert', includeBots: true })
  // Owner & self bot excluded; colleague + external alert bot present with kind
  assert.deepEqual(afterMembers.people, [
    { id: 'ou_colleague', name: '同事小林' },
    { id: 'cli_alert_bot', name: '告警机器人', kind: 'bot' }
  ])

  // Save watch rule selecting the discovered external bot & colleague by checkbox
  const nextRules = structuredClone(afterMembers.rules)
  nextRules.features[0].autoWatch = [
    makeWatchRule({
      id: 'rule_alert_1',
      name: '告警群监听',
      chatIds: ['oc_alert'],
      senderMode: 'specific_senders',
      senderIds: ['cli_alert_bot']
    })
  ]
  await c.handle('save', { scope, revision: afterMembers.revision, rules: nextRules })
  await c.shutdown()

  // Restart controller and verify bot name & kind persisted in directory
  const c2 = new Controller(h.host, botPort as any, makePlatform())
  await c2.init()
  const snap = await c2.handle('snapshot', { scope })
  assert.deepEqual(snap.people, [{ id: 'cli_alert_bot', name: '告警机器人', kind: 'bot' }])
  assert.deepEqual(snap.groups, [{ id: 'oc_alert', name: '监控告警群' }])

  // Verify incoming Feishu event from that external bot matches the watch rule
  const parsed = message(
    {
      app_id: 'cli_hub00000000001',
      tenant_key: 'tenant',
      event_id: 'ev_alert_1',
      sender: {
        sender_type: 'app',
        sender_id: { app_id: 'cli_alert_bot' }
      },
      message: {
        message_id: 'om_alert_1',
        chat_id: 'oc_alert',
        chat_type: 'group',
        message_type: 'text',
        create_time: String(Date.now()),
        content: JSON.stringify({ text: 'API 5xx 异常告警' })
      }
    },
    'ou_hub_self_1',
    { allowAutoWatch: true }
  )
  assert(parsed)
  const hit = matchAutoWatchRule(c2.s, parsed, c2.managedBotIds())
  assert.equal(hit?.rule.id, 'rule_alert_1')
  assert.equal(
    permitted(
      c2.s,
      {
        key: nextRules.features[0].key,
        bot: nextRules.features[0].bot,
        room: 'oc_alert',
        dm: false,
        person: 'cli_alert_bot',
        root: 'om_alert_1',
        strategy: 'new',
        version: 1,
        cursor: 0,
        seen: [],
        policyVersion: 1,
        label: '告警',
        autoWatchRuleId: 'rule_alert_1'
      },
      { room: 'oc_alert', dm: false, actor: 'me' }
    ),
    true
  )
  await c2.shutdown()
})

test('6. 面板源码文案合规核查：去黑话、移除免@权限提示/监听群chip与搜索框/手动添加ID、保留读取成员反馈与加载态', () => {
  const panelSrc = readFileSync('src/panel.ts', 'utf8')
  const scopesSrc = readFileSync('src/scopes.json', 'utf8')
  assert(panelSrc.includes('允许人员范围'))
  assert(panelSrc.includes('本人及允许群内所有成员'))
  assert(panelSrc.includes('群内待确认卡片'))
  assert(panelSrc.includes('发在原群 · 仅主人与发起人可确认'))
  assert(panelSrc.includes('发在原群 · 同群已授权成员均可确认'))
  assert(panelSrc.includes('仅私发给主人 · 不发到公开群'))
  assert(panelSrc.includes('群消息监听（免@监听）'))
  assert(!panelSrc.includes('监听人员范围'), 'Redundant 监听人员范围 dropdown must be removed')
  assert(!panelSrc.includes('data-watch-field="senderMode"'), 'senderMode select dropdown must be removed')
  assert(panelSrc.includes('群内全部成员与外部机器人'))
  assert(
    panelSrc.includes(
      '勾选需要免 @ 监听的成员或外部机器人；未勾选时默认监听所选群内所有成员与外部机器人（始终自动排除本插件内已绑定机器人防回环）。'
    )
  )
  assert(panelSrc.includes('包含关键词 / 正则'))
  assert(panelSrc.includes('场景附加提示词'))
  assert(panelSrc.includes('防刷屏与高级过滤（高级）'))
  assert(panelSrc.includes('选择监听对象'))
  assert(!panelSrc.includes('发送者匹配模式'), 'Old label 发送者匹配模式 must be removed')
  assert(!panelSrc.includes('场景附加指令'), 'Old label 场景附加指令 must be renamed to 场景附加提示词')
  assert(
    panelSrc.includes(
      '无需 @ 机器人即可监听指定群消息；自动忽略本插件内已绑定的机器人回复，防止互相触发循环（不影响监听群内其他告警/通知机器人）。'
    )
  )
  assert(panelSrc.includes('（已自动排除本插件内已绑定的机器人）'))
  assert(panelSrc.includes('maxPerHour: 60'))
  assert(!panelSrc.includes('己方'), 'Ambiguous wording 己方 must be removed from panel UI copy')
  assert(panelSrc.includes('读取成员与机器人'))
  assert(panelSrc.includes('读取中…'))
  assert(panelSrc.includes('当前仅包含已配对主人本人，暂无其他可勾选成员'))
  assert(panelSrc.includes('resolveMemberRoom'))
  assert(scopesSrc.includes('im:message.group_msg'), 'Backend scopes.json must retain im:message.group_msg')
  assert(
    !panelSrc.includes('im:message.group_msg'),
    'Panel must remove im:message.group_msg hint copy from 群消息监听（免@监听）'
  )
  assert(
    !panelSrc.includes('手动添加单个 ID（可选）') && !panelSrc.includes('addManualWatchSender'),
    'Manual single-ID input must be completely removed'
  )
  assert(
    !panelSrc.includes('data-watch-chat-search') && !panelSrc.includes('removeWatchChat'),
    'Watch chat search input and chat chip tags must be removed'
  )
  assert(!panelSrc.includes('群内自动关注'), 'Old term 群内自动关注 must be removed')
  assert(!panelSrc.includes('飞书代答'), 'Jargon 飞书代答 must be removed from UI')
  assert(!panelSrc.includes('人员白名单与飞书代答'), 'Old section title must be removed')
  assert(!panelSrc.includes('data-watch-list'), 'Comma-separated list textarea must be removed')
  assert(!panelSrc.includes('逗号或换行分隔'), 'Comma-separated input placeholder must be removed')
})

test('7. 读取成员端到端边界：仅含主人的群返回明确 0 可选成员元数据；缺权限与超时报错返回可读错误而非静默吞错', async () => {
  const h = testHost()
  const accounts = new Accounts(h.host)
  await accounts.read()
  const scope = uid()
  const st = config()
  st.identity.app = 'cli_member0000000001'
  st.identity.self = 'ou_member_self_1'
  await accounts.save(scope, st)
  await h.secrets.set(credentialKey(scope), 'secret-member-1')

  const botPort = new Bot()
  const c = new Controller(h.host, botPort as any, {
    create: () =>
      ({
        identify: async () => ({
          app: 'cli_member0000000001',
          self: 'ou_member_self_1',
          name: '云帆助手',
          tenant: 'tenant'
        }),
        grants: async () => [],
        list: async (room?: string) => {
          if (!room) {
            return [
              { id: 'oc_owner_only', name: 'Test For Super Agent' },
              { id: 'oc_denied', name: '无权限测试群' },
              { id: 'oc_timeout', name: '网络超时群' }
            ]
          }
          if (room === 'oc_owner_only') {
            return [{ id: 'me', name: '主人' }]
          }
          if (room === 'oc_denied') {
            throw new FeishuApiError(99991672, 'no im:chat.members:read permission')
          }
          if (room === 'oc_timeout') {
            throw new Error('AbortError: signal timed out')
          }
          return []
        },
        listRoomBots: async () => ({ bots: [] })
      }) as any,
    register: async () => {
      throw new Error('unused')
    },
    connect: () => () => {}
  })

  await c.init()
  await c.handle('groups', { scope })

  // 7a. Owner-only group (like Test For Super Agent): returns lastMemberFetch metadata so UI can render explicit feedback
  const emptySnap = await c.handle('members', { scope, room: 'oc_owner_only' })
  assert.deepEqual(emptySnap.people, [])
  assert.equal(emptySnap.lastMemberFetch.room, 'oc_owner_only')
  assert.equal(emptySnap.lastMemberFetch.roomName, 'Test For Super Agent')
  assert.equal(emptySnap.lastMemberFetch.totalMembers, 1)
  assert.equal(emptySnap.lastMemberFetch.selectableMembers, 0)
  assert.equal(emptySnap.lastMemberFetch.ownerIncluded, true)

  // 7b. Missing scope error -> readable Chinese error message (not swallowed)
  await assert.rejects(
    () => c.handle('members', { scope, room: 'oc_denied' }),
    /读取群成员失败：缺少飞书群成员读取权限/
  )

  // 7c. Network timeout -> readable Chinese error message (not swallowed)
  await assert.rejects(
    () => c.handle('members', { scope, room: 'oc_timeout' }),
    /读取群成员失败：网络连接超时或服务暂不可用/
  )

  // 7d. Feishu.list handles missing/empty data.items defensively
  const emptyClient = new Feishu('cli_member0000000001', 'secret', (async (url: string) => {
    if (url.includes('tenant_access_token')) {
      return new Response(JSON.stringify({ code: 0, tenant_access_token: 'tok', expire: 7200 }))
    }
    return new Response(JSON.stringify({ code: 0, data: {} }))
  }) as typeof fetch)
  assert.deepEqual(await emptyClient.list('oc_empty_data'), [])

  await c.shutdown()
})

test('8. /members/list 返回 users[] 与 bots[]：发现未发言外部应用机器人、双维排除已绑定机器人、与消息扫描合并去重且不混入人类白名单', async () => {
  const hitUrls: string[] = []
  const client = new Feishu('cli_self0000000001', 'secret', (async (url: string) => {
    hitUrls.push(url)
    if (url.includes('tenant_access_token')) {
      return new Response(JSON.stringify({ code: 0, tenant_access_token: 'tok', expire: 7200 }))
    }
    if (url.includes('/im/v1/chats/oc_silent/members/list')) {
      if (!url.includes('page_token=')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              users: [
                { member_id: 'me', name: '主人' },
                { member_id: 'ou_alice', name: '林小美' }
              ],
              bots: [
                // Silent external app bot that has NEVER spoken in the group
                { member_id: 'ou_manolo_bot', app_id: 'cli_manolo_app', name: 'Manolo Bot' },
                // External app bot that ALSO spoke in recent messages (must deduplicate cleanly!)
                { member_id: 'ou_deploy_bot', app_id: 'cli_deploy_app', name: '发布助手' },
                // Managed bot matching ONLY by app_id
                { member_id: 'ou_hub2_unknown', app_id: 'cli_hub_bound_2', name: '插件二号' },
                // Managed bot matching ONLY by open_id
                { member_id: 'ou_hub3_self', app_id: 'cli_hub3_unknown', name: '插件三号' },
                // Self bot
                { member_id: 'ou_self_bot', app_id: 'cli_self0000000001', name: '自己' }
              ],
              has_more: true,
              page_token: 'p2'
            }
          })
        )
      }
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            users: [{ member_id: 'ou_bob', name: '王小明' }],
            bots: [{ member_id: 'ou_silent_2', app_id: 'cli_silent_2', name: '巡检机器人' }],
            has_more: false
          }
        })
      )
    }
    if (url.includes('/im/v1/messages?')) {
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            items: [
              // Same app bot as ou_deploy_bot, reported by app_id without name -> MUST dedupe with bots[]
              {
                message_id: 'om_m1',
                sender: { id: 'cli_deploy_app', id_type: 'app_id', sender_type: 'app' }
              },
              // Custom webhook bot not present in bots[] -> MUST be kept as supplement
              {
                message_id: 'om_m2',
                sender: { id: 'cli_webhook_999', id_type: 'app_id', sender_type: 'app', name: 'Webhook 告警' }
              },
              // Managed bot speaking -> MUST be filtered out
              {
                message_id: 'om_m3',
                sender: { id: 'cli_hub_bound_2', id_type: 'app_id', sender_type: 'app' }
              }
            ],
            has_more: false
          }
        })
      )
    }
    throw new Error('Unexpected URL: ' + url)
  }) as typeof fetch)
  client.scopeTo('ou_self_bot')

  // list(room) returns ONLY human users[] (never leaks bots into human whitelist)
  const humans = await client.list('oc_silent')
  assert.deepEqual(humans, [
    { id: 'me', name: '主人' },
    { id: 'ou_alice', name: '林小美' },
    { id: 'ou_bob', name: '王小明' }
  ])
  assert(
    hitUrls.some((u) => u.includes('/im/v1/chats/oc_silent/members/list?member_id_type=open_id')),
    'Must call /members/list first'
  )
  assert(
    !hitUrls.some((u) => u.includes('/im/v1/chats/oc_silent/members?')),
    'Should not hit legacy /members when /members/list succeeds'
  )

  const managed = new Set(['cli_self0000000001', 'ou_self_bot', 'cli_hub_bound_2', 'ou_hub3_self'])
  const { bots, warning } = await client.listRoomBots('oc_silent', managed)
  assert.equal(warning, undefined)
  assert.deepEqual(bots, [
    {
      id: 'ou_manolo_bot',
      name: 'Manolo Bot',
      kind: 'bot',
      openId: 'ou_manolo_bot',
      appId: 'cli_manolo_app'
    },
    {
      id: 'ou_deploy_bot',
      name: '发布助手',
      kind: 'bot',
      openId: 'ou_deploy_bot',
      appId: 'cli_deploy_app'
    },
    {
      id: 'ou_silent_2',
      name: '巡检机器人',
      kind: 'bot',
      openId: 'ou_silent_2',
      appId: 'cli_silent_2'
    },
    {
      id: 'cli_webhook_999',
      name: 'Webhook 告警',
      kind: 'bot',
      appId: 'cli_webhook_999'
    }
  ])

  // Even when /im/v1/messages fails (missing group_msg scope), bots[] from /members/list are still returned!
  const noMsgClient = new Feishu('cli_self0000000001', 'secret', (async (url: string) => {
    if (url.includes('tenant_access_token')) {
      return new Response(JSON.stringify({ code: 0, tenant_access_token: 'tok', expire: 7200 }))
    }
    if (url.includes('/im/v1/chats/oc_nomsg/members/list')) {
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            users: [{ member_id: 'ou_alice', name: '林小美' }],
            bots: [{ member_id: 'ou_manolo_bot', app_id: 'cli_manolo_app', name: 'Manolo Bot' }],
            has_more: false
          }
        })
      )
    }
    if (url.includes('/im/v1/messages?')) {
      return new Response(JSON.stringify({ code: 99991672, msg: 'no im:message.group_msg' }))
    }
    throw new Error('Unexpected URL: ' + url)
  }) as typeof fetch)
  noMsgClient.scopeTo('ou_self_bot')
  await noMsgClient.list('oc_nomsg')
  const partial = await noMsgClient.listRoomBots('oc_nomsg', managed)
  assert.equal(partial.bots.length, 1)
  assert.equal(partial.bots[0].name, 'Manolo Bot')
  assert.equal(partial.bots[0].openId, 'ou_manolo_bot')
  assert.equal(partial.bots[0].appId, 'cli_manolo_app')
  assert(partial.warning && partial.warning.includes('读取群聊历史与群消息'))
})

test('9. /members/list 接口不支持或报错时平滑降级回旧 /members 接口', async () => {
  const hitUrls: string[] = []
  const client = new Feishu('cli_self0000000001', 'secret', (async (url: string) => {
    hitUrls.push(url)
    if (url.includes('tenant_access_token')) {
      return new Response(JSON.stringify({ code: 0, tenant_access_token: 'tok', expire: 7200 }))
    }
    if (url.includes('/im/v1/chats/oc_legacy/members/list')) {
      return new Response(JSON.stringify({ code: 404, msg: 'not found' }), { status: 404 })
    }
    if (url.includes('/im/v1/chats/oc_legacy/members?')) {
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            items: [
              { member_id: 'ou_legacy_user', member_id_type: 'open_id', name: '旧接口成员' },
              { member_id: 'cli_legacy_bot', member_id_type: 'app', name: '旧接口机器人' }
            ],
            has_more: false
          }
        })
      )
    }
    if (url.includes('/im/v1/messages?')) {
      return new Response(JSON.stringify({ code: 0, data: { items: [], has_more: false } }))
    }
    throw new Error('Unexpected URL: ' + url)
  }) as typeof fetch)

  const users = await client.list('oc_legacy')
  assert.deepEqual(users, [{ id: 'ou_legacy_user', name: '旧接口成员' }])
  assert(hitUrls.some((u) => u.includes('/members/list')))
  assert(hitUrls.some((u) => u.includes('/members?')))

  const { bots } = await client.listRoomBots('oc_legacy', new Set(['cli_self0000000001']))
  assert.deepEqual(bots, [
    { id: 'cli_legacy_bot', name: '旧接口机器人', kind: 'bot', appId: 'cli_legacy_bot' }
  ])
})

test('10. 指定发送者匹配同时兼容 open_id 与 app_id，且允许人员范围读取成员不混入外部机器人', async () => {
  const h = testHost()
  const accounts = new Accounts(h.host)
  await accounts.read()
  const scope = uid()
  const st = config()
  st.identity.app = 'cli_hub00000000001'
  st.identity.self = 'ou_hub_self_1'
  await accounts.save(scope, st)
  await h.secrets.set(credentialKey(scope), 'secret-hub-1')

  const botPort = new Bot()
  const makePlatform = () => ({
    create: () =>
      new Feishu('cli_hub00000000001', 'secret-hub-1', (async (url: string) => {
        if (url.includes('tenant_access_token')) {
          return new Response(JSON.stringify({ code: 0, tenant_access_token: 'tok', expire: 7200 }))
        }
        if (url.includes('/im/v1/chats?')) {
          return new Response(
            JSON.stringify({
              code: 0,
              data: { items: [{ chat_id: 'oc_test_group', name: '测试群' }], has_more: false }
            })
          )
        }
        if (url.includes('/im/v1/chats/oc_test_group/members/list')) {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                users: [
                  { member_id: 'me', name: '主人' },
                  { member_id: 'ou_member_1', name: '测试同事' }
                ],
                bots: [
                  { member_id: 'ou_manolo_bot', app_id: 'cli_manolo_app', name: 'Manolo Bot' },
                  { member_id: 'ou_hub_self_1', app_id: 'cli_hub00000000001', name: '云帆助手' }
                ],
                has_more: false
              }
            })
          )
        }
        if (url.includes('/im/v1/messages?')) {
          return new Response(JSON.stringify({ code: 0, data: { items: [], has_more: false } }))
        }
        throw new Error('Unexpected URL: ' + url)
      }) as typeof fetch),
    register: async () => {
      throw new Error('unused')
    },
    connect: () => () => {}
  })

  const c = new Controller(h.host, botPort as any, makePlatform())
  await c.init()
  await c.handle('groups', { scope })

  // 10a. 「允许人员范围 → 读取成员」(includeBots omitted): only human members (owner filtered out), NO bots!
  const humanOnlySnap = await c.handle('members', { scope, room: 'oc_test_group' })
  assert.deepEqual(humanOnlySnap.people, [{ id: 'ou_member_1', name: '测试同事' }])
  assert.equal(humanOnlySnap.lastMemberFetch.selectableMembers, 1)
  assert.equal(humanOnlySnap.lastMemberFetch.selectableBots, 0)

  // 10b. 「读取成员与机器人」(includeBots: true): discovers silent Manolo Bot with openId + appId, excludes self
  const withBotsSnap = await c.handle('members', { scope, room: 'oc_test_group', includeBots: true })
  assert.deepEqual(withBotsSnap.people, [
    { id: 'ou_member_1', name: '测试同事' },
    {
      id: 'ou_manolo_bot',
      name: 'Manolo Bot',
      kind: 'bot',
      openId: 'ou_manolo_bot',
      appId: 'cli_manolo_app'
    }
  ])

  // Save watch rule selecting Manolo Bot by its open_id
  const nextRules = structuredClone(withBotsSnap.rules)
  nextRules.features[0].autoWatch = [
    makeWatchRule({
      id: 'rule_manolo_1',
      name: '监听 Manolo Bot',
      chatIds: ['oc_test_group'],
      senderMode: 'specific_senders',
      senderIds: ['ou_manolo_bot']
    })
  ]
  await c.handle('save', { scope, revision: withBotsSnap.revision, rules: nextRules })

  // Incoming event carrying ONLY sender_id.open_id -> matches!
  const evByOpenId = message(
    {
      app_id: 'cli_hub00000000001',
      tenant_key: 'tenant',
      event_id: 'ev_manolo_open',
      sender: { sender_type: 'app', sender_id: { open_id: 'ou_manolo_bot' } },
      message: {
        message_id: 'om_m_open',
        chat_id: 'oc_test_group',
        chat_type: 'group',
        message_type: 'text',
        create_time: String(Date.now()),
        content: JSON.stringify({ text: '告警：接口延迟飙升' })
      }
    },
    'ou_hub_self_1',
    { allowAutoWatch: true }
  )
  assert(evByOpenId)
  assert.equal(matchAutoWatchRule(c.s, evByOpenId, c.managedBotIds())?.rule.id, 'rule_manolo_1')

  // Incoming event carrying ONLY sender_id.app_id (no open_id!) -> STILL matches via directory openId/appId link!
  const evByAppId = message(
    {
      app_id: 'cli_hub00000000001',
      tenant_key: 'tenant',
      event_id: 'ev_manolo_app',
      sender: { sender_type: 'app', sender_id: { app_id: 'cli_manolo_app' } },
      message: {
        message_id: 'om_m_app',
        chat_id: 'oc_test_group',
        chat_type: 'group',
        message_type: 'text',
        create_time: String(Date.now()),
        content: JSON.stringify({ text: '告警：502 错误增加' })
      }
    },
    'ou_hub_self_1',
    { allowAutoWatch: true }
  )
  assert(evByAppId)
  assert.equal(matchAutoWatchRule(c.s, evByAppId, c.managedBotIds())?.rule.id, 'rule_manolo_1')

  // Reverse direction: rule saved with legacy app_id -> incoming event with ONLY open_id STILL matches!
  const legacyRule = makeWatchRule({
    id: 'rule_legacy_app',
    chatIds: ['oc_test_group'],
    senderMode: 'specific_senders',
    senderIds: ['cli_manolo_app']
  })
  assert.equal(
    matchesSender(evByOpenId, legacyRule, c.managedBotIds(), c.s.directory?.people || []),
    true
  )

  // Managed self bot event (by open_id OR app_id) MUST NEVER match!
  const evSelfApp = message(
    {
      app_id: 'cli_hub00000000001',
      tenant_key: 'tenant',
      event_id: 'ev_self_app',
      sender: { sender_type: 'app', sender_id: { app_id: 'cli_hub00000000001' } },
      message: {
        message_id: 'om_self',
        chat_id: 'oc_test_group',
        chat_type: 'group',
        message_type: 'text',
        create_time: String(Date.now()),
        content: JSON.stringify({ text: '自我回复' })
      }
    },
    'ou_hub_self_1',
    { allowAutoWatch: true }
  )
  assert(evSelfApp)
  assert.equal(matchAutoWatchRule(c.s, evSelfApp, c.managedBotIds()), undefined)

  await c.shutdown()
})
