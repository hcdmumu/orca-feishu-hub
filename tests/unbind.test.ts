import test from 'node:test'
import assert from 'node:assert/strict'
import { Controller } from '../src/worker'
import { Accounts } from '../src/accounts'
import { credentialKey } from '../src/store'
import { uid } from '../src/model'
import { Bot, config, incoming, testHost } from './fixture'

function platform() {
  return {
    create: () =>
      ({
        identify: async () => ({
          name: '解绑测试助手',
          app: 'cli_unbind0000000001',
          tenant: 'tenant',
          self: 'robot'
        }),
        grants: async () => []
      }) as any,
    register: async () => {
      throw Error('unused')
    },
    connect: (_a: string, _s: string, _d: any, changed: (s: string) => void) => {
      changed('在线')
      return () => {}
    }
  }
}

test('移除绑定会清理 fallback、群覆盖、对应话题与引用，且保留其他 Bot 及其话题', async () => {
  const h = testHost()
  const scope = uid()
  const s = config()
  s.identity.app = 'cli_unbind0000000001'
  s.rules.fallback = 'portrait'
  s.rules.features[0].policy = { kind: 'bind', chat: 'a', consent: true }
  s.rules.overrides = [
    {
      group: 'project',
      defaultKey: 'portrait',
      policies: [{ key: 'portrait', policy: { kind: 'bind', chat: 'c', consent: true } }]
    },
    {
      group: 'other',
      defaultKey: 'sales',
      policies: [{ key: 'portrait', policy: { kind: 'new' } }]
    }
  ]
  s.topics = {
    t_portrait: {
      key: 'portrait',
      bot: 'portrait',
      room: 'project',
      dm: false,
      person: 'me',
      root: 'm1',
      chat: 'a',
      strategy: 'bind',
      version: 1,
      cursor: 100,
      seen: ['m1'],
      policyVersion: 1,
      label: '话题 1'
    },
    t_sales: {
      key: 'sales',
      bot: 'sales',
      room: 'other',
      dm: false,
      person: 'me',
      root: 'm2',
      chat: 'b',
      strategy: 'new',
      version: 1,
      cursor: 100,
      seen: ['m2'],
      policyVersion: 1,
      label: '话题 2'
    }
  }
  s.refs = { r1: 't_portrait', r2: 't_sales' }
  s.chatRules = { a: 'hash-a', b: 'hash-b' }
  s.jobs = {
    j_review: {
      id: 'j_review',
      topic: 't_portrait',
      input: incoming({ id: 'm1' }),
      stage: 'review',
      start: Date.now(),
      reply: 'secret'
    }
  }
  s.cards = {
    c1: {
      token: 'c1',
      job: 'j_review',
      type: 'ask',
      expires: Date.now() + 60000,
      state: 'open'
    }
  }

  const accounts = new Accounts(h.host)
  await accounts.read()
  await accounts.save(scope, s)
  await h.host.secrets.set(credentialKey(scope), 'secret-unbind-1')

  const bot = new Bot()
  const c = new Controller(h.host, bot as any, platform())
  await c.init()

  // Missing confirm or unknown key should be rejected
  await assert.rejects(c.handle('removeFeature', { scope, key: 'portrait' }), /请确认移除/)
  await assert.rejects(
    c.handle('removeFeature', { scope, key: 'missing', confirm: true }),
    /不存在或已移除/
  )

  const next = await c.handle('removeFeature', { scope, key: 'portrait', confirm: true })
  assert.deepEqual(
    next.rules.features.map((f: any) => f.key),
    ['sales']
  )
  assert.equal(next.rules.fallback, '')
  assert.deepEqual(next.rules.overrides, [{ group: 'other', defaultKey: 'sales', policies: [] }])
  assert.equal(next.topics.length, 1)
  assert.equal(next.topics[0].feature, '销量预测')
  assert(next.logs.some((l: any) => l.note.includes('已移除 Bot 绑定：商品画像')))

  // Verify persisted internal state cleaned refs, chatRules, review job and open card
  const persisted = new Map(await new Accounts(h.host).read()).get(scope)!
  assert.deepEqual(Object.keys(persisted.topics), ['t_sales'])
  assert.deepEqual(persisted.refs, { r2: 't_sales' })
  assert.deepEqual(persisted.chatRules, { b: 'hash-b' })
  assert.equal(persisted.jobs.j_review.stage, 'done')
  assert.equal(persisted.jobs.j_review.reply, undefined)
  assert.equal(persisted.cards.c1.state, 'closed')

  // Re-binding the same Orca Bot and fixed chat 'a' should succeed cleanly
  const reboundRules = structuredClone(next.rules)
  reboundRules.features.push({
    key: 'portrait_v2',
    bot: 'portrait',
    name: '商品画像',
    alias: '画像',
    enabled: true,
    public: true,
    dm: true,
    dmSessionMode: 'reuse',
    groupAt: true,
    groups: [],
    members: [],
    delegate: false,
    mode: '流式卡片',
    policy: { kind: 'bind', chat: 'a', consent: true }
  })
  const saved = await c.handle('save', { scope, revision: next.revision, rules: reboundRules })
  assert.equal(saved.rules.features.length, 2)
  assert.deepEqual(saved.rules.features[1].policy, { kind: 'bind', chat: 'a', consent: true })

  await c.shutdown()
})

test('当存在多个本机不可用且开启的 Bot 时，可直接逐个移除绑定不受其他不可用 Bot 校验阻塞', async () => {
  const h = testHost()
  const scope = uid()
  const s = config()
  s.identity.app = 'cli_unbind0000000001'
  // Both portrait and sales are unavailable on local machine; only 'alive' exists
  s.rules.features.push({
    key: 'alive',
    bot: 'alive',
    name: '可用助手',
    alias: 'alive',
    enabled: true,
    public: true,
    dm: true,
    dmSessionMode: 'reuse',
    groupAt: true,
    groupReplyMode: 'thread',
    groupReplyModeOverrides: {},
    groupPolicyOverrides: {},
    groups: [],
    members: [],
    memberAccessMode: 'owner_only',
    groupConfirmMode: 'group_owner_and_requester',
    delegate: false,
    needsYouToOwnerDm: false,
    autoWatch: [],
    mode: '流式卡片',
    policy: { kind: 'new' }
  })
  s.rules.fallback = 'sales'

  const accounts = new Accounts(h.host)
  await accounts.read()
  await accounts.save(scope, s)
  await h.host.secrets.set(credentialKey(scope), 'secret-unbind-2')

  const bot = new Bot()
  bot.bots = async () => [{ id: 'alive', name: '可用助手' }]

  const c = new Controller(h.host, bot as any, platform())
  await c.init()

  const after1 = await c.handle('removeFeature', { scope, key: 'portrait', confirm: true })
  assert.deepEqual(
    after1.rules.features.map((f: any) => f.key),
    ['sales', 'alive']
  )
  assert.equal(after1.rules.fallback, 'sales')

  const after2 = await c.handle('removeFeature', { scope, key: 'sales', confirm: true })
  assert.deepEqual(
    after2.rules.features.map((f: any) => f.key),
    ['alive']
  )
  assert.equal(after2.rules.fallback, '')

  await c.shutdown()
})

test('目标 Bot 有进行中的消息时禁止移除绑定，不影响无进行中消息的其他 Bot', async () => {
  const h = testHost()
  const scope = uid()
  const s = config()
  s.identity.app = 'cli_unbind0000000001'
  s.topics = {
    t_busy: {
      key: 'portrait',
      bot: 'portrait',
      room: 'project',
      dm: false,
      person: 'me',
      root: 'm1',
      chat: 'a',
      strategy: 'new',
      version: 1,
      cursor: 0,
      seen: [],
      policyVersion: 1,
      label: '话题 1'
    }
  }
  s.jobs = {
    j_busy: {
      id: 'j_busy',
      topic: 't_busy',
      input: incoming({ id: 'm1' }),
      stage: 'running',
      start: Date.now()
    }
  }

  const accounts = new Accounts(h.host)
  await accounts.read()
  await accounts.save(scope, s)
  await h.host.secrets.set(credentialKey(scope), 'secret-unbind-3')

  const bot = new Bot()
  const c = new Controller(h.host, bot as any, platform())
  await c.init()

  await assert.rejects(
    c.handle('removeFeature', { scope, key: 'portrait', confirm: true }),
    /有进行中的消息/
  )

  // Removing the idle bot 'sales' still succeeds
  const after = await c.handle('removeFeature', { scope, key: 'sales', confirm: true })
  assert.deepEqual(
    after.rules.features.map((f: any) => f.key),
    ['portrait']
  )

  await c.shutdown()
})
