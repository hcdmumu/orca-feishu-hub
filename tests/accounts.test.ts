import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Controller } from '../src/worker'
import { NativeBots } from '../src/orca'
import { Accounts } from '../src/accounts'
import { Vault, credentialKey, registryKey } from '../src/store'
import { Bot, config, fixture, incoming, testHost } from './fixture'
import { ticketCard } from '../src/cards'
import { type Rules, allowed, route, uid } from '../src/model'

const primary = uid()
const otherApp = 'cli_second'
const secondary = { app: otherApp, secret: 'isolated-second' }
async function harness(s = config()) {
  const h = testHost()
  const network: string[] = [],
    closed: string[] = [],
    identified: string[] = []
  const bot = new Bot()
  const platform = {
    create: (app: string, secret: string) =>
      ({
        async identify() {
          identified.push(app)
          return { app, name: s.identity.name, tenant: 'second', self: 'other' }
        },
        grants: async () => [],
        list: async (room?: string) => [
          {
            id: room ? 'colleague' : 'project',
            name: (room ? '同事' : '群') + (app === otherApp ? '乙' : '甲')
          }
        ]
      }) as any,
    register: async () => {
      throw Error('unexpected registration')
    },
    connect: (app: string, secret: string, _d: unknown, change: (s: string) => void) => {
      assert.equal(secret, app === otherApp ? secondary.secret : 'isolated-original')
      network.push(app)
      change('在线')
      return () => {
        closed.push(app)
      }
    }
  }
  const accounts = new Accounts(h.host)
  await accounts.read()
  await accounts.save(primary, s)
  h.secrets.set(credentialKey(primary), 'isolated-original')
  const start = async () => {
    const c = new Controller(h.host, bot as any, platform)
    await c.init()
    return c
  }
  const c = await start()
  const add = async () => {
    const { scope } = await c.handle('addApp', { scope: primary })
    return c.handle('manual', { scope, ...secondary })
  }
  return { ...h, c, start, add, network, closed, identified, bot }
}
test('首台与后续机器人独立保存，切换和重载保留话题、去重记录与各自的名单', async () => {
  const f = fixture()
  await f.engine.receive(incoming())
  await f.ticks(3)
  const original = structuredClone(f.state())
  const h = await harness(original)
  const { c } = h
  const oldHead = h.storage.get(registryKey)
  const begin = await c.handle('snapshot')
  await c.handle('selectApp', { scope: primary })
  assert.equal(oldHead, h.storage.get(registryKey))
  const pages = () => [...h.storage].filter(([k]) => k.includes(primary))
  const originalPages = pages()
  assert(originalPages.length)
  const added = await h.add()
  const scope = added.scope
  assert.deepEqual(
    added.apps.map((a: any) => a.name),
    ['话题小助手 · 1', '话题小助手 · 2']
  )
  assert(!added.paired && added.connected)
  assert.equal(added.status, '待验证主人')
  assert.match(added.pairing.code, /^ORCA-[A-Z0-9]{6}$/)
  assert.deepEqual(added.rules.people, [])
  assert.deepEqual(added.topics, [])
  assert.deepEqual(added.jobs, [])
  await c.handle('selectApp', { scope })
  const rules = structuredClone(config().rules)
  rules.groups = ['project']
  rules.features[0].alias = 'newAlias'
  rules.people = ['colleague']
  await c.handle('groups', { scope })
  await c.handle('members', { scope, room: 'project' })
  const saved = await c.handle('save', { scope, rules, revision: added.revision })
  await assert.rejects(c.handle('save', { scope, rules, revision: added.revision }))
  await assert.rejects(c.handle('save', { rules, revision: begin.revision }))
  await assert.rejects(c.handle('snapshot', { scope: 'missing' }))
  await c.shutdown()
  const restarted = await h.start()
  const view = await restarted.handle('snapshot')
  assert.equal(view.scope, scope)
  assert.deepEqual(view.rules, rules)
  assert.deepEqual(pages(), originalPages)
  assert.equal(view.revision, saved.revision)
  assert.equal(view.groups[0].name, '群乙')
  assert.equal(view.people[0].name, '同事乙')
  await restarted.handle('selectApp', { scope: primary })
  assert.deepEqual(restarted.s, original)
  assert.deepEqual((await restarted.handle('snapshot')).groups, [])
  assert.deepEqual(h.network, [otherApp])
  assert.deepEqual(h.bot.calls, [])
  for (const obj of [view, ...h.storage.values()]) {
    const text = JSON.stringify(obj)
    assert(
      !text.includes(otherApp) && !text.includes(secondary.secret) && !text.includes('isolated-original')
    )
  }
  await restarted.shutdown()
})
test('同一应用不得重复添加或改写原凭据；新机器人无法重用其他应用的专用会话与来源', async () => {
  const s = config()
  s.rules.overrides = [
    {
      group: 'project',
      defaultKey: 'portrait',
      policies: [
        {
          key: 'portrait',
          policy: {
            kind: 'branch',
            source: 'base',
            anchor: 'demo',
            preview: '',
            date: '',
            branches: ['a'],
            consent: true
          }
        }
      ]
    }
  ]
  const h = await harness(s),
    { c } = h
  const b = await h.add()
  const { scope } = await c.handle('addApp', { scope: primary })
  await assert.rejects(
    c.handle('manual', { scope, app: otherApp, secret: 'ignored-not-saved' }),
    /已添加/
  )
  assert.deepEqual(h.identified, [otherApp])
  assert.equal(h.secrets.get(credentialKey(b.scope)), secondary.secret)
  const rules = config().rules
  rules.overrides = [
    {
      group: 'project',
      defaultKey: 'portrait',
      policies: [{ key: 'portrait', policy: { kind: 'bind', chat: 'a', consent: true } }]
    }
  ]
  await assert.rejects(
    c.handle('save', { scope: b.scope, rules, revision: b.revision }),
    /其他飞书机器人/
  )
  await assert.rejects(
    c.handle('anchors', { scope: b.scope, bot: 'portrait', chat: 'base' }),
    /其他飞书机器人/
  )
  assert.deepEqual(
    (await c.handle('chats', { scope: b.scope, bot: 'portrait' })).map((v: any) => v.id),
    ['b']
  )
  assert.deepEqual(h.network, [otherApp])
  await c.shutdown()
})
test('不同应用可同时在线；首台正式连接恢复，次台未配对不自动恢复；同应用并发只启动一次', async () => {
  const s = config()
  s.online = true
  const h = await harness(s),
    { c } = h
  try {
    const b = await h.add()
    const v = await c.handle('selectApp', { scope: b.scope })
    assert(v.connected && v.status === '待验证主人' && v.apps[0].status === '在线')
    assert.equal(v.apps.filter((a: any) => a.connected).length, 2)
    await assert.rejects(c.handle('open', { scope: b.scope }))
    assert.deepEqual(h.network, ['demo', otherApp])
    assert.deepEqual(h.closed, [])
  } finally {
    await c.shutdown()
  }
  const next = await h.start()
  try {
    const v = await next.handle('snapshot')
    assert.equal(v.apps[0].status, '在线')
    assert(!v.connected)
    assert.deepEqual(h.network, ['demo', otherApp, 'demo'])
    await next.handle('close', { scope: primary })
    const opens = await Promise.allSettled(
      [v.scope, primary, primary, v.scope].map((scope) => next.handle('open', { scope }))
    )
    assert.equal(opens.filter((r) => r.status === 'fulfilled').length, 2)
    assert.deepEqual(h.network.slice(-2).sort(), [otherApp, 'demo'].sort())
    await next.handle('close', { scope: primary })
    const saved = await next.handle('snapshot', { scope: v.scope })
    assert(saved.connected && saved.status === '待验证主人')
    assert(!saved.apps[0].connected)
  } finally {
    await next.shutdown()
  }
})
test('写入中断保留已提交日志和凭据，并发提交不会丢失另一台机器人的变更', async () => {
  const h = await harness()
  const put = h.host.storage.set
  h.host.storage.set = async (k: string, v: any) => {
    if (k === registryKey) throw Error('mock disk')
    await put(k, v)
  }
  await assert.rejects(h.add(), /mock disk/)
  assert.equal([...h.secrets.keys()].filter((k) => k.startsWith('robots.v1.credential.')).length, 1)
  assert.deepEqual(await new Vault(h.host).load(), [[primary, config()]])
  h.host.storage.set = put
  const b = await h.add()
  await h.c.shutdown()
  const accounts = new Accounts(h.host)
  const entries = await accounts.read()
  const a = structuredClone(entries[0][1]),
    other = structuredClone(entries[1][1])
  a.logs.push({ time: 1, note: '甲' })
  other.revision += 8
  await Promise.all([accounts.save(primary, a), accounts.save(b.scope, other)])
  assert.deepEqual(await new Accounts(h.host).read(), [
    [primary, a],
    [b.scope, other]
  ])
})
test('保存仅修改所选 Bot 和指定群，别名、群默认、全局默认及 Bot 独立权限正确', async () => {
  const { c } = await harness()
  const s = await c.handle('snapshot')
  const r: Rules = structuredClone(s.rules)
  r.features[0].memberAccessMode = 'selected'
  r.features[0].members = ['colleague']
  r.features[1].alias = 'week'
  r.features[1].dm = false
  r.features[1].groups = ['project']
  r.features[1].members = []
  r.overrides = [
    {
      group: 'project',
      defaultKey: 'sales',
      policies: [{ key: 'sales', policy: { kind: 'seed', version: 1, summary: '仅此群' } }]
    }
  ]
  const now = await c.handle('save', { scope: primary, revision: s.revision, rules: r })
  assert.equal(now.rules.features[0].alias, s.rules.features[0].alias)
  assert.equal(route(c.s, incoming()).policy?.kind, 'seed')
  assert.equal(route(c.s, incoming({ text: '/画像 好' })).feature?.key, 'portrait')
  assert.equal(route(c.s, incoming({ room: 'other' })).feature?.key, 'portrait')
  assert(!allowed(c.s, incoming({ dm: true }), r.features[1]))
  assert(allowed(c.s, incoming({ dm: true }), r.features[0]))
  assert.equal(route(c.s, incoming({ actor: 'colleague', text: '/week 查' })).stop !== undefined, true)
  assert.equal(route(c.s, incoming({ actor: 'colleague', text: '/画像 查' })).feature?.key, 'portrait')
  assert(route(c.s, incoming({ actor: 'visitor' })).stop)
  const same = structuredClone(r)
  same.features.push({ ...same.features[1], key: 'other', alias: 'extra' })
  await assert.rejects(
    c.handle('save', { scope: primary, revision: now.revision, rules: same }),
    /已绑定/
  )
  await c.shutdown()
})
test('现行命令、选择卡和日常用语一致，无历史命令别名或兼容提示', async () => {
  const f = fixture()
  for (const text of ['/换机器人', '/查看绑定', '/新话题']) await f.engine.receive(incoming({ text }))
  assert.equal(f.io.sends.length, 3)
  for (const x of f.io.sends) assert.match(String(x.body), /选择 Orca Bot/)
  await f.engine.receive(incoming({ text: '/换特性' }))
  assert.equal(f.io.sends.length, 4)
  assert.match(String(f.io.sends[3].body), /^⚠️ 未找到可用别名 \/换特性/)
  assert.doesNotMatch(String(f.io.sends[3].body), /换机器人|选择 Orca Bot/)
  assert.equal(f.jobs().length, 0)
  const card = ticketCard({ token: 'sample', type: 'choose' } as any, '', ['示例'])
  assert.match(JSON.stringify(card), /选择 Orca Bot/)
  for (const path of [
    'src/panel.ts',
    'src/panel.html',
    'src/model.ts',
    'src/engine.ts',
    'src/cards.ts',
    'src/worker.ts',
    'plugin/orca-plugin.json',
    'README.md'
  ]) {
    const body = readFileSync(path, 'utf8')
    assert(!/特性|旧版|迁移|降级|回退/.test(body), path)
  }
  const ui = readFileSync('src/panel.ts', 'utf8')
  assert(!/终端|总线|FT-|应用到草稿|Yebot|EC-DW-Master1|OrcaPlayground|Task Get/i.test(ui))
})

test('同时打开两个接入向导不会共享授权；取消后旧申请不能再写入', async () => {
  const h = await harness()
  const [a, b] = await Promise.all([1, 2].map(() => h.c.handle('addApp', { scope: primary })))
  assert.notEqual(a.scope, b.scope)
  await h.c.handle('abandon', { scope: a.scope })
  await assert.rejects(h.c.handle('manual', { scope: a.scope, ...secondary }))
  await assert.rejects(h.c.handle('abandon', { scope: primary }))
  const saved = await h.c.handle('manual', { scope: b.scope, ...secondary })
  assert.equal(saved.scope, b.scope)
  assert.equal(saved.apps.length, 2)
  await assert.rejects(h.c.handle('abandon', { scope: b.scope }))
  assert.equal(h.identified.length, 1)
  assert.deepEqual(h.network, [otherApp])
  await h.c.shutdown()
})
test('暂停的本机 Bot 可辨识且不可用，会话标题不暴露内部编号', async () => {
  const native = new NativeBots(async (args) =>
    args[1] === 'list'
      ? {
          bots: [
            { id: 'a', name: '示例甲' },
            { id: 'b', name: '示例乙', paused: true }
          ]
        }
      : { chats: [{ id: 'first', title: 'FT-' + 'f'.repeat(32), home: false, closed: false }] }
  )
  assert((await native.roster())[1].paused)
  assert.deepEqual(await native.bots(), [{ id: 'a', name: '示例甲' }])
  assert.equal((await native.chats('a'))[0].name, '会话 1')
  await assert.rejects(native.chats('b'))
})
test('恢复时一台凭据缺失不会让另一台机器人误连或无法手动接入', async () => {
  const h = await harness()
  const other = await h.add()
  await h.c.handle('open', { scope: primary, exclusive: true })
  await h.c.shutdown()
  h.secrets.delete(credentialKey(primary))
  const next = await h.start()
  try {
    const view = await next.handle('snapshot', { scope: primary })
    assert.equal(view.status, '需要修复')
    assert.deepEqual(h.network, [otherApp, 'demo'])
    await next.handle('open', { scope: other.scope })
    assert.deepEqual(h.network, [otherApp, 'demo', otherApp])
  } finally {
    await next.shutdown()
  }
})

test('首启不读试用数据或凭据，空向导无写入，首台和第二台从添加到重启只使用独立的配置和凭据', async () => {
  const { host, storage, secrets } = testHost()
  const oldStorage: [string, unknown][] = [
    ['topics.head', { slot: 1, count: 1 }],
    ['journal.1.0', 'trial'],
    ['topics.selection', 'other']
  ]
  const oldSecrets: [string, string][] = [
    ['topics.key', 'test-only-unusable'],
    ['app.cli_sampleA', 'trial-only']
  ]
  for (const [key, v] of oldStorage) storage.set(key, v)
  for (const [key, v] of oldSecrets) secrets.set(key, v)
  const touches: string[] = []
  for (const api of [host.storage, host.secrets])
    for (const method of ['get', 'set', 'delete']) {
      const original = api[method]
      api[method] = async (key: string, v: any) => {
        touches.push(key)
        assert(key.startsWith('robots.v1.'), 'unexpected access ' + key)
        return original(key, v)
      }
    }
  const credentials = new Map<string, string>()
  const hydrated: string[] = []
  const start = async () => {
    const c = new Controller(host, new Bot() as any, {
      register: async () => {
        throw Error('unexpected registration')
      },
      connect: (_app, _secret, _d, changed) => {
        changed('在线')
        return () => {}
      },
      create: (app, secret) => {
        assert.equal(secret, credentials.get(app))
        hydrated.push(app)
        return {
          identify: async () => ({ app, name: '演示', self: app + 'bot', tenant: app + 'org' }),
          grants: async () => []
        } as any
      }
    })
    await c.init()
    return c
  }
  let c = await start()
  const fresh = await c.handle('snapshot')
  assert.deepEqual(fresh.apps, [])
  assert.equal(fresh.scope, '')
  assert.deepEqual(touches, [registryKey])
  const cancelled = await c.handle('addApp')
  await assert.rejects(c.handle('save', { scope: cancelled.scope, revision: 0, rules: config().rules }))
  await c.handle('abandon', { scope: cancelled.scope })
  assert.deepEqual([...storage], oldStorage)
  assert.deepEqual([...secrets], oldSecrets)
  const scopes: string[] = []
  for (const letter of ['A', 'B']) {
    const { scope } = await c.handle('addApp')
    const app = 'cli_sample' + letter,
      secret = 'only-fixture-' + letter
    credentials.set(app, secret)
    const bound = await c.handle('manual', { scope, app, secret })
    assert(!bound.paired && bound.connected)
    assert.equal(bound.status, '待验证主人')
    assert.equal(bound.rules.features.length, 0)
    assert.equal(secrets.get(credentialKey(scope)), secret)
    assert(!JSON.stringify([...storage]).includes(secret))
    await assert.rejects(c.handle('save', { revision: bound.revision, rules: config().rules }))
    const r = config().rules
    r.features[0].alias = 'alias' + letter
    await c.handle('save', { scope, rules: r, revision: bound.revision })
    await c.handle('selectApp', { scope })
    scopes.push(scope)
    await c.shutdown()
    c = await start()
    const view = await c.handle('snapshot')
    assert.equal(view.scope, scope)
    assert.equal(view.rules.features[0].alias, 'alias' + letter)
    assert.equal(view.apps.length, scopes.length)
    assert(view.apps.every((x: any) => !x.connected))
  }
  assert.deepEqual(hydrated, ['cli_sampleA', 'cli_sampleA', 'cli_sampleB', 'cli_sampleA', 'cli_sampleB'])
  assert.equal((await c.handle('selectApp', { scope: scopes[0] })).rules.features[0].alias, 'aliasA')
  assert.equal((await c.handle('selectApp', { scope: scopes[1] })).rules.features[0].alias, 'aliasB')
  for (const [key, v] of oldStorage) assert.deepEqual(storage.get(key), v)
  for (const [key, v] of oldSecrets) assert.deepEqual(secrets.get(key), v)
  assert(touches.every((key) => key.startsWith('robots.v1.')))
  await c.shutdown()
})
test('互换密文页、移除密钥或破坏目录均停止恢复，不启动任何机器人', async () => {
  for (const scenario of ['swap', 'missing', 'index']) {
    const h = await harness()
    await h.add()
    await h.c.shutdown()
    const pages = [...h.storage.keys()].filter((k) => k.startsWith('robots.v1.data.'))
    assert.equal(pages.length, 2)
    if (scenario === 'swap') h.storage.set(pages[0], h.storage.get(pages[1]))
    if (scenario === 'missing') h.secrets.delete('robots.v1.encryption')
    if (scenario === 'index') h.storage.set(registryKey, 'invalid')
    const before = h.network.length
    await assert.rejects(h.start())
    assert.equal(h.network.length, before)
  }
})
test('首次保存失败不暴露半台机器人，不遗留授权，重试可成功', async () => {
  const h = testHost(),
    put = h.host.storage.set
  const start = async () => {
    const c = new Controller(h.host, new Bot() as any, {
      create: (app) =>
        ({
          identify: async () => ({ app, self: 'bot', tenant: 'org', name: '初始助手' }),
          grants: async () => []
        }) as any,
      register: async () => {
        throw Error()
      },
      connect: () => {
        throw Error()
      }
    })
    await c.init()
    return c
  }
  let c = await start()
  const { scope } = await c.handle('addApp')
  h.host.storage.set = async (k: string, v: any) => {
    if (k === registryKey) throw Error('full')
    await put(k, v)
  }
  await assert.rejects(c.handle('manual', { scope, ...secondary }), /full/)
  assert.equal(h.storage.size, 0)
  assert(!h.secrets.has(credentialKey(scope)))
  await c.shutdown()
  h.host.storage.set = put
  c = await start()
  assert.deepEqual((await c.handle('snapshot')).apps, [])
  const again = await c.handle('addApp')
  const result = await c.handle('manual', { scope: again.scope, ...secondary })
  assert.equal(result.apps.length, 1)
  assert.equal(result.app, '初始助手')
  await c.shutdown()
})

test('目录已提交但响应中断时按持久化结果确认，不会清掉已生效的数据页', async () => {
  const h = await harness()
  const put = h.host.storage.set
  h.host.storage.set = async (k: string, v: any) => {
    await put(k, v)
    if (k === registryKey) throw Error('ack lost')
  }
  const added = await h.add()
  assert.equal(added.apps.length, 2)
  assert.equal(h.secrets.get(credentialKey(added.scope)), secondary.secret)
  h.host.storage.set = put
  await h.c.shutdown()
  const reloaded = await h.start()
  assert.equal((await reloaded.handle('snapshot')).apps.length, added.apps.length)
  assert.deepEqual(
    (await reloaded.handle('snapshot')).apps.map((a: any) => a.name),
    added.apps.map((a: any) => a.name)
  )
  await reloaded.shutdown()
})
