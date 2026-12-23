import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { groupSharedSlot, uid } from '../src/model'
import { queueNoticeCard, queueStatusCard } from '../src/cards'
import { PLUGIN_VERSION } from '../src/ipc'
import { config, fixture, incoming } from './fixture'

const asId = (v: unknown): string => {
  assert.equal(typeof v, 'string', 'Expected jobId string, got: ' + JSON.stringify(v))
  return v as string
}

test('1. rc.22 版本、面板「会话与回复方式」文案、排队卡文案与全仓零 /thread 残留契约', () => {
  assert.equal(PLUGIN_VERSION, '2.6.0-rc.22')

  const panelSrc = readFileSync('src/panel.ts', 'utf8')
  assert(
    panelSrc.includes(
      '不开话题框，自动连续复用 1 条私聊专属会话；发 /new 切换，发 /solo 开独立会话'
    ),
    '私聊直接引用回复描述必须统一为 /solo 与独立会话'
  )
  assert(
    panelSrc.includes(
      '主群直接引用回复，按群自动维护 1 条专属会话；发 /new 重置，发 /solo 开独立会话'
    ),
    '群聊直接引用回复描述必须统一为 /solo 与独立会话'
  )
  assert(
    panelSrc.includes(
      '开启后私聊与群聊常规对话均写入同一已有 Orca 会话，仍支持 /solo 单次新开独立会话'
    ),
    '绑定固定会话描述必须统一为 /solo 与独立会话'
  )
  assert(panelSrc.includes('仍支持 /solo 开独立会话'))
  assert(!panelSrc.includes('开独立话题'), 'panel.ts 不得残留「开独立话题」文案')

  for (const file of ['src/panel.ts', 'src/cards.ts', 'src/engine.ts', 'src/model.ts', 'README.md']) {
    const content = readFileSync(file, 'utf8')
    assert.equal(
      /\/thread\b/i.test(content),
      false,
      `${file} 中不得残留任何 /thread 命令或文案引用`
    )
  }

  // Queue card copy assertions (group + DM + status cards)
  const gCard = queueNoticeCard(
    {
      token: uid(),
      job: 'j_g',
      type: 'queue',
      expires: Date.now() + 60_000,
      state: 'open',
      ahead: 2,
      botName: '叶小码-数基',
      nonce: 'n_g'
    },
    false
  )
  assert.equal(
    gCard.config.summary.content,
    '前方还有 2 条排队中，点开可转独立会话立即处理（或发 /solo 并行不排队）'
  )
  assert.equal(
    (gCard.body.elements[0] as any).content,
    '前方还有 2 条排队中，可继续等待或立即转独立会话并行处理。'
  )
  assert.equal((gCard.body.elements[1] as any).text.content, '转独立会话立即处理')
  assert.equal(
    (gCard.body.elements[2] as any).content,
    `<font color='grey'>提示：下次可直接发 @叶小码-数基 /solo 问题，并行处理不排队</font>`
  )

  const dmCard = queueNoticeCard(
    {
      token: uid(),
      job: 'j_dm',
      type: 'queue',
      expires: Date.now() + 60_000,
      state: 'open',
      ahead: 4,
      botName: '叶小码-数基'
    },
    true
  )
  assert.equal(
    dmCard.config.summary.content,
    '前方还有 4 条排队中，点开可转独立会话立即处理（或发 /solo 并行不排队）'
  )
  assert.equal(
    (dmCard.body.elements[2] as any).content,
    `<font color='grey'>提示：下次可直接发 /solo 问题，并行处理不排队</font>`
  )

  const transferred = queueStatusCard('✓ 已转入独立会话并行处理', 'green')
  assert.equal(transferred.config.summary.content, '✓ 已转入独立会话并行处理')
  assert.equal(transferred.header.template, 'green')
})

test('2. /solo 命令全场景（含大小写不敏感 /SOLO 与 /别名 /solo）：群聊直引、私聊直引、绑定固定会话下均新开独立话题与独立会话；裸 /solo 返回正确引导', async () => {
  // 2a. 群聊直引 + 私聊直引：/solo 与 /SOLO 均新开独立话题与独立会话，且不污染共享槽
  {
    const s = config()
    s.identity.name = '叶小码-数基'
    s.rules.features[0].mode = '简洁文本'
    s.rules.features[0].groupReplyMode = 'quote'
    s.rules.features[0].dmSessionMode = 'reuse'
    const f = fixture(s)

    // Bare /solo & /SOLO -> usage hint (zero bot calls)
    await f.engine.receive(incoming({ id: 'om_bare_g', room: 'oc_g', text: '/solo', at: true }))
    assert.equal(f.bot.calls.length, 0)
    assert.equal(
      f.io.sends.at(-1)?.body,
      '请在 /solo 后输入具体问题，例如：@叶小码-数基 /solo 帮我分析这段日志'
    )

    await f.engine.receive(incoming({ id: 'om_bare_dm', room: 'oc_dm', dm: true, text: '/SOLO', at: false }))
    assert.equal(f.bot.calls.length, 0)
    assert.equal(
      f.io.chatSends.at(-1)?.body,
      '请在 /solo 后输入具体问题，例如：/solo 帮我分析这段日志'
    )

    // Establish group shared slot & DM reuse slot
    await f.engine.receive(incoming({ id: 'om_g_base', room: 'oc_g', text: '主群共享基线', at: true }))
    await f.ticks(3)
    const slotG = groupSharedSlot(s.identity.app, 'portrait', 'portrait', 'oc_g')
    const sharedGroupChat = f.state().topics[f.state().groupSessions![slotG]].chat!
    assert.ok(sharedGroupChat)

    await f.engine.receive(incoming({ id: 'om_dm_base', room: 'oc_dm', dm: true, text: '私聊复用基线', at: false }))
    await f.ticks(3)
    const sharedDmChat = f.bot.calls[1].chat || Object.values(f.state().topics).find((t) => t.dmReuse)?.chat!
    assert.ok(sharedDmChat)

    // Group /SOLO <问题> -> opens independent thread + brand-new Orca session; group shared slot untouched!
    const gSoloId = asId(
      await f.engine.receive(incoming({ id: 'om_g_solo', room: 'oc_g', text: '/SOLO 独立分析这份报错', at: true }))
    )
    await f.ticks(3)
    assert.equal(f.bot.calls[2].chat, undefined, '群聊 /SOLO 必须新开独立 Orca 会话')
    assert(!f.bot.calls[2].text.includes('/SOLO'))
    assert(f.bot.calls[2].text.includes('独立分析这份报错'))
    const gSoloSend = f.io.sends.find((x) => x.m.id === 'om_g_solo')!
    assert.equal(gSoloSend.replyInThread, true, '群聊 /SOLO 必须拉起独立话题')
    assert.ok(gSoloSend.thread)
    assert.equal(f.state().topics[f.state().jobs[gSoloId].topic].label.startsWith('独立会话 '), true)
    assert.equal(f.state().topics[f.state().groupSessions![slotG]].chat, sharedGroupChat)

    // DM /solo <问题> -> opens independent thread + brand-new Orca session; DM reuse slot untouched!
    const dmSoloId = asId(
      await f.engine.receive(incoming({ id: 'om_dm_solo', room: 'oc_dm', dm: true, text: '/solo 私聊临时排查', at: false }))
    )
    await f.ticks(3)
    assert.equal(f.bot.calls[3].chat, undefined, '私聊 /solo 必须新开独立 Orca 会话')
    assert(!f.bot.calls[3].text.includes('/solo'))
    const dmSoloSend = f.io.sends.find((x) => x.m.id === 'om_dm_solo')!
    assert.equal(dmSoloSend.replyInThread, true, '私聊 /solo 必须拉起独立话题')
    assert.ok(dmSoloSend.thread)
    assert.equal(f.state().topics[f.state().jobs[dmSoloId].topic].label.startsWith('独立会话 '), true)

    // Explicit /<alias> /solo <问题> routes to the specified Bot in an independent session
    await f.engine.receive(incoming({ id: 'om_alias_solo', room: 'oc_g', text: '/销量 /SOLO 本周异常', at: true }))
    await f.ticks(3)
    assert.equal(f.bot.calls[4].bot, 'sales')
    assert.equal(f.bot.calls[4].chat, undefined)
    assert.equal(f.io.sends.find((x) => x.m.id === 'om_alias_solo')?.replyInThread, true)

    // Subsequent ordinary group & DM messages still reuse their respective main slots!
    await f.engine.receive(incoming({ id: 'om_g_after', room: 'oc_g', text: '主群继续', at: true }))
    await f.ticks(3)
    assert.equal(f.bot.calls.at(-1)?.chat, sharedGroupChat)

    await f.engine.receive(incoming({ id: 'om_dm_after', room: 'oc_dm', dm: true, text: '私聊继续', at: false }))
    await f.ticks(3)
    assert.equal(f.bot.calls.at(-1)?.chat, sharedDmChat)
  }

  // 2b. 绑定固定会话模式下 /solo <问题> 破例并发新开独立会话且不修改绑定配置
  {
    const s = config()
    s.rules.features[0].mode = '简洁文本'
    s.rules.features[0].groupReplyMode = 'quote'
    s.rules.features[0].dmSessionMode = 'reuse'
    s.rules.features[0].policy = { kind: 'bind', chat: 'base', consent: true }
    const f = fixture(s)

    const answers = new Map<string, string>()
    f.bot.poll = async (_t, j) => (answers.has(j.id) ? { answer: answers.get(j.id)! } : {})

    const fixedJob = asId(
      await f.engine.receive(incoming({ id: 'om_fix_1', room: 'oc_f', text: '固定会话任务', at: true }))
    )
    await f.ticks(2)
    assert.equal(f.state().jobs[fixedJob].stage, 'running')
    assert.equal(f.bot.calls[0].chat, 'base')

    const soloJob = asId(
      await f.engine.receive(incoming({ id: 'om_fix_solo', room: 'oc_f', text: '/solo 并行排查', at: true }))
    )
    answers.set(soloJob, '独立会话已完成')
    await f.ticks(3)
    assert.equal(f.state().jobs[fixedJob].stage, 'running')
    assert.equal(f.state().jobs[soloJob].stage, 'done')
    assert.equal(f.bot.calls[1].chat, undefined)
    assert.equal(f.io.sends.find((x) => x.m.id === 'om_fix_solo')?.replyInThread, true)
    assert.deepEqual(f.state().rules.features[0].policy, { kind: 'bind', chat: 'base', consent: true })
  }
})

test('3. 彻底移除 /thread：不再作为内置命令拦截，按普通消息路由处理（不新开独立话题、不返回 /thread 用法提示）', async () => {
  // 3a. 群聊与私聊直接发 /thread 或 /thread <问题>：不被当作内置命令拦截，走普通路由（未匹配到 Bot 别名时提示未找到别名，而非独立会话指令）
  {
    const s = config()
    s.identity.name = '叶小码-数基'
    s.rules.features[0].mode = '简洁文本'
    s.rules.features[0].groupReplyMode = 'quote'
    s.rules.features[0].dmSessionMode = 'reuse'
    const f = fixture(s)

    await f.engine.receive(incoming({ id: 'om_old_cmd_g', room: 'oc_g', text: '/thread 紧急排查', at: true }))
    await f.ticks(3)
    assert.equal(f.bot.calls.length, 0, '/thread 不得再作为内置独立会话命令触发')
    const gReply = String(f.io.sends.at(-1)?.body || '')
    assert(gReply.includes('未找到可用别名 /thread'), '应按普通未知 /别名 处理，实际：' + gReply)
    assert(!gReply.includes('请在 /thread 后输入'), '不得出现旧 /thread 命令引导')
    assert.equal(f.io.sends.at(-1)?.replyInThread, false, '不得拉起独立话题')

    await f.engine.receive(incoming({ id: 'om_old_bare_dm', room: 'oc_dm', dm: true, text: '/thread', at: false }))
    await f.ticks(3)
    assert.equal(f.bot.calls.length, 0)
    const dmReply = String(f.io.chatSends.at(-1)?.body || '')
    assert(dmReply.includes('未找到可用别名 /thread'), '私聊 /thread 应走普通路由，实际：' + dmReply)
    assert(!dmReply.includes('请在 /thread 后输入'))
    assert.equal(f.io.sends.filter((x) => x.m.id === 'om_old_bare_dm').length, 0)

    // 普通正文包含 /thread 词组：按普通消息进入常规会话
    await f.engine.receive(incoming({ id: 'om_normal_mention', room: 'oc_g', text: '请问 /thread 已经改成 /solo 了吗', at: true }))
    await f.ticks(3)
    assert.equal(f.bot.calls.length, 1)
    assert(f.bot.calls[0].text.includes('/thread 已经改成 /solo'))
    assert.equal(f.io.sends.find((x) => x.m.id === 'om_normal_mention')?.replyInThread, false)
  }

  // 3b. 若某 Bot 的别名恰好配置为 thread，则 /thread <问题> 按普通 Bot 别名路由到常规群直接引用会话（而非强开独立话题）
  {
    const s = config()
    s.rules.features[0].alias = 'thread'
    s.rules.features[0].mode = '简洁文本'
    s.rules.features[0].groupReplyMode = 'quote'
    const f = fixture(s)

    await f.engine.receive(incoming({ id: 'om_alias_thread_1', room: 'oc_gt', text: '/thread 第一问', at: true }))
    await f.ticks(3)
    const send1 = f.io.sends.find((x) => x.m.id === 'om_alias_thread_1')!
    assert.equal(send1.replyInThread, false, '别名叫 thread 的 Bot 应按普通直接引用回复，不得被误当内置 /thread 强开话题')
    const slotChat = Object.values(f.state().topics)[0].chat!

    await f.engine.receive(incoming({ id: 'om_alias_thread_2', room: 'oc_gt', text: '/thread 第二问', at: true }))
    await f.ticks(3)
    assert.equal(f.bot.calls[1].chat, slotChat, '应正常复用群共享会话，而非强制独立会话')
  }
})

test('4. /new 行为保持完全不变，且群内非主人/忙碌提示统一引导 /solo 与独立会话', async () => {
  const s = config()
  s.identity.name = '叶小码-数基'
  s.rules.features[0].mode = '简洁文本'
  s.rules.features[0].groupReplyMode = 'quote'
  s.rules.features[0].dmSessionMode = 'reuse'
  s.rules.features[0].memberAccessMode = 'owner_and_group_members'
  const f = fixture(s)

  // Group shared session established
  await f.engine.receive(incoming({ id: 'om_n1', room: 'oc_n', actor: 'me', text: '群首问', at: true }))
  await f.ticks(3)
  const slot = groupSharedSlot(s.identity.app, 'portrait', 'portrait', 'oc_n')
  const chat1 = f.state().topics[f.state().groupSessions![slot]].chat!

  // Non-owner /new -> rejected with /solo + 独立会话 hint
  await f.engine.receive(incoming({ id: 'om_n_no', room: 'oc_n', actor: 'colleague', text: '/new', at: true }))
  const rejectBody = String(f.io.sends.at(-1)?.body || '')
  assert(rejectBody.includes('仅主人可重置本群会话'))
  assert(rejectBody.includes('独立会话'))
  assert(rejectBody.includes('@叶小码-数基 /solo'))
  assert(!rejectBody.includes('/thread'))

  // Busy group /new by owner -> busy hint mentions /solo + 独立会话
  let hold = true
  f.bot.poll = async () => (hold ? {} : { answer: '完成' })
  await f.engine.receive(incoming({ id: 'om_n_busy', room: 'oc_n', actor: 'me', text: '长任务', at: true }))
  await f.ticks(2)
  await f.engine.receive(incoming({ id: 'om_n_busy_cmd', room: 'oc_n', actor: 'me', text: '/new', at: true }))
  const busyBody = String(f.io.sends.at(-1)?.body || '')
  assert(busyBody.includes('处理中'))
  assert(busyBody.includes('独立会话'))
  assert(busyBody.includes('@叶小码-数基 /solo'))
  assert(!busyBody.includes('/thread'))

  hold = false
  await f.ticks(1)

  // Owner /new resets shared group session cleanly
  await f.engine.receive(incoming({ id: 'om_n_reset', room: 'oc_n', actor: 'me', text: '/new', at: true }))
  assert.equal(f.io.sends.at(-1)?.body, '已开启新会话，下一条将从全新对话开始。')
  await f.engine.receive(incoming({ id: 'om_n2', room: 'oc_n', actor: 'me', text: '全新群对话', at: true }))
  await f.ticks(3)
  const chat2 = f.state().topics[f.state().groupSessions![slot]].chat!
  assert.notEqual(chat2, chat1)

  // Inside /solo independent thread, /new resets that thread's Orca session
  await f.engine.receive(incoming({ id: 'om_s_1', room: 'oc_n', actor: 'me', text: '/solo 独立首问', at: true }))
  await f.ticks(3)
  const soloSend = f.io.sends.find((x) => x.m.id === 'om_s_1')!
  assert.ok(soloSend.thread)
  const [soloTopicKey, soloTopicBefore] = Object.entries(f.state().topics).find(
    ([, t]) => t.thread === soloSend.thread
  )!
  const soloChat1 = soloTopicBefore.chat!

  await f.engine.receive(
    incoming({ id: 'om_s_new', room: 'oc_n', actor: 'me', thread: soloSend.thread, root: 'om_s_1', text: '/new', at: false })
  )
  assert.equal(f.io.sends.at(-1)?.body, '已开启新会话，下一条将从全新对话开始。')
  assert.equal(f.state().topics[soloTopicKey].chat, undefined)
  await f.engine.receive(
    incoming({ id: 'om_s_2', room: 'oc_n', actor: 'me', thread: soloSend.thread, root: 'om_s_1', text: '独立话题重开后首问', at: false })
  )
  await f.ticks(3)
  assert.notEqual(f.state().topics[soloTopicKey].chat, soloChat1)
})
