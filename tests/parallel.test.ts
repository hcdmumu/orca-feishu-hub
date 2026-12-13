import test from 'node:test'
import assert from 'node:assert/strict'
import { Controller } from '../src/worker'
import { Accounts } from '../src/accounts'
import { credentialKey, registryKey } from '../src/store'
import { Bot, config, fixture, incoming, IO, pressed, question, testHost } from './fixture'
import { uid } from '../src/model'
import { message } from '../src/feishu'
import { fromBus } from '../src/profile'

async function lab() {
  const h = testHost(),
    account = new Accounts(h.host)
  await account.read()
  const keys = [uid(), uid(), uid()]
  const sessions: { app: string; notify: (s: string) => void; events: any; closed: number }[] = []
  const credentials = ['alpha', 'beta', 'gamma']
  const clients = new Map<string, IO>()
  for (const [i, key] of keys.entries()) {
    const state = config()
    const app = credentials[i]
    state.identity.app = app
    state.identity.self = 'self' + app
    state.rules.features[0].mode = '简洁文本'
    state.rules.history = 0
    await account.save(key, state)
    clients.set(app, new IO())
    h.secrets.set(credentialKey(key), 'test-only-' + app)
  }
  let resolvePause!: () => void
  const gate = new Promise<void>((resolve) => (resolvePause = resolve))
  const platform = {
    register: async () => {
      throw Error('unexpected')
    },
    create: (app: string) => clients.get(app) as any,
    connect: (app: string, secret: string, events: any, notify: (s: string) => void) => {
      assert.equal(secret, 'test-only-' + app)
      const record = { app, events, notify, closed: 0 }
      sessions.push(record)
      notify('在线')
      return () => {
        record.closed++
      }
    }
  }
  const make = async () => {
    const c = new Controller(h.host, new Bot() as any, platform)
    await c.init()
    return c
  }
  const c = await make()
  const call = (n: number, action: string, data: any = {}) =>
    c.handle(action, { scope: keys[n], ...data })
  const open = (n: number) => call(n, 'open', { exclusive: true })
  return { ...h, keys, clients, make, c, call, open, gate, resolvePause, sessions }
}
const emit = (app: string, id: string, mention: string) => ({
  schema: '2.0',
  header: { app_id: app, tenant_key: 'tenant', event_type: 'im.message.receive_v1', event_id: id },
  event: {
    sender: { sender_type: 'user', sender_id: { open_id: 'me' } },
    message: {
      message_id: id,
      chat_id: 'project',
      chat_type: 'group',
      message_type: 'text',
      content: JSON.stringify({ text: '@_user_1 统计' }),
      create_time: String(Date.now()),
      mentions: [{ key: '@_user_1', id: { open_id: 'self' + mention } }]
    }
  }
})
test('三台真实控制器并发启停、重连过期状态及延迟回调仅作用于原连接', async () => {
  const h = await lab()
  try {
    await Promise.all([0, 1, 2].map(h.open))
    const old = h.sessions.find((s) => s.app === 'alpha')!
    old.notify('重连中')
    assert.equal((await h.call(1, 'snapshot')).apps.filter((a: any) => a.online).length, 2)
    await h.call(0, 'close')
    await h.open(0)
    old.notify('在线')
    old.notify('连接失败')
    await old.events.invoke(emit('alpha', 'stale', 'alpha'), { needCheck: false })
    const current = h.sessions.at(-1)!
    await current.events.invoke(emit('alpha', 'cross', 'beta'), { needCheck: false })
    await current.events.invoke(emit('beta', 'forged', 'alpha'), { needCheck: false })
    assert.deepEqual((await h.call(0, 'snapshot')).jobs, [])
    assert.equal((await h.call(1, 'snapshot')).apps.filter((a: any) => a.online).length, 3)
    assert.equal(old.closed, 1)
    assert.equal(current.closed, 0)
    await assert.rejects(h.call(0, 'remove', { confirm: true }))
    await h.call(0, 'close')
    await h.call(0, 'remove', { confirm: true })
    await assert.rejects(h.call(0, 'open', { exclusive: true }))
    assert.equal((await h.call(1, 'snapshot')).apps.length, 2)
    assert(h.sessions.filter((x) => x.app !== 'alpha').every((s) => !s.closed))
  } finally {
    await h.c.shutdown()
  }
  assert(h.sessions.every((x) => x.closed === 1))
})
test('一台的群读取未返回时其他两台仍可并发连接和保存', async () => {
  const h = await lab()
  ;(h.clients.get('alpha') as any).list = async () => {
    await h.gate
    return []
  }
  const pending = h.call(0, 'groups')
  try {
    const independent = Promise.all([
      h.open(1),
      h.open(2),
      h.call(1, 'save', { rules: config().rules, revision: 0 })
    ])
    const timer = AbortSignal.timeout(1500)
    await Promise.race([
      independent,
      new Promise((_, reject) => timer.addEventListener('abort', () => reject(Error('blocked'))))
    ])
    assert.equal((await h.call(1, 'snapshot')).revision, 1)
    assert.equal(h.sessions.length, 2)
  } finally {
    h.resolvePause()
    await pending
    await h.c.shutdown()
  }
})
test('手动断开遇到大快照落盘失败也不自动恢复，其他应用照常恢复', async () => {
  const h = await lab()
  await Promise.all([h.open(0), h.open(1)])
  const set = h.host.storage.set
  h.host.storage.set = async (k: string, v: any) => {
    if (k === registryKey) throw Error('quota')
    await set(k, v)
  }
  await assert.rejects(h.call(0, 'close'), /已停止/)
  h.host.storage.set = set
  await h.c.shutdown()
  const next = await h.make()
  try {
    const { apps } = await next.handle('snapshot')
    assert.deepEqual(
      apps.map((a: any) => a.online),
      [false, true, false]
    )
  } finally {
    await next.shutdown()
  }
})
test('同一原卡、提问人和群不允许跨应用审批，撤销成员后原应用也需重新鉴权', async () => {
  const f = fixture()
  f.state().rules.features[0].delegate = true
  f.state().rules.features[0].members = ['colleague']
  f.bot.status = { question }
  await f.engine.receive(incoming())
  await f.ticks(2)
  const c = f.cards()[0]
  assert(c.type === 'ask')
  assert(!(await f.engine.submit(pressed(c, { app: 'other' }))))
  f.state().rules.features[0].members = []
  assert(!(await f.engine.submit(pressed(c, { actor: 'colleague' }))))
  assert.equal(f.bot.answers.length, 0)
  assert(await f.engine.submit(pressed(c)))
  assert.equal(f.bot.answers.length, 1)
})
test('同一话题显式提及别台时不作续问，数字前缀和富文本伪造提及无效', () => {
  const raw = emit('alpha', 'id', 'alpha')
  const sdk = { ...raw.header, ...raw.event }
  sdk.message.content = JSON.stringify({ text: '@_user_10 统计' })
  assert(!message(sdk, 'selfalpha'))
  sdk.message.message_type = 'post'
  sdk.message.content = JSON.stringify({
    content: [
      [
        { tag: 'at', user_id: '@_user_2' },
        { tag: 'text', text: '@_user_1' }
      ]
    ]
  })
  assert(!message(sdk, 'selfalpha'))
  assert(
    !fromBus(
      {
        type: 'im.message.receive_v1',
        sender_type: 'user',
        sender_id: 'me',
        chat_type: 'group',
        chat_id: 'project',
        message_id: 'm',
        event_id: 'e',
        mentions: [{ id: 'another' }]
      },
      config().identity,
      'project'
    )
  )
})
