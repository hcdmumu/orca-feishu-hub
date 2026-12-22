import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { Controller } from '../src/worker'
import { Bot, config, fixture, incoming, testHost } from '../tests/fixture'
import { Accounts } from '../src/accounts'
import { credentialKey } from '../src/store'
import { scopes, reason, ref, uid } from '../src/model'
import { FeishuApiError } from '../src/feishu'
import { NativeBots } from '../src/orca'

const { PNG } = createRequire(import.meta.url)('pngjs')
function sampleAvatarPng(): string {
  const size = 64
  const png = new PNG({ width: size, height: size })
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (size * y + x) << 2
      const dx = x - 32
      const dy = y - 32
      const r = Math.hypot(dx, dy)
      // Clean modern indigo-cyan icon with bright inner diamond emblem
      const t = (x + y) / (size * 2)
      let R = Math.round(37 + t * 25)
      let G = Math.round(99 + t * 90)
      let B = Math.round(235 - t * 30)
      if (Math.abs(dx) + Math.abs(dy) < 16 && r > 6) {
        R = 255
        G = 255
        B = 255
      }
      png.data[idx] = R
      png.data[idx + 1] = G
      png.data[idx + 2] = B
      png.data[idx + 3] = 255
    }
  }
  return 'data:image/png;base64,' + PNG.sync.write(png).toString('base64')
}

const demoAvatar = sampleAvatarPng()
const { host } = testHost()
const s = config()
s.identity.name = '云帆助手'
s.identity.avatar = demoAvatar
s.rules.features[0].alias = 'report'
s.rules.features[0].mode = '流式卡片'
s.rules.features[0].dm = true
s.rules.features[0].groupAt = true
s.rules.features[0].groups = ['project']
s.rules.features[0].memberAccessMode = 'owner_and_group_members'
s.rules.features[0].members = ['colleague']
s.rules.features[0].groupConfirmMode = 'group_authorized'
s.rules.features[0].delegate = true
s.rules.features[1].alias = 'plan'
s.rules.features[1].mode = '分步折叠'
s.rules.features[1].dm = false
s.rules.features[1].groupAt = true
s.rules.features[1].groups = ['project']
s.rules.features[1].memberAccessMode = 'owner_only'
s.rules.features[1].members = []
s.rules.features[1].groupConfirmMode = 'group_owner_and_requester'
s.rules.features[1].delegate = false
s.grants = scopes.filter((v) => !['cardkit:card:write', 'im:resource'].includes(v))

const f = fixture(s)
await f.engine.receive(incoming({ text: '/report 核对本周核心指标' }))
await f.ticks(2)
f.state().topics[ref({ room: 'project', dm: false, actor: 'me' }, 'om_ui_outbound_1')] = {
  root: 'om_ui_outbound_1',
  key: 'portrait',
  bot: '',
  room: 'project',
  dm: false,
  person: 'me',
  chat: '63c1b83a',
  strategy: 'new',
  version: 1,
  policyVersion: 1,
  cursor: 0,
  seen: [],
  label: '本地会话 1',
  replyInThread: false,
  targetKind: 'session',
  outboundBoundAt: Date.now() - 60000,
  outboundApp: f.state().identity.app
}
f.state().logs.unshift(
  { time: Date.now() - 120000, note: '飞书接口短暂超时，已自动重试并恢复' },
  { time: Date.now() - 480000, note: '已同步最新机器人头像与名称' }
)

const scope = uid()
const accounts = new Accounts(host)
await accounts.read()
await accounts.save(scope, f.state())

const SECONDARY_UUID = 'fba3ca87-f0d6-431a-9e48-f55e36aae966'
const secondary = uid()
const other = config()
other.identity = { ...other.identity, name: '青禾助手', self: 'second-bot', app: 'cli_second0000000002' }
other.rules.dm = false
other.rules.groups = ['design']
other.directory = { groups: [{ id: 'design', name: '设计协作群' }], people: [] }
other.rules.features = [
  {
    ...other.rules.features[0],
    bot: SECONDARY_UUID,
    name: '任务清单',
    key: 'checklist',
    alias: 'todo',
    dm: false,
    groupAt: true,
    groups: ['design'],
    members: [],
    delegate: false,
    mode: '简洁文本',
    policy: { kind: 'new' }
  }
]
other.rules.fallback = 'checklist'
other.topics[ref({ room: 'design', dm: false, actor: 'me' }, 'om_ui_outbound_2')] = {
  root: 'om_ui_outbound_2',
  key: 'checklist',
  bot: '',
  room: 'design',
  dm: false,
  person: 'me',
  chat: '88a2c41e',
  strategy: 'new',
  version: 1,
  policyVersion: 1,
  cursor: 0,
  seen: [],
  label: '本地会话 1',
  replyInThread: false,
  targetKind: 'session',
  outboundBoundAt: Date.now() - 30000,
  outboundApp: other.identity.app
}
await accounts.save(secondary, other)
await host.secrets.set(credentialKey(secondary), 'test-only-second')

const states = new Map<string, (status: string) => void>()
let failNextSaveError = ''
const panelBot = new Bot()
panelBot.bots = async () => [
  { id: 'portrait', name: '数据分析师' },
  { id: 'sales', name: '周报助手' },
  { id: SECONDARY_UUID, name: '任务清单' }
]
panelBot.chats = async (botId: string) => {
  if (botId === 'portrait') {
    return [
      { id: 'chat-home', name: 'Home（当前主会话）', rawName: 'Home', home: true, closed: false },
      {
        id: 'chat-home-old',
        name: 'Home（历史会话 · 12-12 18:10）',
        rawName: 'Home',
        home: false,
        closed: false,
        updatedAt: '12-12 18:10'
      },
      { id: 'chat-weekly', name: 'Q4 指标复盘主会话', home: false, closed: false },
      { id: 'chat-daily', name: '每日经营晨报', home: false, closed: false }
    ]
  }
  return [
    { id: 'chat-plan-home', name: 'Home（当前主会话）', rawName: 'Home', home: true, closed: false },
    { id: 'chat-plan', name: '产品周报汇总', home: false, closed: false },
    { id: 'chat-sprint', name: '迭代进度追踪', home: false, closed: false }
  ]
}
panelBot.verify = async (botId: string, chatId: string) => {
  const list = await panelBot.chats(botId)
  if (!list.some((c) => c.id === chatId)) throw Error('会话不属于此 Bot')
}

const controller = new Controller(host, panelBot as unknown as NativeBots, {
  create: (app) =>
    ({
      identify: async () => ({
        app,
        self: app === 'cli_newbot0000000003' ? 'third-bot' : app === 'cli_second0000000002' ? 'second-bot' : 'robot',
        name: app === 'cli_newbot0000000003' ? '星河助手' : app === 'cli_second0000000002' ? '青禾助手' : '云帆助手',
        tenant: 'tenant',
        avatar: app === 'cli_second0000000002' ? undefined : demoAvatar
      }),
      grants: async () => s.grants,
      list: async (room?: string) => {
        if (!room) {
          return [
            { id: 'project', name: '产品测试群' },
            { id: 'design', name: '设计协作群' },
            { id: 'ops-alert', name: '线上监控告警群' },
            { id: 'super-agent-test', name: 'Test For Super Agent' },
            { id: 'perm-denied-room', name: '权限受限测试群' }
          ]
        }
        if (room === 'super-agent-test') {
          return [{ id: 'me', name: '主人' }]
        }
        if (room === 'perm-denied-room') {
          throw new FeishuApiError(99991672, 'no im:chat.members:read permission')
        }
        return [
          { id: 'me', name: '主人' },
          { id: 'colleague', name: '同事小林' },
          { id: 'pm', name: '产品小周' }
        ]
      },
      listRoomBots: async (room: string) =>
        room === 'super-agent-test'
          ? { bots: [] }
          : {
              bots: [
                {
                  id: 'ext-alert-bot',
                  openId: 'ext-alert-bot',
                  appId: 'app-alert-bot',
                  name: '告警机器人',
                  kind: 'bot' as const
                },
                {
                  id: 'ext-ci-bot',
                  openId: 'ext-ci-bot',
                  appId: 'app-ci-bot',
                  name: '发布通知机器人',
                  kind: 'bot' as const
                }
              ]
            }
    }) as any,
  register: async (signal, ready) => {
    ready('https://example.invalid/offline', Date.now() + 120000)
    return new Promise<never>((_, reject) =>
      signal.addEventListener('abort', () => reject(Error('cancelled')))
    )
  },
  connect: (app, _b, _d, changed) => {
    states.set(app, changed)
    changed('在线')
    return () => {
      states.delete(app)
    }
  }
})

await host.secrets.set(credentialKey(scope), 'test-only-primary')
const uiIpcDir = mkdtempSync('/tmp/feishu-hub-ui-')
await controller.init()
await controller.startIpc(uiIpcDir)
await controller.handle('groups', { scope })
await Promise.all([scope, secondary].map((id) => controller.handle('open', { scope: id })))

const blank = new Controller(testHost().host, panelBot as any, {
  create: (app) =>
    ({
      identify: async () => ({
        app,
        self: 'new-bot',
        name: '星河助手',
        tenant: 'tenant',
        avatar: demoAvatar
      }),
      grants: async () => scopes,
      list: async () => []
    }) as any,
  register: async (signal, ready) => {
    ready('https://example.invalid/offline', Date.now() + 120000)
    return new Promise<never>((_, reject) =>
      signal.addEventListener('abort', () => reject(Error('cancelled')))
    )
  },
  connect: (_app, _b, _d, changed) => {
    changed('在线')
    return () => {}
  }
})
await blank.init()

export const stopUI = async () => {
  await blank.shutdown()
  await controller.shutdown()
  rmSync(uiIpcDir, { recursive: true, force: true })
  server.close()
}

export const server = createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  try {
    if (
      ['/bridge', '/blank/bridge'].includes(req.url || '') &&
      req.method === 'POST' &&
      req.headers.origin === url &&
      req.headers['content-type'] === 'application/json'
    ) {
      let body = ''
      for await (const x of req) body += x
      const { action, data } = JSON.parse(body)
      if (action === 'simulateStatus' && req.url === '/bridge') {
        if (!['在线', '连接失败', '重连中'].includes(data.status)) throw Error()
        states.get('demo')?.(data.status)
        res.end(JSON.stringify({ ok: true }))
        return
      }
      if (action === 'simulateSaveErrorOnce' && req.url === '/bridge') {
        failNextSaveError = String(data?.message || '模拟保存临时失败，请点击保存重试')
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ ok: true }))
        return
      }
      if (action === 'save' && req.url === '/bridge' && failNextSaveError) {
        const msg = failNextSaveError
        failNextSaveError = ''
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ ok: false, error: msg }))
        return
      }
      if (
        ![
          'authorize',
          'cancel',
          'selectApp',
          'open',
          'close',
          'remove',
          'abandon',
          'addApp',
          'manual',
          'grants',
          'snapshot',
          'bots',
          'chats',
          'groups',
          'members',
          'save',
          'refreshPair',
          'refreshInfo',
          'resetTopics'
        ].includes(action)
      )
        throw Error()
      res.setHeader('Content-Type', 'application/json')
      res.end(
        JSON.stringify({
          ok: true,
          data: await (req.url === '/blank/bridge' ? blank : controller).handle(action, data)
        })
      )
      return
    }
    const path = req.url?.replace(/^\/blank\//, '/')
    const build = 'plugin'
    if (path === '/') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      res.end(
        readFileSync(build + '/panel.html', 'utf8').replace(
          '<body>',
          '<body><div id="test-badge">本地测试数据 · 未连接真实飞书</div><script>window.orca={shell:{openExternal:async url=>({opened:window.mockOpened=url==="https://example.invalid/offline"})},plugin:{on:(_,fn)=>window.pulse=fn,request:async(_,d)=>(await fetch("./bridge",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(d)})).json()}}</script>'
        )
      )
      return
    }
    if (['/panel.css', '/panel.js'].includes(path || '')) {
      res.setHeader('Content-Type', req.url?.endsWith('css') ? 'text/css' : 'text/javascript')
      res.end(readFileSync(build + path))
      return
    }
    res.writeHead(404)
    res.end()
  } catch (error) {
    res.end(JSON.stringify({ ok: false, error: reason(error) }))
  }
})

let url = ''
export const ready = new Promise<string>((resolve) =>
  server.listen(0, '127.0.0.1', () => {
    const addr = server.address() as { port: number }
    url = 'http://127.0.0.1:' + addr.port
    if (!process.argv[1].endsWith('ui-check.ts')) console.log(url)
    resolve(url)
  })
)
