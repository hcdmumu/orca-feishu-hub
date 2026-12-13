import test from 'node:test'
import assert from 'node:assert/strict'
import { fixture, incoming, config, pressed, question, IO, Bot } from './fixture'
import { Store } from '../src/store'
import { Engine } from '../src/engine'
import { LostReceipt, NativeBots } from '../src/orca'
import { Issue, uid, type Job } from '../src/model'
test('未知首问仅在 request-show 返回已完成且身份一致时按原键重放', async () => {
  let mode = 'absent'
  const sent: string[][] = []
  const bot = new NativeBots(
    async (args) => {
      if (args[1] === 'request-show')
        return { state: mode, method: 'orchestration.send', requestId: 'req-test' }
      if (args[1] === 'list') return { bots: [{ id: 'portrait' }] }
      sent.push(args)
      return { message: { id: 'msg', to_handle: 'orca_session_id:child' } }
    },
    async () => 'plugin:feishu-topics'
  )
  const replay = { key: 'req-test', text: 'test', terminal: 'plugin:feishu-topics' }
  await assert.rejects(bot.start('portrait', undefined, 'test', 'q', undefined, replay))
  mode = 'completed'
  await assert.rejects(
    bot.start('portrait', undefined, 'test', 'q', undefined, { ...replay, terminal: 'term_another' })
  )
  assert.equal(sent.length, 0)
  const r = await bot.start('portrait', undefined, 'test', 'q', undefined, replay)
  assert.equal(r.chat, 'child')
  assert.deepEqual(sent[0].slice(-2), ['--retry-request', 'req-test'])
})
test('首问丢失回执并重启，保留同一请求体和 ID，不重新拉取上下文', async () => {
  const f = fixture()
  let original = ''
  f.bot.start = async (b, c, text) => {
    original = text
    throw new LostReceipt('req-test', 'plugin:feishu-topics')
  }
  await f.engine.receive(incoming())
  await f.ticks()
  assert.equal(f.jobs()[0].stage, 'recovering')
  const g = fixture(structuredClone(f.state()))
  await g.engine.recover()
  g.jobs()[0].retry = 0
  const bot = new NativeBots(
    async (a, b) => {
      if (a[1] === 'request-show')
        return { state: 'completed', method: 'orchestration.send', requestId: 'req-test' }
      if (a[1] === 'list') return { bots: [{ id: 'portrait' }] }
      if (a[1] === 'chats') return { chats: [{ id: 'child', home: false, closed: false }] }
      assert.equal(b, original)
      assert.equal(a.at(-1), 'req-test')
      return { message: { id: 'm', to_handle: 'orca_session_id:child' } }
    },
    async () => 'plugin:feishu-topics'
  )
  const engine = new Engine(g.db, bot, g.io)
  await engine.tick()
  assert.equal(g.jobs()[0].stage, 'running')
  assert(!g.jobs()[0].replay)
  assert(!g.io.reads.length)
})
test('撤销与等待重读同时发生，在最终发送前拒绝代答', async () => {
  const f = fixture()
  f.state().rules.features[0].members = ['colleague']
  f.state().rules.features[0].delegate = true
  f.bot.status = { question }
  await f.engine.receive(incoming())
  await f.ticks(2)
  f.bot.current = async () => {
    await f.db.edit((s) => {
      s.rules.features[0].members = []
    })
    return true
  }
  await f.engine.submit(pressed(f.cards()[0], { actor: 'colleague' }))
  assert(!f.bot.answers.length)
  assert.equal(f.cards()[0].state, 'open')
})
test('回执 PATCH 失败可单独修复，已确认写入绝不重做', async () => {
  const f = fixture()
  f.state().rules.relay = true
  f.bot.status = { question }
  await f.engine.receive(incoming())
  await f.ticks(2)
  await f.engine.submit(pressed(f.cards()[0]))
  const patch = f.io.patch.bind(f.io)
  f.io.patch = async () => {
    throw Error()
  }
  await f.ticks()
  assert(!f.cards()[0].sent)
  f.io.patch = patch
  await f.engine.maintain()
  await f.engine.maintain()
  assert.equal(f.io.edits.filter((e) => e.id === f.cards()[0].card).length, 1)
  assert.equal(f.bot.answers.length, 1)
  assert(f.cards()[0].sent)
})
test('多个线程别名冲突不凭时间猜测', async () => {
  const f = fixture()
  await f.engine.receive(incoming())
  await f.engine.receive(incoming())
  await f.ticks(2)
  const [first, second] = f.io.sends
  await f.engine.receive(
    incoming({ thread: 'th-' + first.m.id, parent: second.id, root: first.m.id, at: false } as any)
  )
  await f.ticks(2)
  assert.equal(f.bot.calls.length, 2)
  assert(f.state().logs[0].note.includes('冲突'))
})
test('分支前撤销权限不调用原生发件命令', async () => {
  const commands: string[][] = []
  const bot = new NativeBots(
    async (a) => {
      commands.push(a)
      return { bots: [{ id: 'demo' }] }
    },
    async () => 'plugin:feishu-topics'
  )
  await assert.rejects(
    bot.start('demo', undefined, 'test', 'id', () => {
      throw new Issue('权限变化')
    })
  )
  assert.deepEqual(
    commands.map((c) => c[1]),
    ['list']
  )
})
test('同一写入队列并发 100 次提交不会丢状态', async () => {
  const db = new Store(config(), async () => {})
  await Promise.all(
    Array.from({ length: 100 }, () =>
      db.edit((s) => {
        s.revision++
      })
    )
  )
  assert.equal(db.state.revision, 100)
})
