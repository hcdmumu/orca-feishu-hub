import test from 'node:test'
import assert from 'node:assert/strict'
import { fixture, incoming, pressed, question, config, testHost, Bot } from './fixture'
import { Controller } from '../src/worker'
import { Engine } from '../src/engine'
import { Store } from '../src/store'
import { uid } from '../src/model'
test('原始申请人失去权限后同群其他获准成员仍可代答', async () => {
  const f = fixture()
  f.state().rules.features[0].memberAccessMode = 'selected'
  f.state().rules.features[0].members = ['colleague']
  f.state().rules.features[0].groupConfirmMode = 'group_authorized'
  f.state().rules.features[0].delegate = true
  f.bot.status = { question }
  await f.engine.receive(incoming({ actor: 'colleague' }))
  await f.ticks(2)
  await f.db.edit((s) => {
    s.rules.features[0].members = []
  })
  await f.ticks()
  assert.equal(f.jobs()[0].stage, 'asking')
  assert(await f.engine.submit(pressed(f.cards()[0])))
  assert.equal(f.bot.answers.length, 1)
})
test('停用绑定后已有卡片立即失效', async () => {
  const f = fixture()
  f.state().rules.relay = true
  f.bot.status = { question }
  await f.engine.receive(incoming())
  await f.ticks(2)
  f.state().rules.features[0].enabled = false
  assert(!(await f.engine.submit(pressed(f.cards()[0]))))
  await f.ticks()
  assert(!f.bot.answers.length)
})
test('Bot 暂停时禁止历史和附件读取', async () => {
  const f = fixture()
  f.bot.bots = async () => []
  await f.engine.receive(incoming({ parent: 'file' }))
  await f.ticks()
  assert(!f.io.reads.length)
  assert.equal(f.jobs()[0].stage, 'review')
})
test('未完成主人验证前忽略业务消息与卡片点击，私聊发码后立即处理正常业务', async () => {
  const { host } = testHost()
  let dispatcher: any,
    replied = 0
  const api = {
    identify: async () => ({ name: '示例', app: 'cli_fixture', tenant: 'tenant', self: 'robot' }),
    grants: async () => [],
    list: async () => [{ id: 'project', name: '测试群' }],
    react: async () => {},
    reply: async () => {
      replied++
      return { id: 'card', thread: 'th' }
    },
    patch: async () => {}
  }
  const c = new Controller(host, new Bot() as any, {
    create: () => api as any,
    connect: (_app, _key, d, changed) => {
      dispatcher = d
      changed('在线')
      return () => {}
    },
    register: () => {
      throw Error()
    }
  })
  const invoke = async (event: any, type = 'im.message.receive_v1') =>
    dispatcher.invoke(
      {
        schema: '2.0',
        header: { event_type: type, app_id: 'cli_fixture', tenant_key: 'tenant', event_id: uid() },
        event
      },
      { needCheck: false }
    )
  const sendGroup = async (text: string) =>
    invoke({
      sender: { sender_type: 'user', sender_id: { open_id: 'me' }, tenant_key: 'tenant' },
      message: {
        chat_id: 'project',
        message_id: uid(),
        chat_type: 'group',
        message_type: 'text',
        create_time: String(Date.now()),
        mentions: [{ key: '@_user_1', id: { open_id: 'robot' } }],
        content: JSON.stringify({ text: '@_user_1 ' + text })
      }
    })
  const sendDm = async (text: string) =>
    invoke({
      sender: { sender_type: 'user', sender_id: { open_id: 'me' }, tenant_key: 'tenant' },
      message: {
        chat_id: 'dm_room',
        message_id: uid(),
        chat_type: 'p2p',
        message_type: 'text',
        create_time: String(Date.now()),
        mentions: [],
        content: JSON.stringify({ text })
      }
    })
  try {
    await c.init()
    const { scope } = await c.handle('addApp')
    const bound = await c.handle('manual', { scope, app: 'cli_fixture', secret: 'test-fixture' })
    assert.equal(bound.status, '待验证主人')
    await c.handle('save', { scope, revision: bound.revision, rules: config().rules })
    // Before pairing, business messages are ignored
    await sendGroup('普通测试')
    assert.equal(Object.keys(c.s.jobs).length, 0)
    // DM with pairing code seamlessly promotes to online
    await sendDm(bound.pairing.code)
    assert.equal((await c.handle('snapshot', { scope })).status, '在线')
    // Next business message on the same connection is accepted immediately
    await sendGroup('正式消息')
    assert.equal(Object.keys(c.s.jobs).length, 1)
    assert.equal(replied, 0)
  } finally {
    await c.shutdown()
  }
})
test('系统密钥不可用时拒绝手动接入，不写明文', async () => {
  const { host, storage, secrets } = testHost()
  host.host.call = async () => ({ status: 'unavailable' })
  const c = new Controller(host)
  await c.init()
  const { scope } = await c.handle('addApp')
  await assert.rejects(c.handle('manual', { scope, app: 'cli_fixture', secret: 'local-test' }))
  assert.equal(storage.size + secrets.size, 0)
})
