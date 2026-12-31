import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  dmReuseSlot,
  effectiveDmPolicy,
  effectiveFeaturePolicy,
  migrateLegacyState,
  setDmPolicy,
  setGroupDefaultPolicy,
  uid,
  validate,
  type AutoWatchRule
} from '../src/model'
import { Accounts, reserved } from '../src/accounts'
import { ChatGoneError, marker } from '../src/orca'
import { PLUGIN_VERSION } from '../src/ipc'
import { credentialKey } from '../src/store'
import { Controller } from '../src/worker'
import { Bot, config, fixture, incoming, testHost } from './fixture'

const asId = (v: unknown): string => {
  assert.equal(typeof v, 'string', 'Expected jobId string, got: ' + JSON.stringify(v))
  return v as string
}

function makeAutoWatchRule(overrides: Partial<AutoWatchRule> = {}): AutoWatchRule {
  return {
    id: 'aw_rc24_rule',
    name: '群告警监听',
    enabled: true,
    chatIds: ['room-a'],
    senderMode: 'any_sender',
    senderIds: [],
    includePatterns: ['ALERT'],
    excludePatterns: [],
    debounceSec: 0,
    cooldownMin: 0,
    escalatePatterns: [],
    maxConcurrent: 2,
    maxPerHour: 60,
    instructionPrompt: '',
    allowLowNoiseReaction: false,
    needsYouToOwnerDm: true,
    ...overrides
  }
}

function makeControllerPlatform(appId = 'cli_rc24test000001') {
  return {
    create: (app: string) =>
      ({
        identify: async () => ({
          app: app || appId,
          self: 'ou_bot_' + (app || appId),
          name: '三层测试助手',
          tenant: 'tenant_rc24'
        }),
        grants: async () => null,
        list: async () => [
          { id: 'room-a', name: '产研测试群' },
          { id: 'room-b', name: '运营协作群' },
          { id: 'room-c', name: '告警监控群' }
        ]
      }) as any,
    register: async () => {
      throw new Error('unused')
    },
    connect: (_a: string, _s: string, _d: any, changed: (s: string) => void) => {
      changed('在线')
      return () => {}
    }
  }
}

test('1. rc.24 dmPolicy 缺省向下兼容旧 policy、独立落盘互不串扰与 3 层策略解析优先级', () => {
  assert.equal(PLUGIN_VERSION, '2.6.0-rc.25')

  // Legacy config: policy=bind, dmPolicy=undefined -> both DM and unoverridden group inherit policy
  const legacyRules: any = structuredClone(config().rules)
  legacyRules.features[0].policy = { kind: 'bind', chat: 'chat-legacy-home', consent: true }
  delete legacyRules.features[0].dmPolicy
  const parsed = validate(legacyRules)
  assert.equal(parsed.features[0].dmPolicy, undefined)
  assert.deepEqual(effectiveDmPolicy(parsed.features[0]), {
    kind: 'bind',
    chat: 'chat-legacy-home',
    consent: true
  })
  assert.deepEqual(effectiveFeaturePolicy({ rules: parsed }, parsed.features[0], 'dm-1', true), {
    policy: { kind: 'bind', chat: 'chat-legacy-home', consent: true },
    source: 'dm'
  })
  assert.deepEqual(effectiveFeaturePolicy({ rules: parsed }, parsed.features[0], 'room-any', false), {
    policy: { kind: 'bind', chat: 'chat-legacy-home', consent: true },
    source: 'global'
  })

  // First-time edit of group default on a legacy feature: materializes old policy into dmPolicy so DM is NOT accidentally changed!
  const f1 = structuredClone(parsed.features[0])
  setGroupDefaultPolicy(f1, { kind: 'new' })
  assert.deepEqual(f1.dmPolicy, { kind: 'bind', chat: 'chat-legacy-home', consent: true })
  assert.deepEqual(f1.policy, { kind: 'new' })
  assert.deepEqual(effectiveFeaturePolicy({ rules: { ...parsed, features: [f1, parsed.features[1]] } }, f1, 'dm-1', true), {
    policy: { kind: 'bind', chat: 'chat-legacy-home', consent: true },
    source: 'dm'
  })
  assert.deepEqual(effectiveFeaturePolicy({ rules: { ...parsed, features: [f1, parsed.features[1]] } }, f1, 'room-any', false), {
    policy: { kind: 'new' },
    source: 'global'
  })

  // First-time edit of DM target session on a legacy feature: does NOT alter group default policy!
  const f2 = structuredClone(parsed.features[0])
  setDmPolicy(f2, { kind: 'new' })
  assert.deepEqual(f2.dmPolicy, { kind: 'new' })
  assert.deepEqual(f2.policy, { kind: 'bind', chat: 'chat-legacy-home', consent: true })

  // Legacy fork/seed/branch in dmPolicy migrates safely to { kind: 'new' }
  const legacyState = config()
  ;(legacyState.rules.features[0] as any).dmPolicy = { kind: 'seed', summary: 'old', version: 1 }
  const migrated = migrateLegacyState(structuredClone(legacyState))
  assert.deepEqual(migrated.rules.features[0].dmPolicy, { kind: 'new' })
})

test('2. 私聊单独绑定固定会话 + 群聊保持自动管理：私聊固定写入、/new 精准拦截、/solo 破例独立及 /solo 内 /new、私聊改绑/解绑平滑切换且群聊不受影响', async () => {
  const s = config()
  s.identity.name = '小码助手'
  s.rules.features[0].mode = '简洁文本'
  s.rules.features[0].dmSessionMode = 'reuse'
  s.rules.features[0].groupReplyMode = 'quote'
  s.rules.features[0].dmPolicy = { kind: 'bind', chat: 'base', consent: true }
  s.rules.features[0].policy = { kind: 'new' }
  s.rules.features[0].groupPolicyOverrides = {}
  const f = fixture(s)

  // 2a. DM routes to fixed session 'base', while Group remains auto-managed (undefined -> fresh chat)!
  await f.engine.receive(incoming({ id: 'om_dm_1', room: 'dm-1', dm: true, text: '私聊提问1', at: false }))
  await f.ticks(3)
  assert.equal(f.bot.calls[0].chat, 'base', '私聊应固定写入 dmPolicy 绑定的会话')
  const dmRep1Id = f.io.chatSends.at(-1)!.id

  await f.engine.receive(incoming({ id: 'om_grp_1', room: 'room-a', dm: false, text: '群聊常规提问', at: true }))
  await f.ticks(3)
  assert.equal(f.bot.calls[1].chat, undefined, '群聊保持自动管理，不得受私聊固定会话影响')

  // 2b. DM /new -> blocked with DM-specific prompt naming 「项目范围讨论」; Group /new -> succeeds normally!
  await f.engine.receive(incoming({ id: 'om_dm_new', room: 'dm-1', dm: true, text: '/new', at: false }))
  assert.equal(f.bot.calls.length, 2)
  const dmNewHint = String(f.io.chatSends.at(-1)?.body || '')
  assert(dmNewHint.includes('当前私聊已绑定固定会话「项目范围讨论」'), dmNewHint)
  assert(dmNewHint.includes('无法通过 /new 切换新会话'), dmNewHint)

  await f.engine.receive(incoming({ id: 'om_grp_new', room: 'room-a', dm: false, text: '/new', at: true }))
  assert.equal(f.io.sends.at(-1)?.body, '已开启新会话，下一条将从全新对话开始。')

  // 2c. DM /solo <问题> -> opens independent thread + fresh Orca chat; inside /solo thread, /new IS allowed!
  const soloId = asId(
    await f.engine.receive(incoming({ id: 'om_dm_solo', room: 'dm-1', dm: true, text: '/solo 独立私聊排查', at: false }))
  )
  await f.ticks(3)
  const soloSend = f.io.sends.find((x) => x.m.id === 'om_dm_solo')!
  assert.equal(soloSend.replyInThread, true)
  const soloTopicKey = f.state().jobs[soloId].topic
  const soloChat1 = f.state().topics[soloTopicKey].chat!
  assert.notEqual(soloChat1, 'base')

  await f.engine.receive(
    incoming({
      id: 'om_dm_solo_new',
      room: 'dm-1',
      dm: true,
      thread: soloSend.thread,
      root: 'om_dm_solo',
      text: '/new',
      at: false
    })
  )
  assert.equal(f.io.sends.at(-1)?.body, '已开启新会话，下一条将从全新对话开始。')
  assert.equal(f.state().topics[soloTopicKey].chat, undefined)

  await f.engine.receive(
    incoming({
      id: 'om_dm_solo_follow',
      room: 'dm-1',
      dm: true,
      thread: soloSend.thread,
      root: 'om_dm_solo',
      text: '独立话题重置后继续',
      at: false
    })
  )
  await f.ticks(3)
  const soloChat2 = f.state().topics[soloTopicKey].chat!
  assert.notEqual(soloChat2, 'base')
  assert.notEqual(soloChat2, soloChat1)

  // 2d. DM rebind 'base' -> 'a', quoting old reply with original root_id -> smoothly routes to 'a' without conflict!
  f.state().rules.features[0].dmPolicy = { kind: 'bind', chat: 'a', consent: true }
  await f.engine.receive(
    incoming({
      id: 'om_dm_rebind_q',
      room: 'dm-1',
      dm: true,
      root: 'om_dm_1',
      parent: dmRep1Id,
      text: '换绑后继续引用',
      at: false
    })
  )
  await f.ticks(3)
  assert.equal(f.bot.calls.at(-1)?.chat, 'a', '私聊改绑后引用旧消息必须立即切到新固定会话')
  const dmRep2Id = f.io.chatSends.at(-1)!.id

  // 2e. DM unbind -> { kind: 'new' }, quoting dmRep2Id with ancestor root='om_dm_1' -> smoothly detaches to auto-manage!
  f.state().rules.features[0].dmPolicy = { kind: 'new' }
  delete f.state().dmSessions
  await f.engine.receive(
    incoming({
      id: 'om_dm_unbind_q',
      room: 'dm-1',
      dm: true,
      root: 'om_dm_1',
      parent: dmRep2Id,
      text: '解绑后引用',
      at: false
    })
  )
  await f.ticks(3)
  assert.equal(f.bot.calls.at(-1)?.chat, undefined, '私聊解绑固定会话后不得串回旧固定会话')

  // Existing /solo thread stays untouched on soloChat2!
  await f.engine.receive(
    incoming({
      id: 'om_dm_solo_still',
      room: 'dm-1',
      dm: true,
      thread: soloSend.thread,
      root: 'om_dm_solo',
      text: '确认 solo 未受私聊改绑影响',
      at: false
    })
  )
  await f.ticks(3)
  assert.equal(f.bot.calls.at(-1)?.chat, soloChat2)
})

test('3. 群聊默认绑固定会话 + 单群显式自动管理豁免 + 单群绑其他固定会话 + 私聊独立自动管理 + autoWatch 隔离', async () => {
  const s = config()
  s.rules.features[0].mode = '简洁文本'
  s.rules.features[0].dmSessionMode = 'reuse'
  s.rules.features[0].groupReplyMode = 'quote'
  s.rules.features[0].dmPolicy = { kind: 'new' }
  s.rules.features[0].policy = { kind: 'bind', chat: 'chat-group-default', consent: true }
  s.rules.features[0].groupPolicyOverrides = {
    'room-exempt': { kind: 'new' },
    'room-special': { kind: 'bind', chat: 'chat-special', consent: true }
  }
  s.rules.features[0].autoWatch = [makeAutoWatchRule({ chatIds: ['room-default'], needsYouToOwnerDm: false })]
  const f = fixture(s)

  // DM explicitly auto-managed even though group default is bound!
  await f.engine.receive(incoming({ id: 'om_3_dm', room: 'dm-3', dm: true, text: '私聊自动管理', at: false }))
  await f.ticks(3)
  assert.equal(f.bot.calls[0].chat, undefined, 'dmPolicy=new 时私聊不得进入群聊默认固定会话')

  // Unoverridden group follows group default 'chat-group-default'
  await f.engine.receive(incoming({ id: 'om_3_def', room: 'room-default', dm: false, text: '默认群', at: true }))
  await f.ticks(3)
  assert.equal(f.bot.calls[1].chat, 'chat-group-default')

  // Exempted group ('room-exempt' -> kind: 'new') stays auto-managed!
  await f.engine.receive(incoming({ id: 'om_3_ex', room: 'room-exempt', dm: false, text: '豁免群', at: true }))
  await f.ticks(3)
  assert.equal(f.bot.calls[2].chat, undefined, '单群显式设为自动管理时必须豁免群聊默认固定会话')

  // Special group ('room-special' -> 'chat-special') routes to its own fixed session!
  await f.engine.receive(incoming({ id: 'om_3_sp', room: 'room-special', dm: false, text: '专属群', at: true }))
  await f.ticks(3)
  assert.equal(f.bot.calls[3].chat, 'chat-special')

  // autoWatch in 'room-default' stays strictly isolated from 'chat-group-default'!
  await f.engine.receive(
    incoming({
      id: 'om_3_aw',
      room: 'room-default',
      actor: 'ext_bot',
      isBotSender: true,
      senderType: 'app',
      at: false,
      text: '[ALERT] CPU 99%'
    })
  )
  await f.ticks(3)
  assert.equal(f.bot.calls[4].chat, undefined, 'autoWatch 绝不得进入群聊默认固定会话')
  assert.equal(f.io.sends.find((x) => x.m.id === 'om_3_aw')?.replyInThread, true)
})

test('4. 同 Bot 内私聊与群共享会话放行、跨 Bot/跨 App 严格拦截、精准区分报错位置及 DM/群解绑互不误伤', async () => {
  // 4a. validate() allows same-Bot sharing across dmPolicy + policy + groupPolicyOverrides, rejects cross-Bot dmPolicy sharing
  const sameBotShared = structuredClone(config().rules)
  sameBotShared.features[0].dmPolicy = { kind: 'bind', chat: 'chat-shared', consent: true }
  sameBotShared.features[0].policy = { kind: 'bind', chat: 'chat-shared', consent: true }
  sameBotShared.features[0].groupPolicyOverrides = {
    'room-a': { kind: 'bind', chat: 'chat-shared', consent: true }
  }
  const okShared = validate(sameBotShared)
  assert.equal(reserved(okShared).has('chat-shared'), true)

  const crossBotDmVsDm = structuredClone(config().rules)
  crossBotDmVsDm.features[0].dmPolicy = { kind: 'bind', chat: 'chat-clash', consent: true }
  crossBotDmVsDm.features[1].dmPolicy = { kind: 'bind', chat: 'chat-clash', consent: true }
  assert.throws(() => validate(crossBotDmVsDm), /同一会话不能重复/)

  const crossBotDmVsGroup = structuredClone(config().rules)
  crossBotDmVsGroup.features[0].dmPolicy = { kind: 'bind', chat: 'chat-clash-2', consent: true }
  crossBotDmVsGroup.features[1].groupPolicyOverrides = {
    'room-a': { kind: 'bind', chat: 'chat-clash-2', consent: true }
  }
  assert.throws(() => validate(crossBotDmVsGroup), /同一会话不能重复/)

  // 4b. Runtime async watch isolation when DM and Group A share 'chat-shared'
  {
    let now = Date.now()
    const s = config()
    s.rules.features[0].mode = '简洁文本'
    s.rules.features[0].dmSessionMode = 'reuse'
    s.rules.features[0].groupReplyMode = 'quote'
    s.rules.features[0].dmPolicy = { kind: 'bind', chat: 'chat-shared', consent: true }
    s.rules.features[0].policy = { kind: 'new' }
    s.rules.features[0].groupPolicyOverrides = {
      'room-a': { kind: 'bind', chat: 'chat-shared', consent: true }
    }
    const f = fixture(s, { clock: () => now })
    const jDm = asId(await f.engine.receive(incoming({ id: 'om_sh_dm', room: 'dm-u1', dm: true, text: '私聊任务', at: false, time: now })))
    await f.ticks(3)
    const jGrp = asId(await f.engine.receive(incoming({ id: 'om_sh_grp', room: 'room-a', dm: false, text: '群任务', at: true, time: now + 100 })))
    await f.ticks(3)
    assert.equal(f.bot.calls[0].chat, 'chat-shared')
    assert.equal(f.bot.calls[1].chat, 'chat-shared')

    // Tagged async reply for DM goes ONLY to DM!
    now += 30_000
    const dmAsync = `[${marker(jDm)}] 私聊异步结论`
    f.bot.chats = async () => [
      { id: 'chat-shared', name: '共享主会话', home: false, closed: false, lastActivityAt: now, lastSaid: dmAsync }
    ]
    f.bot.inspectChat = async () => ({
      state: 'done',
      entries: [
        { kind: 'message', role: 'user', text: '──── From: worker (worker_done) ────' },
        { kind: 'message', role: 'assistant', text: dmAsync }
      ]
    })
    const dmSendsBefore = f.io.chatSends.length
    const grpSendsBefore = f.io.sends.length
    await f.engine.watch(now + 1000, true)
    assert.equal(f.io.chatSends.length, dmSendsBefore + 1)
    assert.equal(f.io.chatSends.at(-1)?.chatId, 'dm-u1')
    assert.equal(f.io.sends.length, grpSendsBefore, '私聊异步回复不得串发到共享群')

    // Tagged async reply for Group A goes ONLY to Group A!
    now += 30_000
    const grpAsync = `[${marker(jGrp)}] 群A异步结论`
    f.bot.chats = async () => [
      { id: 'chat-shared', name: '共享主会话', home: false, closed: false, lastActivityAt: now, lastSaid: grpAsync }
    ]
    f.bot.inspectChat = async () => ({
      state: 'done',
      entries: [
        { kind: 'message', role: 'user', text: '──── From: worker (worker_done) ────' },
        { kind: 'message', role: 'assistant', text: grpAsync }
      ]
    })
    await f.engine.watch(now + 1000, true)
    assert.equal(f.io.sends.at(-1)?.m.room, 'room-a')
    assert.equal(f.io.chatSends.length, dmSendsBefore + 1, '群A异步回复不得串发到私聊')
  }

  // 4c. Controller save validation: cross-App dmPolicy rejection, precise error messages for DM / Group Default / Per-Group,
  //     and DM/Group independent watchActive & dmSessions cleanup!
  const { host, secrets } = testHost()
  const scope1 = uid()
  const scope2 = uid()

  const s1 = config()
  s1.identity = {
    app: 'cli_rc24app000001',
    tenant: 'tenant_rc24',
    owner: 'me',
    self: 'ou_bot_1',
    name: '主飞书机器人'
  }
  s1.directory = {
    groups: [
      { id: 'room-a', name: '产研测试群' },
      { id: 'room-b', name: '运营协作群' }
    ],
    people: []
  }
  const dmSlot = dmReuseSlot('portrait', 'dm-1', 'me')
  s1.topics['old_dm_auto'] = {
    root: 'om_dm_old',
    key: 'portrait',
    bot: 'portrait',
    room: 'dm-1',
    dm: true,
    person: 'me',
    chat: 'chat-dm-old',
    strategy: 'new',
    dmReuse: true,
    slotKey: dmSlot,
    version: 1,
    policyVersion: 1,
    cursor: 0,
    seen: [],
    label: '私聊旧话题',
    watchActive: true
  }
  s1.dmSessions = { [dmSlot]: 'old_dm_auto' }

  const s2 = config()
  s2.identity = {
    app: 'cli_rc24app000002',
    tenant: 'tenant_rc24',
    owner: 'me',
    self: 'ou_bot_2',
    name: '次飞书机器人'
  }

  const accounts = new Accounts(host)
  await accounts.read()
  await accounts.save(scope1, s1)
  await accounts.save(scope2, s2)
  await secrets.set(credentialKey(scope1), 'secret-rc24-1')
  await secrets.set(credentialKey(scope2), 'secret-rc24-2')

  const validChats = new Set(['chat-dm-old', 'chat-shared', 'chat-grp-def'])
  const bot = new Bot()
  bot.chats = async (botId) =>
    botId === 'portrait'
      ? [...validChats].map((id) => ({ id, name: '会话 ' + id, home: false, closed: false }))
      : [{ id: 'sales-chat', name: '销量会话', home: false, closed: false }]
  bot.verify = async (botId, chat) => {
    const list = await bot.chats(botId)
    if (!list.some((c) => c.id === chat)) throw new ChatGoneError('会话已关闭或属于其他 Bot，请重新选择')
  }

  const c = new Controller(host, bot as any, makeControllerPlatform())
  try {
    await c.init()
    await c.handle('groups', { scope: scope1 })

    // Bind DM and room-a to 'chat-shared' -> clears old s.dmSessions cleanly!
    let snap = await c.handle('snapshot', { scope: scope1 })
    let rules = structuredClone(snap.rules)
    rules.features[0].dmPolicy = { kind: 'bind', chat: 'chat-shared', consent: true }
    rules.features[0].groupPolicyOverrides = {
      'room-a': { kind: 'bind', chat: 'chat-shared', consent: true }
    }
    snap = await c.handle('save', { scope: scope1, revision: snap.revision, rules })
    await c.handle('selectApp', { scope: scope1 })
    assert.equal(c.s.dmSessions?.[dmSlot], undefined, '私聊绑定固定会话后应清理旧 dmSessions 槽位')

    // Cross-App isolation: App 2 MUST NOT see 'chat-shared' and MUST be rejected if trying to bind in dmPolicy!
    const app2Chats = await c.handle('chats', { scope: scope2, bot: 'portrait' })
    assert.equal(app2Chats.some((x: any) => x.id === 'chat-shared'), false)
    const snap2 = await c.handle('snapshot', { scope: scope2 })
    const rules2 = structuredClone(snap2.rules)
    rules2.features[0].dmPolicy = { kind: 'bind', chat: 'chat-shared', consent: true }
    await assert.rejects(
      c.handle('save', { scope: scope2, revision: snap2.revision, rules: rules2 }),
      /其他飞书机器人/
    )

    // Unbinding ONLY DM turns off DM watchActive while preserving room-a watchActive!
    c.s.topics['bind_dm'] = {
      root: 'om_bdm',
      key: 'portrait',
      bot: 'portrait',
      room: 'dm-1',
      dm: true,
      person: 'me',
      chat: 'chat-shared',
      strategy: 'bind',
      version: 1,
      policyVersion: 1,
      cursor: 0,
      seen: [],
      label: '私聊固定话题',
      watchActive: true
    }
    c.s.topics['bind_grp'] = {
      root: 'om_bgrp',
      key: 'portrait',
      bot: 'portrait',
      room: 'room-a',
      dm: false,
      person: 'me',
      chat: 'chat-shared',
      strategy: 'bind',
      version: 1,
      policyVersion: 1,
      cursor: 0,
      seen: [],
      label: '群A固定话题',
      watchActive: true
    }
    rules = structuredClone(snap.rules)
    rules.features[0].dmPolicy = { kind: 'new' }
    snap = await c.handle('save', { scope: scope1, revision: snap.revision, rules })
    assert.equal(c.s.topics['bind_dm'].watchActive, false, '解绑私聊必须关闭私聊旧 watchActive')
    assert.equal(c.s.topics['bind_grp'].watchActive, true, '解绑私聊不得误伤仍绑定同一会话的群A watchActive')

    // Precise closed/invalid session error messages for all 3 tiers: DM / Group Default / Per-Group!
    rules = structuredClone(snap.rules)
    rules.features[0].dmPolicy = { kind: 'bind', chat: 'gone-dm-chat', consent: true }
    await assert.rejects(
      c.handle('save', { scope: scope1, revision: snap.revision, rules }),
      /私聊绑定的固定会话已关闭或不属于当前 Bot/
    )

    rules = structuredClone(snap.rules)
    rules.features[0].dmPolicy = { kind: 'new' }
    rules.features[0].policy = { kind: 'bind', chat: 'gone-grp-default', consent: true }
    await assert.rejects(
      c.handle('save', { scope: scope1, revision: snap.revision, rules }),
      /群聊默认绑定的固定会话已关闭或不属于当前 Bot/
    )

    rules = structuredClone(snap.rules)
    rules.features[0].dmPolicy = { kind: 'new' }
    rules.features[0].policy = { kind: 'new' }
    rules.features[0].groupPolicyOverrides = {
      'room-b': { kind: 'bind', chat: 'gone-room-b', consent: true }
    }
    await assert.rejects(
      c.handle('save', { scope: scope1, revision: snap.revision, rules }),
      /群「运营协作群」绑定的固定会话已关闭或不属于当前 Bot/
    )
  } finally {
    await c.shutdown()
  }
})

test('5. 面板 UI/CSS 契约：彻底移除绑定固定会话 Toggle、3 层完整动态文案、紧凑双层折叠按群列表、统一即改即存与失败回滚、自动预拉取会话', () => {
  const panelSrc = readFileSync('src/panel.ts', 'utf8')
  const cssSrc = readFileSync('src/panel.css', 'utf8')

  // Removed old toggle & old per-group details fold
  assert(!panelSrc.includes('id="bindFixedSession"'), '必须彻底移除旧「绑定固定会话」Toggle')
  assert(!panelSrc.includes('id="bindChat"'), '必须移除旧 #bindChat 下拉')
  assert(!panelSrc.includes('group-overrides-toolbar'), '不得保留常驻一整排工具条')

  // 3-tier elements & controls
  assert(panelSrc.includes('id="sr-dm-row"'))
  assert(panelSrc.includes('id="sr-group-default-row"'))
  assert(panelSrc.includes('id="group-overrides"'))
  assert(panelSrc.includes('id="dmSessionMode"'))
  assert(panelSrc.includes('id="dmPolicyChat"'))
  assert(panelSrc.includes('id="groupReplyMode"'))
  assert(panelSrc.includes('id="groupPolicyChat"'))
  assert(panelSrc.includes('id="add-group-override-btn"'))
  assert(panelSrc.includes('data-act="toggleGroupOverridesList"'))
  assert(panelSrc.includes('data-act="toggleGroupOverrideRow"'))
  assert(panelSrc.includes('data-act="addGroupOverride"'))
  assert(panelSrc.includes('data-act="removeGroupOverride"'))
  assert(panelSrc.includes('恢复默认'))

  // Exact dynamic descriptions across all 3 tiers
  for (const snippet of [
    '不开话题框，自动连续复用 1 条私聊专属会话；发 /new 切换，发 /solo 开独立会话',
    '每条新私聊拉起独立飞书话题并新开独立会话，话题内追问续在同一会话',
    '不开话题框，固定写入「<b>',
    '每条新私聊拉起独立话题框，固定写入「<b>',
    '群内每次新 @ 机器人拉起独立飞书话题并新开独立会话，话题内追问免 @',
    '主群直接引用回复，按群自动维护 1 条专属会话；发 /new 重置，发 /solo 开独立会话',
    '主群直接引用回复，未单独覆盖的群均固定写入「<b>',
    '群内每次新 @ 机器人拉起独立话题框（话题内免 @），未单独覆盖的群均固定写入「<b>',
    '为单个飞书群单独指定回复方式或固定会话，优先级高于上方群聊默认',
    '共享此会话',
    '未覆盖群共享此会话',
    '自动管理（不绑定固定会话）',
    '私聊固定会话',
    '群默认固定会话'
  ]) {
    assert(panelSrc.includes(snippet), 'panel.ts 缺少必需文案片段: ' + snippet)
  }

  // Unified auto-save with rollback + auto-prefetch on edit
  assert(panelSrc.includes('autoSaveSessionChange'))
  assert(panelSrc.includes('rollback()'))
  assert(panelSrc.includes('applyGroupDefaultPolicy'))
  assert(cssSrc.includes('.sr-ctrl-grid'))
  assert(cssSrc.includes('.sr-glist'))
  assert(cssSrc.includes('.sr-gitem-body'))
})
