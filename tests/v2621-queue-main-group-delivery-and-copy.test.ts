import test from 'node:test'
import assert from 'node:assert/strict'
import { config, fixture, incoming } from './fixture'
import { uid, type Click } from '../src/model'
import { queueNoticeCard, queueStatusCard } from '../src/cards'
import { PLUGIN_VERSION } from '../src/ipc'

const asId = (v: unknown): string => {
  assert.equal(typeof v, 'string')
  return v as string
}

test('1. rc.21 版本与排队卡片主群折叠预览/Thread 正文/按钮/底部提示及完成状态摘要文案断言', () => {
  assert.equal(PLUGIN_VERSION, '2.6.0-rc.21')

  const groupCard = queueNoticeCard(
    {
      token: uid(),
      job: 'j1',
      type: 'queue',
      expires: Date.now() + 60_000,
      state: 'open',
      ahead: 2,
      botName: '叶小码-数基',
      nonce: 'n1'
    },
    false
  )
  assert.equal(groupCard.header.title.content, '排队等待中')
  assert.equal(groupCard.header.template, 'blue')
  assert.equal(
    groupCard.config.summary.content,
    '前方还有 2 条排队中，点开可转独立会话立即处理（或发 /thread 并行不排队）'
  )
  const groupEls = groupCard.body.elements as any[]
  assert.equal(
    groupEls[0].content,
    '前方还有 2 条排队中，可继续等待或立即转独立会话并行处理。'
  )
  assert.equal(groupEls[1].text.content, '转独立会话立即处理')
  assert.equal(
    groupEls[2].content,
    `<font color='grey'>提示：下次可直接发 @叶小码-数基 /thread 问题，并行处理不排队</font>`
  )

  const dmCard = queueNoticeCard(
    {
      token: uid(),
      job: 'j2',
      type: 'queue',
      expires: Date.now() + 60_000,
      state: 'open',
      ahead: 3,
      botName: '叶小码-数基'
    },
    true
  )
  assert.equal(
    dmCard.config.summary.content,
    '前方还有 3 条排队中，点开可转独立会话立即处理（或发 /thread 并行不排队）'
  )
  const dmEls = dmCard.body.elements as any[]
  assert.equal(
    dmEls[2].content,
    `<font color='grey'>提示：下次可直接发 /thread 问题，并行处理不排队</font>`
  )

  const repliedCard = queueStatusCard('✓ 已在主群回复', 'green')
  assert.equal(repliedCard.header.template, 'green')
  assert.equal(repliedCard.header.title.content, '状态更新')
  assert.equal(repliedCard.config.summary.content, '✓ 已在主群回复')
  assert.equal((repliedCard.body.elements[0] as any).content, '✓ 已在主群回复')
})

test('2. 固定会话 + 主群直接引用模式下多条并发排队（ahead>=2）：每条独立保存 queueCardMsgId、自然轮到终答走主群 sendMessage（非 Thread）、全部排队卡更新为 ✓ 已在主群回复、主群终答支持 Reply+@Bot 续聊', async () => {
  const s = config()
  s.identity.name = '叶小码-数基'
  s.rules.features[0].mode = '简洁文本'
  s.rules.features[0].groupReplyMode = 'quote'
  s.rules.features[0].policy = { kind: 'bind', chat: 'base', consent: true }
  s.rules.features[0].memberAccessMode = 'owner_and_group_members'
  const f = fixture(s)

  // Simulate real Feishu server behavior: once om_root received a reply_in_thread=true reply,
  // ANY subsequent reply(om_root, reply_in_thread=false) is forced into that thread by Feishu!
  const threadedRoots = new Set<string>()
  const origReply = f.io.reply.bind(f.io)
  f.io.reply = async (m, body, key, opts) => {
    const forcedInThread = threadedRoots.has(m.id)
    const effThread = opts?.replyInThread !== false || forcedInThread
    const d = await origReply(m, body, key, { replyInThread: effThread })
    if (d.thread) threadedRoots.add(m.id)
    return d
  }

  const answers = new Map<string, string>()
  f.bot.poll = async (_t, j) => (answers.has(j.id) ? { answer: answers.get(j.id)! } : {})

  // Send 4 rapid messages into the same fixed session:
  // m1 (ahead=0), m2 (ahead=1), m3 (ahead=2 -> queue card 1), m4 (ahead=3 -> queue card 2)
  const j1 = asId(
    await f.engine.receive(incoming({ id: 'om_m1', room: 'oc_main', actor: 'me', text: '昨晚的测试 1', at: true }))
  )
  await f.ticks(2) // j1 running
  const j2 = asId(
    await f.engine.receive(incoming({ id: 'om_m2', room: 'oc_main', actor: 'me', text: '昨晚的测试 2', at: true }))
  )
  const j3 = asId(
    await f.engine.receive(
      incoming({ id: 'om_m3', room: 'oc_main', actor: 'colleague_a', text: '昨晚的测试 3', at: true })
    )
  )
  const j4 = asId(
    await f.engine.receive(
      incoming({ id: 'om_m4', room: 'oc_main', actor: 'colleague_b', text: '昨晚的测试 4', at: true })
    )
  )

  const qc3 = f.state().jobs[j3].queueCard!
  const qc4 = f.state().jobs[j4].queueCard!
  assert.ok(qc3.cardId && qc3.threadId, 'j3 必须独立保存自己的 queueCard cardId 和 threadId')
  assert.ok(qc4.cardId && qc4.threadId, 'j4 必须独立保存自己的 queueCard cardId 和 threadId')
  assert.notEqual(qc3.cardId, qc4.cardId, '多条排队任务的 queueCardMsgId 不得互相覆盖')
  assert.notEqual(qc3.threadId, qc4.threadId)
  assert.equal(qc3.ahead, 2)
  assert.equal(qc4.ahead, 3)

  // Execute j1 -> j2 -> j3 -> j4 naturally
  answers.set(j1, '主群回复1')
  await f.ticks(1)
  answers.set(j2, '主群回复2')
  await f.ticks(3)
  answers.set(j3, '主群回复3')
  await f.ticks(3)
  answers.set(j4, '主群回复4')
  await f.ticks(3)

  assert.equal(f.state().jobs[j1].stage, 'done')
  assert.equal(f.state().jobs[j2].stage, 'done')
  assert.equal(f.state().jobs[j3].stage, 'done')
  assert.equal(f.state().jobs[j4].stage, 'done')

  // j1 and j2 had no queue card, so normal quote reply works in main group (replyInThread=false, no thread)
  const r1 = f.io.sends.find((x) => x.m.id === 'om_m1' && x.body === '主群回复1')!
  const r2 = f.io.sends.find((x) => x.m.id === 'om_m2' && x.body === '主群回复2')!
  assert.equal(r1.replyInThread, false)
  assert.equal(r1.thread, undefined)
  assert.equal(r2.replyInThread, false)
  assert.equal(r2.thread, undefined)

  // j3 and j4 MUST NOT have any final reply via io.reply (which Feishu would force into Thread!)
  assert.equal(
    f.io.sends.filter((x) => x.m.id === 'om_m3').length,
    1,
    'om_m3 的 Thread 内只允许有排队卡本身，绝不能把终答发进 Thread'
  )
  assert.equal(
    f.io.sends.filter((x) => x.m.id === 'om_m4').length,
    1,
    'om_m4 的 Thread 内只允许有排队卡本身，绝不能把终答发进 Thread'
  )

  // j3 and j4 final replies MUST be sent directly to main group via io.sendMessage with @requester + quote header
  const main3 = f.io.chatSends.find(
    (x) => x.chatId === 'oc_main' && typeof x.body === 'string' && x.body.includes('主群回复3')
  )!
  const main4 = f.io.chatSends.find(
    (x) => x.chatId === 'oc_main' && typeof x.body === 'string' && x.body.includes('主群回复4')
  )!
  assert.ok(main3, 'j3 终答必须发在主群消息流')
  assert.ok(main4, 'j4 终答必须发在主群消息流')
  assert.equal(main3.mentions?.[0]?.openId, 'colleague_a')
  assert(String(main3.body).includes('> 原问题：昨晚的测试 3'))
  assert.equal(main4.mentions?.[0]?.openId, 'colleague_b')
  assert(String(main4.body).includes('> 原问题：昨晚的测试 4'))

  // BOTH queue cards MUST be patched in place to green 「✓ 已在主群回复」 with updated summary
  const finalPatch3 = f.io.edits.filter((e) => e.id === qc3.cardId).at(-1)!
  const finalPatch4 = f.io.edits.filter((e) => e.id === qc4.cardId).at(-1)!
  assert.equal(finalPatch3.body.header.template, 'green')
  assert.equal(finalPatch3.body.config.summary.content, '✓ 已在主群回复')
  assert(JSON.stringify(finalPatch3.body).includes('✓ 已在主群回复'))
  assert.equal(finalPatch4.body.header.template, 'green')
  assert.equal(finalPatch4.body.config.summary.content, '✓ 已在主群回复')
  assert(JSON.stringify(finalPatch4.body).includes('✓ 已在主群回复'))
  assert.equal(f.state().jobs[j3].queueCard?.patchedState, 'replied')
  assert.equal(f.state().jobs[j4].queueCard?.patchedState, 'replied')

  // Reply + @Bot on main3 MUST seamlessly continue the same fixed session 'base'!
  const followId = asId(
    await f.engine.receive(
      incoming({
        id: 'om_follow_main3',
        room: 'oc_main',
        actor: 'colleague_a',
        parent: main3.id,
        text: '接着追问主群终答3',
        at: true
      })
    )
  )
  answers.set(followId, '主群续聊答复')
  await f.ticks(3)
  assert.equal(f.state().jobs[followId].stage, 'done')
  assert.equal(f.bot.calls.at(-1)?.chat, 'base', '引用主群终答 + @Bot 必须正确续接原固定会话')
})

test('3. 流式卡片（CardKit）模式下自然轮到执行：进度/流式卡片通过 direct=true 发到主群并附 <at>+原问题引用头，且终答摘要不被前缀污染', async () => {
  const s = config()
  s.identity.name = '叶小码-数基'
  s.grants = ['cardkit:card:write', 'im:message.reactions:write_only']
  s.rules.features[0].mode = '流式卡片'
  s.rules.features[0].groupReplyMode = 'quote'
  s.rules.features[0].memberAccessMode = 'owner_and_group_members'
  const f = fixture(s)

  const ckCreates: { title: string; status: string; id: string }[] = []
  const ckAttaches: { m: any; id: string; opts: any; msgId: string }[] = []
  const ckUpdates: { id: string; seq: number; text: string }[] = []
  const ckCloses: { id: string; seq: number; summary?: string }[] = []
  f.io.cardkit = {
    create: async (title, status) => {
      const id = 'ck_' + (ckCreates.length + 1)
      ckCreates.push({ title, status, id })
      return id
    },
    attach: async (m, id, _key, opts) => {
      const msgId = 'om_ck_' + (ckAttaches.length + 1)
      ckAttaches.push({ m, id, opts, msgId })
      return { id: msgId, room: m.room }
    },
    update: async (id, seq, text) => {
      ckUpdates.push({ id, seq, text })
    },
    close: async (id, seq, summary) => {
      ckCloses.push({ id, seq, summary })
    }
  }

  const answers = new Map<string, string>()
  const drafts = new Map<string, string>()
  f.bot.poll = async (_t, j) => {
    if (answers.has(j.id)) return { answer: answers.get(j.id)! }
    if (drafts.has(j.id)) return { draft: drafts.get(j.id)! }
    return {}
  }

  const j1 = asId(await f.engine.receive(incoming({ id: 'om_s1', room: 'oc_ck', actor: 'me', text: '流式1', at: true })))
  await f.ticks(2)
  const j2 = asId(await f.engine.receive(incoming({ id: 'om_s2', room: 'oc_ck', actor: 'me', text: '流式2', at: true })))
  const j3 = asId(
    await f.engine.receive(incoming({ id: 'om_s3', room: 'oc_ck', actor: 'ou_user3', text: '昨晚的测试', at: true }))
  )

  const qc3 = f.state().jobs[j3].queueCard!
  assert.ok(qc3.cardId && qc3.threadId)

  // Finish j1 & j2, then let j3 stream and complete
  answers.set(j1, '答案1')
  await f.ticks(1)
  answers.set(j2, '答案2')
  await f.ticks(3)
  drafts.set(j3, '正在生成最终结论…')
  await f.ticks(3)
  answers.set(j3, '昨晚的测试全部通过，耗时 12 秒。')
  await f.ticks(1)

  // Verify j3's CardKit card attached directly to main group (direct: true), NOT reply into om_s3 thread!
  const j3Attach = ckAttaches.find((a) => a.m.id === 'om_s3')!
  assert.ok(j3Attach)
  assert.equal(j3Attach.opts?.direct, true, '排队任务自然轮到执行时 CardKit 必须 direct=true 发到主群')

  const j3FinalUpdate = ckUpdates.filter((u) => u.id === j3Attach.id).at(-1)!
  assert(j3FinalUpdate.text.includes('<at id="ou_user3"></at>'), '主群卡片正文应 @ 发起人')
  assert(j3FinalUpdate.text.includes('> 原问题：昨晚的测试'), '主群卡片正文应附简短原问题引用头')
  assert(j3FinalUpdate.text.includes('昨晚的测试全部通过，耗时 12 秒。'))

  const j3Close = ckCloses.find((c) => c.id === j3Attach.id)!
  assert.equal(j3Close.summary, '昨晚的测试全部通过，耗时 12 秒。', '关流摘要应保留真实正文而非 @ 标签')

  // Queue card patched to green 「✓ 已在主群回复」
  const finalPatch3 = f.io.edits.filter((e) => e.id === qc3.cardId).at(-1)!
  assert.equal(finalPatch3.body.header.template, 'green')
  assert.equal(finalPatch3.body.config.summary.content, '✓ 已在主群回复')

  // Reply + @Bot on j3's main-group CardKit message continues the shared group slot!
  const sharedChat = f.state().topics[f.state().jobs[j1].topic].chat!
  const followId = asId(
    await f.engine.receive(
      incoming({
        id: 'om_s3_follow',
        room: 'oc_ck',
        actor: 'ou_user3',
        parent: j3Attach.msgId,
        text: '追问流式主群终答',
        at: true
      })
    )
  )
  answers.set(followId, '续聊成功')
  await f.ticks(3)
  assert.equal(f.bot.calls.at(-1)?.chat, sharedChat)
})

test('4. 排队卡更新抗抖动与竞态兜底：patch 瞬时失败自动在 tick 重试直至转绿 + sendQueueCard 晚返回不漏更新不倒退回蓝色', async () => {
  // 4a. Transient patch failure (e.g. 429 rate limit) -> automatically reconciled by tick() after backoff!
  {
    let now = 1_760_000_000_000
    const s = config()
    s.rules.features[0].mode = '简洁文本'
    s.rules.features[0].groupReplyMode = 'quote'
    const f = fixture(s, { clock: () => now })

    const answers = new Map<string, string>()
    f.bot.poll = async (_t, j) => (answers.has(j.id) ? { answer: answers.get(j.id)! } : {})

    let failNextPatches = 2
    const origPatch = f.io.patch.bind(f.io)
    f.io.patch = async (id, body) => {
      if (failNextPatches > 0) {
        failNextPatches--
        throw Error('rate limited')
      }
      return origPatch(id, body)
    }

    const j1 = asId(await f.engine.receive(incoming({ id: 'om_r1', room: 'oc_retry', text: '1', at: true, time: now })))
    await f.ticks(2)
    const j2 = asId(await f.engine.receive(incoming({ id: 'om_r2', room: 'oc_retry', text: '2', at: true, time: now + 10 })))
    const j3 = asId(await f.engine.receive(incoming({ id: 'om_r3', room: 'oc_retry', text: '3', at: true, time: now + 20 })))
    const qCardId = f.state().jobs[j3].queueCard!.cardId!

    answers.set(j1, 'a1')
    await f.ticks(1)
    answers.set(j2, 'a2')
    await f.ticks(3)
    answers.set(j3, 'a3')
    await f.ticks(3)

    // Both initial running patch and finalize patch failed -> patchedState MUST NOT lie as 'replied'!
    assert.equal(f.state().jobs[j3].stage, 'done')
    assert.equal(f.state().jobs[j3].queueCard?.state, 'replied')
    assert.notEqual(f.state().jobs[j3].queueCard?.patchedState, 'replied')
    assert.equal(f.io.edits.filter((e) => e.id === qCardId).length, 0)

    // Advance clock past backoff -> next tick automatically retries and turns queue card green!
    now += 10_000
    await f.ticks(1)
    assert.equal(f.state().jobs[j3].queueCard?.patchedState, 'replied')
    const recoveredPatch = f.io.edits.filter((e) => e.id === qCardId).at(-1)!
    assert.ok(recoveredPatch, 'patch 瞬时失败后 tick 必须自动补偿更新排队卡')
    assert.equal(recoveredPatch.body.header.template, 'green')
    assert.equal(recoveredPatch.body.config.summary.content, '✓ 已在主群回复')
  }

  // 4b. sendQueueCard in-flight race: j3 starts & finishes BEFORE sendQueueCard's io.reply returns!
  {
    const s = config()
    s.rules.features[0].mode = '简洁文本'
    s.rules.features[0].groupReplyMode = 'quote'
    const f = fixture(s)

    const answers = new Map<string, string>()
    f.bot.poll = async (_t, j) => (answers.has(j.id) ? { answer: answers.get(j.id)! } : {})

    let releaseQueueReply!: () => void
    const queueReplyHeld = new Promise<void>((r) => {
      releaseQueueReply = r
    })
    let queueReplyStarted!: () => void
    const queueReplyBegan = new Promise<void>((r) => {
      queueReplyStarted = r
    })

    const origReply = f.io.reply.bind(f.io)
    f.io.reply = async (m, body, key, opts) => {
      if (m.id === 'om_race3' && opts?.replyInThread === true) {
        queueReplyStarted()
        await queueReplyHeld
      }
      return origReply(m, body, key, opts)
    }

    const j1 = asId(await f.engine.receive(incoming({ id: 'om_race1', room: 'oc_race', text: '1', at: true })))
    await f.ticks(2)
    const j2 = asId(await f.engine.receive(incoming({ id: 'om_race2', room: 'oc_race', text: '2', at: true })))

    // Start receiving j3 — sendQueueCard's io.reply will pause in flight!
    const recv3Promise = f.engine.receive(
      incoming({ id: 'om_race3', room: 'oc_race', text: '竞态问题3', at: true })
    )
    await queueReplyBegan

    // While sendQueueCard is still in flight, j1, j2, AND j3 all complete!
    const j3 = Object.values(f.state().jobs).find((x) => x.input.id === 'om_race3')!.id
    answers.set(j1, 'r1')
    await f.ticks(1)
    answers.set(j2, 'r2')
    await f.ticks(3)
    answers.set(j3, '竞态终答3')
    await f.ticks(3)
    assert.equal(f.state().jobs[j3].stage, 'done')

    // Even during the race, j3's final reply STILL went directly to main group via sendMessage!
    assert.ok(
      f.io.chatSends.some((x) => x.chatId === 'oc_race' && String(x.body).includes('竞态终答3')),
      '竞态期间终答仍必须走主群 sendMessage'
    )

    // Now release sendQueueCard's in-flight io.reply -> must immediately patch straight to green ✓ 已在主群回复!
    releaseQueueReply()
    await recv3Promise

    const qCardId = f.state().jobs[j3].queueCard!.cardId!
    assert.ok(qCardId)
    assert.equal(f.state().jobs[j3].queueCard?.patchedState, 'replied')
    const lastPatch = f.io.edits.filter((e) => e.id === qCardId).at(-1)!
    assert.equal(lastPatch.body.header.template, 'green')
    assert.equal(lastPatch.body.config.summary.content, '✓ 已在主群回复')
  }
})

test('5. 点击「转独立会话立即处理」后立即脱离主群共享队列、在独立话题与独立会话并行执行且文案统一为「独立会话」', async () => {
  const s = config()
  s.identity.name = '叶小码-数基'
  s.rules.features[0].mode = '简洁文本'
  s.rules.features[0].groupReplyMode = 'quote'
  s.rules.features[0].policy = { kind: 'bind', chat: 'base', consent: true }
  const f = fixture(s)

  const answers = new Map<string, string>()
  f.bot.poll = async (_t, j) => (answers.has(j.id) ? { answer: answers.get(j.id)! } : {})

  const j1 = asId(await f.engine.receive(incoming({ id: 'om_tr1', room: 'oc_tr', text: '1', at: true })))
  await f.ticks(2)
  const j2 = asId(await f.engine.receive(incoming({ id: 'om_tr2', room: 'oc_tr', text: '2', at: true })))
  const j3 = asId(await f.engine.receive(incoming({ id: 'om_tr3', room: 'oc_tr', text: '转出独立会话', at: true })))

  const qTicket = f.cards().find((c) => c.type === 'queue' && c.job === j3)!
  const qThreadId = f.state().jobs[j3].queueCard!.threadId!

  const res = await f.engine.submitDetailed({
    app: 'demo',
    tenant: 'tenant',
    event: uid(),
    actor: 'me',
    room: 'oc_tr',
    dm: false,
    card: qTicket.card!,
    thread: qThreadId,
    token: qTicket.token,
    nonce: qTicket.nonce,
    form: {}
  } as Click)
  assert.equal(typeof res === 'object' && res.ok, true)
  assert.equal(typeof res === 'object' && res.toast, '已转入独立会话并行处理')

  const transferPatch = f.io.edits.find((e) => e.id === qTicket.card)!
  assert.equal(transferPatch.body.header.template, 'green')
  assert.equal(transferPatch.body.config.summary.content, '✓ 已转入独立会话并行处理')
  assert(JSON.stringify(transferPatch.body).includes('✓ 已转入独立会话并行处理'))

  // Execute j3 in parallel while j1 is still running on 'base'
  answers.set(j3, '独立会话并行结果')
  await f.ticks(3)
  assert.equal(f.state().jobs[j1].stage, 'running')
  assert.equal(f.state().jobs[j3].stage, 'done')
  assert.equal(f.bot.calls.at(-1)?.chat, undefined, '转出后必须新建独立 Orca 会话')

  // Transferred job MUST reply inside its independent thread (NOT main group sendMessage)
  const threadReply = f.io.sends.find((x) => x.m.id === 'om_tr3' && x.body === '独立会话并行结果')!
  assert.ok(threadReply)
  assert.equal(threadReply.replyInThread, true)
  assert.equal(f.io.chatSends.length, 0)
})
