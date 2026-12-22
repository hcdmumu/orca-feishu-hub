import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, stat, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { Engine } from '../src/engine'
import { Issue, scopes, uid, type Job, type Topic } from '../src/model'
import { Feishu, type Transport } from '../src/feishu'
import { NativeBots, historyGrant, marker } from '../src/orca'
import { historyPage } from '../src/scoped-history'
import { preview } from '../src/images'
import { folder, clean } from '../src/context'
import { fixture, incoming } from './fixture'
function stream() {
  const f = fixture(),
    events: any[] = []
  f.state().grants = scopes
  const io: Transport = f.io
  io.cardkit = {
    create: async (title, text) => {
      events.push(['create', title, text])
      return 'card'
    },
    attach: async (m, id, key) => {
      events.push(['attach', m.id, id, key])
      return { id: 'reply', thread: 'th' }
    },
    update: async (id, seq, text) => {
      events.push(['update', id, seq, text])
    },
    close: async (id, seq, summary) => {
      events.push(['close', id, seq, summary])
    }
  }
  return { ...f, events, kit: io.cardkit }
}
test('CardKit 原群回复单卡、按序真实阶段与可用正文、相同更新去重和最终收尾', async () => {
  const f = stream(),
    m = incoming()
  await f.engine.receive(m)
  await f.ticks()
  f.jobs()[0].start -= 6000
  f.bot.status = { phase: '正在核对' }
  await f.ticks(2)
  f.bot.status = { draft: '已核对第一项' }
  await f.ticks(2)
  f.bot.status = { answer: '已核对第一项与第二项' }
  await f.ticks(2)
  assert.equal(f.events[1][1], m.id)
  assert.deepEqual(f.events.slice(2), [
    ['update', 'card', 1, '正在核对'],
    ['update', 'card', 2, '已核对第一项'],
    ['update', 'card', 3, '已核对第一项与第二项'],
    ['close', 'card', 4, '已核对第一项与第二项']
  ])
  assert.equal(f.jobs()[0].stage, 'done')
  assert(f.state().checks.stream)
  assert.equal(f.io.sends.length + f.io.edits.length, 0)
})
test('CardKit 创建受限回普通卡，更新受限回 PATCH，仍失败只回同一话题文本', async () => {
  const a = stream()
  a.kit.create = async () => {
    throw new Issue('飞书接口未通过 · 403')
  }
  await a.engine.receive(incoming())
  await a.ticks(2)
  assert.equal(a.io.sends.length, 1)
  assert.equal(a.io.edits.length, 1)
  const b = stream(),
    m = incoming()
  b.kit.update = async () => {
    throw new Issue('飞书接口未通过 · 403')
  }
  b.io.patch = async () => {
    throw new Issue('飞书接口未通过 · 403')
  }
  await b.engine.receive(m)
  await b.ticks(2)
  assert.equal(b.io.sends.length, 1)
  assert.equal(b.io.sends[0].m.id, m.id)
  assert.equal(typeof b.io.sends[0].body, 'string')
})
test('CardKit 重建任务沿用原卡和序号，不重发首问', async () => {
  const f = stream()
  await f.engine.receive(incoming())
  await f.ticks()
  f.bot.status = { draft: '已核对' }
  await f.ticks()
  const g = fixture(structuredClone(f.state()))
  const io: Transport = g.io
  io.cardkit = f.kit
  await g.engine.recover()
  await g.ticks(2)
  assert(!g.bot.calls.length)
  assert.deepEqual(f.events.at(-1), ['close', 'card', 3, '已核对，口径一致。'])
})
test('CardKit HTTP 契约 · POST 创建、引用 card_id、PUT 正文、PATCH settings', async () => {
  const calls: any[] = []
  const io = new Feishu('demo', 'test', async (u, i) => {
    const path = new URL(String(u)).pathname,
      body = JSON.parse(String(i?.body))
    if (path.includes('access_token'))
      return Response.json({ code: 0, tenant_access_token: 'fake', expire: 3600 })
    calls.push([path, i?.method, body])
    return Response.json({ code: 0, data: { card_id: 'card', message_id: 'reply', chat_id: 'project' } })
  })
  const k = io.cardkit,
    c = await k.create('示例助手 · 话题', '接收')
  await k.attach(incoming({ id: 'msg' }), c, 'key')
  await k.update(c, 1, '已核对')
  await k.close(c, 2, '已核对结果')
  assert.deepEqual(
    calls.map((c) => c[1]),
    ['POST', 'POST', 'PUT', 'PATCH']
  )
  assert.equal(JSON.parse(calls[0][2].data).config.streaming_mode, true)
  assert.deepEqual(JSON.parse(calls[1][2].content), { type: 'card', data: { card_id: 'card' } })
  assert(calls[1][2].reply_in_thread)
  assert(calls[2][0].endsWith('/elements/body/content'))
  assert.equal(calls[2][2].sequence, 1)
  const settings = JSON.parse(calls[3][2].settings)
  assert.equal(settings.config.streaming_mode, false)
  assert.equal(settings.config.summary.content, '已核对结果')
})
test('原生读取仅转发有本轮标记的已闭合正文行，禁止内部推理与密钥', async () => {
  const f = fixture()
  await f.engine.receive(incoming())
  await f.ticks()
  const j = f.jobs()[0]
  delete j.request
  const t = Object.values(f.state().topics)[0]
  let text = '[' + marker(j.id) + '] 第一行\n未完成',
    role = 'assistant',
    state = 'working'
  const bot = new NativeBots(async (a) => {
    if (a[1] === 'list' && a[0] === 'bot') return { bots: [{ id: 'portrait' }] }
    if (a[1] === 'chats') return { chats: [{ id: t.chat, home: false, closed: false }] }
    if (a[1] === 'read')
      return { kind: 'chat', orcaSessionId: t.chat, state, entries: [{ kind: 'message', role, text }] }
    return { items: [] }
  })
  assert.equal((await bot.poll(t, j)).draft, '第一行')
  role = 'reasoning'
  assert(!(await bot.poll(t, j)).draft)
  role = 'assistant'
  text = '[' + marker(j.id) + '] <think>内部推理</think>\nx'
  assert(!(await bot.poll(t, j)).draft)
  text = '[' + marker(j.id) + '] sk-proj-aBcDeFgHiJkLmNoPqRsTuVwXyZ123456\nx'
  assert.equal((await bot.poll(t, j)).draft, '[已脱敏]')
  state = 'done'
  text = historyGrant(j.id, 0, 'room')
  assert.equal((await bot.poll(t, j)).history, 'room')
  text = historyGrant('other', 0, 'room')
  assert(!(await bot.poll(t, j)).history)
})
test('按需补读限同一请求、同一群和 Chat，两次上限、窗口前移、句柄轮换', async () => {
  const f = fixture(),
    m = incoming({ thread: 'topic' })
  await f.engine.receive(m)
  await f.ticks()
  const j = f.jobs()[0],
    t = Object.values(f.state().topics)[0]
  assert(f.bot.calls[0].text.includes(historyGrant(j.id, 0, 'thread')))
  f.io.rows = [
    incoming({ thread: 'topic', time: m.time - 10, text: '更早资料' }),
    incoming({ thread: 'other', time: m.time - 9, text: '不相关' }),
    incoming({ thread: 'topic', time: m.time + 9, text: '下一轮' })
  ]
  f.bot.status = { history: 'thread' }
  await f.ticks()
  assert.equal(f.bot.calls[1].chat, t.chat)
  assert(f.bot.calls[1].text.includes('更早资料'))
  assert(!f.bot.calls[1].text.includes('不相关'))
  assert(!f.bot.calls[1].text.includes('下一轮'))
  assert(f.bot.calls[1].text.includes(historyGrant(j.id, 1, 'thread')))
  await f.ticks()
  assert(!f.bot.calls[2].text.includes('更早资料'))
  await f.ticks()
  assert.equal(f.bot.calls.length, 3)
  assert.equal(f.jobs()[0].stage, 'review')
  await assert.rejects(historyPage(f.io, { ...t, room: 'wrong' }, j, 'room', () => {}))
  await assert.rejects(historyPage(f.io, t, { ...j, input: { ...m, dm: true } }, 'room', () => {}))
})
test('补读过程中撤销权限，历史不送入模型', async () => {
  const f = fixture()
  await f.engine.receive(incoming())
  await f.ticks()
  f.bot.status = { history: 'room' }
  f.io.history = async () => {
    await f.db.edit((s) => {
      s.rules.features[0].groups = ['other']
    })
    return [incoming({ text: '不能传出', time: 1 })]
  }
  await f.ticks()
  assert.equal(f.bot.calls.length, 1)
  assert.equal(f.jobs()[0].stage, 'review')
})
test('真实 macOS sips 大图缩放，长边不超过 2048、原图无修改、私有目录清理', async () => {
  const { PNG } = createRequire(import.meta.url)('pngjs')
  const id = uid(),
    dir = folder(id)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  try {
    const p = join(dir, 'image.png'),
      src = new PNG({ width: 4096, height: 320 })
    src.data.fill(180)
    const pixels = PNG.sync.write(src)
    await writeFile(p, pixels, { mode: 0o600 })
    const small = await preview(p, () => {})
    assert(small)
    assert.deepEqual(await readFile(p), pixels)
    const resized = PNG.sync.read(await readFile(small))
    assert.equal(resized.width, 2048)
    assert.equal(resized.height, 160)
    assert.equal((await stat(small)).mode & 511, 384)
    await assert.rejects(
      preview(p, () => {
        throw new Issue('无权')
      })
    )
  } finally {
    await clean(id)
  }
  await assert.rejects(stat(dir))
})
