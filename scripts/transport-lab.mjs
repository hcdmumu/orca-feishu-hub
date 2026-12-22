// Run via scripts/multi.mjs. The real packaged SDK opens loopback WS sockets.
// Only endpoint discovery, outbound OpenAPI, bot CLI and host storage are fixtures.
import { WebSocketServer } from 'ws'
import protobuf from 'protobufjs'
import assert from 'node:assert/strict'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import { syncBuiltinESMExports } from 'node:module'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import { appendFileSync, readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'

const root = process.env.TOPICS_SIM,
  dir = process.argv[2]
assert(
  root?.startsWith(process.cwd() + '/.work/link-test-') &&
    process.env.ORCA_CLI_COMMAND === join(root, 'orca')
)
const version = JSON.parse(readFileSync(join(dir, 'orca-plugin.json'))).version
const start = Date.now(),
  trace = join(root, 'trace')
const log = (kind, data = {}) =>
  appendFileSync(trace, JSON.stringify({ at: Date.now(), kind, ...data }) + '\n')
const rows = () =>
  readFileSync(trace, 'utf8')
    .trim()
    .split('\n')
    .map((x) => JSON.parse(x))
const count = (kind, name) => rows().filter((x) => x.kind === kind && x.name === name).length
const until = async (desc, check, ms = 10000) => {
  const stop = Date.now() + ms
  while (Date.now() < stop) {
    if (await check()) return
    await sleep(30)
  }
  throw Error('timeout ' + desc)
}
const label = (app) => app.at(-1)
const app = (n) => 'cli_' + '0'.repeat(15) + n
const body = { PingInterval: 5, ReconnectCount: 6, ReconnectInterval: 0.3, ReconnectNonce: 0 }
const names = ['A', 'B', 'C']
const PNG_BYTES = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex'
)

const frames = protobuf
  .parse(
    'syntax="proto2";message H {required string key=1;required string value=2;}message Frame {required uint64 seq=1;required uint64 log=2;required int32 service=3;required int32 method=4;repeated H headers=5;optional bytes payload=8;}'
  )
  .root.lookupType('Frame')
let sequence = 0
function frame(payload, type = 'event') {
  const seq = ++sequence
  return frames
    .encode({
      seq,
      log: seq,
      service: 1,
      method: type === 'event' ? 1 : 0,
      headers: Object.entries({
        type,
        message_id: 'frame' + seq,
        trace_id: 'test',
        sum: '1',
        seq: '0'
      }).map(([key, value]) => ({ key, value })),
      payload: Buffer.from(JSON.stringify(payload))
    })
    .finish()
}

let delayed = false,
  denyA = false,
  limitA = false
const sockets = new Map(),
  cards = new Map(),
  totals = new Map()
const server = http.createServer(async (req, res) => {
  let raw = ''
  for await (const part of req) raw += part
  const { AppID, AppSecret } = JSON.parse(raw)
  const name = label(AppID)
  assert(names.includes(name) && AppSecret === 'sample-only-' + name)
  log('discovery', { name })
  if (name === 'A' && delayed) await sleep(550)
  res.setHeader('Content-Type', 'application/json')
  res.end(
    JSON.stringify(
      name === 'A' && denyA
        ? { code: 514, msg: 'simulated rejection', data: {} }
        : {
            code: 0,
            data: {
              URL: 'ws://127.0.0.1:' + server.address().port + '/' + name + '?device_id=d&service_id=1',
              ClientConfig: body
            }
          }
    )
  )
})
const peers = new WebSocketServer({ server })
peers.on('connection', (ws, req) => {
  const name = req.url[1]
  const instance = (totals.get(name) || 0) + 1
  totals.set(name, instance)
  log('ws-open', { name, instance })
  sockets.set(name, ws)
  ws.on('close', () => {
    if (sockets.get(name) === ws) sockets.delete(name)
    log('ws-close', { name, instance })
  })
  ws.on('message', (msg) => {
    const got = frames.decode(msg)
    if (got.method === 0) ws.send(frame(body, 'pong'))
    else {
      const result = JSON.parse(Buffer.from(got.payload))
      assert.equal(result.code, 200)
      if (result.data)
        log('callback-result', {
          name,
          toast: JSON.parse(Buffer.from(result.data, 'base64')).toast.type
        })
    }
  })
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const socketConnect = net.Socket.prototype.connect
net.Socket.prototype.connect = function (...args) {
  const opts = Array.isArray(args[0]) ? args[0][0] : args[0]
  assert.equal(opts.host, '127.0.0.1')
  assert.equal(Number(opts.port), server.address().port)
  return socketConnect.apply(this, args)
}
https.request = (options, cb) => {
  assert.equal(options.path, '/callback/ws/endpoint')
  return http.request(
    { host: '127.0.0.1', port: server.address().port, path: options.path, method: 'POST' },
    cb
  )
}
syncBuiltinESMExports()
const json = (data) => Response.json({ code: 0, data })
globalThis.fetch = async (url, init) => {
  const u = new URL(url)
  if (u.hostname === 's1-imfile.feishucdn.com') {
    return new Response(PNG_BYTES, { headers: { 'content-type': 'image/png' } })
  }
  const path = u.pathname.slice('/open-apis/'.length)
  const payload = JSON.parse(init.body || '{}')
  if (path.startsWith('auth/')) {
    const name = label(payload.app_id)
    assert.equal(payload.app_secret, 'sample-only-' + name)
    return Response.json({ code: 0, tenant_access_token: 'token' + name, expire: 3600 })
  }
  const name = label(init.headers.Authorization)
  assert(names.includes(name))
  if (path === 'bot/v3/info')
    return Response.json({
      code: 0,
      bot: {
        open_id: 'self' + name,
        app_name: '模拟' + name,
        app_id: app(name),
        avatar_url: name === 'A' ? 'https://s1-imfile.feishucdn.com/avatar-' + name + '.png' : ''
      }
    })
  if (path === 'tenant/v2/tenant/query') return json({ tenant: { tenant_key: 'tenant' } })
  if (path.endsWith('/scopes')) return json({ scopes: [{ scope_name: 'im:message.reactions:write_only', grant_status: 1 }] })
  if (path === 'im/v1/chats') return json({ items: [{ chat_id: 'shared', name: '测试群' }] })
  if (path.endsWith('/members'))
    return json({ items: [{ member_id: 'me', name: '测试本人' }], has_more: false })
  if (path.endsWith('/reactions')) {
    log('reaction', { name })
    return json({})
  }
  if (path.endsWith('/messages')) {
    log('history', { name })
    const row = (target, text, tenant = 'tenant') => ({
      message_id: 'hist' + target + (tenant === 'tenant' ? '' : '_foreign'),
      chat_id: 'shared',
      create_time: 1,
      msg_type: 'text',
      sender: { id: 'me', sender_type: 'user', tenant_key: tenant },
      mentions: [{ id: 'self' + target, key: '@tag' }],
      body: { content: JSON.stringify({ text }) }
    })
    return json({
      items: [row(name, 'history-' + name), row(name === 'A' ? 'B' : 'A', 'FOREIGN', 'other_tenant')]
    })
  }
  if (path.includes('/resources/')) {
    const image = path.endsWith('picture')
    log(image ? 'image' : 'file', { name })
    return new Response(
      Buffer.concat([
        image ? Buffer.from('89504e470d0a1a0a', 'hex') : Buffer.alloc(0),
        Buffer.from('data-' + name)
      ])
    )
  }
  if (path.endsWith('/reply')) {
    const content = JSON.parse(payload.content),
      id = path.split('/').at(-2)
    if (payload.msg_type === 'interactive') {
      cards.set(name, content.body.elements[1].behaviors[0].value.token)
      log('card', { name })
      return json({ message_id: 'card', chat_id: 'shared', thread_id: 'thread' + id })
    }
    const answer =
      payload.msg_type === 'post' ? content.zh_cn?.content?.[0]?.[0]?.text || '' : content.text
    if (payload.msg_type === 'post') assert.equal(content.zh_cn?.content?.[0]?.[0]?.tag, 'md')
    if (answer.startsWith('⚠️ ')) {
      log('deny', { name, answer })
      return json({ message_id: 'deny' + name + Date.now(), chat_id: 'shared', thread_id: 'thread' + id })
    }
    if (!answer.startsWith('ack-' + name + '-')) {
      log('leak', { name })
      throw Error('wrong recipient')
    }
    if (name === 'A' && limitA) {
      log('limited', { name })
      return Response.json({ code: 429 }, { status: 429, headers: { 'retry-after': '1' } })
    }
    log('reply', { name, answer })
    return json({
      message_id: 'sent' + name + Date.now(),
      chat_id: 'shared',
      thread_id: 'thread' + (id === 'follow' ? 'first' : id)
    })
  }
  if (init.method === 'PATCH') {
    log('patch', { name })
    return json({})
  }
  throw Error('unhandled fake endpoint ' + path)
}

const interval = globalThis.setInterval
globalThis.setInterval = (fn, ms, ...args) => interval(fn, ms === 2500 ? 220 : ms, ...args)
const data = new Map(),
  secrets = new Map()
const store = (m) => ({
  get: async (k) => m.get(k) ?? null,
  set: async (k, v) => m.set(k, v),
  delete: async (k) => m.delete(k)
})
let request, bar
const host = {
  storage: store(data),
  secrets: store(secrets),
  host: {
    call: async (method, input) => {
      if (method === 'secrets.protection') return { status: 'os-keyring' }
      assert.equal(method, 'statusBar.update')
      if (bar?.text !== input.text) log('status', { value: input.text })
      bar = input
    }
  },
  panels: {
    handle: (_key, fn) => {
      request = fn
    },
    post() {}
  }
}

const path = join(dir, 'worker.mjs')
const main = await import(pathToFileURL(path))
const keys = {}
async function call(name, action, fields = {}, reject = false) {
  const response = await request({ action, data: { scope: keys[name], ...fields } })
  if (reject) {
    assert(!response.ok, 'should reject ' + action)
    return
  }
  if (!response.ok) throw Error(name + ' ' + action + ': ' + response.error)
  return response.data
}
const snap = (n) => call(n, 'snapshot')
const all = (ns, fn) => Promise.all(ns.map(fn))
async function checkpoint(description) {
  const { apps } = await snap('')
  const state = Object.fromEntries(apps.map((x) => [x.name.slice(-1), x.status]))
  log('checkpoint', { description, state })
  console.log(description, JSON.stringify(state))
}
const open = (name) => call(name, 'open')
const ready = async (name) => until('ready ' + name, async () => (await snap(name)).status === '在线')
const awaitingPair = async (name) =>
  until('awaiting pair ' + name, async () => (await snap(name)).status === '待验证主人')
const close = (name) => call(name, 'close')

function event(name, id, text, options = {}) {
  const dm = !!options.dm
  const at = dm ? '' : (options.mention ?? name)
  const target = 'self' + at
  log('inbound', { name, id, target: at || 'dm' })
  const media = id === 'media'
  sockets.get(name).send(
    frame({
      schema: '2.0',
      header: {
        event_id: id,
        tenant_key: 'tenant',
        event_type: 'im.message.receive_v1',
        app_id: app(options.header || name)
      },
      event: {
        sender: {
          sender_type: 'user',
          sender_id: { open_id: options.user || 'me' },
          tenant_key: 'tenant'
        },
        message: {
          message_id: id,
          chat_id: dm ? 'dm_' + name : 'shared',
          chat_type: dm ? 'p2p' : 'group',
          message_type: media ? 'post' : 'text',
          create_time: String(Date.now()),
          mentions: at ? [{ id: { open_id: target }, key: '@_user_1' }] : [],
          content: JSON.stringify(
            media
              ? {
                  content: [
                    [
                      { tag: 'at', user_id: '@_user_1' },
                      { tag: 'text', text },
                      { tag: 'img', image_key: 'picture' }
                    ]
                  ],
                  files: [{ file_key: 'file', file_name: 'sheet.csv' }]
                }
              : { text: (at ? '@_user_1 ' : '') + text }
          ),
          ...(options.follow ? { thread_id: 'threadfirst', root_id: 'first' } : {})
        }
      }
    })
  )
}
function click(n, from) {
  log('callback', { name: n, from })
  sockets
    .get(n)
    .send(
      frame({
        schema: '2.0',
        header: {
          event_id: 'card' + from,
          tenant_key: 'tenant',
          event_type: 'card.action.trigger',
          app_id: app(n)
        },
        event: {
          operator: { open_id: 'me', tenant_key: 'tenant' },
          context: { open_chat_id: 'shared', open_message_id: 'card' },
          action: { value: { token: cards.get(from), pick: 0 } }
        }
      })
    )
}
const answered = async (ns, id) =>
  until('replies ' + id, () =>
    ns.every((name) => rows().some((r) => r.name === name && r.answer === 'ack-' + name + '-' + id))
  )
const ask = (ns, id) => ns.forEach((n) => event(n, id, '/go ASK-' + n + '-' + id))
const idle = async () => until('all closed', () => !peers.clients.size)

try {
  log('boot')
  await main.default(host)
  // Bind 3 SDK apps -> each auto-connects immediately and enters 待验证主人 with ORCA-XXXXXX code!
  await all(names, async (n) => {
    const { scope } = await call('', 'addApp')
    keys[n] = scope
    const view = await call(n, 'manual', { app: app(n), secret: 'sample-only-' + n })
    if (n === 'A') assert(view.avatar.startsWith('data:image/png;base64,'))
    const feature = {
      key: 'binding',
      alias: 'go',
      name: '助手',
      bot: 'same',
      dm: false,
      groupAt: true,
      memberAccessMode: 'owner_only',
      delegate: false,
      members: [],
      groups: ['shared'],
      public: true,
      enabled: true,
      mode: '简洁文本',
      policy: { kind: 'new' }
    }
    await call(n, 'save', {
      revision: view.revision,
      rules: {
        ...view.rules,
        features: [feature, { ...feature, key: 'other', bot: 'other', alias: 'alt', name: '另一助手' }],
        history: 2
      }
    })
    await call(n, 'groups')
  })

  // Duplicate App ID rejected & removed profile action rejected
  const duplicate = (await call('', 'addApp')).scope
  await call('', 'manual', { scope: duplicate, app: app('A'), secret: 'sample-only-A' }, true)
  await call('', 'profile', { scope: duplicate, name: 'x', group: 'g', bot: 'b', confirm: true }, true)
  await call('', 'abandon', { scope: duplicate })
  log('preflight-blocked', { description: '重复应用和废弃命名配置入口均拒绝' })

  await all(names, awaitingPair)
  await checkpoint('三台 SDK 自动建立长连接并进入待验证主人')

  // Same-app concurrent open rejected while connected
  await call('A', 'open', {}, true)

  // Verify pure alphanumeric pairing code -> DM pairing seamlessly turns SAME connection online (NO reconnect!)
  await all(names, async (n) => {
    const s = await snap(n)
    assert.match(s.pairing.code, /^ORCA-[A-Z0-9]{6}$/)
    // Group message with pairing code must NOT pair
    event(n, 'group-pair-' + n, s.pairing.code)
    await sleep(60)
    assert.equal((await snap(n)).paired, false)
    // DM with pairing code seamlessly promotes to online
    event(n, 'dm-pair-' + n, s.pairing.code, { dm: true })
  })
  await all(names, ready)
  await until('total status', () => bar.text === 'Feishu Hub 3/3')
  // Confirm zero disconnects/reconnects during pairing promotion!
  for (const n of names) {
    assert.equal(count('ws-open', n), 1, n + ' should stay on initial socket without reconnecting')
    assert.equal(count('ws-close', n), 0, n + ' should not close during pairing')
  }
  await checkpoint('私聊发码后三台无缝转为正式在线（无断开重连）')

  // Concurrent multi-app messaging, dedupe, cross-app isolation
  event('A', 'foreign', '/go ASK-B-cross', { mention: 'B' })
  event('A', 'spoof', '/go ASK-B-spoof', { header: 'B' })
  event('B', 'visitor', '/go ASK-B-visitor', { user: 'stranger' })
  ask(names, 'first')
  ask(names, 'first')
  await call('B', 'selectApp')
  await answered(names, 'first')
  await checkpoint('三台并发收发、重复事件去重与身份隔离完成')

  // Follow-up, media, card choice & cross-app callback rejection
  event('A', 'wrongfollow', 'ASK-B-cross', { follow: true, mention: 'B' })
  for (const n of ['A', 'B']) event(n, 'follow', 'ASK-' + n + '-follow', { follow: true, mention: '' })
  await answered(['A', 'B'], 'follow')
  ask(['A', 'B'], 'media')
  await answered(['A', 'B'], 'media')
  for (const n of ['A', 'B']) event(n, 'choice', 'ASK-' + n + '-choice')
  await until('cards', () => cards.size === 2)
  click('A', 'B')
  click('B', 'A')
  await until('wrong callbacks', () => rows().filter((r) => r.toast === 'warning').length === 2)
  assert(!rows().some((r) => r.kind === 'patch'))
  click('A', 'A')
  click('B', 'B')
  await answered(['A', 'B'], 'choice')
  await checkpoint('续问、历史、图文附件和原卡选择完成，跨应用点击拒绝')

  // Revoke A group entry -> only B answers
  const original = await snap('A')
  const suspended = await call('A', 'save', {
    rules: {
      ...original.rules,
      features: original.rules.features.map((f) => ({ ...f, groupAt: false }))
    },
    revision: original.revision
  })
  ask(['A', 'B'], 'revoked')
  await answered(['B'], 'revoked')
  await until('A denial hint sent', () => count('deny', 'A') >= 1)
  await call('A', 'save', { rules: original.rules, revision: suspended.revision })
  await checkpoint('撤销 A 群入口，仅 B 接收同群首问，A 回复禁用提示')

  // A disconnects & reconnects while B keeps replying
  delayed = true
  sockets.get('A').terminate()
  await until('A retrying', async () => (await snap('A')).status === '重连中')
  await checkpoint('A 断线重连，其他应用不受影响')
  ask(['B'], 'during')
  await ready('A')
  delayed = false
  await answered(['B'], 'during')
  await checkpoint('A 自动恢复')

  // Close A during in-flight discovery; remove C; B continues
  delayed = true
  const before = count('discovery', 'A'),
    socketCount = count('ws-open', 'A')
  sockets.get('A').terminate()
  await until('inflight discovery', () => count('discovery', 'A') > before)
  await close('A')
  await sleep(750)
  delayed = false
  assert(!sockets.has('A'))
  assert.equal(count('ws-open', 'A'), socketCount, 'cancelled discovery cannot open another socket')
  assert(!(await snap('A')).connected)
  await call('C', 'remove', { confirm: true }, true)
  await close('C')
  await call('C', 'remove', { confirm: true })
  assert(!secrets.has('robots.v1.credential.' + keys.C))
  await checkpoint('断开重连中的 A、移除 C 后 B 持续收发')
  ask(['B'], 'alone')
  await answered(['B'], 'alone')

  // Restart: manually closed A stays offline, online B auto-recovers
  await main.deactivate()
  await idle()
  await main.default(host)
  await ready('B')
  assert(!(await snap('A')).connected)
  await checkpoint('重启后手动断开的 A 保持离线，B 自动恢复')

  // Reopen A, rate-limit A while B replies normally, then restart so A delivers queued outbox
  await open('A')
  await ready('A')
  limitA = true
  ask(['A', 'B'], 'deferred')
  await until('rate limited', () => count('limited', 'A') > 0)
  await answered(['B'], 'deferred')
  await checkpoint('A 限流保留出站结果，B 正常回复')
  await main.deactivate()
  await idle()
  limitA = false
  await main.default(host)
  await all(['A', 'B'], ready)
  await answered(['A', 'B'], 'deferred')
  await checkpoint('重启同时恢复 A、B，A 补投原结果')

  // Credential rejection on A isolates failure; B recovers & works
  await main.deactivate()
  await idle()
  denyA = true
  await main.default(host)
  await ready('B')
  await until(
    'A credentials rejected',
    async () => (await snap('A')).status === '连接失败' && !(await snap('A')).connected
  )
  await checkpoint('A 凭据被拒，B 独立恢复并继续收发')
  ask(['B'], 'healthy')
  await answered(['B'], 'healthy')

  // Reset topic bindings on B
  const resetRes = await call('B', 'resetTopics', { confirm: true })
  assert.deepEqual(resetRes.topics, [])

  await close('B')
  await main.deactivate()
  await idle()

  const events = rows()
  assert(!events.some((r) => r.kind === 'leak'))
  const summary = {}
  for (const name of names) {
    const tasks = events.filter((x) => x.name === name && ['new-chat', 'continue'].includes(x.kind))
    const replies = events.filter((x) => x.name === name && x.kind === 'reply')
    assert.equal(new Set(tasks.map((t) => t.label)).size, tasks.length)
    assert.deepEqual(tasks.map((t) => 'ack-' + t.label).sort(), replies.map((t) => t.answer).sort())
    assert.equal(tasks.filter((t) => t.label.endsWith('first')).length, 1)
    assert.equal(count('ws-open', name), count('ws-close', name))
    summary[name] = Object.fromEntries(
      [
        'inbound',
        'reaction',
        'new-chat',
        'continue',
        'reply',
        'card',
        'callback',
        'patch',
        'history',
        'image',
        'file',
        'limited',
        'ws-open',
        'ws-close'
      ].map((k) => [k, count(k, name)])
    )
  }
  assert.deepEqual(
    names.map((name) => summary[name].reply),
    [5, 9, 1]
  )
  assert.equal(count('limited', 'A'), 1)
  assert.equal(count('limited', 'B'), 0)
  const record = {
    version,
    workerSHA256: createHash('sha256').update(readFileSync(path)).digest('hex'),
    mode: 'loopback WebSockets, SDK protobuf frames; synthetic OpenAPI and Bot I/O; 220 ms test tick',
    summary,
    remainingSockets: peers.clients.size,
    events: events.map(({ at, ...r }) => ({ ms: at - start, ...r }))
  }
  mkdirSync('evidence/' + version + '/checks', { recursive: true })
  writeFileSync(
    'evidence/' + version + '/checks/transport.json',
    JSON.stringify(record, null, 2) + '\n'
  )
  console.log('PASS', JSON.stringify(summary))
} catch (error) {
  console.error(rows().slice(-18))
  for (const n of names)
    if (request && keys[n])
      console.error(
        n,
        await snap(n)
          .then((x) => [x.status, x.problem, x.jobs.map((j) => [j.stage, j.error])])
          .catch(() => null)
      )
  throw error
} finally {
  await main.deactivate()
  for (const ws of peers.clients) ws.terminate()
  peers.close()
  server.closeAllConnections()
  server.close()
}
