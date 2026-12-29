import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  migrateLegacyState,
  validate,
  uid,
  ref,
  groupSharedSlot,
  type AutoWatchRule,
  type Click,
  type Question
} from '../src/model'
import { Feishu, FeishuApiError } from '../src/feishu'
import { ChatGoneError, marker } from '../src/orca'
import { PLUGIN_VERSION } from '../src/ipc'
import { config, fixture, incoming } from './fixture'

function asId(v: unknown): string {
  assert.equal(typeof v, 'string', 'Expected jobId string, got: ' + JSON.stringify(v))
  return v as string
}

function makeAutoWatchRule(overrides: Partial<AutoWatchRule> = {}): AutoWatchRule {
  return {
    id: 'aw_rc20_rule',
    name: '告警隔离规则',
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

test('1. rc.20~rc.24 版本与配置面板/旧数据平滑迁移契约 + autoWatch 绝对隔离（不混入群共享或功能级固定会话）', async () => {
  assert.equal(PLUGIN_VERSION, '2.6.0-rc.24')

  // Panel source contract: removed old 「新话题」 section, setPolicy, and #bindFixedSession toggle; unified 3-tier 「会话与回复方式」
  const panelSrc = readFileSync('src/panel.ts', 'utf8')
  assert(panelSrc.includes('会话与回复方式'))
  assert(panelSrc.includes('私聊'))
  assert(panelSrc.includes('群聊默认'))
  assert(panelSrc.includes('按群单独覆盖'))
  assert(panelSrc.includes('id="dmPolicyChat"'))
  assert(panelSrc.includes('id="groupPolicyChat"'))
  assert(!panelSrc.includes('id="bindFixedSession"'), 'Old #bindFixedSession toggle must be removed in rc.24')
  assert(!panelSrc.includes('data-act="setPolicy"'), 'Old setPolicy segmented control must be removed')
  assert(!panelSrc.includes('>新话题</span>'), 'Old 新话题 section title must be removed')

  // Legacy data migration: bind / new / seed / branch / dmSessionMode / groupReplyMode / groupReplyModeOverrides
  const legacy = config()
  legacy.rules.features[0].policy = { kind: 'bind', chat: 'fixed-chat-1', consent: true }
  legacy.rules.features[0].dmSessionMode = 'topic'
  legacy.rules.features[0].groupReplyMode = 'quote'
  legacy.rules.features[0].groupReplyModeOverrides = { 'room-thread': 'thread' }
  ;(legacy.rules.features[1] as any).policy = { kind: 'seed', summary: 'old seed', version: 1 }

  const migrated = migrateLegacyState(structuredClone(legacy))
  assert.deepEqual(migrated.rules.features[0].policy, {
    kind: 'bind',
    chat: 'fixed-chat-1',
    consent: true
  })
  assert.equal(migrated.rules.features[0].dmSessionMode, 'topic')
  assert.equal(migrated.rules.features[0].groupReplyMode, 'quote')
  assert.deepEqual(migrated.rules.features[0].groupReplyModeOverrides, { 'room-thread': 'thread' })
  assert.deepEqual(migrated.rules.features[1].policy, { kind: 'new' })

  // Legacy branch on feature also migrates cleanly via migrateLegacyState
  const legacyBranch = config()
  ;(legacyBranch.rules.features[0] as any).policy = {
    kind: 'branch',
    source: 'base',
    anchor: 'a1',
    preview: 'p',
    date: '2026-01-01',
    branches: ['b1'],
    consent: true
  }
  const migratedBranch = migrateLegacyState(structuredClone(legacyBranch))
  assert.deepEqual(migratedBranch.rules.features[0].policy, { kind: 'new' })

  // autoWatch MUST always create an independent thread & independent Orca session
  // even when feature has groupReplyMode='quote' AND policy.kind='bind'!
  const s = config()
  s.rules.features[0].mode = '简洁文本'
  s.rules.features[0].groupReplyMode = 'quote'
  s.rules.features[0].policy = { kind: 'bind', chat: 'fixed-chat-main', consent: true }
  s.rules.features[0].autoWatch = [makeAutoWatchRule({ needsYouToOwnerDm: false })]
  const f = fixture(s)

  // Normal group message goes to fixed-chat-main
  await f.engine.receive(incoming({ id: 'om_norm_1', room: 'room-a', text: '常规问题', at: true }))
  await f.ticks(3)
  assert.equal(f.bot.calls.length, 1)
  assert.equal(f.bot.calls[0].chat, 'fixed-chat-main')

  // autoWatch alert in same room MUST NOT enter fixed-chat-main and MUST use reply_in_thread=true
  await f.engine.receive(
    incoming({
      id: 'om_aw_1',
      room: 'room-a',
      actor: 'ext_bot',
      isBotSender: true,
      senderType: 'app',
      at: false,
      text: '[ALERT] DB CPU 99%'
    })
  )
  await f.ticks(3)
  assert.equal(f.bot.calls.length, 2)
  assert.equal(f.bot.calls[1].chat, undefined, 'autoWatch 不得混入功能级固定会话，必须新建独立会话')
  assert.equal(f.io.sends[1].replyInThread, true, 'autoWatch 必须强制独立话题回复')
})

test('2. 群共享专属会话（直接引用回复）：同群连续复用、跨群与私聊严格隔离、Slot/Turn 解耦不串台、首次建 Chat 槽级互斥、删聊自愈与私聊接管隔离', async () => {
  // 2a. Same group consecutive @Bot (no Reply) reuses 1 Chat; Group A vs Group B vs DM strictly isolated
  {
    const s = config()
    s.rules.features[0].mode = '简洁文本'
    s.rules.features[0].groupReplyMode = 'quote'
    s.rules.features[0].memberAccessMode = 'owner_and_group_members'
    const f = fixture(s)

    await f.engine.receive(incoming({ id: 'om_a1', room: 'room-a', actor: 'me', text: 'A群第1问', at: true }))
    await f.ticks(3)
    const chatA = f.bot.calls[0].chat || Object.values(f.state().topics)[0].chat!
    assert.ok(chatA)
    assert.equal(f.io.sends[0].replyInThread, false)

    // Group A 2nd @Bot WITHOUT Reply -> reuses chatA
    await f.engine.receive(
      incoming({ id: 'om_a2', room: 'room-a', actor: 'colleague', text: 'A群第2问（未点Reply）', at: true })
    )
    await f.ticks(3)
    assert.equal(f.bot.calls.length, 2)
    assert.equal(f.bot.calls[1].chat, chatA, '同群直接引用模式必须连续复用群专属会话')
    assert.equal(f.io.sends[1].m.id, 'om_a2')
    assert.equal(f.io.sends[1].replyInThread, false)

    // Group B @Bot -> brand-new chatB, isolated from Group A
    await f.engine.receive(incoming({ id: 'om_b1', room: 'room-b', actor: 'me', text: 'B群第1问', at: true }))
    await f.ticks(3)
    assert.equal(f.bot.calls.length, 3)
    assert.equal(f.bot.calls[2].chat, undefined, 'B 群必须新开独立群专属会话')
    const slotB = groupSharedSlot(s.identity.app, 'portrait', 'portrait', 'room-b')
    const chatB = f.state().topics[f.state().groupSessions![slotB]].chat!
    assert.notEqual(chatB, chatA)

    // DM direct-quote -> brand-new chatDM, isolated from Group A & Group B
    await f.engine.receive(incoming({ id: 'om_dm1', room: 'dm-room', dm: true, actor: 'me', text: '私聊第1问', at: false }))
    await f.ticks(3)
    assert.equal(f.bot.calls.length, 4)
    assert.equal(f.bot.calls[3].chat, undefined, '私聊槽必须与群共享槽严格隔离')
  }

  // 2b. First --chat new slot-level mutex + Slot/Turn decoupling (甲 running, 乙 queued -> no clobbering, each gets quoted reply)
  {
    const s = config()
    s.rules.features[0].mode = '简洁文本'
    s.rules.features[0].groupReplyMode = 'quote'
    s.rules.features[0].memberAccessMode = 'owner_and_group_members'
    const f = fixture(s)

    // Hold poll on Job 1 until released
    let activeAnswer = ''
    f.bot.poll = async () => (activeAnswer ? { answer: activeAnswer } : {})

    // Send 2 concurrent @Bot before ANY chatId exists!
    const [rawJ1, rawJ2] = await Promise.all([
      f.engine.receive(incoming({ id: 'om_jia', room: 'room-mutex', actor: 'jia', text: '甲的问题', at: true })),
      f.engine.receive(incoming({ id: 'om_yi', room: 'room-mutex', actor: 'yi', text: '乙的问题', at: true }))
    ])
    const j1Id = asId(rawJ1)
    const j2Id = asId(rawJ2)

    // Tick 1: ONLY Job 1 starts (--chat new once), Job 2 stays queued!
    await f.ticks(2)
    assert.equal(f.bot.calls.length, 1, '首次并发建 Chat 只能发起一次 --chat new')
    assert.equal(f.bot.calls[0].chat, undefined)
    assert.equal(f.state().jobs[j1Id].stage, 'running')
    assert.equal(f.state().jobs[j2Id].stage, 'queued')

    // Verify Slot/Turn decoupling: while 甲 is running and 乙 is queued, topic's active metadata is still 甲!
    const sharedTopicKey = f.state().jobs[j1Id].topic
    assert.equal(f.state().jobs[j2Id].topic, sharedTopicKey)
    assert.equal(f.state().topics[sharedTopicKey].lastInputId, 'om_jia', '排队 claim 不得覆写正在执行任务的 lastInputId')
    assert.equal(f.state().topics[sharedTopicKey].person, 'jia', '排队 claim 不得覆写正在执行任务的提问人')
    const sharedChatId = f.state().topics[sharedTopicKey].chat!
    assert.ok(sharedChatId)

    // Finish Job 1 -> reply MUST quote 甲!
    activeAnswer = '给甲的答复'
    await f.ticks(1)
    assert.equal(f.state().jobs[j1Id].stage, 'done')
    assert.equal(f.io.sends.length, 1)
    assert.equal(f.io.sends[0].m.id, 'om_jia')
    assert.equal(f.io.sends[0].body, '给甲的答复')

    // Now Job 2 starts and reuses sharedChatId (NEVER creates a 2nd chat!)
    activeAnswer = ''
    await f.ticks(2)
    assert.equal(f.bot.calls.length, 2)
    assert.equal(f.bot.calls[1].chat, sharedChatId, '第二条必须排队复用同一群专属 Chat')
    assert.equal(f.state().topics[sharedTopicKey].lastInputId, 'om_yi', '轮到乙执行时才切换 lastInputId')
    assert.equal(f.state().topics[sharedTopicKey].person, 'yi')

    activeAnswer = '给乙的答复'
    await f.ticks(1)
    assert.equal(f.state().jobs[j2Id].stage, 'done')
    assert.equal(f.io.sends.length, 2)
    assert.equal(f.io.sends[1].m.id, 'om_yi')
    assert.equal(f.io.sends[1].body, '给乙的答复')
  }

  // 2c. Delete-chat self-healing: ChatGoneError rebuilds ONCE; network timeout does NOT wipe chat!
  {
    const s = config()
    s.rules.features[0].mode = '简洁文本'
    s.rules.features[0].groupReplyMode = 'quote'
    const f = fixture(s)

    await f.engine.receive(incoming({ id: 'om_heal_1', room: 'room-heal', text: '第1轮', at: true }))
    await f.ticks(3)
    const slot = groupSharedSlot(s.identity.app, 'portrait', 'portrait', 'room-heal')
    const tk = f.state().groupSessions![slot]
    const oldChat = f.state().topics[tk].chat!
    assert.ok(oldChat)

    // Network timeout must NOT rebuild or clear topic.chat
    let verifyMode: 'timeout' | 'gone' | 'ok' = 'timeout'
    f.bot.verify = async () => {
      if (verifyMode === 'timeout') throw new Error('ETIMEDOUT network timeout')
      if (verifyMode === 'gone') throw new ChatGoneError('chat_gone')
    }
    await f.engine.receive(incoming({ id: 'om_heal_2', room: 'room-heal', text: '网络抖动轮', at: true }))
    await f.ticks(1)
    assert.equal(f.state().topics[tk].chat, oldChat, '网络超时绝不能误清专属 Chat')

    // Now simulate chat truly deleted -> verify throws ChatGoneError -> rebuilds ONCE with new chat!
    verifyMode = 'gone'
    // Clear retry timer so next tick runs immediately
    for (const j of f.jobs()) delete j.retry
    await f.ticks(3)
    const rebuiltChat = f.state().topics[tk].chat!
    assert.ok(rebuiltChat && rebuiltChat !== oldChat, '确认删聊后应重建一次新 Chat')
    assert.equal(f.state().groupSessions![slot], tk, '重建后仍保持同一群槽映射')
  }

  // 2d. Owner DM takeover isolation on shared group slot: private answer & tagged async reply NEVER leak to group!
  {
    let now = Date.now()
    const s = config()
    s.directory = { groups: [{ id: 'room-priv', name: '项目群' }], people: [] }
    s.rules.features[0].mode = '简洁文本'
    s.rules.features[0].groupReplyMode = 'quote'
    s.rules.features[0].memberAccessMode = 'owner_and_group_members'
    s.rules.features[0].groupConfirmMode = 'owner_dm'
    s.rules.features[0].needsYouToOwnerDm = true
    const f = fixture(s, { clock: () => now })

    const q: Question = {
      number: 501,
      uid: 'u_501',
      event: 'ev_501',
      version: 1,
      title: '敏感审批',
      decisions: [{ prompt: '批准私密操作？', options: ['批准'], multi: false }]
    }
    f.bot.status = { question: q }
    const j1 = asId(
      await f.engine.receive(
        incoming({ id: 'om_priv_1', room: 'room-priv', actor: 'me', text: '执行私密操作', at: true, time: now })
      )
    )
    await f.ticks(2)
    assert.equal(f.io.directSends.length, 1, 'Needs you 卡私发主人')

    const askTicket = f.cards().find((c) => c.job === j1)!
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
    await f.ticks(1) // answering -> running with ownerDmOnly=true

    // Another member 乙 queues a job while owner's private job is still running!
    const j2 = asId(
      await f.engine.receive(
        incoming({ id: 'om_pub_2', room: 'room-priv', actor: 'colleague', text: '查一下公开进度', at: true, time: now + 1000 })
      )
    )
    assert.equal(f.state().jobs[j1].ownerDmOnly, true)
    assert.equal(
      f.state().topics[f.state().jobs[j1].topic].ownerDmMirror?.active,
      true,
      '乙排队不得提前关掉甲进行中的 ownerDmMirror'
    )

    // Job 1 finishes -> private answer goes ONLY to owner DM, NEVER to group!
    f.bot.status = { answer: '私密操作已完成（含内部审计摘要）。', activityAt: now + 2000 }
    await f.ticks(1)
    assert.equal(f.io.sends.length, 0, '主人私聊接管的回复绝不泄露给群成员')
    assert.equal(f.io.directSends.length, 2)
    assert(String(f.io.directSends[1].body).includes('私密操作已完成'))

    // Job 2 runs and delivers its public answer to colleague in group
    f.bot.status = { answer: '公开进度正常。', activityAt: now + 3000 }
    await f.ticks(3)
    assert.equal(f.io.sends.length, 1)
    assert.equal(f.io.sends[0].m.id, 'om_pub_2')
    assert.equal(f.io.sends[0].body, '公开进度正常。')

    // Async follow-up tagged with Job 1's tag STILL routes ONLY to owner DM, never leaks to group!
    const tk = f.state().jobs[j1].topic
    const chatId = f.state().topics[tk].chat!
    now += 60_000
    const taggedPrivateAsync = `[${marker(j1)}] 私密操作异步审计完成。`
    f.bot.chats = async () => [
      { id: chatId, name: '群会话', home: false, closed: false, lastActivityAt: now, lastSaid: taggedPrivateAsync }
    ]
    f.bot.inspectChat = async () => ({
      state: 'done',
      entries: [
        { kind: 'message', role: 'user', text: '──── From: worker (worker_done) ────' },
        { kind: 'message', role: 'assistant', text: taggedPrivateAsync }
      ]
    })
    await f.engine.watch(now + 1000, true)
    assert.equal(f.io.sends.length, 1, '带私聊接管任务标记的异步回传绝不泄露到群')
    assert.equal(f.io.directSends.length, 3)
    assert(String(f.io.directSends[2].body).includes('私密操作异步审计完成'))
  }
})

test('3. /new 命令全矩阵：私聊、群主人（只重置当前群）、群非主人拒绝、独立话题内 /new、忙碌保护、绑定固定会话拦截', async () => {
  // 3a. Group owner vs non-owner + cross-group isolation + busy guard
  {
    const s = config()
    s.identity.name = '数基助手'
    s.rules.features[0].mode = '简洁文本'
    s.rules.features[0].groupReplyMode = 'quote'
    s.rules.features[0].memberAccessMode = 'owner_and_group_members'
    const f = fixture(s)

    // Establish Group A & Group B shared sessions
    await f.engine.receive(incoming({ id: 'om_a1', room: 'room-a', actor: 'me', text: 'A群锚点', at: true }))
    await f.ticks(3)
    await f.engine.receive(incoming({ id: 'om_b1', room: 'room-b', actor: 'me', text: 'B群锚点', at: true }))
    await f.ticks(3)
    const slotA = groupSharedSlot(s.identity.app, 'portrait', 'portrait', 'room-a')
    const slotB = groupSharedSlot(s.identity.app, 'portrait', 'portrait', 'room-b')
    const chatA1 = f.state().topics[f.state().groupSessions![slotA]].chat!
    const chatB1 = f.state().topics[f.state().groupSessions![slotB]].chat!

    // Non-owner sends @Bot /new in Group A -> politely rejected with /solo hint, slotA unchanged
    await f.engine.receive(incoming({ id: 'om_nonowner_new', room: 'room-a', actor: 'colleague', text: '/new', at: true }))
    assert.equal(f.bot.calls.length, 2, '非主人 /new 不得调用 Bot')
    assert(String(f.io.sends.at(-1)?.body).includes('仅主人可重置本群会话'))
    assert(String(f.io.sends.at(-1)?.body).includes('/solo'))
    assert.equal(f.state().topics[f.state().groupSessions![slotA]].chat, chatA1)

    // Owner sends @Bot /new in Group A while Group A is BUSY -> politely rejected, does not interrupt
    let holdPoll = true
    f.bot.poll = async () => (holdPoll ? {} : { answer: '完成中任务' })
    await f.engine.receive(incoming({ id: 'om_a_busy', room: 'room-a', actor: 'me', text: '耗时任务', at: true }))
    await f.ticks(2)
    await f.engine.receive(incoming({ id: 'om_a_new_busy', room: 'room-a', actor: 'me', text: '/new', at: true }))
    assert(String(f.io.sends.at(-1)?.body).includes('处理中'))
    assert.equal(f.state().topics[f.state().groupSessions![slotA]].chat, chatA1)

    // Release busy job
    holdPoll = false
    await f.ticks(1)

    // Owner sends @Bot /new in Group A -> rotates Group A ONLY, Group B untouched!
    await f.engine.receive(incoming({ id: 'om_a_new_ok', room: 'room-a', actor: 'me', text: '/new', at: true }))
    assert(String(f.io.sends.at(-1)?.body).includes('已开启新会话'))
    assert.equal(f.state().groupSessions?.[slotA], undefined)
    assert.equal(f.state().topics[f.state().groupSessions![slotB]].chat, chatB1, '其他群专属槽不受影响')

    // Next message in Group A creates a brand-new Chat; Group B still reuses chatB1
    await f.engine.receive(incoming({ id: 'om_a2', room: 'room-a', actor: 'me', text: 'A群新问题', at: true }))
    await f.ticks(3)
    const chatA2 = f.state().topics[f.state().groupSessions![slotA]].chat!
    assert.notEqual(chatA2, chatA1, '/new 后 A 群应开启全新会话')

    await f.engine.receive(incoming({ id: 'om_b2', room: 'room-b', actor: 'me', text: 'B群续聊', at: true }))
    await f.ticks(3)
    assert.equal(f.bot.calls.at(-1)?.chat, chatB1, 'B 群仍续接原 chatB1')

    // Owner sends @Bot /new <问题> -> immediately opens brand-new Chat chatA3 and answers
    await f.engine.receive(incoming({ id: 'om_a3', room: 'room-a', actor: 'me', text: '/new 立即新开并回答', at: true }))
    await f.ticks(3)
    const chatA3 = f.state().topics[f.state().groupSessions![slotA]].chat!
    assert.notEqual(chatA3, chatA2)
    assert(!f.bot.calls.at(-1)!.text.includes('/new 立即'))
  }

  // 3b. Independent thread /new (group thread owner resets thread's Orca session)
  {
    const s = config()
    s.rules.features[0].mode = '简洁文本'
    s.rules.features[0].groupReplyMode = 'thread'
    const f = fixture(s)

    await f.engine.receive(incoming({ id: 'om_th_1', room: 'room-th', actor: 'me', text: '话题首问', at: true }))
    await f.ticks(3)
    const thId = f.io.sends[0].thread!
    const tk = f.state().refs[ref(incoming({ room: 'room-th' }), thId)]
    const oldThChat = f.state().topics[tk].chat!
    assert.ok(oldThChat)

    // Owner sends /new inside the independent thread (no @ needed!)
    await f.engine.receive(
      incoming({ id: 'om_th_new', room: 'room-th', actor: 'me', thread: thId, root: 'om_th_1', text: '/new', at: false })
    )
    assert(String(f.io.sends.at(-1)?.body).includes('已开启新会话'))
    assert.equal(f.state().topics[tk].chat, undefined)

    // Follow-up in same thread creates new Orca Chat
    await f.engine.receive(
      incoming({ id: 'om_th_2', room: 'room-th', actor: 'me', thread: thId, root: 'om_th_1', text: '新上下文问题', at: false })
    )
    await f.ticks(3)
    assert.equal(f.bot.calls.at(-1)?.chat, undefined)
    assert.notEqual(f.state().topics[tk].chat, oldThChat)
  }

  // 3c. Fixed session enabled -> blocks /new in BOTH DM and Group with clear fixed session name!
  {
    const s = config()
    s.rules.features[0].mode = '简洁文本'
    s.rules.features[0].policy = { kind: 'bind', chat: 'base', consent: true }
    const f = fixture(s)

    // Group /new -> blocked with chat name 「项目范围讨论」
    await f.engine.receive(incoming({ id: 'om_fix_new_g', room: 'room-fix', actor: 'me', text: '/new', at: true }))
    assert.equal(f.bot.calls.length, 0)
    const replyG = String(f.io.sends.at(-1)?.body)
    assert(replyG.includes('当前已绑定固定会话'), replyG)
    assert(replyG.includes('项目范围讨论'), replyG)
    assert(replyG.includes('无法通过 /new 切换新会话'), replyG)

    // DM /new <问题> -> ALSO blocked with DM-specific fixed session prompt, never calls Bot!
    await f.engine.receive(incoming({ id: 'om_fix_new_dm', room: 'dm-fix', dm: true, actor: 'me', text: '/new 新问题', at: false }))
    assert.equal(f.bot.calls.length, 0)
    const replyDm = String(f.io.chatSends.at(-1)?.body)
    assert(replyDm.includes('当前私聊已绑定固定会话'), replyDm)
    assert(replyDm.includes('项目范围讨论'), replyDm)
  }
})

test('4. /solo 命令全矩阵：私聊/群聊、裸 /solo 用法提示、绑定固定会话下破例并行且不修改配置、话题内免 @ 追问', async () => {
  const s = config()
  s.identity.name = '小码助手'
  s.rules.features[0].mode = '简洁文本'
  s.rules.features[0].groupReplyMode = 'quote'
  s.rules.features[0].dmSessionMode = 'reuse'
  s.rules.features[0].policy = { kind: 'bind', chat: 'base', consent: true }
  const f = fixture(s)

  // Bare /solo without body -> usage hint
  await f.engine.receive(incoming({ id: 'om_th_empty_g', room: 'room-t', text: '/solo', at: true }))
  assert.equal(f.bot.calls.length, 0)
  assert(String(f.io.sends.at(-1)?.body).includes('@小码助手 /solo'))

  await f.engine.receive(incoming({ id: 'om_th_empty_dm', room: 'dm-t', dm: true, text: '/solo', at: false }))
  assert.equal(f.bot.calls.length, 0)
  assert(String(f.io.chatSends.at(-1)?.body).includes('/solo'))

  // Hold fixed-session job running to prove /solo runs CONCURRENTLY without waiting!
  const answers = new Map<string, string>()
  f.bot.poll = async (_t, j) => (answers.has(j.id) ? { answer: answers.get(j.id)! } : {})

  const fixedJobId = asId(
    await f.engine.receive(
      incoming({ id: 'om_fixed_busy', room: 'room-t', text: '固定会话耗时任务', at: true })
    )
  )
  await f.ticks(2)
  assert.equal(f.state().jobs[fixedJobId].stage, 'running')
  assert.equal(f.bot.calls[0].chat, 'base')

  // Group @Bot /solo <问题> while fixed session is busy -> runs IMMEDIATELY in parallel with reply_in_thread=true & brand-new Chat!
  const threadJobId = asId(
    await f.engine.receive(
      incoming({ id: 'om_th_breakout', room: 'room-t', text: '/solo 紧急排查告警', at: true })
    )
  )
  answers.set(threadJobId, '独立会话并发答复！')
  await f.ticks(3)

  assert.equal(f.state().jobs[fixedJobId].stage, 'running', '固定会话原任务仍在运行不被打断')
  assert.equal(f.state().jobs[threadJobId].stage, 'done', '/solo 必须不排共享队列、立即并发完成')
  assert.equal(f.bot.calls.length, 2)
  assert.equal(f.bot.calls[1].chat, undefined, '/solo 必须新开独立 Orca 会话')
  assert(!f.bot.calls[1].text.includes('/solo 紧急'))

  const threadSend = f.io.sends.find((x) => x.m.id === 'om_th_breakout')!
  assert.equal(threadSend.replyInThread, true)
  assert.ok(threadSend.thread)
  assert.deepEqual(f.state().rules.features[0].policy, { kind: 'bind', chat: 'base', consent: true }, '不修改固定会话配置')

  const threadChatId = f.state().topics[f.state().jobs[threadJobId].topic].chat!
  assert.notEqual(threadChatId, 'base')

  // Follow-up inside that /solo box WITHOUT @Bot -> continues threadChatId!
  const thFollowId = asId(
    await f.engine.receive(
      incoming({
        id: 'om_th_follow',
        room: 'room-t',
        thread: threadSend.thread,
        root: 'om_th_breakout',
        text: '追问独立会话',
        at: false
      })
    )
  )
  answers.set(thFollowId, '独立会话续聊答复！')
  await f.ticks(3)
  assert.equal(f.bot.calls.at(-1)?.chat, threadChatId, '话题内免 @ 追问必须续接该独立会话')

  // DM /solo <问题> while fixed session is busy -> also breaks out with reply_in_thread=true!
  const dmThreadId = asId(
    await f.engine.receive(
      incoming({ id: 'om_dm_th', room: 'dm-t', dm: true, text: '/solo 私聊独立排查', at: false })
    )
  )
  answers.set(dmThreadId, '私聊独立会话答复！')
  await f.ticks(3)
  assert.equal(f.state().jobs[dmThreadId].stage, 'done')
  const dmThreadSend = f.io.sends.find((x) => x.m.id === 'om_dm_th')!
  assert.equal(dmThreadSend.replyInThread, true, '私聊 /solo 必须走 reply_in_thread=true 话题框')
  assert.ok(dmThreadSend.thread)

  // Follow-up inside DM /solo box -> stays in independent DM thread session!
  const dmThChat = f.state().topics[f.state().jobs[dmThreadId].topic].chat!
  const dmFollowId = asId(
    await f.engine.receive(
      incoming({
        id: 'om_dm_th_follow',
        room: 'dm-t',
        dm: true,
        thread: dmThreadSend.thread,
        root: 'om_dm_th',
        text: '继续追问私聊独立会话',
        at: false
      })
    )
  )
  answers.set(dmFollowId, '私聊话题第2轮')
  await f.ticks(3)
  assert.equal(f.bot.calls.at(-1)?.chat, dmThChat, '私聊 /solo 内追问绝不跳回固定会话或复用槽')

  // Regression guard (caught in live E2E): DM /solo follow-up MUST NOT hijack s.dmSessions reuse slot!
  {
    const s2 = config()
    s2.rules.features[0].mode = '简洁文本'
    s2.rules.features[0].dmSessionMode = 'reuse'
    const f2 = fixture(s2)

    await f2.engine.receive(incoming({ id: 'om_reg_dm1', room: 'dm-reg', dm: true, text: '主线1', at: false }))
    await f2.ticks(3)
    const mainChat = f2.bot.calls[0].chat || Object.values(f2.state().topics)[0].chat!
    assert.equal(f2.io.chatSends.length, 1, '主线私聊直发主消息流')

    // /solo + in-thread follow-up
    await f2.engine.receive(incoming({ id: 'om_reg_th1', room: 'dm-reg', dm: true, text: '/solo 独立1', at: false }))
    await f2.ticks(3)
    const thSend = f2.io.sends.find((x) => x.m.id === 'om_reg_th1')!
    assert.equal(thSend.replyInThread, true)
    await f2.engine.receive(
      incoming({
        id: 'om_reg_th2',
        room: 'dm-reg',
        dm: true,
        thread: thSend.thread,
        root: 'om_reg_th1',
        text: '话题内追问',
        at: false
      })
    )
    await f2.ticks(3)

    // Subsequent ordinary top-level DM MUST still reuse mainChat AND send directly in DM main flow (not thread!)
    await f2.engine.receive(incoming({ id: 'om_reg_dm2', room: 'dm-reg', dm: true, text: '主线2', at: false }))
    await f2.ticks(3)
    assert.equal(f2.bot.calls.at(-1)?.chat, mainChat, '私聊 /solo 追问绝不得覆写主线 dmSessions 复用槽')
    assert.equal(f2.io.chatSends.length, 2, '后续普通私聊必须继续直发主消息流，不得掉进话题框')
  }
})

test('5. 排队 >= 2 话题提示卡与收口 ② 闭环：触发阈值、点击转出（含简洁文本与流式卡片原地更新 + 无权限拦截 + 晚点竞态）、自然轮到收口 ② + 意外追问兜底 + 不支持话题降级', async () => {
  // 5a. Natural turn (收口 ②) in group direct-quote mode + accidental follow-up inside 「已在主群回复」 thread
  {
    const s = config()
    s.identity.name = '云帆助手'
    s.rules.features[0].mode = '简洁文本'
    s.rules.features[0].groupReplyMode = 'quote'
    s.rules.features[0].memberAccessMode = 'owner_and_group_members'
    const f = fixture(s)

    const answers = new Map<string, string>()
    f.bot.poll = async (_t, j) => (answers.has(j.id) ? { answer: answers.get(j.id)! } : {})

    // Job 1 (ahead=0 -> no card)
    const j1 = asId(await f.engine.receive(incoming({ id: 'om_q1', room: 'room-q', actor: 'me', text: '第1条', at: true })))
    await f.ticks(2) // Job 1 is now running
    assert.equal(f.io.sends.length, 0)

    // Job 2 (ahead=1 -> still < 2, NO queue card)
    const j2 = asId(await f.engine.receive(incoming({ id: 'om_q2', room: 'room-q', actor: 'me', text: '第2条', at: true })))
    assert.equal(f.io.sends.length, 0, '排队仅 1 条时不得发排队提示卡')

    // Job 3 (ahead=2 >= 2 -> MUST emit reply_in_thread=true queue card!)
    const j3 = asId(
      await f.engine.receive(
        incoming({ id: 'om_q3', room: 'room-q', actor: 'colleague', text: '第3条提问', at: true })
      )
    )
    assert.equal(f.io.sends.length, 1, '第 3 条（前方 2 条）必须发送排队提示卡')
    const qSend = f.io.sends[0]
    assert.equal(qSend.m.id, 'om_q3')
    assert.equal(qSend.replyInThread, true, '排队提示卡必须以 reply_in_thread=true 发在用户原消息上')
    assert.ok(qSend.thread)
    const qCardJson = JSON.stringify(qSend.body)
    assert(qCardJson.includes('前方还有 2 条排队中，点开可转独立会话立即处理（或发 /solo 并行不排队）'))
    assert(qCardJson.includes('转独立会话立即处理'))
    assert(qCardJson.includes('提示：下次可直接发 @云帆助手 /solo 问题，并行处理不排队'))

    // Unauthorized outsider clicks button -> warning toast, ZERO mutation!
    const qTicket = f.cards().find((c) => c.type === 'queue' && c.job === j3)!
    const unauthClick: Click = {
      app: 'demo',
      tenant: 'tenant',
      event: uid(),
      actor: 'stranger',
      room: 'room-q',
      dm: false,
      card: qTicket.card!,
      thread: qSend.thread,
      token: qTicket.token,
      nonce: qTicket.nonce,
      form: {}
    }
    const unauthRes = await f.engine.submitDetailed(unauthClick)
    assert.equal(typeof unauthRes === 'object' && unauthRes.ok, false)
    assert(typeof unauthRes === 'object' && unauthRes.toast?.includes('仅原提问人或主人'))
    assert.equal(f.state().jobs[j3].queueCard?.state, 'waiting')
    assert.equal(f.io.edits.length, 0)

    // Finish Job 1 & Job 2 naturally -> Job 3 enters natural turn (收口 ②)!
    answers.set(j1, '第1条完成')
    await f.ticks(1)
    answers.set(j2, '第2条完成')
    await f.ticks(3)

    // Tick starts Job 3 -> queue card MUST immediately be patched removing button -> 「已轮到处理中，完成后将回复到主群…」
    await f.ticks(2)
    assert.equal(f.state().jobs[j3].stage, 'running')
    assert.equal(f.state().jobs[j3].queueCard?.state, 'running')
    const runningPatch = f.io.edits.find((e) => e.id === qSend.id)!
    assert.ok(runningPatch)
    assert(JSON.stringify(runningPatch.body).includes('已轮到处理中，完成后将回复到主群'))
    assert(!JSON.stringify(runningPatch.body).includes('转独立会话立即处理'), '轮到处理时必须去掉转出按钮')

    // Late click while Job 3 is ALREADY running -> MUST NOT duplicate or transfer!
    const lateClick: Click = {
      ...unauthClick,
      event: uid(),
      actor: 'colleague'
    }
    const lateRes = await f.engine.submitDetailed(lateClick)
    assert.equal(typeof lateRes === 'object' && lateRes.ok, false)
    assert(typeof lateRes === 'object' && lateRes.toast?.includes('已开始处理'))
    assert.equal(f.bot.calls.length, 3, '晚点点击绝不重复发起 Bot 调用')

    // Job 3 finishes -> final answer goes to MAIN GROUP via sendMessage (since om_q3 already opened a queue thread)
    // AND thread queue card is patched in place to 「✓ 已在主群回复」!
    answers.set(j3, '第3条主群终答')
    await f.ticks(1)
    assert.equal(f.state().jobs[j3].stage, 'done')
    assert.equal(f.state().jobs[j3].queueCard?.state, 'replied')
    const mainReply3 = f.io.chatSends.find(
      (x) => x.chatId === 'room-q' && typeof x.body === 'string' && x.body.includes('第3条主群终答')
    )!
    assert.ok(mainReply3, '收口 ② 终答必须通过 sendMessage 发回主群消息流，避免被飞书强制塞进排队卡 Thread')
    assert.equal(mainReply3.mentions?.[0]?.openId, 'colleague')
    assert(String(mainReply3.body).includes('> 原问题：第3条提问'))
    assert.equal(
      f.io.sends.some((x) => x.m.id === 'om_q3' && typeof x.body === 'string' && x.body.includes('第3条主群终答')),
      false,
      '绝不得对已开话题的排队根消息调 reply，避免终答掉进 Thread'
    )

    const finalPatch = f.io.edits.filter((e) => e.id === qSend.id).at(-1)!
    assert(JSON.stringify(finalPatch.body).includes('✓ 已在主群回复'))
    assert.equal(finalPatch.body.config.summary.content, '✓ 已在主群回复')
    assert(!JSON.stringify(finalPatch.body).includes('转独立会话立即处理'))

    // Accidental follow-up inside that 「✓ 已在主群回复」 thread -> safely routed to shared slot!
    const sharedChatId = f.state().topics[f.state().jobs[j1].topic].chat!
    const accId = asId(
      await f.engine.receive(
        incoming({
          id: 'om_acc_follow',
          room: 'room-q',
          actor: 'colleague',
          thread: qSend.thread,
          root: 'om_q3',
          text: '顺手在这里追问一句',
          at: false
        })
      )
    )
    answers.set(accId, '兜底路由回复成功')
    await f.ticks(3)
    assert.equal(f.bot.calls.at(-1)?.chat, sharedChatId, '意外追问应安全路由到原主线共享会话')
  }

  // 5b. Click 「转独立会话立即处理」 in 流式卡片 mode (with 绑定固定会话 ON!) -> atomic detach + in-place card transform + parallel execution!
  {
    const s = config()
    s.identity.name = '云帆助手'
    s.rules.features[0].mode = '流式卡片'
    s.rules.features[0].policy = { kind: 'bind', chat: 'base', consent: true }
    const f = fixture(s)

    const answers = new Map<string, string>()
    const drafts = new Map<string, string>()
    f.bot.poll = async (_t, j) => {
      if (answers.has(j.id)) return { answer: answers.get(j.id)! }
      if (drafts.has(j.id)) return { draft: drafts.get(j.id)! }
      return {}
    }

    const j1 = asId(await f.engine.receive(incoming({ id: 'om_fb1', room: 'room-fb', text: '固定1', at: true })))
    const j2 = asId(await f.engine.receive(incoming({ id: 'om_fb2', room: 'room-fb', text: '固定2', at: true })))
    const j3 = asId(await f.engine.receive(incoming({ id: 'om_fb3', room: 'room-fb', text: '固定3（点转出）', at: true })))

    // Tick 1 starts Job 1 on fixed chat 'base'
    await f.ticks(2)
    assert.equal(f.state().jobs[j1].stage, 'running')
    assert.equal(f.state().jobs[j2].stage, 'queued')
    assert.equal(f.state().jobs[j3].stage, 'queued')

    const qTicket = f.cards().find((c) => c.type === 'queue' && c.job === j3)!
    assert.ok(qTicket.card, '开启绑定固定会话时排队 >= 2 也必须触发排队提示卡')
    const qThreadId = f.state().jobs[j3].queueCard!.threadId!

    // Requester clicks 「转独立会话立即处理」
    const res = await f.engine.submitDetailed({
      app: 'demo',
      tenant: 'tenant',
      event: uid(),
      actor: 'me',
      room: 'room-fb',
      dm: false,
      card: qTicket.card!,
      thread: qThreadId,
      token: qTicket.token,
      nonce: qTicket.nonce,
      form: {}
    })
    assert.equal(typeof res === 'object' && res.ok, true)
    assert.equal(f.state().jobs[j3].queueCard?.state, 'transferred')
    assert.equal(f.state().jobs[j3].progress, qTicket.card, '流式卡片模式原排队卡应原地变身为正式进度/回复卡')

    // Tick executes Job 3 IN PARALLEL with Job 1 (which is still running on 'base')!
    drafts.set(j3, '正在并行流式生成…')
    await f.ticks(3)
    assert.equal(f.state().jobs[j1].stage, 'running', '固定会话原任务不受影响')
    assert.equal(f.state().jobs[j3].stage, 'running', '转出任务已并发进入独立会话运行')
    assert.equal(f.bot.calls.at(-1)?.chat, undefined, '转出任务必须新开独立 Orca 会话')
    assert(
      f.io.edits.some((e) => e.id === qTicket.card && JSON.stringify(e.body).includes('正在并行流式生成')),
      '流式卡片模式原排队卡应原地流式更新正文'
    )

    // Finalize Job 3 -> patches the EXACT SAME queue card in place with final answer!
    answers.set(j3, '并行独立话题最终答复！')
    await f.ticks(1)
    assert.equal(f.state().jobs[j3].stage, 'done')
    const lastEdit = f.io.edits.filter((e) => e.id === qTicket.card).at(-1)!
    assert(JSON.stringify(lastEdit.body).includes('并行独立话题最终答复'))

    // Follow-up in that thread (no @Bot) continues the new independent session!
    const indepChat = f.state().topics[f.state().jobs[j3].topic].chat!
    assert.notEqual(indepChat, 'base')
    const fUp = asId(
      await f.engine.receive(
        incoming({ id: 'om_fb3_follow', room: 'room-fb', thread: qThreadId, root: 'om_fb3', text: '继续追问', at: false })
      )
    )
    answers.set(fUp, '独立话题续聊')
    await f.ticks(3)
    assert.equal(f.bot.calls.at(-1)?.chat, indepChat)
  }

  // 5c. Click 「转独立会话立即处理」 in 简洁文本 mode -> patches card to ✓ 已转入独立会话并行处理, sends plain text answer in thread!
  {
    const s = config()
    s.rules.features[0].mode = '简洁文本'
    s.rules.features[0].dmSessionMode = 'reuse'
    const f = fixture(s)

    const answers = new Map<string, string>()
    f.bot.poll = async (_t, j) => (answers.has(j.id) ? { answer: answers.get(j.id)! } : {})

    const j1 = asId(await f.engine.receive(incoming({ id: 'om_dmq1', room: 'dm-q', dm: true, text: '私聊1', at: false })))
    const j2 = asId(await f.engine.receive(incoming({ id: 'om_dmq2', room: 'dm-q', dm: true, text: '私聊2', at: false })))
    const j3 = asId(await f.engine.receive(incoming({ id: 'om_dmq3', room: 'dm-q', dm: true, text: '私聊3', at: false })))

    const qTicket = f.cards().find((c) => c.type === 'queue' && c.job === j3)!
    assert.ok(qTicket.card)
    const qSend = f.io.sends.find((x) => x.id === qTicket.card)!
    assert.equal(qSend.replyInThread, true)
    assert(JSON.stringify(qSend.body).includes('提示：下次可直接发 /solo 问题，并行处理不排队'))

    await f.engine.submitDetailed({
      app: 'demo',
      tenant: 'tenant',
      event: uid(),
      actor: 'me',
      room: 'dm-q',
      dm: true,
      card: qTicket.card!,
      thread: qSend.thread,
      token: qTicket.token,
      nonce: qTicket.nonce,
      form: {}
    })
    assert(
      f.io.edits.some((e) => e.id === qTicket.card && JSON.stringify(e.body).includes('✓ 已转入独立会话并行处理'))
    )
    answers.set(j3, '私聊转出独立话题的纯文本答复')
    await f.ticks(3)
    const textReply = f.io.sends.find((x) => x.m.id === 'om_dmq3' && x.body === '私聊转出独立话题的纯文本答复')!
    assert.ok(textReply)
    assert.equal(textReply.replyInThread, true)
  }

  // 5d. Old group not supporting reply_in_thread (Feishu error 230072) -> gracefully degrades to quote reply and completes!
  {
    const reqs: any[] = []
    const fetcher: typeof fetch = (async (input: any, init?: any) => {
      const url = String(input)
      const body = init?.body ? JSON.parse(String(init.body)) : undefined
      reqs.push({ url, body })
      if (url.includes('tenant_access_token')) {
        return new Response(JSON.stringify({ code: 0, tenant_access_token: 'tok', expire: 7200 }))
      }
      if (url.includes('/reply')) {
        if (body?.reply_in_thread === true) {
          return new Response(
            JSON.stringify({ code: 230072, msg: 'chat does not support reply_in_thread' })
          )
        }
        return new Response(
          JSON.stringify({ code: 0, data: { message_id: 'om_degraded_card', chat_id: 'oc_old_group' } })
        )
      }
      return new Response(JSON.stringify({ code: 0, data: {} }))
    }) as any

    const feishu = new Feishu('cli_old0000000000001', 'sec', fetcher)
    const d = await feishu.reply(
      incoming({ app: 'cli_old0000000000001', room: 'oc_old_group', id: 'om_u_old' }),
      '降级测试',
      'k_old',
      { replyInThread: true }
    )
    assert.equal(d.id, 'om_degraded_card')
    assert.equal(d.thread, undefined)
    const replyReqs = reqs.filter((r) => r.url.includes('/reply'))
    assert.equal(replyReqs.length, 2)
    assert.equal(replyReqs[0].body.reply_in_thread, true)
    assert.equal(replyReqs[1].body.reply_in_thread, false)
  }
})
