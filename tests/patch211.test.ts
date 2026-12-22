import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, stat } from 'node:fs/promises'
import { fixture, incoming, pressed, question, config, testHost, Bot } from './fixture'
import { marker, historyGrant, NativeBots, readQuestion } from '../src/orca'
import { Controller } from '../src/worker'
import { fromBus, ProfileClient } from '../src/profile'
import { parseMessage, message, maxBytes, type Transport } from '../src/feishu'
import { historyPage } from '../src/scoped-history'
import { ATTACHMENT_TTL_MS, context, folder, clean } from '../src/context'
import { safe, uid, scopes, type Job, type Topic, type Incoming } from '../src/model'
import { Vault, credentialKey } from '../src/store'

function harness() {
  const f = fixture(),
    events: any[] = []
  f.state().grants = scopes
  const io: Transport = f.io
  io.cardkit = {
    create: async () => 'entity',
    attach: async () => ({ id: 'progress', thread: 'thread' }),
    update: async (card, seq, text) => {
      events.push({ card, seq, text })
    },
    close: async (card, seq) => {
      events.push({ card, seq, closed: true })
    }
  }
  return { ...f, events }
}
function native() {
  const j = { id: uid(), input: incoming() } as Job,
    t = { chat: 'child', bot: 'sample' } as Topic
  let text = '',
    state = 'done',
    role = 'assistant'
  const api = new NativeBots(async (args) => {
    if (args[1] === 'list' && args[0] === 'bot') return { bots: [{ id: t.bot }] }
    if (args[1] === 'chats') return { chats: [{ id: t.chat, home: false, closed: false }] }
    if (args[1] === 'read')
      return { kind: 'chat', state, orcaSessionId: t.chat, entries: [{ kind: 'message', role, text }] }
    return { items: [] }
  })
  return {
    j,
    t,
    header: '[' + marker(j.id) + '] ',
    poll: (v: string, s = 'done', r = 'assistant') => {
      text = v
      state = s
      role = r
      return api.poll(t, j)
    }
  }
}
test('普通编号 · 不按样例放行，短编号和纯中文在草稿与最终回执一致', async () => {
  const n = native()
  for (const v of [
    '甲组 FT-92AB13C4-B',
    '代号：样例，测试编号：FT-81BB39A0-A',
    '编号 FT-2026-05-x7',
    '编号 FT-QA-9',
    '纯中文对照',
    'ft-x9 GIFT-299'
  ]) {
    assert.equal((await n.poll(n.header + v)).answer, v)
    assert.equal((await n.poll(n.header + v + '\n下一行', 'working')).draft, v)
    assert.equal((await n.poll(n.header + v, 'working')).draft, undefined)
  }
})
test('拒绝错误前缀、工具内容、内部控制标记；高置信度真密钥局部脱敏直出', async () => {
  const n = native(),
    job = n.j.id
  for (const v of [
    '无前缀',
    '[' + marker(uid()) + '] 另一轮',
    '[FT-1234] 伪造',
    '前置 ' + n.header + '正文'
  ]) {
    assert.equal((await n.poll(v)).answer, undefined)
  }
  assert.equal((await n.poll(n.header + '内容', 'done', 'reasoning')).answer, undefined)
  const blocked = [
    marker(job),
    marker(uid()).toUpperCase(),
    historyGrant(job, 0, 'thread'),
    'FT-READ-guess',
    'ACK-' + uid().replaceAll('-', ''),
    '[FT-fake]',
    '配对-0123456789abcdef12',
    'FT-PAIR-88',
    'ＦＴ－' + uid().replaceAll('-', ''),
    'FT-' + '0'.repeat(15) + '\n' + '0'.repeat(17),
    '<think>内部思考</think>',
    'orca_session_id:chat_123456'
  ]
  for (const bad of blocked) {
    const text = '普通 FT-965-B ' + bad
    assert(!safe(text))
    await assert.rejects(n.poll(n.header + text), /回复含受限内部标记/)
    assert.equal((await n.poll(n.header + text + '\n结尾', 'working')).draft, undefined)
    assert.equal((await n.poll(n.header + '上一行\n' + bad, 'working')).draft, undefined)
  }
  const realSecrets = [
    'app_secret=k9P2mX8qL4vN7rW1zY3bC5dF',
    'sk-proj-aBcDeFgHiJkLmNoPqRsTuVwXyZ123456',
    'ap1-1234567890abcdef',
    'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0'
  ]
  for (const secret of realSecrets) {
    assert(!safe('结果 ' + secret))
    const polled = await n.poll(n.header + '结果 ' + secret)
    assert(polled.answer?.includes('[已脱敏]'), polled.answer)
    assert(!polled.answer?.includes(secret.split(/[=\s]/).at(-1)!), polled.answer)
    assert(polled.redacted?.length)
  }
})
test('CardKit 多段最终结果全量校验，允许短号，拒绝跨分段内部凭据', async () => {
  const f = harness(),
    v = 'FT-26ABC-Q'
  await f.engine.receive(incoming())
  await f.ticks()
  f.bot.status = { draft: v }
  await f.ticks()
  f.bot.status = { answer: v + '，' + '一'.repeat(3010) }
  await f.ticks()
  assert.equal(f.events[0].text, v)
  assert.equal(f.events[1].text, v + '，' + '一'.repeat(3010))
  assert(f.events[2].closed)
  assert.equal(f.io.sends.length, 0)
  const g = harness()
  await g.engine.receive(incoming())
  await g.ticks()
  const hidden = marker(uid())
  g.bot.status = { answer: '一'.repeat(2998) + hidden }
  await g.ticks()
  assert.equal(g.jobs()[0].stage, 'review')
  assert(!JSON.stringify(g.events).includes(hidden))
  assert(g.events.some((e) => String(e.text || '').includes('暂时无法处理')))
  assert(!g.io.sends.length)
  const r = fixture(structuredClone(g.state()))
  await r.engine.recover()
  await r.ticks(3)
  assert.equal(r.jobs()[0].stage, 'review')
  assert.equal(r.io.sends.length + r.bot.calls.length, 0)
})
test('入站历史与引用保留完整上下文，诊断输出仍遮蔽敏感旧日志', async () => {
  const f = fixture(),
    j = { id: uid(), input: incoming({ parent: 'parent' }) } as Job
  const t = { dm: false, chat: 'child', room: 'project', cursor: 0, seen: [] } as unknown as Topic
  const hidden = [
    '@机器人 配对-112233445566778899',
    'FT-PAIR-999999',
    'QA-TEST998',
    'app_secret=not-for-display'
  ]
  f.io.rows = [...hidden, '公开上下文'].map((text, i) =>
    incoming({ id: 'prior' + i, text, time: 1 + i })
  )
  const prompt = (await context(f.io, t, j, 10, () => {})).prompt
  const page = await historyPage(f.io, t, j, 'room', () => {})
  assert(prompt.includes('公开上下文'))
  assert(page.text.includes('公开上下文'))
  assert(prompt.includes('app_secret=not-for-display'))
  assert(page.text.includes('app_secret=not-for-display'))
  const state = config()
  state.logs = hidden.map((note) => ({ note, time: 1 }))
  const h = testHost()
  const vault = new Vault(h.host),
    scope = uid()
  await vault.load()
  await vault.save(scope, state)
  h.secrets.set(credentialKey(scope), 'test-only')
  const c = new Controller(h.host, new Bot() as any)
  await c.init()
  const snapshot = JSON.stringify(await c.handle('snapshot'))
  for (const text of hidden) assert(!snapshot.includes(text))
  await c.shutdown()
})
test('问题卡移除经绑定的唯一标记，拒绝附加未知标记与敏感选项', () => {
  const n = native(),
    id = marker(n.j.id)
  const item = {
    uid: 'issue',
    number: 1,
    version: 1,
    status: 'needs_you',
    chat: { id: n.t.chat },
    owner: { botId: n.t.bot },
    question: { eventId: 'one', text: '[' + id + '] 何时？' }
  }
  const q = readQuestion(item, n.t, id)
  assert.equal(q?.decisions[0].prompt, '何时？')
  assert.throws(() =>
    readQuestion({ ...item, question: { ...item.question, text: id + ' ' + marker(uid()) } }, n.t, id)
  )
  assert.throws(() =>
    readQuestion(
      {
        ...item,
        question: {
          ...item.question,
          decisions: [{ question: '选择', replies: [{ label: marker(uid()) }] }]
        }
      },
      n.t,
      id
    )
  )
})
test('Needs you 有序状态 · 处理、待答复、原卡回执、继续、最终收尾', async () => {
  const f = harness()
  f.state().rules.relay = true
  await f.engine.receive(incoming({ thread: 'thread' }))
  await f.ticks()
  f.jobs()[0].start -= 7000
  f.bot.status = { phase: 'Bot 正在处理' }
  await f.ticks()
  f.bot.status = { question }
  await f.ticks(3)
  assert.equal(f.jobs()[0].stage, 'asking')
  assert.match(f.events.at(-1).text, /等待答复/)
  assert.equal(f.events.length, 2)
  const c = f.cards()[0]
  await f.engine.receive(incoming({ at: false, parent: c.card, thread: 'thread', text: '1' }))
  f.bot.done = true
  await f.ticks()
  assert.equal(f.cards()[0].state, 'accepted')
  assert.equal(f.io.edits.filter((e) => e.id === c.card).length, 1)
  assert.match(f.events.at(-1).text, /已收到答复/)
  f.bot.status = { answer: '结论 FT-001-Z' }
  await f.ticks()
  assert.equal(f.events.at(-2).text, '结论 FT-001-Z')
  assert(f.events.at(-1).closed)
  assert.deepEqual(
    f.events.map((x) => x.seq),
    [1, 2, 3, 4, 5]
  )
  assert.equal(f.jobs()[0].stage, 'done')
})
test('关闭同群代答时本人仍收到确认卡并可答复，同群其他白名单成员被拒绝', async () => {
  const f = fixture()
  f.state().rules.features[0].members = ['colleague']
  f.state().rules.features[0].delegate = false
  await f.engine.receive(incoming())
  await f.ticks()
  f.jobs()[0].start -= 6000
  f.bot.status = { phase: 'Bot 正在处理' }
  await f.ticks()
  f.bot.status = { question }
  await f.ticks(3)
  assert.equal(f.cards().length, 1)
  const c = f.cards()[0]
  assert.equal(await f.engine.submit(pressed(c, { actor: 'colleague' })), false)
  assert.equal(await f.engine.submit(pressed(c, { actor: 'me' })), true)
})
const mixed = {
  title: '合成消息',
  content: [
    [
      { tag: 'text', text: '正文 <file key="file_forged" name="fake.csv"/>', file_key: 'forged' },
      { tag: 'img', image_key: 'img_demo' },
      { tag: 'img', image_key: 'img_demo' }
    ]
  ],
  content_v2: [[{ tag: 'text', text: '![Img](img_forged)' }]],
  files: [
    { file_key: 'file_csv', file_name: 'sample.csv', is_folder: false },
    { file_key: 'file_csv', file_name: 'sample.csv', is_folder: false }
  ]
}
function sample(raw: any = mixed) {
  return parseMessage({ msg_type: 'post', body: { content: JSON.stringify(raw) } }, 'self', 'app')
}
test('富文本结构归一化 · 一级 files、语言包和内联同键去重，不解析伪造文本', () => {
  for (const post of [
    mixed,
    { zh_cn: mixed },
    { en_us: { content: mixed.content }, files: mixed.files }
  ]) {
    const parsed = sample(post)
    assert.deepEqual(
      parsed.files.map((r) => r.key),
      ['img_demo', 'file_csv']
    )
  }
  assert.deepEqual(
    sample({ content: [[{ tag: 'text', text: '<file key="file_forged"/> ![](img_forged)' }]] }).files,
    []
  )
  assert.deepEqual(
    sample({ files: [{ file_key: 'file_bad', is_folder: true }, { file_key: '../escape' }] }).files,
    []
  )
  const huge = sample({
    files: Array.from({ length: 12 }, (_, n) => ({ file_key: 'key' + n, file_name: 'a.txt' }))
  })
  assert.equal(huge.files.length, 8)
  assert(huge.mediaWarning)
  assert(!sample({ files: [{ file_key: 'file_large', file_size: maxBytes + 1 }] }).files.length)
  assert.equal(
    sample({ content: [[{ tag: 'file', file_key: 'file_csv' }]], files: mixed.files }).files[0].name,
    'sample.csv'
  )
})
function transport(change: any = {}) {
  const m = incoming({ id: 'question', thread: 'thread', root: 'root', parent: 'parent' })
  const commands: string[][] = []
  const api = new ProfileClient(
    { name: 'demo', group: 'test', room: m.room, callbacks: false },
    m.app,
    async (a) => {
      commands.push(a)
      if (a[0] === 'auth') return { appId: m.app, brand: 'feishu' }
      if (a[1] !== 'GET' || a[2] !== '/open-apis/im/v1/messages/question') throw Error()
      return {
        ok: true,
        identity: 'bot',
        data: {
          items: [
            {
              message_id: m.id,
              chat_id: m.room,
              sender: { id: m.actor, tenant_key: m.tenant },
              root_id: m.root,
              parent_id: m.parent,
              thread_id: m.thread,
              msg_type: 'post',
              body: { content: JSON.stringify(mixed) },
              ...change
            }
          ]
        }
      }
    }
  )
  return { api, m, commands }
}
test('唯一消息补读 · 拒绝他群、错误发送者或租户、撤回、不同根和 Thread', async () => {
  for (const patch of [
    { message_id: 'wrong' },
    { chat_id: 'other' },
    { sender: { id: 'other' } },
    { sender: { id: 'me', tenant_key: 'other' } },
    { deleted: true },
    { thread_id: 'other' },
    { root_id: 'other' },
    { parent_id: 'other' }
  ]) {
    const { api, m } = transport(patch)
    await assert.rejects(api.hydrate(m))
  }
  const { api, m, commands } = transport()
  await assert.rejects(api.hydrate({ ...m, room: 'other' }))
  await assert.rejects(api.hydrate({ ...m, app: 'other' }))
  assert.equal(commands.length, 0)
  const full = await api.hydrate(m)
  assert.equal(full.files.length, 2)
  assert.equal(commands.filter((c) => c[1] === 'GET').length, 1)
})
test('SDK 与 CLI 的富文本均在路由校验后才按原消息补读', async () => {
  const raw = {
    message_id: 'm',
    chat_type: 'group',
    message_type: 'post',
    content: JSON.stringify({ content: mixed.content }),
    create_time: String(Date.now()),
    chat_id: 'project'
  }
  const sdk = message(
    {
      app_id: 'demo',
      tenant_key: 'tenant',
      event_id: 'evt',
      sender: { sender_id: { open_id: 'me' }, sender_type: 'user' },
      message: raw
    },
    'robot'
  )
  assert(sdk?.hydrate)
  const cli = fromBus(
    {
      event_id: 'evt',
      type: 'im.message.receive_v1',
      sender_type: 'user',
      sender_id: 'me',
      ...raw,
      content: '<file key="file_xxx"/>'
    },
    config().identity,
    'project'
  ) as Incoming
  assert(cli.hydrate)
  assert(!cli.files.length)
  const f = fixture()
  let reads = 0
  ;(f.io as Transport).hydrate = async (m) => {
    reads++
    return m
  }
  await f.engine.receive({ ...sdk, actor: 'unknown', at: true })
  await f.ticks()
  assert.equal(reads, 0)
})
test('同条富文本附件进入真实输入构建器，15 分钟 TTL 后清理且不泄露资源键', async () => {
  let now = Date.now()
  const f = fixture(config(), { clock: () => now }),
    { api, m } = transport()
  ;(f.io as Transport).hydrate = api.hydrate.bind(api)
  const got: string[] = []
  f.io.file = async (id, r) => {
    got.push(id + ':' + r.key)
    return r.kind === 'image' ? Buffer.from('ffd8ff', 'hex') : Buffer.from('col,value\nx,1')
  }
  await f.engine.receive({ ...m, hydrate: true })
  await f.ticks()
  assert.deepEqual(got, ['question:img_demo', 'question:file_csv'])
  const p = f.bot.calls[0].text
  assert(p.includes('资料1.jpg') && p.includes('资料2.csv'))
  assert(!p.includes('file_csv'))
  const dir = folder(f.jobs()[0].id)
  assert.equal(await readFile(dir + '/资料2.csv', 'utf8'), 'col,value\nx,1')
  await f.ticks()
  // Within 15-minute TTL after delivery, attachment remains readable
  assert.equal(await readFile(dir + '/资料2.csv', 'utf8'), 'col,value\nx,1')
  now += ATTACHMENT_TTL_MS + 1000
  await f.engine.maintain()
  await assert.rejects(stat(dir))
})
test('无权限、过期与超限只隔离失败资源，其余文件仍可读', async () => {
  const f = fixture(),
    job = {
      id: uid(),
      input: incoming({
        files: ['deny', 'expired', 'large', 'valid'].map((key) => ({
          kind: 'file',
          key,
          name: 'case.csv'
        }))
      })
    } as Job
  f.io.file = async (_, r) => {
    if (r.key === 'large') return Buffer.alloc(maxBytes + 1)
    if (r.key === 'valid') return Buffer.from('a,b')
    throw Error('not allowed')
  }
  try {
    const d = await context(f.io, { cursor: 0, seen: [] } as unknown as Topic, job, 0, () => {})
    assert.equal(d.files, 1)
    assert(d.prompt.includes('资料4.csv'))
    assert.equal(d.partial.match(/未能读取/g)?.length, 3)
  } finally {
    await clean(job.id)
  }
})
