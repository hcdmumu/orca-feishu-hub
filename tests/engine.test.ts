import test from 'node:test'
import assert from 'node:assert/strict'
import { config, fixture, incoming, pressed, question } from './fixture'
import { allowed, Issue, route, validate, uid, safe, modes, ref, type Policy } from '../src/model'
import { decode } from '../src/cards'
function setPolicy(s: ReturnType<typeof config>, p: Policy) {
  s.rules.overrides = [
    { group: 'project', defaultKey: 'portrait', policies: [{ key: 'portrait', policy: p }] }
  ]
}
test('默认仅已核实本人，群为空时允许已加入群，每个 Orca Bot 独立管控访问范围', () => {
  const s = config(),
    m = incoming(),
    x = incoming({ actor: 'colleague' })
  assert(allowed(s, m))
  assert(!allowed(s, x))
  s.rules.features[0].memberAccessMode = 'selected'
  s.rules.features[0].members.push('colleague')
  assert(allowed(s, x, s.rules.features[0]))
  assert(!allowed(s, x, s.rules.features[1]))
  s.rules.features[0].members = []
  assert(!allowed(s, x, s.rules.features[0]))
  s.rules.features[0].groups = ['another']
  s.rules.features[1].groups = ['another']
  assert(!allowed(s, m))
  assert(allowed(s, { ...m, dm: true }))
  s.identity.owner = ''
  assert(!allowed(s, x))
})
test('消息来源、租户、过期、伪 @ 静默拦截；同租户显式触发的权限/入口/别名拦截在补读前给出友好提示', async () => {
  const s = config()
  for (const feat of s.rules.features) {
    feat.groups = ['project']
    feat.dm = false
    feat.memberAccessMode = 'owner_only'
  }
  const f = fixture(s)
  for (const data of [
    { app: 'bad' },
    { tenant: 'bad' },
    { time: 1 },
    { at: false, text: '引用 @机器人 /销量' },
    { removed: true },
    { own: true }
  ])
    await f.engine.receive(incoming(data))
  await f.ticks(2)
  assert.equal(f.io.reads.length + f.bot.calls.length + f.io.sends.length + f.io.chatSends.length, 0)

  for (const data of [
    { dm: true },
    { room: 'wrong' },
    { actor: 'unknown' },
    { text: '/未知 你好' }
  ])
    await f.engine.receive(incoming(data))
  await f.ticks(2)
  assert.equal(f.io.reads.length + f.bot.calls.length, 0)
  assert.equal(f.io.sends.length, 3)
  assert.equal(f.io.chatSends.length, 1)
  assert(
    [...f.io.sends, ...f.io.chatSends].every(
      (x) => typeof x.body === 'string' && x.body.startsWith('⚠️ ')
    )
  )
})
test('显式别名 > 群默认 > 入口默认 > 唯一候选，显式目标不可用不回退', () => {
  const s = config()
  s.rules.overrides = [{ group: 'project', defaultKey: 'sales', policies: [] }]
  assert.equal(route(s, incoming({ text: '/画像 测试' })).feature?.key, 'portrait')
  assert.equal(route(s, incoming()).feature?.key, 'sales')
  assert.equal(route(s, incoming({ room: 'x' })).feature?.key, 'portrait')
  s.rules.features[1].enabled = false
  assert(route(s, incoming({ text: '/销量' })).stop)
  s.rules.fallback = ''
  assert.equal(route(s, incoming({ room: 'x' })).feature?.key, 'portrait')
})
test('禁止重复别名、双默认、越界历史、无确认绑定和重复分支', () => {
  const s = config()
  for (const n of [-1, 51, 1.5]) assert.throws(() => validate({ ...s.rules, history: n }))
  for (const n of [0, 10, 50]) assert.equal(validate({ ...s.rules, history: n }).history, n)
  assert.throws(() =>
    validate({ ...s.rules, features: s.rules.features.map((x) => ({ ...x, alias: '统计' })) })
  )
  setPolicy(s, { kind: 'new' })
  s.rules.overrides.push(s.rules.overrides[0])
  assert.throws(() => validate(s.rules))
  for (const p of [
    { kind: 'bind', chat: 'a', consent: false },
    {
      kind: 'branch',
      consent: true,
      source: 'base',
      anchor: 'm',
      date: '',
      preview: '',
      branches: ['a', 'a']
    },
    {
      kind: 'branch',
      consent: true,
      source: 'base',
      anchor: 'm',
      date: '',
      preview: '',
      branches: ['base']
    }
  ]) {
    setPolicy(s, p as Policy)
    assert.throws(() => validate(s.rules))
  }
})
test('并发重放同消息三次与事件重放均只执行一次', async () => {
  const f = fixture(),
    m = incoming()
  await Promise.all([m, m, { ...m, event: uid() }, { ...m, id: uid() }].map((x) => f.engine.receive(x)))
  await Promise.all([f.ticks(), f.ticks(), f.ticks()])
  await f.ticks()
  assert.equal(f.bot.calls.length, 1)
  assert.equal(f.io.reactions.length, 1)
  assert.equal(f.jobs()[0].stage, 'done')
})
test('两个首问并发创建不同子 Chat，首问不二次发送', async () => {
  const f = fixture()
  const start = f.bot.start.bind(f.bot)
  let current = 0,
    max = 0
  f.bot.start = async (...args) => {
    current++
    max = Math.max(max, current)
    await new Promise((res) => setTimeout(res, 15))
    current--
    return start(...args)
  }
  await Promise.all([f.engine.receive(incoming()), f.engine.receive(incoming({ text: '/销量 本周' }))])
  await f.ticks(3)
  assert.equal(max, 2)
  assert.deepEqual(
    f.bot.calls.map((x) => x.bot),
    ['portrait', 'sales']
  )
  assert(f.bot.calls.every((x) => !x.chat))
  assert.equal(new Set(Object.values(f.state().topics).map((t) => t.chat)).size, 2)
})
test('同根并发排队，实际 Thread、回复卡及重启均复用同一 Chat', async () => {
  const f = fixture(),
    m = incoming()
  await Promise.all([f.engine.receive(m), f.engine.receive(incoming({ root: m.id, at: false }))])
  await f.ticks()
  assert.equal(f.bot.calls.length, 1)
  await f.ticks(3)
  assert.equal(f.bot.calls.length, 2)
  const t = Object.values(f.state().topics)[0]
  assert.equal(t.chat, f.bot.calls[1].chat)
  const g = fixture(structuredClone(f.state()))
  await g.engine.recover()
  await g.engine.receive(incoming({ parent: f.io.sends[0].id, at: false, thread: t.thread }))
  await g.ticks(2)
  assert.equal(g.bot.calls[0].chat, t.chat)
  await g.engine.receive(incoming({ thread: t.thread, text: '/销量 对比' }))
  await g.ticks()
  assert.equal(g.bot.calls.length, 1)
  assert.match(String(g.io.sends.at(-1)?.body), /另开/)
})
test('私聊引用卡复用相同逻辑会话，独立新根不共享（话题隔离模式）', async () => {
  const s = config()
  s.rules.features.forEach((feat) => (feat.dmSessionMode = 'topic'))
  const f = fixture(s)
  await f.engine.receive(incoming({ dm: true, room: 'dm' }))
  await f.ticks(2)
  await f.engine.receive(incoming({ dm: true, room: 'dm', parent: f.io.sends[0].id }))
  await f.ticks(2)
  await f.engine.receive(incoming({ dm: true, room: 'dm' }))
  await f.ticks(2)
  assert(f.bot.calls[1].chat)
  assert.equal(f.bot.calls[2].chat, undefined)
  assert(f.io.sends.every((x) => x.m.dm && x.m.room === 'dm'))
  assert.equal(Object.keys(f.state().topics).length, 2)
})
test('路由冲突仅发起人可选，保留原问题和引用，双击只接受一次', async () => {
  const s = config()
  s.rules.fallback = ''
  s.rules.people = ['colleague']
  const f = fixture(s),
    m = incoming({ parent: 'ref' })
  await f.engine.receive(m)
  await f.ticks()
  assert.equal(f.io.reads.length, 0)
  const c = f.cards()[0]
  assert.equal(await f.engine.submit(pressed(c, { actor: 'colleague', pick: 1 })), false)
  const results = await Promise.all(
    Array.from({ length: 10 }, () => f.engine.submit(pressed(c, { pick: 1 })))
  )
  assert.equal(results.filter(Boolean).length, 1)
  await f.ticks(2)
  assert.equal(f.bot.calls[0].bot, 'sales')
  assert(f.bot.calls[0].text.includes(m.text))
  assert(f.io.reads.includes('ref'))
})
test('私有候选不公开，超时选择不执行', async () => {
  const s = config()
  s.rules.fallback = ''
  s.rules.features[1].public = false
  const f = fixture(s)
  await f.engine.receive(incoming())
  assert(!JSON.stringify(f.io.sends).includes('销量预测'))
  const c = f.cards()[0]
  c.expires = 1
  assert(!(await f.engine.submit(pressed(c, { pick: 0 }))))
  await f.ticks(2)
  assert(!f.bot.calls.length)
})
test('固定会话在 Bot 级可复用于私聊与群新话题，并保持串行与归属校验', async () => {
  const s = config()
  s.rules.features[0].policy = { kind: 'bind', chat: 'fixed-chat', consent: true }
  const f = fixture(s)
  await f.engine.receive(incoming({ dm: true, room: 'dm' }))
  await f.engine.receive(incoming({ dm: false, room: 'project' }))
  await f.ticks()
  assert.equal(f.bot.calls.length, 1)
  await f.ticks(3)
  assert.deepEqual(
    f.bot.calls.map((c) => c.chat),
    ['fixed-chat', 'fixed-chat']
  )
})
test('同信任范围绑定串行，禁止跨群复用', async () => {
  const s = config()
  setPolicy(s, { kind: 'bind', consent: true, chat: 'shared' })
  const f = fixture(s)
  await f.engine.receive(incoming())
  await f.engine.receive(incoming())
  await f.ticks()
  assert.equal(f.bot.calls.length, 1)
  await f.ticks(3)
  assert.deepEqual(
    f.bot.calls.map((c) => c.chat),
    ['shared', 'shared']
  )
  f.state().rules.overrides[0].group = 'other'
  await f.engine.receive(incoming({ room: 'other' }))
  await f.ticks(2)
  assert.equal(f.bot.calls.length, 2)
})
test('手动 Fork 池两个话题分别占用分支，耗尽暂停，未碰源会话', async () => {
  const s = config()
  setPolicy(s, {
    kind: 'branch',
    consent: true,
    source: 'base',
    anchor: 'm',
    date: '',
    preview: '',
    branches: ['a', 'b']
  })
  const f = fixture(s)
  await Promise.all(Array.from({ length: 3 }, () => f.engine.receive(incoming())))
  await f.ticks(2)
  assert.deepEqual(
    f.bot.calls.map((x) => x.chat),
    ['a', 'b']
  )
  assert(f.state().logs.some((l) => l.note.includes('暂无可用分支')))
})
test('关闭或归属不明的会话暂停，不改投 Home', async () => {
  const s = config()
  setPolicy(s, { kind: 'bind', consent: true, chat: 'closed' })
  const f = fixture(s)
  f.bot.verify = async () => {
    throw new Issue('不可用')
  }
  await f.engine.receive(incoming())
  await f.ticks(2)
  assert.equal(f.jobs()[0].stage, 'review')
  assert.equal(f.bot.calls.length, 0)
})
test('崩溃于创建中不能重发，已获回执时只核验与等结果', async () => {
  const f = fixture()
  await f.engine.receive(incoming())
  f.jobs()[0].stage = 'creating'
  const g = fixture(structuredClone(f.state()))
  await g.engine.recover()
  await g.ticks()
  assert.equal(g.jobs()[0].stage, 'review')
  assert(!g.bot.calls.length)
  f.jobs()[0].stage = 'verifying'
  Object.values(f.state().topics)[0].chat = 'pending'
  await f.engine.recover()
  await f.ticks(2)
  assert(!f.bot.calls.length)
  assert.equal(f.jobs()[0].stage, 'done')
})
test('断线延迟回推与重启补投不重新执行，沿用原话题和幂等键', async () => {
  const s = config()
  s.rules.features[0].mode = '简洁文本'
  const f = fixture(s),
    m = incoming()
  f.bot.status = { phase: '等待' }
  await f.engine.receive(m)
  await f.ticks(3)
  assert(!f.io.sends.length)
  let key = ''
  f.io.reply = async (m, b, k) => {
    key = k
    throw Error('timeout')
  }
  f.bot.status = { answer: '最终答复' }
  await f.ticks()
  assert.equal(f.jobs()[0].stage, 'outbox')
  const g = fixture(structuredClone(f.state()))
  g.jobs()[0].retry = 0
  await g.engine.recover()
  await g.ticks(2)
  assert(!g.bot.calls.length)
  assert.equal(g.io.sends[0].key, key)
  assert.equal(g.io.sends[0].m.id, m.id)
})
test('异步结果发送前复核白名单，移除后不会另发私聊', async () => {
  const f = fixture()
  await f.engine.receive(incoming())
  await f.ticks()
  f.state().rules.features[0].groups = ['other']
  await f.ticks(2)
  assert.equal(f.io.edits.length, 0)
  assert.equal(f.jobs()[0].stage, 'review')
  assert(f.io.sends.every((x) => !x.m.dm))
})
test('卡片更新被拒时只向原受众回落文本，含内部控制标签暂停，真密钥局部脱敏直出', async () => {
  const f = fixture()
  f.io.patch = async () => {
    throw new Issue('飞书接口未通过 · 1')
  }
  await f.engine.receive(incoming())
  await f.ticks(2)
  assert.equal(typeof f.io.sends.at(-1)!.body, 'string')
  f.bot.status = { answer: '<think>私密草稿</think>结论' }
  await f.engine.receive(incoming())
  await f.ticks(2)
  assert.equal(f.jobs()[1].stage, 'review')
  assert(!JSON.stringify(f.io.sends).includes('私密草稿'))
  assert(JSON.stringify(f.io.sends).includes('暂时无法处理'))
  assert(f.state().logs[0].note.includes('内部思考标签'))

  f.bot.status = { answer: '配置说明：key=sk-proj-aBcDeFgHiJkLmNoPqRsTuVwXyZ123456，请核对。' }
  await f.engine.receive(incoming())
  await f.ticks(2)
  assert.equal(f.jobs()[2].stage, 'done')
  const lastBody = String(f.io.sends.at(-1)!.body)
  assert(lastBody.includes('[已脱敏]'), lastBody)
  assert(!lastBody.includes('aBcDeFgHiJkLmNoPqRsTuVwXyZ123456'), lastBody)
  assert(f.state().logs[0].note.includes('回复已自动脱敏发送（命中：高熵密钥）'))
})
test('同一话题上一轮进入 review 后，不阻塞同话题后续追问继续执行', async () => {
  const f = fixture()
  f.bot.status = { answer: '<think>触发拦截</think>' }
  const first = incoming({ id: 'm_first', text: '首问' })
  await f.engine.receive(first)
  await f.ticks(3)
  assert.equal(f.jobs()[0].stage, 'review')
  const thread = f.io.sends[0].thread!

  f.bot.status = { answer: '已重新查询，这是结果。' }
  await f.engine.receive(
    incoming({ id: 'm_retry', root: first.id, parent: first.id, thread, at: false, text: '重新查询一下' })
  )
  await f.ticks(3)
  assert.equal(f.jobs()[1].stage, 'done')
  assert.equal(f.bot.calls.length, 2)
  assert(JSON.stringify([f.io.sends, f.io.edits]).includes('已重新查询，这是结果。'))
})
for (const mode of modes)
  test('展示模式 · ' + mode, async () => {
    const f = fixture()
    f.state().rules.features[0].mode = mode
    await f.engine.receive(incoming())
    await f.ticks(2)
    const out = JSON.stringify([f.io.sends, f.io.edits])
    assert(out.includes('口径一致'))
    if (mode === '简洁文本') assert.equal(typeof f.io.sends[0].body, 'string')
    if (mode === '分步折叠') assert(out.includes('collapsible_panel'))
    if (mode === '流式卡片') assert.equal(f.io.edits[0].id, f.io.sends[0].id)
  })
async function pending(dm = false) {
  const s = config()
  s.rules.features[0].memberAccessMode = 'selected'
  s.rules.features[0].members = ['colleague']
  s.rules.features[0].groupConfirmMode = 'group_authorized'
  s.rules.features[0].delegate = true
  const f = fixture(s)
  f.bot.status = { question }
  await f.engine.receive(incoming({ dm }))
  await f.ticks(2)
  return f
}
test('同群其他成员代答，40 次并发双击仅写一次，重读确认后原卡回执', async () => {
  const f = await pending(),
    c = f.cards()[0]
  f.bot.done = false
  const accepted = await Promise.all(
    Array.from({ length: 40 }, () => f.engine.submit(pressed(c, { actor: 'colleague' })))
  )
  assert.equal(accepted.filter(Boolean).length, 1)
  assert.equal(f.bot.answers.length, 1)
  await f.ticks()
  assert.equal(f.io.edits.filter((e) => e.id === c.card).length, 0)
  assert.match(JSON.stringify(f.io.edits.at(-1)?.body), /等待答复/)
  f.bot.done = true
  await f.ticks()
  assert.equal(f.io.edits.filter((e) => e.id === c.card).length, 1)
  assert.match(JSON.stringify(f.io.edits.at(-1)?.body), /已收到答复/)
  assert.equal(f.cards()[0].state, 'accepted')
  assert.equal(f.cards()[0].actor, 'colleague')
  assert(!(await f.engine.submit(pressed(c))))
})
test('事件冒名、错误租户、错线程、错群、错卡、空人、过期不写入', async () => {
  const f = await pending(),
    c = f.cards()[0]
  for (const bad of [
    { app: 'x' },
    { actor: '' },
    { actor: 'stranger' },
    { room: 'other' },
    { card: 'fake' },
    { thread: 'fake' },
    { tenant: 'other' },
    { dm: true },
    { token: uid() },
    { event: f.jobs()[0].input.event }
  ]) {
    assert(!(await f.engine.submit(pressed(c, bad))))
  }
  f.cards()[0].expires = 1
  assert(!(await f.engine.submit(pressed(c))))
  assert(!f.bot.answers.length)
})
test('移除点击者即时拒绝，其他人可以继续答复', async () => {
  const f = await pending(),
    c = f.cards()[0]
  f.state().rules.features[0].members = []
  assert(!(await f.engine.submit(pressed(c, { actor: 'colleague' }))))
  assert(await f.engine.submit(pressed(c)))
  assert.equal(f.bot.answers.length, 1)
})
test('私聊拒绝同名单其他人，版本变化不代写', async () => {
  const f = await pending(true),
    c = f.cards()[0]
  assert(!(await f.engine.submit(pressed(c, { actor: 'colleague', dm: true }))))
  f.bot.valid = false
  await f.engine.submit(pressed(c, { dm: true }))
  assert.equal(f.bot.answers.length, 0)
  assert.equal(f.cards()[0].state, 'closed')
})
test('单选、多选、自定义和引用卡片使用同一约束', async () => {
  const f = await pending(),
    c = f.cards()[0]
  assert.throws(() => decode(c, pressed(c, { form: { pick0: ['0', '1'] } })))
  c.q!.decisions[0].multi = true
  assert.equal(decode(c, pressed(c, { form: { pick0: ['0', '1'] } })), '1. 上周、本周')
  assert.throws(() => decode(c, pressed(c, { form: { pick0: ['1', '1'] } })))
  assert.equal(decode(c, pressed(c, { form: { custom0: '最近七天' } })), '1. 最近七天')
  await f.engine.receive(incoming({ actor: 'colleague', at: false, parent: c.card, text: '1,2' }))
  assert.deepEqual(f.bot.answers, ['1. 上周、本周'])
})
test('答复中断后重启只重读，不重写不复用卡片', async () => {
  const f = await pending(),
    c = f.cards()[0]
  await f.engine.submit(pressed(c))
  const g = fixture(structuredClone(f.state()))
  await g.engine.recover()
  assert(!(await g.engine.submit(pressed(c))))
  await g.ticks()
  assert.equal(g.bot.answers.length, 0)
  assert.equal(g.io.edits[0].id, c.card)
})
test('卡片自检仅本人真实回调且回执成功后记录', async () => {
  const f = fixture()
  await f.engine.receive(incoming({ text: '/测试按钮' }))
  const c = f.cards()[0]
  assert(!f.state().checks.callback)
  assert(!(await f.engine.submit(pressed(c, { quote: '模拟' }))))
  assert(await f.engine.submit(pressed(c)))
  assert(f.state().checks.callback)
  assert.equal(f.io.edits[0].id, c.card)
  assert(!f.bot.calls.length)
})
