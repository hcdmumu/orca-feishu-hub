import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Controller, makePairingCode } from '../src/worker'
import { Feishu, fetchAvatar, maxAvatarBytes } from '../src/feishu'
import {
  buildAddons,
  buildScopeManifest,
  defaultScopeGroupIds,
  modes,
  normalizeScopeGroups,
  requiredScopeGroupIds,
  resolveTenantScopes,
  scopeGroups,
  uid,
  validate
} from '../src/model'
import { Bot, config, fixture, incoming, testHost } from './fixture'

const PNG_BYTES = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex'
)
const JPEG_BYTES = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex')
const WEBP_BYTES = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(8)])

test('bot/v3/info 头像下载支持官方域名与常见位图格式，拒绝 SSRF、非图片与超限内容', async () => {
  const pngData = await fetchAvatar(
    'https://s1-imfile.feishucdn.com/static-resource/v1/bot.png',
    async () => new Response(PNG_BYTES, { headers: { 'content-type': 'image/png' } })
  )
  assert(pngData?.startsWith('data:image/png;base64,'))

  const jpgData = await fetchAvatar(
    'https://p1-lark-file.byteimg.com/avatar.jpg',
    async () => new Response(JPEG_BYTES, { headers: { 'content-type': 'image/jpeg' } })
  )
  assert(jpgData?.startsWith('data:image/jpeg;base64,'))

  const webpData = await fetchAvatar(
    'https://internal-api-lark-file.feishu.cn/avatar.webp',
    async () => new Response(WEBP_BYTES, { headers: { 'content-type': 'image/webp' } })
  )
  assert(webpData?.startsWith('data:image/webp;base64,'))

  // Blocked SSRF / invalid inputs
  let fetched = 0
  const spyFetch: typeof fetch = async () => {
    fetched++
    return new Response(PNG_BYTES)
  }
  for (const badUrl of [
    'http://s1-imfile.feishucdn.com/a.png',
    'https://evil.example/a.png',
    'https://127.0.0.1/a.png',
    'https://user:pass@s1-imfile.feishucdn.com/a.png',
    'https://s1-imfile.feishucdn.com:8443/a.png',
    'javascript:alert(1)'
  ]) {
    assert.equal(await fetchAvatar(badUrl, spyFetch), undefined, badUrl)
  }
  assert.equal(fetched, 0)

  // Rejects SVG, HTML, invalid magic bytes, oversized images
  assert.equal(
    await fetchAvatar(
      'https://s1-imfile.feishucdn.com/a.svg',
      async () => new Response('<svg></svg>', { headers: { 'content-type': 'image/svg+xml' } })
    ),
    undefined
  )
  assert.equal(
    await fetchAvatar(
      'https://s1-imfile.feishucdn.com/a.png',
      async () => new Response('not-an-image', { headers: { 'content-type': 'image/png' } })
    ),
    undefined
  )
  assert.equal(
    await fetchAvatar(
      'https://s1-imfile.feishucdn.com/huge.png',
      async () =>
        new Response(Buffer.concat([PNG_BYTES, Buffer.alloc(maxAvatarBytes + 16)]), {
          headers: { 'content-type': 'image/png' }
        })
    ),
    undefined
  )
})

test('Feishu.identify 同步头像与名称，头像获取失败不影响身份验证，refreshInfo 可手动更新', async () => {
  let avatarOk = true
  let botName = '飞书初号机'
  const io = new Feishu('cli_avatar0000000001', 'secret-fixture', async (url) => {
    const u = new URL(String(url))
    if (u.pathname.includes('tenant_access_token'))
      return Response.json({ code: 0, tenant_access_token: 'tok', expire: 3600 })
    if (u.pathname.endsWith('bot/v3/info'))
      return Response.json({
        code: 0,
        bot: {
          open_id: 'ou_bot1',
          app_name: botName,
          app_id: 'cli_avatar0000000001',
          avatar_url: 'https://s1-imfile.feishucdn.com/avatar.png'
        }
      })
    if (u.pathname.endsWith('tenant/query'))
      return Response.json({ code: 0, data: { tenant: { tenant_key: 'tk_1' } } })
    if (u.pathname.endsWith('/scopes')) return Response.json({ code: 0, data: { scopes: [] } })
    if (u.hostname === 's1-imfile.feishucdn.com') {
      if (!avatarOk) return new Response('error', { status: 500 })
      return new Response(PNG_BYTES, { headers: { 'content-type': 'image/png' } })
    }
    throw Error('unexpected ' + u)
  })

  // Avatar fetch failure gracefully omits avatar without failing identify
  avatarOk = false
  const first = await io.identify()
  assert.equal(first.name, '飞书初号机')
  assert.equal(first.avatar, undefined)

  // Controller bind + refreshInfo persists synced avatar & name
  const h = testHost()
  const c = new Controller(h.host, new Bot() as any, {
    create: () => io,
    register: async () => {
      throw Error()
    },
    connect: (_a, _s, _d, changed) => {
      changed('在线')
      return () => {}
    }
  })
  await c.init()
  const { scope } = await c.handle('addApp')
  const bound = await c.handle('manual', { scope, app: 'cli_avatar0000000001', secret: 'secret-fixture' })
  assert.equal(bound.app, '飞书初号机')
  assert.equal(bound.avatar, '')

  avatarOk = true
  botName = '飞书改名后'
  const refreshed = await c.handle('refreshInfo', { scope })
  assert.equal(refreshed.app, '飞书改名后')
  assert(refreshed.avatar.startsWith('data:image/png;base64,'))
  assert(refreshed.apps[0].avatar.startsWith('data:image/png;base64,'))
  await c.shutdown()
})

test('权限勾选：必选锁定不可取消，可选开关同步影响注册 payload 与权限 JSON，缺可选权温和运行', async () => {
  assert.equal(scopeGroups.length, 7)
  assert.deepEqual(requiredScopeGroupIds, ['core_messaging', 'message_read'])

  // Even when passing empty array, required scopes remain locked
  assert.deepEqual(normalizeScopeGroups([]), requiredScopeGroupIds)
  assert.deepEqual(resolveTenantScopes([]), [
    'im:message.p2p_msg:readonly',
    'im:message.group_at_msg:readonly',
    'im:message:send_as_bot',
    'im:message:readonly'
  ])

  // Unchecking streaming_card and emoji_reaction removes them from both register addons and manifest JSON
  const chosen = defaultScopeGroupIds.filter((id) => !['streaming_card', 'emoji_reaction'].includes(id))
  const addons = buildAddons(chosen)
  const manifest = buildScopeManifest(chosen)
  assert.deepEqual(addons.scopes.tenant, manifest.scopes.tenant)
  assert(!addons.scopes.tenant.includes('cardkit:card:write'))
  assert(!addons.scopes.tenant.includes('im:message.reactions:write_only'))
  assert(addons.scopes.tenant.includes('im:message:send_as_bot'))
  assert.deepEqual(addons.events.items.tenant, ['im.message.receive_v1'])
  assert.deepEqual(addons.callbacks.items, ['card.action.trigger'])

  // Controller passes selected scopeGroups to platform.register and regenerates when selection changes
  const h = testHost()
  const recorded: (string[] | undefined)[] = []
  const c = new Controller(h.host, new Bot() as any, {
    create: () => {
      throw Error()
    },
    connect: () => {
      throw Error()
    },
    register: async (signal, ready, _appId, groups) => {
      recorded.push(groups)
      ready('https://open.feishu.cn/auth/' + recorded.length, Date.now() + 60000)
      return new Promise<never>((_, reject) =>
        signal.addEventListener('abort', () => reject(Error('aborted')))
      )
    }
  })
  await c.init()
  const { scope } = await c.handle('addApp')
  const a1 = await c.handle('authorize', { scope, scopeGroups: chosen })
  assert.equal(recorded.length, 1)
  assert.deepEqual(recorded[0], chosen)
  // Same selection reuses link
  const a2 = await c.handle('authorize', { scope, scopeGroups: chosen })
  assert.equal(a2.url, a1.url)
  assert.equal(recorded.length, 1)
  // Changed selection regenerates link with new scopes
  const a3 = await c.handle('authorize', { scope, scopeGroups: ['core_messaging'] })
  assert.notEqual(a3.url, a1.url)
  assert.equal(recorded.length, 2)
  assert.deepEqual(recorded[1], requiredScopeGroupIds)
  await c.shutdown()

  // Runtime graceful behavior when cardkit & reaction optional scopes are not granted
  const f = fixture()
  f.state().grants = resolveTenantScopes([])
  f.state().rules.features[0].mode = '流式卡片'
  let cardkitCalled = false
  ;(f.io as any).cardkit = {
    create: async () => {
      cardkitCalled = true
      return 'c'
    },
    attach: async () => ({ id: 'x' }),
    update: async () => {},
    close: async () => {}
  }
  await f.engine.receive(incoming())
  await f.ticks(2)
  assert.equal(cardkitCalled, false)
  assert.equal(f.io.reactions.length, 0)
  assert.equal(f.jobs()[0].stage, 'done')
  assert(JSON.stringify(f.io.edits).includes('口径一致'))
})

test('配对码纯英数无中文；私聊验证后无缝转为正式在线并立即处理业务消息', async () => {
  for (let i = 0; i < 100; i++) {
    const code = makePairingCode()
    assert.match(code, /^ORCA-[A-Z0-9]{6}$/)
    assert(!/[\u4e00-\u9fa5]/.test(code))
  }

  const h = testHost()
  let disp: any
  let connectCount = 0
  let closeCount = 0
  const c = new Controller(h.host, new Bot() as any, {
    create: () =>
      ({
        identify: async () => ({ name: '新机器人', app: 'cli_pair000000000001', tenant: 'tk', self: 'rb' }),
        grants: async () => [],
        react: async () => {},
        reply: async () => ({ id: 'msg_1', thread: 'th_1' }),
        patch: async () => {}
      }) as any,
    register: async () => {
      throw Error()
    },
    connect: (_a, _s, d, changed) => {
      connectCount++
      disp = d
      changed('在线')
      return () => {
        closeCount++
      }
    }
  })
  await c.init()
  const { scope } = await c.handle('addApp')
  const bound = await c.handle('manual', { scope, app: 'cli_pair000000000001', secret: 'secret-pair-1' })
  assert.equal(connectCount, 1)
  assert.equal(bound.status, '待验证主人')
  assert.match(bound.pairing.code, /^ORCA-[A-Z0-9]{6}$/)

  const oldCode = bound.pairing.code
  const refreshed = await c.handle('refreshPair', { scope })
  assert.match(refreshed.pairing.code, /^ORCA-[A-Z0-9]{6}$/)
  assert.notEqual(refreshed.pairing.code, oldCode)

  await c.handle('save', { scope, revision: refreshed.revision, rules: config().rules })

  // Send lowercase code with surrounding spaces in DM -> verifies seamlessly
  await disp.invoke(
    {
      schema: '2.0',
      header: {
        event_id: uid(),
        app_id: 'cli_pair000000000001',
        tenant_key: 'tk',
        event_type: 'im.message.receive_v1'
      },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' }, tenant_key: 'tk' },
        message: {
          message_id: uid(),
          chat_id: 'oc_dm',
          chat_type: 'p2p',
          message_type: 'text',
          create_time: String(Date.now()),
          content: JSON.stringify({ text: '  ' + refreshed.pairing.code.toLowerCase() + '  ' })
        }
      }
    },
    { needCheck: false }
  )

  const afterPair = await c.handle('snapshot', { scope })
  assert.equal(afterPair.paired, true)
  assert.equal(afterPair.status, '在线')
  assert.equal(afterPair.pairing, null)
  assert.equal(connectCount, 1)
  assert.equal(closeCount, 0)
  assert.equal(c.s.online, true)

  // Next DM business message works immediately on same connection
  await disp.invoke(
    {
      schema: '2.0',
      header: {
        event_id: uid(),
        app_id: 'cli_pair000000000001',
        tenant_key: 'tk',
        event_type: 'im.message.receive_v1'
      },
      event: {
        sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' }, tenant_key: 'tk' },
        message: {
          message_id: uid(),
          chat_id: 'oc_dm',
          chat_type: 'p2p',
          message_type: 'text',
          create_time: String(Date.now()),
          content: JSON.stringify({ text: '你好，帮我看下数据' })
        }
      }
    },
    { needCheck: false }
  )
  assert.equal(Object.keys(c.s.jobs).length, 1)
  await c.shutdown()
})

test('3 种回复样式与 2 种新话题模式校验，禁止跨 Bot 绑定固定会话，支持重置话题绑定', async () => {
  assert.deepEqual([...modes], ['流式卡片', '简洁文本', '分步折叠'])

  // Rejects removed seed policy on feature
  const bad = config().rules
  bad.features[0].policy = { kind: 'seed', summary: '已移除', version: 1 }
  assert.throws(() => validate(bad), /新建独立会话.*复用固定会话/)

  // Rejects duplicate fixed session across two features
  const dup = config().rules
  dup.features[0].policy = { kind: 'bind', chat: 'a', consent: true }
  dup.features[1].policy = { kind: 'bind', chat: 'a', consent: true }
  assert.throws(() => validate(dup), /同一会话不能重复/)

  // Controller save verifies chat ownership for the feature's Orca Bot
  const h = testHost()
  const bot = new Bot()
  bot.verify = async (botId, chatId) => {
    if (botId !== 'portrait' || chatId !== 'a') throw Error('会话属于其他 Bot')
  }
  const c = new Controller(h.host, bot as any, {
    create: () =>
      ({
        identify: async () => ({ name: '测试', app: 'cli_bind000000000001', tenant: 'tk', self: 'rb' }),
        grants: async () => []
      }) as any,
    register: async () => {
      throw Error()
    },
    connect: (_a, _s, _d, changed) => {
      changed('在线')
      return () => {}
    }
  })
  await c.init()
  const { scope } = await c.handle('addApp')
  const bound = await c.handle('manual', { scope, app: 'cli_bind000000000001', secret: 'secret-bind-1' })

  const wrongBotRules = config().rules
  wrongBotRules.features[1].policy = { kind: 'bind', chat: 'a', consent: true }
  await assert.rejects(
    c.handle('save', { scope, revision: bound.revision, rules: wrongBotRules })
  )

  const okRules = config().rules
  okRules.features[0].policy = { kind: 'bind', chat: 'a', consent: true }
  const saved = await c.handle('save', { scope, revision: bound.revision, rules: okRules })
  assert.deepEqual(saved.rules.features[0].policy, { kind: 'bind', chat: 'a', consent: true })

  // Reset topics clears mappings & records log
  const reset = await c.handle('resetTopics', { scope, confirm: true })
  assert.deepEqual(reset.topics, [])
  assert(reset.logs.some((l: any) => l.note.includes('已重置话题会话绑定')))
  await c.shutdown()
})

test('界面与控制器文案已彻底清除临时连接、本机命名配置及废弃高级项', () => {
  const panel = readFileSync('src/panel.ts', 'utf8')
  const worker = readFileSync('src/worker.ts', 'utf8')
  for (const banned of [
    '临时连接',
    '在线 · 临时',
    '使用本机命名配置',
    '开始配对',
    '5 分钟后自动断开',
    '配对位置',
    '生成一次性配对码',
    '带摘要的独立会话',
    '模拟消息与路由',
    '逐项自检与卡片回调',
    '处理记录与附件回传'
  ]) {
    assert(!panel.includes(banned), 'panel.ts should not include ' + banned)
    assert(!worker.includes(banned), 'worker.ts should not include ' + banned)
  }
})
