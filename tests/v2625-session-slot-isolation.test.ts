import test from 'node:test'
import assert from 'node:assert/strict'
import {
  dmReuseSlot,
  findQueueFallback,
  groupSharedSlot,
  groupSharedTopicKey,
  migrateLegacyState,
  ref,
  route,
  sanitizeSessionSharedSlots,
  uid,
  type State,
  type Topic
} from '../src/model'
import { Accounts, reserved } from '../src/accounts'
import { PLUGIN_VERSION } from '../src/ipc'
import { Controller } from '../src/worker'
import { credentialKey } from '../src/store'
import { config, fixture, incoming, pressed, testHost, Bot } from './fixture'

function makeSessionTopic(
  s: State,
  params: {
    msgId: string
    chatId: string
    room: string
    dm?: boolean
    actor?: string
    key?: string
    replyInThread?: boolean
    thread?: string
  }
): { topicKey: string; topic: Topic } {
  const dm = params.dm === true
  const actor = params.actor || s.identity.owner
  const channel = { room: params.room, dm, actor }
  const topicKey = ref(channel, params.msgId)
  const topic: Topic = {
    root: params.msgId,
    key: params.key ?? (s.rules.features[0]?.key || ''),
    bot: '',
    room: params.room,
    thread: params.thread,
    dm,
    person: actor,
    chat: params.chatId,
    strategy: 'new',
    version: s.revision,
    policyVersion: s.revision,
    cursor: 0,
    seen: [],
    label: '本地会话 ' + params.chatId,
    replyInThread: params.replyInThread ?? false,
    targetKind: 'session',
    outboundBoundAt: Date.now(),
    outboundApp: s.identity.app,
    lastInputId: params.msgId,
    lastActiveAt: Date.now(),
    watchActive: false
  }
  return { topicKey, topic }
}

test('1. P0 核心修复：群 quote + new 已有共享槽 G，预绑定 session S 回流绝不覆盖 groupSessions，多轮引用回流与无引用群聊彻底隔离', async () => {
  assert.equal(PLUGIN_VERSION, '2.6.0-rc.25')

  const s = config()
  s.rules.features[0].mode = '简洁文本'
  s.rules.features[0].groupReplyMode = 'quote'
  s.rules.features[0].memberAccessMode = 'owner_and_group_members'

  const f = fixture(s)
  const room = 'oc_room_p0'
  const feat = s.rules.features[0]
  const grpSlot = groupSharedSlot(s.identity.app, feat.key, feat.bot, room)

  // Step 1: 成员 A 无引用 @Bot 建立群共享槽 G
  const mG1 = incoming({ id: 'om_g1', room, actor: 'member_a', text: '群共享问题 1', at: true })
  await f.engine.receive(mG1)
  await f.ticks(3)

  const gTopicKey = f.state().groupSessions?.[grpSlot]
  assert.ok(gTopicKey, '应先建立群共享槽 G')
  const gChatId = f.state().topics[gTopicKey]?.chat
  assert.ok(gChatId, '群共享槽 G 应已创建 Orca Chat')

  // Step 2: 本地 Worktree 会话 S 预绑定外发消息到主群 (replyInThread: false)
  const sMsgId = 'om_outbound_s'
  const sChatId = 'session_wt_S_001'
  const { topicKey: sTopicKey, topic: sTopic } = makeSessionTopic(f.state(), {
    msgId: sMsgId,
    chatId: sChatId,
    room,
    key: feat.key,
    replyInThread: false
  })
  await f.db.edit((st) => {
    st.topics[sTopicKey] = sTopic
    st.refs[ref({ room, dm: false, actor: st.identity.owner }, sMsgId)] = sTopicKey
  })

  // Step 3: 同事 B 在主群引用外发消息并 @Bot 回流到 S
  f.bot.status = { answer: '本地 Worktree S 收到第 1 轮回流。' }
  const mReflow1 = incoming({
    id: 'om_reflow_b1',
    room,
    actor: 'colleague_b',
    parent: sMsgId,
    root: sMsgId,
    text: '登录检查传 ip-check',
    at: true
  })
  await f.engine.receive(mReflow1)
  await f.ticks(3)

  assert.equal(f.bot.calls.at(-1)?.chat, sChatId, '显式引用回流第 1 轮应命中本地 Worktree 会话 S')
  assert.equal(
    f.state().groupSessions?.[grpSlot],
    gTopicKey,
    'P0: session 回流绝不可覆盖 groupSessions 群共享槽 G'
  )
  const sTopicAfter1 = f.state().topics[sTopicKey]
  assert.equal(sTopicAfter1.groupShared, undefined, 'session topic 不可被标为 groupShared')
  assert.equal(sTopicAfter1.dmReuse, undefined, 'session topic 不可被标为 dmReuse')
  assert.equal(sTopicAfter1.slotKey, undefined, 'session topic 不可写入 slotKey')
  assert.equal(sTopicAfter1.slotGeneration, undefined, 'session topic 不可写入 slotGeneration')

  // Step 4: 另一有权成员 C 在主群发无引用 @Bot 消息 -> 必须仍命中 G，绝不串入 S
  f.bot.status = { answer: '群共享槽 G 的正常答复。' }
  const mUnquoted = incoming({
    id: 'om_unquoted_c',
    room,
    actor: 'colleague_c',
    text: '顺便问个常规群问题',
    at: true
  })
  await f.engine.receive(mUnquoted)
  await f.ticks(3)

  assert.equal(
    f.bot.calls.at(-1)?.chat,
    gChatId,
    'P0: 无引用普通群 @Bot 必须继续命中共享槽 G，绝不可误入本地 Worktree 会话 S'
  )
  assert.notEqual(f.bot.calls.at(-1)?.chat, sChatId)

  // Step 5: 同事 B 引用 S 的 Bot 回复并 @Bot 进行第 2 轮追问 -> 仍精准回流 S，且不污染 G
  const sBotReplyId = f.io.sends.find((x) => x.m.id === mReflow1.id)?.id
  assert.ok(sBotReplyId, 'S 应已回复同事 B 的第 1 轮回流')
  f.bot.status = { answer: '本地 Worktree S 收到第 2 轮追问。' }
  const mReflow2 = incoming({
    id: 'om_reflow_b2',
    room,
    actor: 'colleague_b',
    parent: sBotReplyId,
    root: sMsgId,
    text: '补充：老客户端走 legacy',
    at: true
  })
  await f.engine.receive(mReflow2)
  await f.ticks(3)

  assert.equal(f.bot.calls.at(-1)?.chat, sChatId, '显式引用链第 2 轮应继续精准回流 S')
  assert.equal(f.state().groupSessions?.[grpSlot], gTopicKey, '第 2 轮回流后 G 槽仍未被污染')

  // Step 6: 预绑定 replyInThread: true 在 quote 群回流时，保留 replyInThread=true 且不覆写 G
  const s2MsgId = 'om_outbound_s2_thread'
  const s2ChatId = 'session_wt_S_002'
  const { topicKey: s2TopicKey, topic: s2Topic } = makeSessionTopic(f.state(), {
    msgId: s2MsgId,
    chatId: s2ChatId,
    room,
    key: feat.key,
    replyInThread: true
  })
  await f.db.edit((st) => {
    st.topics[s2TopicKey] = s2Topic
    st.refs[ref({ room, dm: false, actor: st.identity.owner }, s2MsgId)] = s2TopicKey
  })
  f.bot.status = { answer: 'S2 话题回复。' }
  const mReflowS2 = incoming({
    id: 'om_reflow_s2',
    room,
    actor: 'colleague_b',
    parent: s2MsgId,
    root: s2MsgId,
    text: '走话题回流 S2',
    at: true
  })
  await f.engine.receive(mReflowS2)
  await f.ticks(3)

  assert.equal(f.bot.calls.at(-1)?.chat, s2ChatId)
  assert.equal(f.state().topics[s2TopicKey].replyInThread, true, '不应被 quote 群覆写为 replyInThread=false')
  assert.equal(f.state().topics[s2TopicKey].groupShared, undefined)
  assert.equal(f.state().groupSessions?.[grpSlot], gTopicKey)
  assert.equal(f.io.sends.at(-1)?.replyInThread, true, 'S2 回复应保持 replyInThread=true')
})

test('2. 群 quote + seed（legacy overrides）与私聊 dmReuse 共享槽：写/读双层排除 targetKind=session', async () => {
  const s = config()
  s.rules.features[0].mode = '简洁文本'
  s.rules.features[0].groupReplyMode = 'quote'
  s.rules.features[0].dmSessionMode = 'reuse'
  s.rules.features[0].memberAccessMode = 'owner_and_group_members'
  const seedRoom = 'oc_room_seed'
  s.rules.overrides.push({
    group: seedRoom,
    defaultKey: s.rules.features[0].key,
    policies: [
      {
        key: s.rules.features[0].key,
        policy: { kind: 'seed', summary: '背景摘要', version: 1 }
      }
    ]
  })

  const f = fixture(s)
  const feat = s.rules.features[0]
  const seedSlot = groupSharedSlot(s.identity.app, feat.key, feat.bot, seedRoom)

  // 2a. quote + seed 群建立共享槽 G_seed
  const mSeed1 = incoming({ id: 'om_seed_1', room: seedRoom, actor: 'member_a', text: 'seed 群问题', at: true })
  await f.engine.receive(mSeed1)
  await f.ticks(3)
  const gSeedKey = f.state().groupSessions?.[seedSlot]
  assert.ok(gSeedKey)
  const gSeedChat = f.state().topics[gSeedKey]?.chat
  assert.ok(gSeedChat)

  // 绑定 session S_seed 并回流
  const sSeedMsg = 'om_s_seed'
  const sSeedChat = 'session_wt_seed'
  const { topicKey: sSeedKey, topic: sSeedTopic } = makeSessionTopic(f.state(), {
    msgId: sSeedMsg,
    chatId: sSeedChat,
    room: seedRoom,
    key: feat.key
  })
  await f.db.edit((st) => {
    st.topics[sSeedKey] = sSeedTopic
    st.refs[ref({ room: seedRoom, dm: false, actor: st.identity.owner }, sSeedMsg)] = sSeedKey
  })
  f.bot.status = { answer: 'S_seed 回复。' }
  await f.engine.receive(
    incoming({
      id: 'om_s_seed_reply',
      room: seedRoom,
      actor: 'colleague_b',
      parent: sSeedMsg,
      root: sSeedMsg,
      text: '引用 S_seed',
      at: true
    })
  )
  await f.ticks(3)
  assert.equal(f.bot.calls.at(-1)?.chat, sSeedChat)
  assert.equal(f.state().groupSessions?.[seedSlot], gSeedKey, 'quote + seed 共享槽绝不被 S 覆盖')
  assert.equal(f.state().topics[sSeedKey].groupShared, undefined)
  assert.equal(f.state().topics[sSeedKey].slotKey, undefined)

  // 无引用 @Bot 仍命中 G_seed
  f.bot.status = { answer: 'G_seed 续答。' }
  await f.engine.receive(
    incoming({ id: 'om_seed_2', room: seedRoom, actor: 'colleague_c', text: '常规 seed 问题', at: true })
  )
  await f.ticks(3)
  assert.equal(f.bot.calls.at(-1)?.chat, gSeedChat)

  // 2b. 私聊 dmReuse 共享槽 D + 预绑定 DM session S_dm
  const dmRoom = 'oc_dm_owner'
  const dmSlot = dmReuseSlot(feat.key, dmRoom, s.identity.owner)
  f.bot.status = { answer: 'DM 共享槽 D 答复。' }
  await f.engine.receive(
    incoming({ id: 'om_dm_1', room: dmRoom, dm: true, actor: s.identity.owner, text: '私聊问题 1', at: false })
  )
  await f.ticks(3)
  const dmTopicKey = f.state().dmSessions?.[dmSlot]
  assert.ok(dmTopicKey)
  const dmChatId = f.state().topics[dmTopicKey]?.chat
  assert.ok(dmChatId)

  const sDmMsg = 'om_s_dm'
  const sDmChat = 'session_wt_dm'
  const { topicKey: sDmKey, topic: sDmTopic } = makeSessionTopic(f.state(), {
    msgId: sDmMsg,
    chatId: sDmChat,
    room: dmRoom,
    dm: true,
    actor: s.identity.owner,
    key: feat.key
  })
  await f.db.edit((st) => {
    st.topics[sDmKey] = sDmTopic
    st.refs[ref({ room: dmRoom, dm: true, actor: st.identity.owner }, sDmMsg)] = sDmKey
  })

  f.bot.status = { answer: 'S_dm 收到私聊引用。' }
  await f.engine.receive(
    incoming({
      id: 'om_s_dm_ref',
      room: dmRoom,
      dm: true,
      actor: s.identity.owner,
      parent: sDmMsg,
      root: sDmMsg,
      text: '引用 DM 预绑定会话',
      at: false
    })
  )
  await f.ticks(3)
  assert.equal(f.bot.calls.at(-1)?.chat, sDmChat)
  assert.equal(f.state().dmSessions?.[dmSlot], dmTopicKey, 'DM session 回流绝不可覆盖 dmSessions')
  assert.equal(f.state().topics[sDmKey].dmReuse, undefined)
  assert.equal(f.state().topics[sDmKey].slotKey, undefined)

  // 后续无引用普通私聊仍命中 D
  f.bot.status = { answer: 'DM 共享槽 D 续答。' }
  await f.engine.receive(
    incoming({ id: 'om_dm_2', room: dmRoom, dm: true, actor: s.identity.owner, text: '普通私聊问题 2', at: false })
  )
  await f.ticks(3)
  assert.equal(f.bot.calls.at(-1)?.chat, dmChatId)

  // 2c. 读路径兜底防御：即便内存 groupSessions / dmSessions 直接被注入指向 session 的脏槽，route() 也绝不命中 session
  const dirtyState = structuredClone(f.state())
  dirtyState.groupSessions = { ...(dirtyState.groupSessions || {}), [seedSlot]: sSeedKey }
  dirtyState.dmSessions = { ...(dirtyState.dmSessions || {}), [dmSlot]: sDmKey }

  const rGroup = route(
    dirtyState,
    incoming({ id: 'om_probe_g', room: seedRoom, actor: 'colleague_c', text: '无引用群问', at: true })
  )
  assert.equal(rGroup.stop, undefined)
  assert.notEqual(rGroup.topic, sSeedKey, 'route() 读取 groupSessions 时必须排除 targetKind=session')
  assert.equal(rGroup.topic, '')

  const rDm = route(
    dirtyState,
    incoming({ id: 'om_probe_d', room: dmRoom, dm: true, actor: dirtyState.identity.owner, text: '无引用私聊', at: false })
  )
  assert.equal(rDm.stop, undefined)
  assert.notEqual(rDm.topic, sDmKey, 'route() 读取 dmSessions 时必须排除 targetKind=session')
  assert.equal(rDm.topic, '')
})

test('3. 历史脏槽迁移清理与重启（Accounts.read + migrateLegacyState + Engine.recover）：清脏槽与脏字段、保 refs、不盲目恢复旧群槽', async () => {
  const s = config()
  s.online = true
  s.rules.features[0].mode = '简洁文本'
  s.rules.features[0].groupReplyMode = 'quote'
  s.rules.features[0].dmSessionMode = 'reuse'
  s.rules.features[0].memberAccessMode = 'owner_and_group_members'

  const feat = s.rules.features[0]
  const pollutedRoom = 'oc_room_polluted'
  const healthyRoom = 'oc_room_healthy'
  const dmRoom = 'oc_dm_polluted'
  const pollutedGrpSlot = groupSharedSlot(s.identity.app, feat.key, feat.bot, pollutedRoom)
  const healthyGrpSlot = groupSharedSlot(s.identity.app, feat.key, feat.bot, healthyRoom)
  const pollutedDmSlot = dmReuseSlot(feat.key, dmRoom, s.identity.owner)

  // 旧群槽 G_old (generation 0) 仍在 topics 中，但 groupSessions 已被历史 bug 污染覆盖成 session S
  const oldGKey = groupSharedTopicKey(s.identity.app, feat.key, feat.bot, pollutedRoom, 0)
  s.topics[oldGKey] = {
    root: 'om_old_g',
    key: feat.key,
    bot: feat.bot,
    room: pollutedRoom,
    dm: false,
    person: 'member_a',
    chat: 'chat_old_unverified_G',
    strategy: 'new',
    version: 0,
    policyVersion: 0,
    cursor: 0,
    seen: [],
    label: '旧群会话 G_old',
    groupShared: true,
    slotKey: pollutedGrpSlot,
    slotGeneration: 0,
    replyInThread: false
  }

  // 健康群槽 G_healthy
  const healthyGKey = groupSharedTopicKey(s.identity.app, feat.key, feat.bot, healthyRoom, 0)
  s.topics[healthyGKey] = {
    root: 'om_healthy_g',
    key: feat.key,
    bot: feat.bot,
    room: healthyRoom,
    dm: false,
    person: 'member_a',
    chat: 'chat_healthy_G',
    strategy: 'new',
    version: 0,
    policyVersion: 0,
    cursor: 0,
    seen: [],
    label: '健康群会话',
    groupShared: true,
    slotKey: healthyGrpSlot,
    slotGeneration: 0,
    replyInThread: false
  }

  // 被污染的群 session S（残留 slotKey / slotGeneration / groupShared / dmReuse 及队列兜底/卡片）
  const sMsgId = 'om_dirty_s'
  const sChatId = 'session_wt_dirty_S'
  const { topicKey: sKey, topic: sTopic } = makeSessionTopic(s, {
    msgId: sMsgId,
    chatId: sChatId,
    room: pollutedRoom,
    key: feat.key
  })
  sTopic.groupShared = true
  sTopic.dmReuse = true
  sTopic.slotKey = pollutedGrpSlot
  sTopic.slotGeneration = 0
  s.topics[sKey] = sTopic
  const sRefKey = ref({ room: pollutedRoom, dm: false, actor: s.identity.owner }, sMsgId)
  s.refs[sRefKey] = sKey

  // 被污染的 DM session S_dm
  const sDmMsgId = 'om_dirty_s_dm'
  const sDmChatId = 'session_wt_dirty_DM'
  const { topicKey: sDmKey, topic: sDmTopic } = makeSessionTopic(s, {
    msgId: sDmMsgId,
    chatId: sDmChatId,
    room: dmRoom,
    dm: true,
    actor: s.identity.owner,
    key: feat.key
  })
  sDmTopic.dmReuse = true
  sDmTopic.slotKey = pollutedDmSlot
  sDmTopic.slotGeneration = 0
  s.topics[sDmKey] = sDmTopic
  const sDmRefKey = ref({ room: dmRoom, dm: true, actor: s.identity.owner }, sDmMsgId)
  s.refs[sDmRefKey] = sDmKey

  // 写入脏共享槽映射、脏 queueFallbackThreads 和脏 queueCard
  s.groupSessions = {
    [pollutedGrpSlot]: sKey,
    [healthyGrpSlot]: healthyGKey
  }
  s.dmSessions = {
    [pollutedDmSlot]: sDmKey
  }
  const dirtyFbKey = ref({ room: pollutedRoom, dm: false, actor: s.identity.owner }, 'om_dirty_qcard')
  s.queueFallbackThreads = {
    [dirtyFbKey]: {
      topicKey: sKey,
      featureKey: feat.key,
      bot: '',
      room: pollutedRoom,
      dm: false
    }
  }
  const dirtyQToken = uid()
  const dirtyJobId = uid()
  s.jobs[dirtyJobId] = {
    id: dirtyJobId,
    topic: sKey,
    input: incoming({ id: 'om_dirty_job', room: pollutedRoom, actor: 'colleague_b', text: '旧排队任务' }),
    stage: 'queued',
    start: Date.now(),
    queueCard: {
      token: dirtyQToken,
      cardId: 'om_dirty_qcard',
      ahead: 2,
      state: 'waiting'
    }
  }
  s.cards[dirtyQToken] = {
    token: dirtyQToken,
    job: dirtyJobId,
    type: 'queue',
    card: 'om_dirty_qcard',
    expires: Date.now() + 60_000,
    state: 'open'
  }

  // 通过真实 Vault + Accounts.save -> 新 Accounts.read() 模拟插件重启与状态迁移
  const { host } = testHost()
  const scopeId = uid()
  const acc1 = new Accounts(host)
  await acc1.read()
  await acc1.save(scopeId, s)

  const acc2 = new Accounts(host)
  const loaded = await acc2.read()
  assert.equal(loaded.length, 1)
  const migrated = loaded[0][1]

  // 1. 脏映射已清理，健康槽完好保留
  assert.equal(migrated.groupSessions?.[pollutedGrpSlot], undefined, '指向 session 的脏群槽必须清除')
  assert.equal(migrated.groupSessions?.[healthyGrpSlot], healthyGKey, '健康群共享槽必须无损保留')
  assert.equal(migrated.dmSessions?.[pollutedDmSlot], undefined, '指向 session 的脏私聊槽必须清除')
  assert.equal(migrated.queueFallbackThreads?.[dirtyFbKey], undefined, '指向 session 的脏 queueFallbackThreads 必须清除')

  // 2. slotGenerations 已推进，避免下次无引用消息盲目复活旧 G_old
  assert.equal(migrated.slotGenerations?.[pollutedGrpSlot], 1)
  assert.equal(migrated.slotGenerations?.[pollutedDmSlot], 1)
  assert.equal(migrated.slotGenerations?.[healthyGrpSlot], undefined)

  // 3. session topic 上的全部脏字段已删除，且明确引用 refs 完好保留
  const cleanedS = migrated.topics[sKey]
  assert.ok(cleanedS)
  assert.equal(cleanedS.targetKind, 'session')
  assert.equal(cleanedS.chat, sChatId)
  assert.equal('slotKey' in cleanedS, false)
  assert.equal('slotGeneration' in cleanedS, false)
  assert.equal('groupShared' in cleanedS, false)
  assert.equal('dmReuse' in cleanedS, false)
  assert.equal(migrated.refs[sRefKey], sKey, '必须保留明确引用 refs')

  const cleanedSDm = migrated.topics[sDmKey]
  assert.ok(cleanedSDm)
  assert.equal('slotKey' in cleanedSDm, false)
  assert.equal('slotGeneration' in cleanedSDm, false)
  assert.equal('groupShared' in cleanedSDm, false)
  assert.equal('dmReuse' in cleanedSDm, false)
  assert.equal(migrated.refs[sDmRefKey], sDmKey)

  // 4. 脏队列卡已关闭
  assert.equal(migrated.jobs[dirtyJobId].queueCard?.state, 'closed')
  assert.equal(migrated.cards[dirtyQToken].state, 'closed')

  // 5. 重复调用 migrateLegacyState 必须幂等
  const changedAgain = sanitizeSessionSharedSlots(migrated)
  assert.equal(changedAgain, false)
  migrateLegacyState(migrated)
  assert.equal(migrated.slotGenerations?.[pollutedGrpSlot], 1, '二次迁移不得重复递增 slotGeneration')

  // 6. 重启后实际行为验证：
  //    a) 引用 S 仍能精准回流 S；
  //    b) 在原受污染群无引用 @Bot 会开启全新群共享槽会话（既不进 S，也不盲目恢复 G_old）；
  //    c) 健康群无引用 @Bot 仍继续命中 G_healthy
  const f = fixture(migrated)
  // 先把旧 queued job 标记 done 避免干扰本轮断言
  await f.db.edit((st) => {
    st.jobs[dirtyJobId].stage = 'done'
  })
  await f.engine.recover()

  // (a) 显式引用 S 回流
  f.bot.status = { answer: '重启后 S 正常回流。' }
  await f.engine.receive(
    incoming({
      id: 'om_after_restart_ref_s',
      room: pollutedRoom,
      actor: 'colleague_b',
      parent: sMsgId,
      root: sMsgId,
      text: '重启后继续回流 S',
      at: true
    })
  )
  await f.ticks(3)
  assert.equal(f.bot.calls.at(-1)?.chat, sChatId, '重启后显式引用 S 必须正常回流')
  assert.equal(f.state().groupSessions?.[pollutedGrpSlot], undefined, '重启后回流 S 仍不得写群共享槽')

  // (b) 原受污染群无引用 @Bot -> 新建 generation=1 群共享会话（不进 S，也不盲目恢复 chat_old_unverified_G）
  f.bot.status = { answer: '全新群共享槽回复。' }
  await f.engine.receive(
    incoming({
      id: 'om_after_restart_new_g',
      room: pollutedRoom,
      actor: 'colleague_c',
      text: '重启后普通群问',
      at: true
    })
  )
  await f.ticks(3)
  const freshChat = f.bot.calls.at(-1)?.chat
  assert.equal(freshChat, undefined, '应新建全新 Orca Chat（start 收到 chat=undefined），不对无法证实的旧 G_old 做盲目恢复')
  const newGKey = f.state().groupSessions?.[pollutedGrpSlot]
  assert.ok(newGKey && newGKey !== sKey && newGKey !== oldGKey, '应绑定到 generation=1 的全新群共享槽 key')
  assert.notEqual(f.state().topics[newGKey].chat, sChatId)
  assert.notEqual(f.state().topics[newGKey].chat, 'chat_old_unverified_G')

  // (c) 健康群无引用 @Bot -> 仍命中 chat_healthy_G
  f.bot.status = { answer: '健康群续答。' }
  await f.engine.receive(
    incoming({
      id: 'om_after_restart_healthy',
      room: healthyRoom,
      actor: 'colleague_c',
      text: '健康群续问',
      at: true
    })
  )
  await f.ticks(3)
  assert.equal(f.bot.calls.at(-1)?.chat, 'chat_healthy_G')
})

test('4. 队列转出（排队卡）与 tick 并发槽隔离：session 不触发排队卡、拒绝脏队列转出、不阻塞群共享槽 G', async () => {
  const s = config()
  s.rules.features[0].mode = '简洁文本'
  s.rules.features[0].groupReplyMode = 'quote'
  s.rules.features[0].memberAccessMode = 'owner_and_group_members'

  const f = fixture(s)
  const room = 'oc_room_queue'
  const feat = s.rules.features[0]
  const grpSlot = groupSharedSlot(s.identity.app, feat.key, feat.bot, room)

  // 建立 S
  const sMsgId = 'om_s_q'
  const sChatId = 'session_wt_queue_S'
  const { topicKey: sKey, topic: sTopic } = makeSessionTopic(f.state(), {
    msgId: sMsgId,
    chatId: sChatId,
    room,
    key: feat.key
  })
  await f.db.edit((st) => {
    st.topics[sKey] = sTopic
    st.refs[ref({ room, dm: false, actor: st.identity.owner }, sMsgId)] = sKey
  })

  // 让 Bot 处于进行中，测试连续排队
  f.bot.status = {}

  // 4a. 对 S 连续发送 3 条引用回流 -> 绝不生成 queueCard
  await f.engine.receive(
    incoming({ id: 'om_sq_1', room, actor: 'colleague_a', parent: sMsgId, root: sMsgId, text: 'S1', at: true })
  )
  await f.engine.receive(
    incoming({ id: 'om_sq_2', room, actor: 'colleague_b', parent: sMsgId, root: sMsgId, text: 'S2', at: true })
  )
  await f.engine.receive(
    incoming({ id: 'om_sq_3', room, actor: 'colleague_c', parent: sMsgId, root: sMsgId, text: 'S3', at: true })
  )
  const sJobs = f.jobs().filter((j) => j.topic === sKey)
  assert.equal(sJobs.length, 3)
  assert.equal(
    sJobs.some((j) => Boolean(j.queueCard)),
    false,
    'targetKind=session 绝不触发共享槽排队卡'
  )
  assert.equal(f.state().groupSessions?.[grpSlot], undefined)

  // 4b. 在 S 有任务进行中时，同群无引用 @Bot 建立 G 并连续发 3 条 -> 第 3 条正常弹排队卡并可成功转出独立话题
  const jG1 = await f.engine.receive(incoming({ id: 'om_gq_1', room, actor: 'member_a', text: 'G1', at: true }))
  const jG2 = await f.engine.receive(incoming({ id: 'om_gq_2', room, actor: 'member_b', text: 'G2', at: true }))
  const jG3 = await f.engine.receive(incoming({ id: 'om_gq_3', room, actor: 'member_c', text: 'G3', at: true }))
  assert.ok(typeof jG1 === 'string' && typeof jG2 === 'string' && typeof jG3 === 'string')

  const gKey = f.state().groupSessions?.[grpSlot]
  assert.ok(gKey && gKey !== sKey, 'G 共享槽建立且与 S 隔离')
  const jobG3 = f.state().jobs[jG3]
  assert.ok(jobG3.queueCard, 'G 第 3 条应正常弹出排队卡（仅计 G 队列，不受 S 干扰）')
  assert.equal(jobG3.queueCard.ahead, 2, 'G 前方排队数应严格为 2，不把 S 的 3 条算进来')

  // tick() 一次应可同时推进 S 的第 1 条和 G 的第 1 条（互不因 slotKey 阻塞）
  await f.ticks(1)
  const startedIds = new Set(f.bot.calls.map((c) => c.id))
  assert.equal(startedIds.has(sJobs[0].id), true, 'tick() 应推进 S 的任务')
  assert.equal(startedIds.has(jG1), true, 'tick() 应并行推进 G 的任务，不被 S 阻塞')

  // 点击 G3 的排队卡转独立会话 -> 仅转出 G3，不影响 G 槽也不影响 S
  const qCardG3 = f.state().cards[jobG3.queueCard.token]
  assert.ok(qCardG3?.card)
  const transferRes = await f.engine.submitDetailed(
    pressed(qCardG3, {
      room,
      actor: 'member_c',
      nonce: qCardG3.nonce,
      action: 'transfer_thread',
      form: {}
    })
  )
  assert.equal(typeof transferRes === 'object' && transferRes.ok, true)
  assert.notEqual(f.state().jobs[jG3].topic, gKey)
  assert.notEqual(f.state().jobs[jG3].topic, sKey)
  assert.equal(f.state().groupSessions?.[grpSlot], gKey)

  // 4c. 即使手工构造残留的指向 S 的 queue 卡片，check() 返回 false 且 submitDetailed 拒绝转出并关闭脏卡
  const rogueToken = uid()
  const targetSJob = sJobs[2]
  await f.db.edit((st) => {
    st.jobs[targetSJob.id].queueCard = {
      token: rogueToken,
      cardId: 'om_rogue_qcard',
      ahead: 2,
      state: 'waiting'
    }
    st.cards[rogueToken] = {
      token: rogueToken,
      job: targetSJob.id,
      type: 'queue',
      card: 'om_rogue_qcard',
      nonce: 'nonce-rogue',
      expires: Date.now() + 60_000,
      state: 'open'
    }
  })
  const rogueCard = f.state().cards[rogueToken]
  const rogueClick = pressed(rogueCard, {
    room,
    actor: 'colleague_c',
    nonce: 'nonce-rogue',
    action: 'transfer_thread',
    form: {}
  })
  assert.equal(f.engine.check(rogueCard, rogueClick), false, 'check() 必须拒绝 targetKind=session 的队列卡')
  const rogueRes = await f.engine.submitDetailed(rogueClick)
  assert.equal(typeof rogueRes === 'object' && rogueRes.ok, false, 'submitDetailed 必须拒绝转出 session 任务')
  assert.equal(f.state().jobs[targetSJob.id].topic, sKey, 'session 任务不得被改绑到新建 Bot 独立话题')
  assert.equal(f.state().cards[rogueToken].state, 'closed')
  assert.equal(f.state().jobs[targetSJob.id].queueCard?.state, 'closed')

  // 同时验证 findQueueFallback 忽略指向 session 的残留条目
  await f.db.edit((st) => {
    st.queueFallbackThreads = {
      ...(st.queueFallbackThreads || {}),
      [ref({ room, dm: false, actor: 'colleague_c' }, 'om_rogue_fb')]: {
        topicKey: sKey,
        featureKey: feat.key,
        bot: '',
        room,
        dm: false
      }
    }
  })
  assert.equal(
    findQueueFallback(f.state(), incoming({ room, parent: 'om_rogue_fb', actor: 'colleague_c' })),
    undefined,
    'findQueueFallback 必须排除 targetKind=session'
  )
})

test('5. 固定会话（dmPolicy/policy/groupPolicyOverrides）、/new、/solo、autoWatch 与 Controller.save 全兼容', async () => {
  const s = config()
  s.rules.features[0].mode = '简洁文本'
  s.rules.features[0].groupReplyMode = 'quote'
  s.rules.features[0].dmSessionMode = 'reuse'
  s.rules.features[0].memberAccessMode = 'owner_and_group_members'

  // 配置 3 层固定会话：DM 固定、群默认固定、单群显式豁免为自动管理（quote 共享槽）+ autoWatch
  const fixedGroupRoom = 'oc_room_fixed'
  const autoGroupRoom = 'oc_room_auto_aw'
  const perGroupFixedRoom = 'oc_room_per_fixed'
  const dmRoom = 'oc_dm_fixed'

  s.rules.features[0].dmPolicy = { kind: 'bind', chat: 'fixed_dm_chat', consent: true }
  s.rules.features[0].policy = { kind: 'bind', chat: 'fixed_group_default_chat', consent: true }
  s.rules.features[0].groupPolicyOverrides = {
    [autoGroupRoom]: { kind: 'new' },
    [perGroupFixedRoom]: { kind: 'bind', chat: 'fixed_per_group_chat', consent: true }
  }
  s.rules.features[0].autoWatch = [
    {
      id: 'aw_rule_1',
      name: '线上告警',
      enabled: true,
      chatIds: [autoGroupRoom],
      senderMode: 'any_sender',
      senderIds: [],
      includePatterns: ['ALARM'],
      excludePatterns: [],
      debounceSec: 0,
      cooldownMin: 0,
      escalatePatterns: [],
      maxConcurrent: 5,
      maxPerHour: 60,
      instructionPrompt: '',
      allowLowNoiseReaction: true,
      needsYouToOwnerDm: false
    }
  ]

  const f = fixture(s)
  const feat = s.rules.features[0]

  // 5a. 固定会话群（global bind & per-group bind）+ 预绑定 session S 共存
  for (const [room, expectedFixedChat, sId] of [
    [fixedGroupRoom, 'fixed_group_default_chat', 'session_in_global_fixed'],
    [perGroupFixedRoom, 'fixed_per_group_chat', 'session_in_per_fixed']
  ] as const) {
    const grpSlot = groupSharedSlot(s.identity.app, feat.key, feat.bot, room)
    const msgId = 'om_' + sId
    const { topicKey, topic } = makeSessionTopic(f.state(), {
      msgId,
      chatId: sId,
      room,
      key: feat.key
    })
    await f.db.edit((st) => {
      st.topics[topicKey] = topic
      st.refs[ref({ room, dm: false, actor: st.identity.owner }, msgId)] = topicKey
    })

    // 显式引用回流命中 S，且不污染 groupSessions
    f.bot.status = { answer: 'S 回流成功。' }
    await f.engine.receive(
      incoming({ id: 'om_ref_' + sId, room, actor: 'colleague_b', parent: msgId, root: msgId, text: '回流', at: true })
    )
    await f.ticks(3)
    assert.equal(f.bot.calls.at(-1)?.chat, sId)
    assert.equal(f.state().groupSessions?.[grpSlot], undefined, '固定会话群中 S 回流也不得写入 groupSessions')

    // 无引用 @Bot 仍稳定命中固定会话
    f.bot.status = { answer: '固定会话回复。' }
    await f.engine.receive(
      incoming({ id: 'om_unq_' + sId, room, actor: 'colleague_c', text: '无引用群问', at: true })
    )
    await f.ticks(3)
    assert.equal(f.bot.calls.at(-1)?.chat, expectedFixedChat)
  }

  // 5b. 私聊 dmPolicy=bind + 预绑定 DM session 共存
  const dmSId = 'session_in_dm_fixed'
  const dmSMsg = 'om_' + dmSId
  const { topicKey: dmSKey, topic: dmSTopic } = makeSessionTopic(f.state(), {
    msgId: dmSMsg,
    chatId: dmSId,
    room: dmRoom,
    dm: true,
    actor: s.identity.owner,
    key: feat.key
  })
  await f.db.edit((st) => {
    st.topics[dmSKey] = dmSTopic
    st.refs[ref({ room: dmRoom, dm: true, actor: st.identity.owner }, dmSMsg)] = dmSKey
  })
  f.bot.status = { answer: 'DM S 回流。' }
  await f.engine.receive(
    incoming({
      id: 'om_ref_dm_s',
      room: dmRoom,
      dm: true,
      actor: s.identity.owner,
      parent: dmSMsg,
      root: dmSMsg,
      text: '引用 DM S',
      at: false
    })
  )
  await f.ticks(3)
  assert.equal(f.bot.calls.at(-1)?.chat, dmSId)
  f.bot.status = { answer: 'DM 固定会话回复。' }
  await f.engine.receive(
    incoming({ id: 'om_dm_fixed_q', room: dmRoom, dm: true, actor: s.identity.owner, text: '普通私聊', at: false })
  )
  await f.ticks(3)
  assert.equal(f.bot.calls.at(-1)?.chat, 'fixed_dm_chat')

  // 5c. 自动管理豁免群：G + S + /new + /solo + autoWatch 全并存
  const autoSlot = groupSharedSlot(s.identity.app, feat.key, feat.bot, autoGroupRoom)
  f.bot.status = { answer: 'G1 回复。' }
  await f.engine.receive(incoming({ id: 'om_aw_g1', room: autoGroupRoom, actor: 'member_a', text: '普通问 1', at: true }))
  await f.ticks(3)
  const g1Key = f.state().groupSessions?.[autoSlot]!
  assert.ok(g1Key)
  const g1Chat = f.state().topics[g1Key].chat!

  // 预绑定 S_auto
  const sAutoMsg = 'om_s_auto'
  const sAutoChat = 'session_wt_auto'
  const { topicKey: sAutoKey, topic: sAutoTopic } = makeSessionTopic(f.state(), {
    msgId: sAutoMsg,
    chatId: sAutoChat,
    room: autoGroupRoom,
    key: feat.key
  })
  await f.db.edit((st) => {
    st.topics[sAutoKey] = sAutoTopic
    st.refs[ref({ room: autoGroupRoom, dm: false, actor: st.identity.owner }, sAutoMsg)] = sAutoKey
  })

  // /solo（引用 S 发 /solo）创建独立话题，不影响 G 也不破坏 S
  f.bot.status = { answer: 'solo 独立回答。' }
  await f.engine.receive(
    incoming({
      id: 'om_solo_from_s',
      room: autoGroupRoom,
      actor: 'colleague_b',
      parent: sAutoMsg,
      root: sAutoMsg,
      text: '/solo 独立查日志',
      at: true
    })
  )
  await f.ticks(3)
  const soloChat = f.bot.calls.at(-1)?.chat
  assert.equal(soloChat, undefined, '/solo 应新开独立 Chat')
  assert.equal(f.state().groupSessions?.[autoSlot], g1Key, '/solo 不得改变群共享槽 G')
  assert.equal(f.state().topics[sAutoKey].chat, sAutoChat, '/solo 不得破坏 S')
  assert.equal(
    f.state().refs[ref({ room: autoGroupRoom, dm: false, actor: s.identity.owner }, sAutoMsg)],
    sAutoKey,
    '/solo 不得覆写 S 的 refs'
  )

  // /new（主人引用 S 发 /new 新问题）重置群共享槽 G -> G2，不清空 S.chat 且保留 S refs
  f.bot.status = { answer: 'G2 全新回复。' }
  await f.engine.receive(
    incoming({
      id: 'om_new_from_s',
      room: autoGroupRoom,
      actor: s.identity.owner,
      parent: sAutoMsg,
      root: sAutoMsg,
      text: '/new 开启新群会话',
      at: true
    })
  )
  await f.ticks(3)
  const g2Key = f.state().groupSessions?.[autoSlot]!
  assert.ok(g2Key && g2Key !== g1Key && g2Key !== sAutoKey)
  const g2Chat = f.state().topics[g2Key].chat!
  assert.notEqual(g2Chat, g1Chat)
  assert.notEqual(g2Chat, sAutoChat)
  assert.equal(f.state().topics[sAutoKey].chat, sAutoChat, '/new 绝不可清空 session S 的 chat')
  assert.equal(
    f.state().refs[ref({ room: autoGroupRoom, dm: false, actor: s.identity.owner }, sAutoMsg)],
    sAutoKey,
    '/new 绝不可覆盖 S 的 refs'
  )

  // autoWatch 告警（即便回复到 S.root 且未 @Bot）走独立 autoWatch 话题，绝不命中或污染 S 与 G2
  f.bot.status = { answer: 'autoWatch 独立排查完成。' }
  await f.engine.receive(
    incoming({
      id: 'om_aw_alert_on_s_root',
      room: autoGroupRoom,
      actor: 'alert_bot',
      senderType: 'app',
      isBotSender: true,
      parent: sAutoMsg,
      root: sAutoMsg,
      text: 'ALARM: 支付接口 5xx 飙升',
      at: false
    })
  )
  await f.ticks(3)
  assert.equal(f.bot.calls.at(-1)?.chat, undefined, 'autoWatch 告警必须独立新建 Chat，不可复用到 S')
  assert.equal(f.state().topics[sAutoKey].autoWatchRuleId, undefined, 'autoWatch 不得污染 S topic')
  assert.equal(f.state().topics[sAutoKey].chat, sAutoChat)
  assert.equal(f.state().groupSessions?.[autoSlot], g2Key, 'autoWatch 不得影响群共享槽 G2')

  // 最终确认：引用 S 仍命中 S，无引用 @Bot 仍命中 G2
  f.bot.status = { answer: 'S 最终确认回流。' }
  await f.engine.receive(
    incoming({
      id: 'om_final_s',
      room: autoGroupRoom,
      actor: 'colleague_b',
      parent: sAutoMsg,
      root: sAutoMsg,
      text: '最终确认 S',
      at: true
    })
  )
  await f.ticks(3)
  assert.equal(f.bot.calls.at(-1)?.chat, sAutoChat)

  f.bot.status = { answer: 'G2 最终确认续答。' }
  await f.engine.receive(
    incoming({ id: 'om_final_g2', room: autoGroupRoom, actor: 'colleague_c', text: '最终确认 G2', at: true })
  )
  await f.ticks(3)
  assert.equal(f.bot.calls.at(-1)?.chat, g2Chat)

  // 5d. reserved() 排除 session topics，且 Controller.save() 顺带清理脏 session 槽
  const resIds = reserved(f.state().rules, f.state().topics)
  assert.equal(resIds.has(sAutoChat), false, 'reserved() 必须排除 targetKind=session')
  assert.equal(resIds.has('fixed_group_default_chat'), true)
})

test('6. Controller.sendAndBind 真入口 + save() 清理脏 session 槽全链路验证', async () => {
  const { host } = testHost()
  const s = config()
  s.online = false
  s.rules.features[0].mode = '简洁文本'
  s.rules.features[0].groupReplyMode = 'quote'
  s.rules.features[0].memberAccessMode = 'owner_and_group_members'

  const scopeId = uid()
  const acc = new Accounts(host)
  await acc.read()
  await acc.save(scopeId, s)
  await host.secrets.set(credentialKey(scopeId), 'cli-secret-demo-123456')

  const bots = new Bot()
  const sentMessages: { chatId: string; text: string }[] = []
  const platform = {
    connect: () => () => {},
    register: async () => {
      throw new Error('unused')
    },
    create: () =>
      ({
        identify: async () => ({
          app: s.identity.app,
          self: s.identity.self,
          name: s.identity.name,
          tenant: s.identity.tenant
        }),
        grants: async () => [],
        sendMessage: async (chatId: string, body: string) => {
          sentMessages.push({ chatId, text: body })
          return { id: 'om_ipc_sent_1', room: chatId }
        }
      }) as any
  }

  const ctrl = new Controller(host as any, bots as any, platform as any)
  await ctrl.init()

  const room = 'oc_ctrl_room'
  const out = await ctrl.sendAndBind({
    app: s.identity.app,
    chatId: room,
    sessionId: 'orca_session_id:wt_session_ctrl_1',
    text: '请确认这条接口改动',
    replyInThread: false
  })
  assert.equal(out.ok, true)
  assert.equal(out.messageId, 'om_ipc_sent_1')
  assert.equal(sentMessages.length, 1)

  const boundTopic = ctrl.s.topics[out.topicKey]
  assert.equal(boundTopic.targetKind, 'session')
  assert.equal(boundTopic.chat, 'wt_session_ctrl_1')
  assert.equal(boundTopic.groupShared, undefined)
  assert.equal(boundTopic.slotKey, undefined)

  // 人为注入脏槽后执行 save()，确认保存流程自动清理脏槽且不破坏 session topic
  const grpSlot = groupSharedSlot(s.identity.app, s.rules.features[0].key, s.rules.features[0].bot, room)
  ctrl.s.groupSessions = { [grpSlot]: out.topicKey }
  boundTopic.groupShared = true
  boundTopic.slotKey = grpSlot

  const nextRules = structuredClone(ctrl.s.rules)
  nextRules.history = 12
  await ctrl.handle('save', { scope: scopeId, revision: ctrl.s.revision, rules: nextRules })

  assert.equal(ctrl.s.groupSessions?.[grpSlot], undefined, 'save() 应自动清理指向 session 的脏 groupSessions')
  assert.equal(ctrl.s.topics[out.topicKey].targetKind, 'session')
  assert.equal('groupShared' in ctrl.s.topics[out.topicKey], false)
  assert.equal('slotKey' in ctrl.s.topics[out.topicKey], false)

  await ctrl.shutdown()
})
