import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Consumers, ProfileClient, fromBus, type ProfileRun } from '../src/profile'
import { addons, callbackName, eventName, scopeDiff, scopes, uid, type Incoming } from '../src/model'
import { Controller } from '../src/worker'
import { Bot, testHost, config, incoming } from './fixture'
import { click } from '../src/feishu'
import { NativeBots } from '../src/orca'
const group = '测试群',
  name = 'yebot',
  robot = '测试助手'
const sample = scopes
  .filter((x) => !['im:chat:readonly', 'im:chat.group_info:readonly'].includes(x))
  .concat('im:message', 'im:message:update')
const tick = () => new Promise((resolve) => setImmediate(resolve))
function isolated() {
  const a = {
    identity: 'cli_fixture',
    duplicate: false,
    roster: 'cli_fixture',
    running: false,
    app: 'cli_fixture',
    room: 'oc_sample'
  }
  const calls: string[][] = []
  const run: ProfileRun = async (args, input, cwd) => {
    calls.push(args)
    const get = (k: string) => args[args.indexOf(k) + 1]
    assert.equal(get('--profile'), name)
    assert(
      !args.includes('use') &&
        !args.includes('init') &&
        !args.includes('--yes') &&
        !args.includes('stop')
    )
    if (args[0] === 'auth') return { appId: a.identity, brand: 'feishu' }
    if (args[0] === 'event')
      return {
        apps: [{ app_id: a.app, status: a.running ? 'running' : 'not_running', running: a.running }]
      }
    assert.equal(get('--as'), 'bot')
    const ok = (data: any) => ({ ok: true, identity: 'bot', data })
    if (args[1] === '+chat-search')
      return ok({ chats: Array(a.duplicate ? 2 : 1).fill({ chat_id: a.room, name: group }) })
    if (args[1] === '+chat-members-list')
      return ok({
        chat_id: a.room,
        bots: [{ app_id: a.roster, member_id: 'self' }],
        users: [{ member_id: 'member', name: '示例成员' }]
      })
    const path = args[2]
    if (path.endsWith('/bot/v3/info')) return ok({ open_id: 'self', app_name: robot })
    if (path.endsWith('/tenant/query')) return ok({ tenant: { tenant_key: 'tenant' } })
    if (path.endsWith('/scopes'))
      return ok({ scopes: sample.map((scope_name) => ({ scope_name, grant_status: 1 })) })
    if (path.endsWith('/chats/' + a.room)) return ok({ name: group, chat_id: a.room })
    if (path.endsWith('/messages'))
      return ok({
        items: [
          {
            message_id: 'earlier',
            chat_id: a.room,
            msg_type: 'text',
            create_time: '500',
            body: { content: '{"text":"历史"}' }
          }
        ]
      })
    if (path.endsWith('/messages/item'))
      return ok({
        items: [
          {
            message_id: 'item',
            chat_id: a.room,
            sender: { id: 'me', tenant_key: 'tenant' },
            msg_type: 'image',
            create_time: '600',
            body: { content: '{"image_key":"image"}' }
          }
        ]
      })
    if (path.includes('/resources/')) {
      assert.equal(get('--output'), 'media.bin')
      await writeFile(join(cwd!, 'media.bin'), 'content')
      return ok({})
    }
    if (path.endsWith('/reply')) {
      assert.equal(get('--data'), '-')
      assert.equal(JSON.parse(String(input)).reply_in_thread, true)
      return ok({ message_id: 'response', chat_id: a.room })
    }
    if (path.endsWith('/messages/response') && args[1] === 'PATCH') return ok({})
    throw Error('unexpected API')
  }
  return { a, run, calls, open: () => ProfileClient.resolve(name, group, robot, true, run) }
}
function pipe() {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    stdin: new PassThrough()
  })
  return child
}
const raw = (data: any = {}) => ({
  chat_id: 'oc_sample',
  event_id: uid(),
  message_id: 'item',
  sender_id: 'me',
  sender_type: 'user',
  chat_type: 'group',
  type: eventName,
  message_type: 'text',
  create_time: Date.now().toString(),
  mentions: [{ id: 'self', name: robot, key: '@_user_1' }],
  content: '@' + robot + ' /销量 周报',
  ...data
})
test('真实权限组合回归 · 两个逐字缺项已由群读取覆盖，实测状态单列，申请表仍为 12 项', () => {
  const d = scopeDiff(sample)
  assert.equal(d.literal?.length, 2)
  assert.deepEqual(d.missing, [])
  assert.equal(d.covered['im:chat:readonly'], '已有群读取权限')
  assert.equal(
    scopeDiff(sample, { groupSearch: 1, groupDetail: 1 }).covered['im:chat.group_info:readonly'],
    '群能力已验证'
  )
  assert.deepEqual(scopeDiff([...sample.filter((v) => v !== 'im:chat:read')]).missing, [
    'im:chat:read',
    'im:chat:readonly',
    'im:chat.group_info:readonly'
  ])
  assert.equal(addons.scopes.tenant.length, 12)
  assert(!addons.scopes.tenant.includes('im:message'))
})
test('命名配置 · 显式身份、群归属、限定成员与历史、回复、原卡更新、消息和文件', async () => {
  const f = isolated(),
    { client, who } = await f.open()
  assert.equal(client.app, f.a.app)
  assert.equal(who.self, 'self')
  assert(!f.calls.some((a) => a.includes('consume')))
  assert.deepEqual(await client.grants(), sample)
  assert.deepEqual(await client.list(), [{ id: f.a.room, name: group }])
  assert.equal((await client.list(f.a.room))[0].id, 'member')
  await assert.rejects(client.list('another'))
  const m = incoming({ id: 'item', room: f.a.room, app: client.app })
  assert.equal((await client.history(m, false, 0, 10))[0].text, '历史')
  assert.equal((await client.hydrate(m)).files[0].key, 'image')
  assert.equal(
    (await client.file('item', { kind: 'file', key: 'resource', name: 'demo.txt' })).toString(),
    'content'
  )
  await client.reply(m, '仅测试', 'uuid')
  await client.patch('response', {} as any)
  assert(!JSON.stringify(f.calls).includes('仅测试'))
  assert(
    !f.calls.some((a) => a.includes('user') && a.includes('--as') && a[a.indexOf('--as') + 1] === 'user')
  )
})
test('命名配置 · 身份漂移、重名群、冒名成员和已有总线均拒绝', async () => {
  const f = isolated()
  f.a.duplicate = true
  await assert.rejects(f.open())
  f.a.duplicate = false
  f.a.roster = 'another'
  await assert.rejects(f.open())
  f.a.roster = f.a.app
  const { client } = await f.open()
  await client.busReady()
  f.a.running = true
  await assert.rejects(client.busReady())
  f.a.identity = 'cli_other'
  await assert.rejects(client.reply(incoming(), 'no', 'key'))
  assert(!f.calls.some((a) => a.includes('POST')))
})
test('展平事件按群筛选，真实 mentions 判定，卡片 action_value 与 form_value 解码', () => {
  const i = { ...config().identity, self: 'self' }
  const m = fromBus(raw(), i, 'oc_sample') as Incoming
  assert.equal(m.text, '/销量 周报')
  assert(m.at)
  assert(!fromBus(raw({ sender_type: 'bot' }), i, 'oc_sample'))
  assert(!fromBus(raw(), i, 'another'))
  const value = { token: uid() },
    a = fromBus(
      raw({
        type: callbackName,
        operator_id: 'member',
        action_tag: 'button',
        host: 'im_message',
        action_value: JSON.stringify(value),
        form_value: '{"pick0":["0","1"]}',
        card_content: 'private',
        token: 'secret'
      }),
      i,
      'oc_sample'
    )
  const x = click(a, false)
  assert.equal(x?.actor, 'member')
  assert.deepEqual(x?.form.pick0, ['0', '1'])
  assert(!JSON.stringify(a).includes('private'))
  assert(!JSON.stringify(a).includes('secret'))
})
test('两个消费者共享指定配置，收到 ready 才处理，不向其他群转交，关闭仅结束自有 stdin', async () => {
  const children: ReturnType<typeof pipe>[] = []
  const calls: string[][] = [],
    events: any[] = [],
    states: string[] = []
  const b = new Consumers((args) => {
    calls.push(args)
    const c = pipe()
    children.push(c)
    setImmediate(() => {
      c.stdout.write(JSON.stringify(raw()) + '\n')
      c.stderr.write('[event] ready event_key=' + args[2] + '\n')
    })
    return c as any
  })
  await b.open(
    name,
    'oc_sample',
    true,
    async (v) => {
      events.push(v)
    },
    (s) => states.push(s)
  )
  for (const a of calls) {
    assert.deepEqual(a.slice(3, 7), ['--profile', name, '--as', 'bot'])
    assert(a.includes('--jq'))
  }
  children[0].stdout.write(JSON.stringify(raw({ chat_id: 'wrong' })) + '\n')
  children[0].stdout.write(JSON.stringify(raw()) + '\n')
  children[1].stdout.write(JSON.stringify(raw({ type: callbackName })) + '\n')
  await tick()
  assert.equal(events.length, 2)
  assert.equal(states[0], '在线')
  await assert.rejects(
    b.open(
      name,
      'oc_sample',
      true,
      async () => {},
      () => {}
    )
  )
  b.close()
  assert(children.every((c) => c.stdin.writableEnded))
  assert.equal(calls.length, 2)
})
test('独占回调被拒时保留消息和引用答复，不停止总线', async () => {
  const states: string[] = []
  const b = new Consumers((args) => {
    const c = pipe()
    setImmediate(() =>
      args[2] === callbackName
        ? c.emit('close', 2)
        : c.stderr.write('[event] ready event_key=' + eventName + '\n')
    )
    return c as any
  })
  await b.open(
    name,
    'oc_sample',
    true,
    async () => {},
    (s) => states.push(s)
  )
  assert(states.at(-1)?.includes('引用答复'))
  b.close()
})
test('控制器不再接受命名配置入口，添加流程仅支持授权与已有应用凭据', async () => {
  const h = testHost()
  const c = new Controller(h.host, new Bot() as any)
  await c.init()
  const { scope } = await c.handle('addApp')
  await assert.rejects(
    c.handle('profile', { scope, name, bot: robot, group, callbacks: true, confirm: true })
  )
  assert.equal(h.storage.size, 0)
  await c.shutdown()
})
test('默认使用自身插件名与可读标题，不暴露内部随机编号，不借用焦点或其他插件', async () => {
  const id = uid(),
    calls: string[][] = []
  const b = new NativeBots(async (a) => {
    if (a[0] === 'bot') return { bots: [{ id: 'portrait' }] }
    calls.push(a)
    return {
      message: {
        id: 'receipt',
        from_handle: 'plugin:feishu-topics',
        to_handle: 'orca_session_id:confirmed',
        subject: a[a.indexOf('--subject') + 1]
      }
    }
  })
  assert.equal(
    (await b.start('portrait', undefined, 'hello', id, undefined, undefined, '本人 · 12-13 16:04')).chat,
    'confirmed'
  )
  assert.equal(calls[0][3], 'plugin:feishu-topics')
  const subj = calls[0][calls[0].indexOf('--subject') + 1]
  assert.equal(subj, '本人 · 12-13 16:04')
  assert(!subj.includes('FT-'))
  assert.deepEqual(calls[1], ['chat', 'rename', '--session', 'confirmed', '--name', '本人 · 12-13 16:04'])
  await assert.rejects(
    new NativeBots(
      async () => ({ bots: [{ id: 'portrait' }] }),
      async () => 'plugin:other'
    ).start('portrait', undefined, 'hello', id)
  )
})
