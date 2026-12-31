import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  effectiveFeaturePolicy,
  groupSharedSlot,
  ref,
  uid,
  validate,
  type AutoWatchRule,
  type Click,
  type Topic
} from '../src/model'
import { Accounts } from '../src/accounts'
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
    id: 'aw_rc23_rule',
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

function makeControllerPlatform(appId = 'cli_rc23test000001') {
  return {
    create: (app: string) =>
      ({
        identify: async () => ({
          app: app || appId,
          self: 'ou_bot_' + (app || appId),
          name: '按群测试助手',
          tenant: 'tenant_rc23'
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

test('1. rc.23~rc.24 版本契约、Schema 兼容、同 Bot 多群共享放行与跨 Bot 严格拦截', () => {
  assert.equal(PLUGIN_VERSION, '2.6.0-rc.25')

  // Legacy config missing groupPolicyOverrides -> defaults cleanly to {}
  const raw: any = structuredClone(config().rules)
  delete raw.features[0].groupPolicyOverrides
  const parsed = validate(raw)
  assert.deepEqual(parsed.features[0].groupPolicyOverrides, {})

  // Same Feature (same Orca Bot) sharing 1 fixed chat across multiple groups AND/OR global -> ALLOWED!
  const sharedSameBot = structuredClone(config().rules)
  sharedSameBot.features[0].policy = { kind: 'new' }
  sharedSameBot.features[0].groupPolicyOverrides = {
    'room-a': { kind: 'bind', chat: 'chat-shared', consent: true },
    'room-b': { kind: 'bind', chat: 'chat-shared', consent: true }
  }
  const ok1 = validate(sharedSameBot)
  assert.equal(ok1.features[0].groupPolicyOverrides['room-a'].kind, 'bind')
  assert.equal(ok1.features[0].groupPolicyOverrides['room-b'].kind, 'bind')

  // Same Feature with global bind + group explicit bind to same chat + another group explicit opt-out { kind: 'new' } -> ALLOWED!
  const sharedGlobalAndGroup = structuredClone(config().rules)
  sharedGlobalAndGroup.features[0].policy = { kind: 'bind', chat: 'chat-home', consent: true }
  sharedGlobalAndGroup.features[0].groupPolicyOverrides = {
    'room-a': { kind: 'bind', chat: 'chat-home', consent: true },
    'room-b': { kind: 'bind', chat: 'chat-b-only', consent: true },
    'room-c': { kind: 'new' }
  }
  const ok2 = validate(sharedGlobalAndGroup)
  assert.deepEqual(effectiveFeaturePolicy({ rules: ok2 }, ok2.features[0], 'room-a'), {
    policy: { kind: 'bind', chat: 'chat-home', consent: true },
    source: 'group'
  })
  assert.deepEqual(effectiveFeaturePolicy({ rules: ok2 }, ok2.features[0], 'room-b'), {
    policy: { kind: 'bind', chat: 'chat-b-only', consent: true },
    source: 'group'
  })
  assert.deepEqual(effectiveFeaturePolicy({ rules: ok2 }, ok2.features[0], 'room-c'), {
    policy: { kind: 'new' },
    source: 'group'
  })
  assert.deepEqual(effectiveFeaturePolicy({ rules: ok2 }, ok2.features[0], 'room-other'), {
    policy: { kind: 'bind', chat: 'chat-home', consent: true },
    source: 'global'
  })
  // DM ignores all group overrides and returns source: 'dm'
  assert.deepEqual(effectiveFeaturePolicy({ rules: ok2 }, ok2.features[0]), {
    policy: { kind: 'bind', chat: 'chat-home', consent: true },
    source: 'dm'
  })

  // Cross-Feature (different Orca Bot) binding the same chat in groupPolicyOverrides -> STRICTLY REJECTED!
  const crossBotGroup = structuredClone(config().rules)
  crossBotGroup.features[0].groupPolicyOverrides = {
    'room-a': { kind: 'bind', chat: 'chat-x', consent: true }
  }
  crossBotGroup.features[1].groupPolicyOverrides = {
    'room-b': { kind: 'bind', chat: 'chat-x', consent: true }
  }
  assert.throws(() => validate(crossBotGroup), /同一会话不能重复/)

  // Cross-Feature: Bot A global bind vs Bot B group bind on same chat -> STRICTLY REJECTED!
  const crossBotGlobalVsGroup = structuredClone(config().rules)
  crossBotGlobalVsGroup.features[0].policy = { kind: 'bind', chat: 'chat-y', consent: true }
  crossBotGlobalVsGroup.features[1].groupPolicyOverrides = {
    'room-b': { kind: 'bind', chat: 'chat-y', consent: true }
  }
  assert.throws(() => validate(crossBotGlobalVsGroup), /同一会话不能重复/)

  // Priority: groupPolicyOverrides > legacy rules.overrides > global policy
  const prio = structuredClone(config().rules)
  prio.features[0].policy = { kind: 'bind', chat: 'chat-global', consent: true }
  prio.features[0].groupPolicyOverrides = {
    'room-a': { kind: 'bind', chat: 'chat-new-group', consent: true }
  }
  prio.overrides = [
    {
      group: 'room-a',
      defaultKey: 'portrait',
      policies: [{ key: 'portrait', policy: { kind: 'bind', chat: 'chat-legacy', consent: true } }]
    },
    {
      group: 'room-legacy',
      defaultKey: 'portrait',
      policies: [{ key: 'portrait', policy: { kind: 'bind', chat: 'chat-legacy-only', consent: true } }]
    }
  ]
  const ok3 = validate(prio)
  assert.deepEqual(effectiveFeaturePolicy({ rules: ok3 }, ok3.features[0], 'room-a'), {
    policy: { kind: 'bind', chat: 'chat-new-group', consent: true },
    source: 'group'
  })
  assert.deepEqual(effectiveFeaturePolicy({ rules: ok3 }, ok3.features[0], 'room-legacy'), {
    policy: { kind: 'bind', chat: 'chat-legacy-only', consent: true },
    source: 'legacy_override'
  })

  // Panel contract: unified #group-overrides compact collapsible list, removed #group-reply-overrides
  const panelSrc = readFileSync('src/panel.ts', 'utf8')
  assert(panelSrc.includes('id="group-overrides"'))
  assert(!panelSrc.includes('id="group-reply-overrides"'))
  assert(panelSrc.includes('data-group-session-override'))
  assert(panelSrc.includes('未覆盖群共享此会话'))
})

test('2. 路由全矩阵：多群各绑专属固定会话并行不阻塞、全局兜底与单群显式退出、私聊与 autoWatch 严格隔离', async () => {
  // 2a. Global OFF: Group A -> chat-a, Group B -> chat-b (run in PARALLEL!), Group C -> normal groupShared, DM -> dmReuse
  {
    const s = config()
    s.rules.features[0].mode = '简洁文本'
    s.rules.features[0].groupReplyMode = 'quote'
    s.rules.features[0].dmSessionMode = 'reuse'
    s.rules.features[0].policy = { kind: 'new' }
    s.rules.features[0].groupPolicyOverrides = {
      'room-a': { kind: 'bind', chat: 'chat-a', consent: true },
      'room-b': { kind: 'bind', chat: 'chat-b', consent: true }
    }
    s.rules.features[0].autoWatch = [makeAutoWatchRule({ chatIds: ['room-a'], needsYouToOwnerDm: false })]
    const f = fixture(s)

    const answers = new Map<string, string>()
    f.bot.poll = async (_t, j) => (answers.has(j.id) ? { answer: answers.get(j.id)! } : {})

    const jA = asId(await f.engine.receive(incoming({ id: 'om_a1', room: 'room-a', text: 'A群任务', at: true })))
    const jB = asId(await f.engine.receive(incoming({ id: 'om_b1', room: 'room-b', text: 'B群任务', at: true })))
    await f.ticks(2)

    // Both Group A and Group B start concurrently on their distinct fixed sessions!
    assert.equal(f.bot.calls.length, 2, '绑定不同固定会话的两个群必须并行启动，不得互相排队阻塞')
    assert.equal(f.state().jobs[jA].stage, 'running')
    assert.equal(f.state().jobs[jB].stage, 'running')
    assert.deepEqual(
      f.bot.calls.map((c) => c.chat).sort(),
      ['chat-a', 'chat-b']
    )

    answers.set(jA, 'A群答复')
    answers.set(jB, 'B群答复')
    await f.ticks(1)
    assert.equal(f.io.sends.find((x) => x.m.id === 'om_a1')?.body, 'A群答复')
    assert.equal(f.io.sends.find((x) => x.m.id === 'om_b1')?.body, 'B群答复')

    // Group C (unconfigured) -> normal groupShared slot, NOT chat-a/chat-b
    const jC = asId(await f.engine.receive(incoming({ id: 'om_c1', room: 'room-c', text: 'C群常规', at: true })))
    answers.set(jC, 'C群答复')
    await f.ticks(3)
    assert.equal(f.bot.calls[2].chat, undefined, '未配置群应新建常规群专属会话')

    // DM -> normal DM reuse slot, strictly isolated from per-group fixed sessions!
    const jDm = asId(
      await f.engine.receive(incoming({ id: 'om_dm1', room: 'dm-1', dm: true, text: '私聊提问', at: false }))
    )
    answers.set(jDm, '私聊答复')
    await f.ticks(3)
    assert.equal(f.bot.calls[3].chat, undefined, '私聊不得进入任何群固定会话')

    // autoWatch alert in Group A (which has fixed chat-a!) -> MUST still open independent thread + independent Orca chat!
    const jAw = asId(
      await f.engine.receive(
        incoming({
          id: 'om_aw1',
          room: 'room-a',
          actor: 'ext_bot',
          isBotSender: true,
          senderType: 'app',
          at: false,
          text: '[ALERT] Redis latency spike'
        })
      )
    )
    answers.set(jAw, '告警分析结论')
    await f.ticks(3)
    assert.equal(f.bot.calls[4].chat, undefined, 'autoWatch 绝不得写入群固定会话')
    assert.equal(f.io.sends.find((x) => x.m.id === 'om_aw1')?.replyInThread, true)
  }

  // 2b. Global ON (chat-global): Group A overrides -> chat-a; Group B opts out -> { kind: 'new' }; Group C & DM follow chat-global
  {
    const s = config()
    s.rules.features[0].mode = '简洁文本'
    s.rules.features[0].groupReplyMode = 'quote'
    s.rules.features[0].policy = { kind: 'bind', chat: 'chat-global', consent: true }
    s.rules.features[0].groupPolicyOverrides = {
      'room-a': { kind: 'bind', chat: 'chat-a', consent: true },
      'room-b': { kind: 'new' }
    }
    const f = fixture(s)

    await f.engine.receive(incoming({ id: 'om_ga', room: 'room-a', text: '群A', at: true }))
    await f.ticks(3)
    assert.equal(f.bot.calls[0].chat, 'chat-a')

    await f.engine.receive(incoming({ id: 'om_gb', room: 'room-b', text: '群B退出全局', at: true }))
    await f.ticks(3)
    assert.equal(f.bot.calls[1].chat, undefined, '单群配置 kind=new 必须阻断全局固定会话')

    await f.engine.receive(incoming({ id: 'om_gc', room: 'room-c', text: '群C跟随全局', at: true }))
    await f.ticks(3)
    assert.equal(f.bot.calls[2].chat, 'chat-global')

    await f.engine.receive(incoming({ id: 'om_gdm', room: 'dm-g', dm: true, text: '私聊跟随全局', at: false }))
    await f.ticks(3)
    assert.equal(f.bot.calls[3].chat, 'chat-global')
  }
})

test('3. 同 Bot 多群共享同一固定会话：串行排队、异步 watch 精准定向零串群、无标签/桌面干扰保守拦截、单群解绑不误伤另一群', async () => {
  let now = Date.now()
  const s = config()
  s.rules.features[0].mode = '简洁文本'
  s.rules.features[0].groupReplyMode = 'quote'
  s.rules.features[0].policy = { kind: 'new' }
  s.rules.features[0].groupPolicyOverrides = {
    'room-a': { kind: 'bind', chat: 'chat-shared', consent: true },
    'room-b': { kind: 'bind', chat: 'chat-shared', consent: true }
  }
  const f = fixture(s, { clock: () => now })

  const answers = new Map<string, string>()
  f.bot.poll = async (_t, j) => (answers.has(j.id) ? { answer: answers.get(j.id)! } : {})

  // Group A and Group B send concurrently on the SAME shared fixed session -> MUST serialize strictly!
  const jA = asId(await f.engine.receive(incoming({ id: 'om_sa1', room: 'room-a', text: '群A问题', at: true, time: now })))
  const jB = asId(await f.engine.receive(incoming({ id: 'om_sb1', room: 'room-b', text: '群B问题', at: true, time: now + 100 })))
  await f.ticks(2)

  assert.equal(f.bot.calls.length, 1, '共享同一固定会话的多群任务必须严格串行执行')
  assert.equal(f.bot.calls[0].chat, 'chat-shared')
  assert.equal(f.state().jobs[jA].stage, 'running')
  assert.equal(f.state().jobs[jB].stage, 'queued')

  answers.set(jA, '回给群A的同步答复')
  await f.ticks(1)
  assert.equal(f.io.sends.find((x) => x.m.id === 'om_sa1')?.body, '回给群A的同步答复')

  await f.ticks(2)
  assert.equal(f.bot.calls.length, 2)
  assert.equal(f.bot.calls[1].chat, 'chat-shared')
  answers.set(jB, '回给群B的同步答复')
  await f.ticks(1)
  assert.equal(f.io.sends.find((x) => x.m.id === 'om_sb1')?.body, '回给群B的同步答复')

  // 3a. Tagged async reply for Group A -> MUST go ONLY to Group A, NEVER Group B!
  now += 30_000
  const taggedAsyncA = `[${marker(jA)}] 群A异步任务完成`
  f.bot.chats = async () => [
    { id: 'chat-shared', name: '项目共享会话', home: false, closed: false, lastActivityAt: now, lastSaid: taggedAsyncA }
  ]
  f.bot.inspectChat = async () => ({
    state: 'done',
    entries: [
      { kind: 'message', role: 'user', text: '──── From: worker (worker_done) ────' },
      { kind: 'message', role: 'assistant', text: taggedAsyncA }
    ]
  })
  const sendsBeforeA = f.io.sends.length
  await f.engine.watch(now + 1000, true)
  assert.equal(f.io.sends.length, sendsBeforeA + 1)
  assert.equal(f.io.sends.at(-1)?.m.room, 'room-a', '带群A标签的异步回复只能发回群A')
  assert.equal(f.io.sends.at(-1)?.body, '群A异步任务完成')

  // 3b. Untagged async wake where originUser carries [飞书锚点] chat_id=room-b -> goes ONLY to Group B!
  now += 30_000
  const untaggedB = '群B后台扫描结果'
  f.bot.chats = async () => [
    { id: 'chat-shared', name: '项目共享会话', home: false, closed: false, lastActivityAt: now, lastSaid: untaggedB }
  ]
  f.bot.inspectChat = async () => ({
    state: 'done',
    entries: [
      { kind: 'message', role: 'user', text: '[飞书锚点] chat_id=room-b message_id=om_sb1\n[当前用户消息]\n群B问题' },
      { kind: 'message', role: 'user', text: '──── From: worker (worker_done) ────' },
      { kind: 'message', role: 'assistant', text: untaggedB }
    ]
  })
  const sendsBeforeB = f.io.sends.length
  await f.engine.watch(now + 1000, true)
  assert.equal(f.io.sends.length, sendsBeforeB + 1)
  assert.equal(f.io.sends.at(-1)?.m.room, 'room-b', '按锚点溯源的异步回复只能发回群B')

  // 3c. Manual desktop message (non-wake) on shared fixed session -> NEVER delivered to any group!
  now += 30_000
  const desktopReply = '桌面端私人讨论内容'
  f.bot.chats = async () => [
    { id: 'chat-shared', name: '项目共享会话', home: false, closed: false, lastActivityAt: now, lastSaid: desktopReply }
  ]
  f.bot.inspectChat = async () => ({
    state: 'done',
    entries: [
      { kind: 'message', role: 'user', text: '我在桌面手动问一个私密问题' },
      { kind: 'message', role: 'assistant', text: desktopReply }
    ]
  })
  const sendsBeforeDesktop = f.io.sends.length
  await f.engine.watch(now + 1000, true)
  assert.equal(f.io.sends.length, sendsBeforeDesktop, '桌面手动对话绝不得串发给任何共享群')

  // 3d. Ambiguous untagged async wake (no tag, no originUser anchor) & untagged Needs you on multi-group shared chat -> conservatively skipped!
  now += 30_000
  const ambiguousReply = '无法归属来源群的异步输出'
  f.bot.chats = async () => [
    { id: 'chat-shared', name: '项目共享会话', home: false, closed: false, lastActivityAt: now, lastSaid: ambiguousReply }
  ]
  f.bot.inspectChat = async () => ({
    state: 'done',
    entries: [
      { kind: 'message', role: 'user', text: '──── From: worker (worker_done) ────' },
      { kind: 'message', role: 'assistant', text: ambiguousReply }
    ]
  })
  f.bot.listNeedsYou = async () => ({
    items: [
      {
        number: 901,
        uid: 'u_amb_901',
        status: 'needs_you',
        version: 1,
        chat: { id: 'chat-shared' },
        updatedAt: now,
        question: { eventId: 'ev_amb_901', text: '未带来源标记的待确认问题' }
      }
    ],
    inProgressCount: 0
  })
  f.bot.showItem = async () => ({
    item: {
      number: 901,
      uid: 'u_amb_901',
      status: 'needs_you',
      version: 1,
      owner: { botId: 'portrait' },
      chat: { id: 'chat-shared' },
      question: { eventId: 'ev_amb_901', text: '未带来源标记的待确认问题', options: ['确认'] }
    },
    events: []
  })
  const sendsBeforeAmb = f.io.sends.length
  await f.engine.watch(now + 1000, true)
  assert.equal(f.io.sends.length, sendsBeforeAmb, '无法唯一确认来源群的无标签异步回复与待确认卡必须保守跳过防串群')
  assert(
    f.state().logs.some((l) => l.note.includes('无法唯一确认来源群')),
    '应记录保守跳过日志便于排障'
  )
})

test('4. Controller 保存校验全矩阵：同 Bot 多群共享、单群解绑不误伤另一群 watchActive、跨 App 隔离、失效会话报错带群名、历史 topics 改绑自愈与 rc.16 守卫', async () => {
  const { host, secrets } = testHost()
  const scope1 = uid()
  const scope2 = uid()

  const s1 = config()
  s1.identity = {
    app: 'cli_rc23app000001',
    tenant: 'tenant_rc23',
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
  // Pre-existing targetKind='session' outbound topic (rc.16 guard)
  const outboundKey = ref({ room: 'room-a', dm: false, actor: 'me' }, 'om_out_rc23')
  s1.topics[outboundKey] = {
    root: 'om_out_rc23',
    key: 'portrait',
    bot: '',
    room: 'room-a',
    dm: false,
    person: 'me',
    chat: 'local-worktree-sess',
    strategy: 'new',
    version: 1,
    policyVersion: 1,
    cursor: 0,
    seen: [],
    label: '本地会话 1',
    replyInThread: false,
    targetKind: 'session'
  }
  // Pre-existing completed groupShared topic on chat 'chat-auto' (for promotion test)
  const slotA = groupSharedSlot(s1.identity.app, 'portrait', 'portrait', 'room-a')
  s1.topics['hist_shared_a'] = {
    root: 'om_hist_a',
    key: 'portrait',
    bot: 'portrait',
    room: 'room-a',
    dm: false,
    person: 'me',
    chat: 'chat-auto',
    strategy: 'new',
    groupShared: true,
    slotKey: slotA,
    version: 1,
    policyVersion: 1,
    cursor: 0,
    seen: [],
    label: '话题 1',
    watchActive: true
  }
  s1.groupSessions = { [slotA]: 'hist_shared_a' }

  const s2 = config()
  s2.identity = {
    app: 'cli_rc23app000002',
    tenant: 'tenant_rc23',
    owner: 'me',
    self: 'ou_bot_2',
    name: '次飞书机器人'
  }

  const accounts = new Accounts(host)
  await accounts.read()
  await accounts.save(scope1, s1)
  await accounts.save(scope2, s2)
  await secrets.set(credentialKey(scope1), 'secret-rc23-1')
  await secrets.set(credentialKey(scope2), 'secret-rc23-2')

  const validChats = new Set(['chat-auto', 'chat-shared', 'chat-b'])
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

    // 4a. Promote historical completed groupShared chat 'chat-auto' to per-group fixed session + share 'chat-shared' across 2 groups,
    //     while targetKind='session' outbound topic exists (no rc.16 false positive!)
    let snap = await c.handle('snapshot', { scope: scope1 })
    let rules = structuredClone(snap.rules)
    rules.features[0].groupPolicyOverrides = {
      'room-a': { kind: 'bind', chat: 'chat-auto', consent: true }
    }
    snap = await c.handle('save', { scope: scope1, revision: snap.revision, rules })
    assert.deepEqual(snap.rules.features[0].groupPolicyOverrides['room-a'], {
      kind: 'bind',
      chat: 'chat-auto',
      consent: true
    })
    // Stale groupSessions & old non-bind watchActive on room-a should be cleaned automatically
    const stAfterPromote = new Map(await new Accounts(host).read()).get(scope1)!
    assert.equal(stAfterPromote.groupSessions?.[slotA], undefined)
    assert.equal(stAfterPromote.topics['hist_shared_a'].watchActive, false)

    // 4b. Bind BOTH room-a and room-b to 'chat-shared'
    rules = structuredClone(snap.rules)
    rules.features[0].groupPolicyOverrides = {
      'room-a': { kind: 'bind', chat: 'chat-shared', consent: true },
      'room-b': { kind: 'bind', chat: 'chat-shared', consent: true }
    }
    snap = await c.handle('save', { scope: scope1, revision: snap.revision, rules })

    // Cross-App isolation: App 2 MUST NOT see 'chat-shared' in chats list and MUST be rejected on save!
    const app2Chats = await c.handle('chats', { scope: scope2, bot: 'portrait' })
    assert.equal(
      app2Chats.some((x: any) => x.id === 'chat-shared'),
      false,
      '跨飞书 App 不得看到其他 App 按群绑定的固定会话'
    )
    const snap2 = await c.handle('snapshot', { scope: scope2 })
    const rules2 = structuredClone(snap2.rules)
    rules2.features[0].groupPolicyOverrides = {
      'room-a': { kind: 'bind', chat: 'chat-shared', consent: true }
    }
    await assert.rejects(
      c.handle('save', { scope: scope2, revision: snap2.revision, rules: rules2 }),
      /其他飞书机器人/
    )

    // 4c. Simulate active watchActive bind topics in BOTH room-a and room-b on 'chat-shared',
    //     then unbind ONLY room-a -> room-a watchActive becomes false, room-b watchActive MUST STAY true!
    await c.handle('selectApp', { scope: scope1 })
    const liveState = c.s
    liveState.topics['bind_room_a'] = {
      root: 'om_ba',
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
      label: '话题 A',
      watchActive: true
    }
    liveState.topics['bind_room_b'] = {
      root: 'om_bb',
      key: 'portrait',
      bot: 'portrait',
      room: 'room-b',
      dm: false,
      person: 'me',
      chat: 'chat-shared',
      strategy: 'bind',
      version: 1,
      policyVersion: 1,
      cursor: 0,
      seen: [],
      label: '话题 B',
      watchActive: true
    }
    rules = structuredClone(snap.rules)
    delete rules.features[0].groupPolicyOverrides['room-a']
    snap = await c.handle('save', { scope: scope1, revision: snap.revision, rules })
    assert.equal(c.s.topics['bind_room_a'].watchActive, false, '解绑群A必须关闭群A旧 watchActive')
    assert.equal(c.s.topics['bind_room_b'].watchActive, true, '绝不得误伤仍绑定同一会话的群B watchActive')

    // 4d. Closed / missing fixed session error on save MUST name the exact Feishu group!
    validChats.delete('chat-shared')
    rules = structuredClone(snap.rules)
    await assert.rejects(
      c.handle('save', { scope: scope1, revision: snap.revision, rules }),
      /群「运营协作群」绑定的固定会话已关闭或不属于当前 Bot/
    )
    validChats.add('chat-shared')
    rules = structuredClone(snap.rules)
    rules.features[0].groupPolicyOverrides['room-a'] = {
      kind: 'bind',
      chat: 'chat-closed-999',
      consent: true
    }
    await assert.rejects(
      c.handle('save', { scope: scope1, revision: snap.revision, rules }),
      /群「产研测试群」绑定的固定会话已关闭或不属于当前 Bot/
    )

    // 4e. Cross-Bot ownership reject on save (Bot 'sales' cannot bind 'portrait' chat)
    rules = structuredClone(snap.rules)
    rules.features[1].groupPolicyOverrides = {
      'room-a': { kind: 'bind', chat: 'chat-b', consent: true }
    }
    await assert.rejects(
      c.handle('save', { scope: scope1, revision: snap.revision, rules }),
      /群「产研测试群」绑定的固定会话已关闭或不属于当前 Bot/
    )
  } finally {
    await c.shutdown()
  }
})

test('5. /new（按群拦截、/solo 话题内允许、私聊隔离、多 Bot 无默认兜底）、/solo、排队卡、外发回流与主群直引改绑引用旧消息', async () => {
  // 5a. /new matrix + /solo breakout + /solo in-thread /new reset + DM /new isolation
  {
    const s = config()
    s.identity.name = '数基助手'
    s.rules.features[0].mode = '简洁文本'
    s.rules.features[0].groupReplyMode = 'quote'
    s.rules.features[0].dmSessionMode = 'reuse'
    s.rules.features[0].policy = { kind: 'new' }
    s.rules.features[0].groupPolicyOverrides = {
      'room-a': { kind: 'bind', chat: 'base', consent: true }
    }
    const f = fixture(s)

    // Group A /new -> blocked with group-specific message & chat name 「项目范围讨论」
    await f.engine.receive(incoming({ id: 'om_new_ga', room: 'room-a', actor: 'me', text: '/new', at: true }))
    assert.equal(f.bot.calls.length, 0)
    const msgA = String(f.io.sends.at(-1)?.body || '')
    assert(msgA.includes('当前群已绑定固定会话「项目范围讨论」'), msgA)
    assert(msgA.includes('无法通过 /new 切换新会话'), msgA)

    // DM /new -> NOT blocked by Group A's fixed session!
    await f.engine.receive(incoming({ id: 'om_dm_base', room: 'dm-1', dm: true, actor: 'me', text: '私聊首问', at: false }))
    await f.ticks(3)
    await f.engine.receive(incoming({ id: 'om_dm_new', room: 'dm-1', dm: true, actor: 'me', text: '/new', at: false }))
    assert.equal(f.io.chatSends.at(-1)?.body, '已开启新会话，下一条将从全新对话开始。')

    // Group A /solo <问题> -> opens independent thread + new Orca chat; inside that /solo thread, /new IS allowed for owner!
    const soloId = asId(
      await f.engine.receive(incoming({ id: 'om_solo_1', room: 'room-a', actor: 'me', text: '/solo 临时排查', at: true }))
    )
    await f.ticks(3)
    const soloSend = f.io.sends.find((x) => x.m.id === 'om_solo_1')!
    assert.equal(soloSend.replyInThread, true)
    const soloTopicKey = f.state().jobs[soloId].topic
    const soloChat1 = f.state().topics[soloTopicKey].chat!
    assert.notEqual(soloChat1, 'base')

    // Non-owner /new inside /solo thread -> rejected with owner-only hint
    await f.engine.receive(
      incoming({
        id: 'om_solo_new_nonowner',
        room: 'room-a',
        actor: 'colleague',
        thread: soloSend.thread,
        root: 'om_solo_1',
        text: '/new',
        at: false
      })
    )
    assert.equal(f.state().topics[soloTopicKey].chat, soloChat1)

    // Owner /new inside /solo thread -> resets that independent thread cleanly (NOT blocked by room-a fixed session!)
    await f.engine.receive(
      incoming({
        id: 'om_solo_new_owner',
        room: 'room-a',
        actor: 'me',
        thread: soloSend.thread,
        root: 'om_solo_1',
        text: '/new',
        at: false
      })
    )
    assert.equal(f.io.sends.at(-1)?.body, '已开启新会话，下一条将从全新对话开始。')
    assert.equal(f.state().topics[soloTopicKey].chat, undefined)

    // Follow-up in that /solo thread creates a fresh independent chat (still NOT 'base')
    await f.engine.receive(
      incoming({
        id: 'om_solo_2',
        room: 'room-a',
        actor: 'me',
        thread: soloSend.thread,
        root: 'om_solo_1',
        text: '重置后继续问',
        at: false
      })
    )
    await f.ticks(3)
    assert.notEqual(f.state().topics[soloTopicKey].chat, 'base')
    assert.notEqual(f.state().topics[soloTopicKey].chat, soloChat1)
  }

  // 5b. Multi-bot with NO fallback where all allowed bots have per-group fixed session in room-a -> /new blocked cleanly!
  {
    const s = config()
    s.rules.fallback = ''
    s.rules.features[0].groupPolicyOverrides = { 'room-a': { kind: 'bind', chat: 'a', consent: true } }
    s.rules.features[1].groupPolicyOverrides = { 'room-a': { kind: 'bind', chat: 'b', consent: true } }
    const f = fixture(s)

    await f.engine.receive(incoming({ id: 'om_multi_new', room: 'room-a', actor: 'me', text: '/new', at: true }))
    assert.equal(f.bot.calls.length, 0)
    assert(String(f.io.sends.at(-1)?.body).includes('当前群已绑定固定会话'))
  }

  // 5c. Queue card (ahead >= 2) on per-group fixed session + transfer to independent session + main-group outbound pre-bind priority
  {
    const s = config()
    s.rules.features[0].mode = '简洁文本'
    s.rules.features[0].groupReplyMode = 'quote'
    s.rules.features[0].groupPolicyOverrides = {
      'room-a': { kind: 'bind', chat: 'chat-a', consent: true }
    }
    const f = fixture(s)

    // Outbound local session topic in room-a MUST still take priority over room-a per-group fixed session!
    const outChannel = { room: 'room-a', dm: false, actor: 'me' }
    const outKey = ref(outChannel, 'om_local_out')
    f.state().topics[outKey] = {
      root: 'om_local_out',
      key: 'portrait',
      bot: '',
      room: 'room-a',
      dm: false,
      person: 'me',
      chat: 'local-chat-99',
      strategy: 'new',
      version: 1,
      policyVersion: 1,
      cursor: 0,
      seen: [],
      label: '本地会话 1',
      replyInThread: false,
      targetKind: 'session'
    }
    f.state().refs[ref(outChannel, 'om_local_out')] = outKey

    await f.engine.receive(
      incoming({ id: 'om_local_reply', room: 'room-a', parent: 'om_local_out', text: '回复本地外发', at: true })
    )
    await f.ticks(3)
    assert.equal(f.bot.calls[0].chat, 'local-chat-99', '主动外发本地会话回流优先级必须高于按群固定会话')

    // Queue card on room-a per-group fixed session: 3 queued messages -> 3rd gets queue card and can transfer!
    const answers = new Map<string, string>()
    f.bot.poll = async (_t, j) => (answers.has(j.id) ? { answer: answers.get(j.id)! } : {})
    const q1 = asId(await f.engine.receive(incoming({ id: 'om_gq1', room: 'room-a', text: '排队1', at: true })))
    await f.ticks(2)
    const q2 = asId(await f.engine.receive(incoming({ id: 'om_gq2', room: 'room-a', text: '排队2', at: true })))
    const q3 = asId(await f.engine.receive(incoming({ id: 'om_gq3', room: 'room-a', text: '排队3', at: true })))
    const qTicket = f.cards().find((c) => c.type === 'queue' && c.job === q3)!
    assert.ok(qTicket?.card, '按群固定会话前方排队 >= 2 必须弹出排队卡')

    const res = await f.engine.submitDetailed({
      app: 'demo',
      tenant: 'tenant',
      event: uid(),
      actor: 'me',
      room: 'room-a',
      dm: false,
      card: qTicket.card!,
      thread: f.state().jobs[q3].queueCard!.threadId,
      token: qTicket.token,
      nonce: qTicket.nonce,
      form: {}
    } as Click)
    assert.equal(typeof res === 'object' && res.ok, true)
    answers.set(q3, '转独立并行答复')
    await f.ticks(3)
    assert.equal(f.state().jobs[q1].stage, 'running')
    assert.equal(f.state().jobs[q2].stage, 'queued')
    assert.equal(f.state().jobs[q3].stage, 'done')
  }

  // 5d. Main-room non-thread quote after rebinding/unbinding group fixed session MUST follow latest config (keeping quoted text),
  //     while existing /solo thread stays on its independent session!
  {
    const s = config()
    s.rules.features[0].mode = '简洁文本'
    s.rules.features[0].groupReplyMode = 'quote'
    const f = fixture(s)

    // Step 1: initial quote-mode conversation creates groupShared auto chat
    await f.engine.receive(incoming({ id: 'om_old_q1', room: 'room-rebind', text: '旧会话消息', at: true }))
    await f.ticks(3)
    const oldReplyId = f.io.sends[0].id
    const oldAutoChat = f.state().topics[Object.keys(f.state().topics)[0]].chat!

    // Also create a /solo thread before rebinding
    await f.engine.receive(incoming({ id: 'om_solo_pre', room: 'room-rebind', text: '/solo 独立话题', at: true }))
    await f.ticks(3)
    const soloPreSend = f.io.sends.find((x) => x.m.id === 'om_solo_pre')!
    const soloPreChat = Object.values(f.state().topics).find((t) => t.forcedThread)!.chat!

    // Step 2: admin binds room-rebind to fixed session 'chat-fixed-1'
    f.state().rules.features[0].groupPolicyOverrides = {
      'room-rebind': { kind: 'bind', chat: 'chat-fixed-1', consent: true }
    }

    // User Replies to oldReplyId in main room with @Bot (with Feishu root_id preserved!) -> MUST route to 'chat-fixed-1', NOT oldAutoChat!
    await f.engine.receive(
      incoming({
        id: 'om_quote_after_bind',
        room: 'room-rebind',
        root: 'om_old_q1',
        parent: oldReplyId,
        text: '基于上面继续',
        at: true
      })
    )
    await f.ticks(3)
    assert.equal(f.bot.calls.at(-1)?.chat, 'chat-fixed-1', '改绑固定会话后主群引用旧消息（带 root_id）必须立即切到新固定会话')
    const fixed1ReplyId = f.io.sends.at(-1)!.id

    // Also add a normal Turn on chat-fixed-1 so ref(m, 'om_fixed1_root') exists directly in s.topics (real Feishu case!)
    await f.engine.receive(
      incoming({
        id: 'om_fixed1_root',
        room: 'room-rebind',
        text: '固定会话1新消息',
        at: true
      })
    )
    await f.ticks(3)
    assert.equal(f.bot.calls.at(-1)?.chat, 'chat-fixed-1')
    const fixed1DirectReplyId = f.io.sends.at(-1)!.id

    // Step 3: admin rebinds room-rebind to 'chat-fixed-2', user quotes fixed1DirectReplyId WITH root='om_fixed1_root' (real Feishu payload!)
    //         -> MUST NOT collide with s.topics[ref(m, 'om_fixed1_root')] or throw 新会话归属冲突; MUST route to 'chat-fixed-2'!
    f.state().rules.features[0].groupPolicyOverrides = {
      'room-rebind': { kind: 'bind', chat: 'chat-fixed-2', consent: true }
    }
    await f.engine.receive(
      incoming({
        id: 'om_quote_after_rebind',
        room: 'room-rebind',
        root: 'om_fixed1_root',
        parent: fixed1DirectReplyId,
        text: '换绑后引用',
        at: true
      })
    )
    await f.ticks(3)
    assert.equal(
      f.bot.calls.at(-1)?.chat,
      'chat-fixed-2',
      '换绑固定会话后主群引用旧消息（带原始 root_id）必须切到新固定会话，绝不撞回旧 topic'
    )
    const fixed2ReplyId = f.io.sends.at(-1)!.id

    // Step 3b: Follow-up quoting fixed2ReplyId while Feishu STILL preserves original ancestor root='om_fixed1_root'
    //          -> findTopic MUST follow parent (fixed2ReplyId -> chat-fixed-2) without throwing 回复链存在冲突!
    await f.engine.receive(
      incoming({
        id: 'om_quote_chain_hop3',
        room: 'room-rebind',
        root: 'om_fixed1_root',
        parent: fixed2ReplyId,
        text: '第三跳继续引用新回复',
        at: true
      })
    )
    await f.ticks(3)
    assert.equal(
      f.bot.calls.at(-1)?.chat,
      'chat-fixed-2',
      '主群连续引用链第三跳（root 仍为旧祖先、parent 为新回复）不得误报回复链冲突'
    )
    const fixed2Hop3ReplyId = f.io.sends.at(-1)!.id

    // Step 4: admin unbinds room-rebind (simulating save cleanup), user quotes fixed2Hop3ReplyId with root='om_fixed1_root'
    //         -> detaches from 'chat-fixed-2' and creates fresh groupShared!
    const rebindSlot = groupSharedSlot(s.identity.app, 'portrait', 'portrait', 'room-rebind')
    f.state().rules.features[0].groupPolicyOverrides = {}
    delete f.state().groupSessions
    f.state().slotGenerations = { ...(f.state().slotGenerations || {}), [rebindSlot]: 1 }
    await f.engine.receive(
      incoming({
        id: 'om_quote_after_unbind',
        room: 'room-rebind',
        root: 'om_fixed1_root',
        parent: fixed2Hop3ReplyId,
        text: '解绑后引用',
        at: true
      })
    )
    await f.ticks(3)
    assert.equal(f.bot.calls.at(-1)?.chat, undefined, '解绑固定会话后主群引用旧消息不得再拉回已解绑的固定会话')
    assert.ok(fixed1ReplyId)

    // Meanwhile, follow-up inside pre-existing /solo thread MUST STILL stay in soloPreChat!
    await f.engine.receive(
      incoming({
        id: 'om_solo_pre_follow',
        room: 'room-rebind',
        thread: soloPreSend.thread,
        root: 'om_solo_pre',
        text: '独立话题内继续追问',
        at: false
      })
    )
    await f.ticks(3)
    assert.equal(f.bot.calls.at(-1)?.chat, soloPreChat, '已有 /solo 独立话题内追问绝不受群固定会话改绑影响')
    assert.notEqual(oldAutoChat, 'chat-fixed-1')
  }
})
