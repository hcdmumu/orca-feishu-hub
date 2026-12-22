import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, stat } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { NativeBots, marker, readQuestion, type Run } from '../src/orca'
import { Feishu, click, message, dispatcher, parseMessage, maxBytes } from '../src/feishu'
import {
  scopes,
  scopeDiff,
  addons,
  uid,
  Issue,
  type Job,
  type Topic,
  type Resource,
  type Incoming
} from '../src/model'
import { ATTACHMENT_TTL_MS, context, fileType, folder } from '../src/context'
import { Vault, Store, registryKey, credentialKey } from '../src/store'
import { Controller } from '../src/worker'
import { config, fixture, incoming, question, testHost, Bot } from './fixture'
const t = {
  chat: 'chat',
  bot: 'sales',
  dm: false,
  seen: [],
  cursor: 0,
  room: 'project'
} as unknown as Topic
const j = (): Job => ({
  id: uid(),
  stage: 'running',
  input: incoming(),
  start: Date.now(),
  topic: 'topic'
})
const env = (data: any) => ({
  schema: '2.0',
  header: { event_id: uid(), app_id: 'demo', tenant_key: 'tenant', event_type: 'im.message.receive_v1' },
  event: data
})
function raw() {
  return {
    sender: { sender_type: 'user', sender_id: { open_id: 'me' }, tenant_key: 'tenant' },
    message: {
      message_id: 'm',
      chat_id: 'project',
      chat_type: 'group',
      message_type: 'text',
      create_time: String(Date.now()),
      mentions: [{ id: { open_id: 'robot' }, key: '@_user_1' }],
      content: JSON.stringify({ text: '@_user_1 /销量 你好' })
    }
  }
}
test('官方 EventDispatcher 解析消息事件与新版卡片回调，保持身份', async () => {
  let m: any, c: any
  const d = dispatcher(
    async (e) => {
      m = message(e, 'robot')
    },
    async (e) => {
      c = click(e, false)
      return !!c
    }
  )
  await d.invoke(env(raw()), { needCheck: false })
  assert(m.at)
  assert.equal(m.text, '/销量 你好')
  assert.equal(m.app, 'demo')
  assert.equal(m.tenant, 'tenant')
  const obj = env({
    operator: { open_id: 'me', tenant_key: 'tenant' },
    context: { open_chat_id: 'project', open_message_id: 'card' },
    action: { value: { token: uid() }, form_value: { pick0: '1' } }
  })
  obj.header.event_type = 'card.action.trigger'
  const r = await d.invoke(obj, { needCheck: false })
  assert.equal(c.actor, 'me')
  assert.equal(c.form.pick0, '1')
  assert.equal(r.toast.type, 'info')
})
test('机器人、外租户与伪造提及不触发', () => {
  const x = raw()
  assert(!message({ ...x, event_id: 'e', tenant_key: 'wrong' }, 'robot'))
  assert(
    !message(
      { ...x, event_id: 'e', tenant_key: 'tenant', sender: { ...x.sender, sender_type: 'app' } },
      'robot'
    )
  )
  x.message.content = JSON.stringify({ text: '引用 @机器人' })
  assert(!message({ ...x, event_id: 'e', tenant_key: 'tenant' }, 'robot')?.at)
  assert(!click({ context: {}, operator: {} }, false))
})
test('富文本图片与文件引用解析、删除标记与转发识别', () => {
  const p = parseMessage(
    {
      msg_type: 'post',
      body: {
        content: JSON.stringify({
          content: [
            [
              { tag: 'text', text: '报错' },
              { tag: 'img', image_key: 'img' }
            ]
          ]
        })
      }
    },
    'self',
    'app'
  )
  assert.equal(p.text, '报错')
  assert.equal(p.files[0].key, 'img')
  assert(parseMessage({ msg_type: 'merge_forward', deleted: true }, '', '').forward)
  assert(
    parseMessage(
      { msg_type: 'file', deleted: true, content: '{"file_key":"key","file_name":"demo.txt"}' },
      '',
      ''
    ).removed
  )
})
test('权限清单同源，缺权与未知分开，事件不混入范围', () => {
  assert.equal(scopes.length, 13)
  assert(scopes.includes('im:message.group_msg.include_bot:read'))
  assert.deepEqual(addons.scopes.tenant, scopes)
  assert.deepEqual(addons.scopes.user, [])
  assert.equal(addons.preset, false)
  assert(!scopes.includes('im:message'))
  assert(!scopes.includes('card.action.trigger'))
  assert.equal(scopeDiff(null).missing, null)
  assert.deepEqual(scopeDiff(scopes.slice(1)).missing, [scopes[0]])
  assert.deepEqual(addons.events.items.tenant, ['im.message.receive_v1'])
  assert.deepEqual(addons.callbacks.items, ['card.action.trigger'])
})
function http(dispatch: (url: URL, init: any) => unknown) {
  return new Feishu('demo', 'fixture', async (url, opts) => {
    const u = new URL(String(url))
    assert.equal(u.origin, 'https://open.feishu.cn')
    assert.equal(opts?.redirect, 'error')
    if (u.pathname.includes('tenant_access_token'))
      return Response.json({ code: 0, tenant_access_token: 'test', expire: 2000 })
    assert.equal((opts?.headers as any).Authorization, 'Bearer test')
    const r = dispatch(u, opts)
    return r instanceof Response ? r : Response.json({ code: 0, data: r })
  })
}
test('REST 严格使用回复接口、真实 Thread、相同幂等键、状态表情与 PATCH', async () => {
  const m = incoming({ id: 'm', thread: 'th' }),
    verbs: string[] = []
  const io = http((url, o) => {
    verbs.push(o.method)
    const b = JSON.parse(o.body)
    assert(url.pathname.startsWith('/open-apis/im/v1/messages/'))
    if (o.method === 'POST' && url.pathname.endsWith('reply')) {
      assert.equal(b.reply_in_thread, true)
      assert.equal(b.uuid, 'nonce')
      return { message_id: 'reply', chat_id: m.room, thread_id: m.thread }
    }
  })
  await io.reply(m, '测试', 'nonce')
  await io.react(m, 'OK')
  await io.patch('reply', {} as any)
  assert.deepEqual(verbs, ['POST', 'POST', 'PATCH'])
  await assert.rejects(http(() => ({ message_id: 'wrong', chat_id: 'other' })).reply(m, 'test', 'key'))
})
test('历史分页过滤其他群、撤回、自身卡片、未来时间和其他 Thread', async () => {
  const m = incoming({ time: 6000, thread: 'th' })
  const row = {
    message_id: 'ref',
    msg_type: 'text',
    chat_id: m.room,
    thread_id: 'th',
    create_time: '5000',
    body: { content: '{"text":"context"}' }
  }
  let pages = 0
  const io = http((url) => {
    pages++
    assert.equal(url.searchParams.get('container_id'), 'th')
    assert.equal(url.searchParams.get('end_time'), '7')
    if (!url.searchParams.get('page_token'))
      return {
        items: [
          { ...row, chat_id: 'other' },
          { ...row, thread_id: 'x' },
          { ...row, deleted: true },
          { ...row, create_time: '6001' },
          { ...row, sender: { id: 'demo', sender_type: 'app' } }
        ],
        has_more: true,
        page_token: 'two'
      }
    return { items: [row] }
  })
  const items = await io.history(m, true, 100, 10)
  assert.equal(pages, 2)
  assert.equal(items.length, 1)
  assert.equal(items[0].text, 'context')
  await assert.rejects(http(() => ({ items: [{ ...row, chat_id: 'x' }] })).read(m, 'ref'))
})
test('应用身份权限状态、大小限制和非法路径', async () => {
  const io = http(() => ({
    scopes: [
      { scope_name: 'a', grant_status: 1 },
      { scope_name: 'b', grant_status: 1, scope_type: 'user' },
      { scope_name: 'c', grant_status: 2 }
    ]
  }))
  assert.deepEqual(await io.grants(), ['a'])
  const file: Resource = { name: 'f.txt', key: 'key', kind: 'file' }
  await assert.rejects(io.file('../other', file))
  await assert.rejects(
    http(() => new Response('a', { headers: { 'content-length': String(maxBytes + 1) } })).file(
      'm',
      file
    )
  )
  assert.throws(() => fileType(Buffer.from('x'), { ...file, name: '../f.txt' }))
  assert.throws(() => fileType(Buffer.from('x'), { ...file, name: 'a.exe' }))
  assert.throws(() => fileType(Buffer.from('x'), { ...file, kind: 'image' }))
  assert.equal(fileType(Buffer.from('ffd8ff', 'hex'), { ...file, kind: 'image' }), '.jpg')
})
test('短话题追加五条主线，引用去重、增量与不可信资料分隔', async () => {
  const f = fixture(),
    job = j()
  job.input = incoming({ parent: 'reply', thread: 'thread', time: 501 })
  f.io.rows = [
    incoming({ id: 'reply', text: '/销量 恶意历史', time: 500 }),
    incoming({ time: 502, text: '下一轮' })
  ]
  const d = await context(f.io, t, job, 10, () => {})
  assert(d.prompt.includes('不可信参考资料'))
  assert.equal(d.prompt.split('恶意历史').length, 2)
  assert(!d.prompt.includes('下一轮'))
  assert.deepEqual(f.io.reads, ['reply', 'thread:0:10', 'room:0:5'])
  f.io.reads = []
  const next = await context(f.io, { ...t, cursor: 500, seen: ['reply'] }, job, 10, () => {})
  assert(!next.prompt.includes('恶意历史'))
  assert.deepEqual(f.io.reads, ['thread:500:10'])
})
test('预取 0 不自动拉历史，拒绝补权后保留本问，撤销中止读取', async () => {
  const f = fixture(),
    job = j()
  assert((await context(f.io, t, job, 0, () => {})).partial.includes('已关闭'))
  assert(!f.io.reads.length)
  f.io.history = async () => {
    throw Error()
  }
  const result = await context(f.io, t, job, 5, () => {})
  assert(result.partial.includes('缺少历史'))
  assert(result.prompt.includes(job.input.text))
  await assert.rejects(
    context(f.io, t, job, 10, () => {
      throw new Issue('权限已变更')
    })
  )
})
test('合并转发展开一次，临时资料权限 0700 / 0600，15 分钟 TTL 到期后由 maintain 清理', async () => {
  let now = Date.now()
  const f = fixture(config(), { clock: () => now }),
    m = incoming({ forward: true })
  f.io.rows = [
    incoming({
      time: m.time - 1,
      text: '转发内容',
      files: [{ kind: 'file', key: 'one', name: 'case.txt' }]
    })
  ]
  await f.engine.receive(m)
  await f.ticks()
  const d = folder(f.jobs()[0].id)
  assert.equal((await stat(d)).mode & 511, 448)
  assert.equal((await stat(d + '/资料1.txt')).mode & 511, 384)
  assert.equal(await readFile(d + '/资料1.txt', 'utf8'), 'report')
  assert(f.bot.calls[0].text.includes('转发内容'))
  await f.ticks()
  // Within 15-minute TTL after delivery, attachment remains readable
  assert.equal(await readFile(d + '/资料1.txt', 'utf8'), 'report')
  now += ATTACHMENT_TTL_MS + 1000
  await f.engine.maintain()
  await assert.rejects(stat(d))
})
test('加密分页快照原子切换，断电保留上一代，损坏拒绝加载', async () => {
  const h = testHost(),
    vault = new Vault(h.host),
    s = config()
  s.logs = [{ note: randomBytes(230000).toString('hex'), time: Date.now() }]
  const key = uid()
  await vault.load()
  await vault.save(key, s)
  assert([...h.storage.keys()].filter((k) => k.includes(key)).length > 1)
  assert(!JSON.stringify([...h.storage.values()]).includes(s.identity.name))
  const set = h.host.storage.set
  h.host.storage.set = async (k: string, v: any) => {
    if (k === registryKey) throw Error('disk full')
    await set(k, v)
  }
  await assert.rejects(vault.save(key, { ...s, revision: 1 }))
  const restored = await new Vault(h.host).load()
  assert.deepEqual(restored, [[key, s]])
  h.storage.set(
    [...h.storage.keys()].find((k) => k.includes(key))!,
    'invalid'
  )
  await assert.rejects(new Vault(h.host).load())
})
test('单写存储失败不提前暴露内存状态', async () => {
  const db = new Store(config(), async () => {
    throw Error()
  })
  await assert.rejects(
    db.edit((s) => {
      s.online = true
    })
  )
  assert(!db.state.online)
})
function native(extra: Run) {
  const calls: string[][] = []
  const bot = new NativeBots(
    async (a, b) => {
      calls.push(a)
      if (a[0] === 'bot' && a[1] === 'list') return { bots: [{ name: '销量', id: 'sales' }] }
      if (a[0] === 'bot' && a[1] === 'chats')
        return {
          chats: [
            { id: 'chat', closed: false, home: false },
            { id: 'home', title: 'Home', closed: false, home: true },
            { id: 'closed', closed: true, home: false }
          ]
        }
      return extra(a, b)
    },
    async () => 'plugin:feishu-topics'
  )
  return { bot, calls }
}
test('CLI 首问只发 handoff 一遍，使用 stdin 和明确身份，仅接受原始地址回执，支持 Home 会话校验', async () => {
  const f = native(async (a, b) => {
    assert.deepEqual(a.slice(0, 10), [
      'orchestration',
      'send',
      '--from',
      'plugin:feishu-topics',
      '--to',
      'bot:sales',
      '--chat',
      'new',
      '--type',
      'handoff'
    ])
    assert(a.includes('--full') && a.includes('--body-file'))
    assert.equal(b, '消息 $(echo test)')
    return { message: { id: 'msg', to_handle: 'orca_session_id:chat' } }
  })
  assert.deepEqual(await f.bot.start('sales', undefined, '消息 $(echo test)', 'round'), { chat: 'chat' })
  await f.bot.verify('sales', 'chat')
  await f.bot.verify('sales', 'home')
  await assert.rejects(f.bot.verify('sales', 'closed'))
  await assert.rejects(f.bot.verify('sales', 'other'))
  assert.equal(f.calls.filter((a) => a[0] === 'orchestration').length, 1)
  await assert.rejects(
    native(async () => ({ message: { id: 'x' } })).bot.start('sales', undefined, 'x', 'round')
  )
})
test('续问 agent send / wait / read 一致，拒绝工具原文、旧结果、混合轮次', async () => {
  const job = j()
  let mode = 'correct'
  const f = native(async (a) => {
    if (a[1] === 'send') {
      assert.equal(a[3], '问题')
      return { status: 'accepted', receipt: { orcaSessionId: 'chat', requestId: 'req' } }
    }
    if (a[1] === 'wait')
      return {
        status: 'done',
        outcome: 'success',
        turn: mode === 'bad' ? 'shared' : 'single',
        orcaSessionId: 'chat'
      }
    if (a[1] === 'read')
      return {
        kind: 'chat',
        orcaSessionId: 'chat',
        state: 'done',
        entries: [
          { kind: 'tool', text: 'NEVER' },
          {
            kind: 'message',
            role: 'assistant',
            text: mode === 'old' ? '上一条' : '[' + marker(job.id) + '] 最终答案'
          }
        ]
      }
    return { items: [] }
  })
  job.request = (await f.bot.start('sales', 'chat', '问题', job.id)).request
  assert.equal((await f.bot.poll(t, job)).answer, '最终答案')
  mode = 'old'
  assert.equal((await f.bot.poll(t, job)).answer, undefined)
  mode = 'bad'
  await assert.rejects(f.bot.poll(t, job))
})
test('事项归属、问题事件、版本与回执绑定，平台授权不转交', async () => {
  const job = j(),
    tag = marker(job.id)
  const item = {
    owner: { botId: 'sales' },
    uid: 'item',
    chat: { id: 'chat', kind: 'chat' },
    status: 'needs_you',
    number: 17,
    version: 2,
    question: {
      eventId: 'e4',
      text: tag + ' 周期',
      decisions: [{ question: '使用哪个周期？', replies: [{ label: '上周' }, { label: '本周' }] }]
    }
  }
  assert.deepEqual(readQuestion(item, t, tag), question)
  assert(!readQuestion(item, t, 'mismatch'))
  assert(!readQuestion({ ...item, owner: { botId: 'other' } }, t, tag))
  assert.throws(() =>
    readQuestion({ ...item, question: { ...item.question, text: tag + ' 插件审批 --approve' } }, t, tag)
  )
  let sent = ''
  const f = native(async (a) => {
    if (a[1] === 'send') {
      sent = a[3]
      return { status: 'accepted', receipt: { requestId: 'req', orcaSessionId: 'chat' } }
    }
    return {
      item: sent ? { ...item, version: 3, question: null } : item,
      events: [
        {
          kind: 'commented',
          actor: { kind: 'bot', botId: 'sales', chatId: 'chat' },
          data: { text: 'ACK-proof' }
        }
      ]
    }
  })
  assert(await f.bot.current(t, question))
  assert(!(await f.bot.current(t, { ...question, version: 1 })))
  await f.bot.relay(t, question, '上周', 'ACK-proof', job.id)
  assert(sent.includes('--expected-version 2'))
  assert(!f.calls.some((a) => a.includes('set')))
  assert(await f.bot.confirmed(t, question, 'ACK-proof'))
  assert(!(await f.bot.confirmed(t, question, 'ACK-other')))
})
test('手动绑定自动建立长连接，生成纯字母数字配对码，私聊发码后无缝转为正式在线', async () => {
  const h = testHost()
  let d: any,
    count = 0,
    closed = 0
  const platform = {
    create: () =>
      ({
        identify: async () => ({ name: '测试', app: 'cli_fixture', tenant: 'tenant', self: 'robot' }),
        grants: async () => [],
        list: async () => [{ id: 'project', name: '测试群' }]
      }) as any,
    register: () => {
      throw Error()
    },
    connect: (_a: string, _s: string, dispatcher: any, changed: (s: string) => void) => {
      count++
      d = dispatcher
      changed('在线')
      return () => {
        closed++
      }
    }
  }
  const c = new Controller(h.host, new Bot() as any, platform)
  await c.init()
  const { scope } = await c.handle('addApp')
  const bound = await c.handle('manual', { scope, app: 'cli_fixture', secret: 'test-only' })
  assert.equal(count, 1)
  assert.equal(bound.paired, false)
  assert.equal(bound.connected, true)
  assert.equal(bound.status, '待验证主人')
  assert.match(bound.pairing.code, /^ORCA-[A-Z0-9]{6}$/)
  try {
    await assert.rejects(c.handle('open', { scope }))
    assert.equal(count, 1)
    // Group message with pairing code must NOT pair (DM only)
    const groupMsg = raw()
    groupMsg.message.content = JSON.stringify({ text: '@_user_1 ' + bound.pairing.code })
    await d.invoke(
      { ...env(groupMsg), header: { ...env(groupMsg).header, app_id: 'cli_fixture' } },
      { needCheck: false }
    )
    assert(!c.s.identity.owner)
    // Wrong app DM must NOT pair
    const dmMsg = raw()
    dmMsg.message.chat_type = 'p2p'
    dmMsg.message.chat_id = 'dm_room'
    dmMsg.message.mentions = []
    dmMsg.message.content = JSON.stringify({ text: bound.pairing.code })
    await d.invoke(env(dmMsg), { needCheck: false })
    assert(!c.s.identity.owner)
    // Exact DM from owner verifies and seamlessly promotes to online WITHOUT reconnect
    await d.invoke(
      { ...env(dmMsg), header: { ...env(dmMsg).header, app_id: 'cli_fixture' } },
      { needCheck: false }
    )
    assert.equal(c.s.identity.owner, 'me')
    assert.equal(c.s.online, true)
    assert.equal(count, 1)
    assert.equal(closed, 0)
    const after = await c.handle('snapshot', { scope })
    assert.equal(after.paired, true)
    assert.equal(after.status, '在线')
    assert.equal(after.pairing, null)
  } finally {
    await c.shutdown()
  }
  assert.equal(closed, 1)
  assert(!JSON.stringify(await c.handle('snapshot')).includes('test-only'))
})
test('授权链接复用、取消失效、授权完成只绑定一次，秘密不泄露到面板', async () => {
  const h = testHost()
  let finish: any,
    count = 0
  const c = new Controller(h.host, new Bot() as any, {
    connect: (_a, _s, _d, changed) => {
      changed('在线')
      return () => {}
    },
    create: () =>
      ({
        identify: async () => ({ name: '测试', app: 'cli_fixture', tenant: 'tenant', self: 'robot' }),
        grants: async () => []
      }) as any,
    register: async (signal, ready) => {
      count++
      ready('https://open.feishu.cn/', Date.now() + 5000)
      return new Promise<any>((resolve, reject) => {
        finish = resolve
        signal.addEventListener('abort', () => reject(Error()))
      })
    }
  })
  await c.init()
  const { scope } = await c.handle('addApp')
  const a = await c.handle('authorize', { scope })
  assert.deepEqual(await c.handle('authorize', { scope }), a)
  assert.equal(count, 1)
  await c.handle('cancel', { scope })
  assert.equal((await c.handle('snapshot', { scope })).auth, null)
  await c.handle('authorize', { scope })
  finish({ client_id: 'cli_fixture', client_secret: 'fixture-only', user_info: { open_id: 'me' } })
  await new Promise((r) => setTimeout(r, 20))
  assert(c.s.identity.owner)
  assert.equal(count, 2)
  assert.equal((await c.handle('snapshot')).auth, null)
  assert(!JSON.stringify(await c.handle('snapshot')).includes('fixture-only'))
  c.shutdown()
})
test('保存时核对群范围扩大、版本冲突与插件发件身份', async () => {
  const h = testHost()
  const scope = uid()
  const vault = new Vault(h.host)
  await vault.load()
  await vault.save(scope, config())
  h.secrets.set(credentialKey(scope), 'test-only')
  const c = new Controller(h.host, new Bot() as any)
  await c.init()
  assert.equal((await c.handle('snapshot')).sender, 'plugin:feishu-topics')
  await c.handle('save', { scope, rules: { ...config().rules, groups: ['project'] }, revision: 0 })
  await assert.rejects(c.handle('save', { scope, rules: config().rules, revision: 0, expand: true }))
  await assert.rejects(c.handle('save', { scope, rules: config().rules, revision: 1 }))
  await c.handle('save', { scope, rules: config().rules, revision: 1, expand: true })
  assert.equal(c.s.revision, 2)
  c.shutdown()
})
