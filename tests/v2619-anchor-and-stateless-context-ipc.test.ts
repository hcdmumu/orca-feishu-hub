import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createConnection } from 'node:net'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import {
  ATTACHMENT_TTL_MS,
  context,
  formatFeishuAnchor,
  formatHistoryLine,
  resolveContextCommand
} from '../src/context'
import {
  ContextIpcService,
  isRoutingFallbackError,
  parseBeforeParam,
  sanitizeDownloadFileName,
  type ContextRobotAdapter
} from '../src/context-ipc'
import { Engine } from '../src/engine'
import {
  Feishu,
  FeishuApiError,
  ResourceDownloadError,
  SharedCardTextCache
} from '../src/feishu'
import { IpcServer, PLUGIN_VERSION } from '../src/ipc'
import {
  redactSecrets,
  safe,
  sanitizeOutbound,
  uid,
  type Job,
  type Msg,
  type Named,
  type Topic
} from '../src/model'
import { historyGrant, isFeishuPrompt, marker, NativeBots, parseHistoryGrant } from '../src/orca'
import { Store } from '../src/store'
import { Controller } from '../src/worker'
import { Bot, config, fixture, incoming, IO, testHost } from './fixture'

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex'
)

function makeFeishuHttp(
  app: string,
  handler: (url: URL, init?: RequestInit) => any,
  sharedCache?: SharedCardTextCache
) {
  return new Feishu(
    app,
    'secret',
    async (u, init) => {
      const url = new URL(String(u))
      if (url.pathname.includes('tenant_access_token')) {
        return Response.json({ code: 0, tenant_access_token: 'tok', expire: 3600 })
      }
      const res = await handler(url, init)
      if (res instanceof Response) return res
      return Response.json({ code: 0, data: res })
    },
    sharedCache
  )
}

function sendIpcRaw(sockPath: string, payload: Record<string, unknown>): Promise<any> {
  return new Promise((resolvePromise, reject) => {
    const socket = createConnection(sockPath)
    let buf = ''
    socket.once('error', reject)
    socket.once('connect', () => {
      socket.write(JSON.stringify(payload) + '\n')
    })
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      const nl = buf.indexOf('\n')
      if (nl !== -1) {
        socket.destroy()
        resolvePromise(JSON.parse(buf.slice(0, nl)))
      }
    })
  })
}

function runNodeScript(
  args: string[],
  env?: Record<string, string | undefined>
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolvePromise) => {
    execFile(
      process.execPath,
      args,
      { env: { ...process.env, ...env }, timeout: 15000 },
      (err, stdout, stderr) => {
        resolvePromise({
          code: err && typeof (err as any).code === 'number' ? (err as any).code : err ? 1 : 0,
          stdout: String(stdout || ''),
          stderr: String(stderr || '')
        })
      }
    )
  })
}

test('v2.6.0-rc.19 [飞书锚点] 渲染：群顶层/话题/引用/私聊/Turn 2+ 续聊、无 app/cli_xxx/fhs_、历史消息含 (om_xxx) 与多附件标注', async () => {
  assert.match(PLUGIN_VERSION, /^2\.6\.0-rc\.\d+$/)

  // Direct anchor helper checks
  assert.equal(
    formatFeishuAnchor({ room: 'oc_room_1', id: 'om_top_1' }),
    '[飞书锚点] chat_id=oc_room_1 | message_id=om_top_1'
  )
  assert.equal(
    formatFeishuAnchor({ room: 'oc_room_1', id: 'om_th_2', thread: 'omt_999' }),
    '[飞书锚点] chat_id=oc_room_1 | message_id=om_th_2 | thread_id=omt_999'
  )
  assert.equal(
    formatFeishuAnchor({ room: 'oc_room_1', id: 'om_q_3', parent: 'om_top_1' }),
    '[飞书锚点] chat_id=oc_room_1 | message_id=om_q_3 | parent_id=om_top_1'
  )
  assert.equal(
    formatFeishuAnchor({
      room: 'oc_room_1',
      id: 'om_full',
      thread: 'omt_999',
      parent: 'om_parent_1'
    }),
    '[飞书锚点] chat_id=oc_room_1 | message_id=om_full | thread_id=omt_999 | parent_id=om_parent_1'
  )
  assert.equal(
    formatFeishuAnchor({ room: 'oc_dm_1', id: 'om_dm_1', thread: '', parent: undefined }),
    '[飞书锚点] chat_id=oc_dm_1 | message_id=om_dm_1'
  )

  // History line formatting: (om_xxx), single attachment, multi attachment, pure multi attachment, no handle=res_N
  const singleImgLine = await formatHistoryLine(
    {
      id: 'om_img_1',
      time: Date.UTC(2026, 11, 22, 14, 46, 44),
      text: '代码既文档[黑线]',
      files: [{ kind: 'image', key: 'img_v3_1', name: '图片', mediaType: 'image' }],
      own: true,
      senderType: 'app'
    },
    { resolveSpeaker: async () => 'Manolo Bot' }
  )
  assert(singleImgLine.includes('Manolo Bot[bot] (om_img_1): 代码既文档[黑线] [附：图片]'), singleImgLine)
  assert(!singleImgLine.includes('handle=res_'), singleImgLine)

  const multiAttachLine = await formatHistoryLine(
    {
      id: 'om_mix_2',
      time: Date.UTC(2026, 11, 22, 14, 47, 0),
      text: '请看截图和报告',
      files: [
        { kind: 'image', key: 'img_v3_a', name: '图片', mediaType: 'image' },
        { kind: 'file', key: 'file_v3_b', name: 'report.md', mediaType: 'file' }
      ],
      senderType: 'user'
    },
    { resolveSpeaker: async () => '张三' }
  )
  assert(
    multiAttachLine.includes('张三 (om_mix_2): 请看截图和报告 [附：图片1, 文件 report.md]'),
    multiAttachLine
  )

  const pureMultiLine = await formatHistoryLine(
    {
      id: 'om_mix_3',
      time: Date.UTC(2026, 11, 22, 14, 48, 0),
      text: '',
      files: [
        { kind: 'image', key: 'img_v3_c', name: '图片', mediaType: 'image' },
        { kind: 'file', key: 'file_v3_d', name: 'report.md', mediaType: 'file' }
      ],
      senderType: 'user'
    },
    { resolveSpeaker: async () => '李四' }
  )
  assert(pureMultiLine.includes('李四 (om_mix_3): [发送了：图片1, 文件 report.md]'), pureMultiLine)

  // End-to-end prompt rendering across group top-level, thread, quote, DM, and Turn 2+ follow-up
  const s = config()
  s.identity.app = 'cli_secret_app_id_999'
  s.rules.features[0].mode = '简洁文本'
  const db = new Store(s, async () => {})
  const bot = new Bot()
  const io = new IO()
  const engine = new Engine(db, bot, io, undefined, undefined, undefined, undefined, undefined, {
    command: () => 'feishu-hub-context',
    isReady: () => true
  })

  // 1) Group top-level
  const t0 = Date.now() - 20_000
  await engine.receive(
    incoming({
      app: 'cli_secret_app_id_999',
      room: 'oc_grp_top',
      id: 'om_grp_top_1',
      time: t0,
      text: '你好'
    })
  )
  await engine.tick()
  const pGroupTop = bot.calls[0].text
  assert(pGroupTop.startsWith('[飞书锚点] chat_id=oc_grp_top | message_id=om_grp_top_1\n'), pGroupTop)
  assert(!pGroupTop.includes('cli_secret_app_id_999'), 'Anchor/prompt must never leak cli_xxx app_id')
  assert(!pGroupTop.includes('app='), 'Anchor must never emit app=')
  assert(!pGroupTop.includes('thread_id='), 'Omit thread_id when absent')
  assert(!pGroupTop.includes('parent_id='), 'Omit parent_id when absent')
  assert(!pGroupTop.includes('fhs_'), 'Must not contain fhs_ token')
  assert(pGroupTop.includes('[飞书桥接规则]'), pGroupTop)
  assert(pGroupTop.includes('lark-im'), pGroupTop)
  assert(pGroupTop.includes('feishu-hub-context history --chat <chat_id>'), pGroupTop)
  assert(pGroupTop.includes('feishu-hub-context download --message <om_xxx>'), pGroupTop)
  assert.equal(isFeishuPrompt(pGroupTop), true)

  // Finish Turn 1 and send Turn 2 in thread with quote parent_id
  bot.status = { answer: '第一轮答复' }
  await engine.tick()
  const thId = io.sends[0].thread!
  await engine.receive(
    incoming({
      app: 'cli_secret_app_id_999',
      room: 'oc_grp_top',
      id: 'om_grp_turn_2',
      root: 'om_grp_top_1',
      thread: thId,
      parent: 'om_grp_top_1',
      time: t0 + 5000,
      text: '追问一句'
    })
  )
  await engine.tick()
  const pTurn2 = bot.calls[1].text
  assert(
    pTurn2.startsWith(
      `[飞书锚点] chat_id=oc_grp_top | message_id=om_grp_turn_2 | thread_id=${thId} | parent_id=om_grp_top_1\n`
    ),
    pTurn2
  )
  assert(!pTurn2.includes('[飞书桥接规则]'), 'Turn 2+ must NOT repeat bridge rules')
  assert(!pTurn2.includes('feishu-hub-context history'), 'Turn 2+ must NOT repeat command block')
  assert(!pTurn2.includes('cli_secret_app_id_999'), pTurn2)
  assert(!pTurn2.includes('fhs_'), pTurn2)
  assert.equal(isFeishuPrompt(pTurn2), true)

  // 2) DM prompt
  bot.status = { answer: '第二轮答复' }
  await engine.tick()
  await engine.receive(
    incoming({
      app: 'cli_secret_app_id_999',
      dm: true,
      room: 'oc_dm_private',
      id: 'om_dm_msg_1',
      time: t0 + 9000,
      text: '私聊问个问题'
    })
  )
  await engine.tick()
  const pDm = bot.calls[2].text
  assert(pDm.startsWith('[飞书锚点] chat_id=oc_dm_private | message_id=om_dm_msg_1\n'), pDm)
  assert(!pDm.includes('cli_secret_app_id_999'), pDm)
  assert(!pDm.includes('thread_id='), pDm)
  assert(!pDm.includes('parent_id='), pDm)
  assert(!pDm.includes('fhs_'), pDm)
})

test('v2.6.0-rc.19 read_history：群主线/话题/before=om_xxx(查时间戳并排除自身)/before=<sec|ms>/多App自动路由回退+缓存/保留m.own/共享卡片与真名', async () => {
  const sharedCache = new SharedCardTextCache(500)
  sharedCache.set('om_card_cached', '共享缓存恢复的卡片正文：发布已通过')

  const baseMs = 1_735_000_000_000 // realistic 13-digit ms timestamp
  let robotACalls = 0
  let robotBMessageFetchCalls = 0
  let robotBHistoryCalls = 0

  // Robot A: not in oc_team_room (returns Feishu 230002)
  const ioA = makeFeishuHttp(
    'cli_robot_a',
    (url) => {
      robotACalls++
      if (url.pathname.includes('/im/v1/messages')) {
        return Response.json({ code: 230002, msg: 'Bot not in chat' })
      }
      return { items: [] }
    },
    sharedCache
  )
  ioA.scopeTo('ou_robot_a', '叶小码-研发')

  const roomItems = [
    {
      message_id: 'om_r_5',
      chat_id: 'oc_team_room',
      msg_type: 'text',
      create_time: String(baseMs + 50_000),
      sender: { id: 'ou_u1', sender_type: 'user', tenant_key: 't1', name: '张三' },
      body: { content: JSON.stringify({ text: '最新一条消息' }) }
    },
    {
      message_id: 'om_r_4_progress',
      chat_id: 'oc_team_room',
      msg_type: 'interactive',
      create_time: String(baseMs + 45_000),
      sender: { id: 'cli_robot_b', sender_type: 'app', tenant_key: 't1' },
      body: {
        content: JSON.stringify({
          header: { title: { tag: 'plain_text', content: '叶小码-数基 · 正在处理…' } },
          body: { elements: [{ tag: 'markdown', content: '正在处理…' }] }
        })
      }
    },
    {
      message_id: 'om_r_4',
      chat_id: 'oc_team_room',
      msg_type: 'interactive',
      create_time: String(baseMs + 40_000),
      sender: { id: 'cli_robot_b', sender_type: 'app', tenant_key: 't1' },
      body: { content: JSON.stringify({ title: '请升级至最新版本客户端，以查看内容' }) }
    },
    {
      message_id: 'om_card_cached',
      chat_id: 'oc_team_room',
      msg_type: 'interactive',
      create_time: String(baseMs + 30_000),
      sender: { id: 'cli_robot_a', sender_type: 'app', tenant_key: 't1' },
      body: { content: JSON.stringify({ title: '请升级至最新版本客户端，以查看内容' }) }
    },
    {
      message_id: 'om_r_2',
      chat_id: 'oc_team_room',
      msg_type: 'text',
      create_time: String(baseMs + 20_000),
      sender: { id: 'cli_ext_wh_1', sender_type: 'app', tenant_key: 't1' },
      body: { content: JSON.stringify({ text: '外部监控告警 1' }) }
    },
    {
      message_id: 'om_r_1',
      chat_id: 'oc_team_room',
      msg_type: 'file',
      create_time: String(baseMs + 10_000),
      sender: { id: 'ou_u2', sender_type: 'user', tenant_key: 't1', name: '李四' },
      body: { content: JSON.stringify({ file_key: 'fk_log_1', file_name: 'server.log' }) }
    }
  ]

  const threadItems = [
    {
      message_id: 'om_th_3',
      chat_id: 'oc_team_room',
      thread_id: 'omt_topic_1',
      root_id: 'om_th_1',
      parent_id: 'om_th_2',
      msg_type: 'text',
      create_time: String(baseMs + 35_000),
      sender: { id: 'cli_robot_b', sender_type: 'app', tenant_key: 't1' },
      body: { content: JSON.stringify({ text: '话题里我自己发过的有效回复' }) }
    },
    {
      message_id: 'om_th_2',
      chat_id: 'oc_team_room',
      thread_id: 'omt_topic_1',
      root_id: 'om_th_1',
      parent_id: 'om_th_1',
      msg_type: 'text',
      create_time: String(baseMs + 25_000),
      sender: { id: 'ou_u1', sender_type: 'user', tenant_key: 't1', name: '张三' },
      body: { content: JSON.stringify({ text: '话题中间追问' }) }
    },
    {
      message_id: 'om_th_1',
      chat_id: 'oc_team_room',
      thread_id: 'omt_topic_1',
      msg_type: 'text',
      create_time: String(baseMs + 15_000),
      sender: { id: 'ou_u1', sender_type: 'user', tenant_key: 't1', name: '张三' },
      body: { content: JSON.stringify({ text: '话题首条根消息' }) }
    }
  ]

  // Robot B: IS in oc_team_room
  const ioB = makeFeishuHttp(
    'cli_robot_b',
    (url) => {
      if (url.pathname.endsWith('/im/v1/messages/om_r_4')) {
        const ctype = url.searchParams.get('card_msg_content_type')
        if (!ctype) robotBMessageFetchCalls++
        if (ctype === 'raw_card_content') {
          return {
            items: [
              {
                ...roomItems.find((x) => x.message_id === 'om_r_4')!,
                body: {
                  content: JSON.stringify({
                    json_card: JSON.stringify({
                      schema: '2.0',
                      body: { elements: [{ tag: 'markdown', content: 'raw_card_content 还原的正文' }] }
                    })
                  })
                }
              }
            ]
          }
        }
        return { items: [roomItems.find((x) => x.message_id === 'om_r_4')!] }
      }
      if (url.pathname.endsWith('/im/v1/messages')) {
        robotBHistoryCalls++
        const cType = url.searchParams.get('container_id_type')
        const endSec = Number(url.searchParams.get('end_time') || '99999999999')
        const src = cType === 'thread' ? threadItems : roomItems
        return {
          items: src.filter((x) => Math.floor(Number(x.create_time) / 1000) <= endSec),
          has_more: false
        }
      }
      return { items: [] }
    },
    sharedCache
  )
  ioB.scopeTo('ou_robot_b', '叶小码-数基')

  const robots: ContextRobotAdapter[] = [
    {
      key: 'a',
      appId: 'cli_robot_a',
      name: '叶小码-研发',
      tenant: 't1',
      online: true,
      io: ioA,
      aliases: ['dev'],
      knownRooms: new Set(),
      knownIdentities: () => []
    },
    {
      key: 'b',
      appId: 'cli_robot_b',
      name: '叶小码-数基',
      tenant: 't1',
      online: true,
      io: ioB,
      aliases: ['shuji'],
      knownRooms: new Set(),
      knownIdentities: () => []
    }
  ]

  const managedIdentities: Named[] = [
    { id: 'ou_robot_a', openId: 'ou_robot_a', appId: 'cli_robot_a', name: '叶小码-研发', kind: 'bot' },
    { id: 'ou_robot_b', openId: 'ou_robot_b', appId: 'cli_robot_b', name: '叶小码-数基', kind: 'bot' }
  ]

  const svc = new ContextIpcService({
    robots: () => robots,
    managedBotIdentities: () => managedIdentities,
    clock: () => baseMs + 100_000
  })

  // 1) No --app, before=om_r_4 (NOT yet cached!): Robot A fails 230002 -> auto-fallback to Robot B!
  //    Robot B fetches GET /im/v1/messages/om_r_4 for create_time, excludes om_r_4 itself, returns om_r_1..om_card_cached.
  const page1 = await svc.readHistory({
    chat: 'oc_team_room',
    before: 'om_r_4',
    limit: 10
  })
  assert.equal(page1.ok, true)
  assert.equal(robotACalls, 1, 'Robot A tried once and fell back on 230002')
  assert.equal(robotBMessageFetchCalls, 1, 'Robot B fetched om_r_4 create_time once')
  assert.equal(svc.cachedAppForChat('oc_team_room'), 'cli_robot_b')
  assert.equal(page1.count, 3)
  assert.equal(page1.nextBefore, 'om_r_1')
  assert(!page1.messages.some((m) => m.id === 'om_r_4'), 'Must strictly exclude before message itself')
  assert(!page1.messages.some((m) => m.id === 'om_r_5'), 'Must exclude messages newer than before')
  assert(page1.text.includes('叶小码-研发[bot] (om_card_cached): 共享缓存恢复的卡片正文：发布已通过'), page1.text)
  assert(page1.text.includes('外部机器人A[bot] (om_r_2): 外部监控告警 1'), page1.text)
  assert(page1.text.includes('李四 (om_r_1): [发送了文件：server.log]'), page1.text)

  // 2) Second call WITHOUT --app: hits cached chat -> cli_robot_b directly (Robot A NOT called again!)
  //    Also verifies m.own valid card restored via raw_card_content while transient progress card is filtered!
  const pageLatest = await svc.readHistory({ chat: 'oc_team_room', limit: 15 })
  assert.equal(robotACalls, 1, 'Second call must hit chatAppCache directly without probing Robot A')
  assert.equal(pageLatest.count, 5, 'Should include 5 real messages and exclude om_r_4_progress')
  assert(!pageLatest.text.includes('正在处理…'), 'Transient progress card must be filtered out')
  assert(pageLatest.text.includes('叶小码-数基[bot] (om_r_4): raw_card_content 还原的正文'), pageLatest.text)

  // 3) before=<seconds> (10-digit Unix seconds) & before=<ms> (13-digit ms)
  const parsedSec = parseBeforeParam(Math.floor((baseMs + 25_000) / 1000))
  assert.deepEqual(parsedSec, { kind: 'timestamp', ms: baseMs + 25_000 })
  const pageBySec = await svc.readHistory({
    chat: 'oc_team_room',
    before: Math.floor((baseMs + 25_000) / 1000)
  })
  assert.deepEqual(
    pageBySec.messages.map((m) => m.id),
    ['om_r_1', 'om_r_2']
  )

  const pageByMs = await svc.readHistory({
    chat: 'oc_team_room',
    before: baseMs + 15_000
  })
  assert.deepEqual(
    pageByMs.messages.map((m) => m.id),
    ['om_r_1']
  )

  // 4) Thread history with --thread omt_topic_1, preserving m.own reply & chronological paging
  const thPage = await svc.readHistory({
    chat: 'oc_team_room',
    thread: 'omt_topic_1',
    limit: 2
  })
  assert.equal(thPage.count, 2)
  assert.equal(thPage.thread, 'omt_topic_1')
  assert.equal(thPage.nextBefore, 'om_th_2')
  assert(thPage.text.includes('叶小码-数基[bot] (om_th_3): 话题里我自己发过的有效回复'), thPage.text)

  // Page older in thread using nextBefore (cached in messageAppCache -> zero extra message fetch!)
  const prevFetchCount = robotBMessageFetchCalls
  const thOlder = await svc.readHistory({
    chat: 'oc_team_room',
    thread: 'omt_topic_1',
    before: thPage.nextBefore,
    limit: 5
  })
  assert.equal(robotBMessageFetchCalls, prevFetchCount, 'Cached om_th_2 timestamp avoids extra GET')
  assert.deepEqual(
    thOlder.messages.map((m) => m.id),
    ['om_th_1']
  )

  // 5) Explicit --app targeting by alias ('shuji') succeeds; explicit --app targeting Robot A fails without fallback
  const byAlias = await svc.readHistory({ chat: 'oc_team_room', app: 'shuji', limit: 2 })
  assert.equal(byAlias.ok, true)
  assert.equal(byAlias.appName, '叶小码-数基')
  await assert.rejects(
    svc.readHistory({ chat: 'oc_team_room', app: '叶小码-研发', limit: 2 }),
    /飞书接口未通过 · 230002/
  )
  assert(robotBHistoryCalls >= 4)
})

test('v2.6.0-rc.19 download_resource：免--chat免--key单附件自动下载、多附件--index/--key精准下载、多App回退、精准错误、短路径0700/0600权限与15m TTL清理', async () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'fh-dl-v2619-'))
  let now = Date.now()

  try {
    // Robot A: fails with 230002 on fetchMessage for om_single_img, lacks im:resource (403) on om_perm_fallback
    const ioA = makeFeishuHttp('cli_dl_a', (url) => {
      if (url.pathname.endsWith('/im/v1/messages/om_single_img')) {
        return Response.json({ code: 230002, msg: 'not in chat' })
      }
      if (url.pathname.endsWith('/im/v1/messages/om_perm_fallback')) {
        return {
          items: [
            {
              message_id: 'om_perm_fallback',
              chat_id: 'oc_c1',
              msg_type: 'file',
              create_time: '1735000001000',
              body: { content: JSON.stringify({ file_key: 'fk_need_perm', file_name: 'notes.md' }) }
            }
          ]
        }
      }
      if (url.pathname.includes('/resources/fk_need_perm')) {
        return Response.json({ code: 99991672, msg: 'no im:resource' }, { status: 403 })
      }
      if (url.pathname.endsWith('/im/v1/messages/om_no_perm_all')) {
        return {
          items: [
            {
              message_id: 'om_no_perm_all',
              chat_id: 'oc_c1',
              msg_type: 'file',
              create_time: '1735000002000',
              body: { content: JSON.stringify({ file_key: 'fk_403', file_name: 'secret.md' }) }
            }
          ]
        }
      }
      if (url.pathname.includes('/resources/fk_403')) {
        return Response.json({ code: 99991672, msg: 'no im:resource' }, { status: 403 })
      }
      return Response.json({ code: 230011, msg: 'not found' })
    })

    // Robot B: has full access
    const ioB = makeFeishuHttp('cli_dl_b', (url) => {
      if (url.pathname.endsWith('/im/v1/messages/om_single_img')) {
        return {
          items: [
            {
              message_id: 'om_single_img',
              chat_id: 'oc_c1',
              msg_type: 'image',
              create_time: '1735000001000',
              body: { content: JSON.stringify({ image_key: 'img_v3_only_one' }) }
            }
          ]
        }
      }
      if (url.pathname.includes('/resources/img_v3_only_one')) {
        return new Response(TINY_PNG, { status: 200, headers: { 'content-type': 'image/png' } })
      }
      if (url.pathname.endsWith('/im/v1/messages/om_perm_fallback')) {
        return {
          items: [
            {
              message_id: 'om_perm_fallback',
              chat_id: 'oc_c1',
              msg_type: 'file',
              create_time: '1735000001000',
              body: { content: JSON.stringify({ file_key: 'fk_need_perm', file_name: 'notes.md' }) }
            }
          ]
        }
      }
      if (url.pathname.includes('/resources/fk_need_perm')) {
        return new Response('# Notes OK\n', { status: 200 })
      }
      if (url.pathname.endsWith('/im/v1/messages/om_multi')) {
        return {
          items: [
            {
              message_id: 'om_multi',
              chat_id: 'oc_c1',
              msg_type: 'post',
              create_time: '1735000002000',
              body: {
                content: JSON.stringify({
                  zh_cn: {
                    content: [
                      [{ tag: 'img', image_key: 'img_multi_1' }],
                      [{ tag: 'file', file_key: 'fk_multi_2', file_name: 'report.md' }]
                    ]
                  }
                })
              }
            }
          ]
        }
      }
      if (url.pathname.includes('/resources/img_multi_1')) {
        return new Response(TINY_PNG, { status: 200, headers: { 'content-type': 'image/png' } })
      }
      if (url.pathname.includes('/resources/fk_multi_2')) {
        return new Response('# Multi Report\nhello\n', { status: 200 })
      }
      if (url.pathname.endsWith('/im/v1/messages/om_text_only')) {
        return {
          items: [
            {
              message_id: 'om_text_only',
              chat_id: 'oc_c1',
              msg_type: 'text',
              create_time: '1735000003000',
              body: { content: JSON.stringify({ text: '纯文字消息没有附件' }) }
            }
          ]
        }
      }
      if (url.pathname.endsWith('/im/v1/messages/om_too_big')) {
        return {
          items: [
            {
              message_id: 'om_too_big',
              chat_id: 'oc_c1',
              msg_type: 'file',
              create_time: '1735000004000',
              body: { content: JSON.stringify({ file_key: 'fk_big', file_name: 'huge.log' }) }
            }
          ]
        }
      }
      if (url.pathname.includes('/resources/fk_big')) {
        return new Response('x', {
          status: 200,
          headers: { 'content-length': String(13 * 1024 * 1024) }
        })
      }
      if (url.pathname.endsWith('/im/v1/messages/om_no_perm_all')) {
        return {
          items: [
            {
              message_id: 'om_no_perm_all',
              chat_id: 'oc_c1',
              msg_type: 'file',
              create_time: '1735000002000',
              body: { content: JSON.stringify({ file_key: 'fk_403', file_name: 'secret.md' }) }
            }
          ]
        }
      }
      if (url.pathname.includes('/resources/fk_403')) {
        return Response.json({ code: 99991672, msg: 'no im:resource' }, { status: 403 })
      }
      return Response.json({ code: 230011, msg: 'not found' })
    })

    const svc = new ContextIpcService({
      robots: () => [
        {
          key: 'a',
          appId: 'cli_dl_a',
          name: 'BotA',
          tenant: 't1',
          online: true,
          io: ioA,
          aliases: [],
          knownRooms: new Set(),
          knownIdentities: () => []
        },
        {
          key: 'b',
          appId: 'cli_dl_b',
          name: 'BotB',
          tenant: 't1',
          online: true,
          io: ioB,
          aliases: [],
          knownRooms: new Set(),
          knownIdentities: () => []
        }
      ],
      clock: () => now,
      tmpRoot: () => tmpRoot
    })

    // 1) Single attachment: ONLY --message (no --chat, no --key, no --app), auto-fallback A -> B
    const rSingle = await svc.downloadResource({ message: 'om_single_img' })
    assert.equal(rSingle.ok, true)
    assert.equal(rSingle.key, 'img_v3_only_one')
    assert.equal(rSingle.index, 1)
    assert.equal(rSingle.totalAttachments, 1)
    assert.equal(rSingle.ext, '.png')
    assert.equal(rSingle.name, 'image.png')
    assert(rSingle.path.startsWith(tmpRoot + '/'), rSingle.path)
    const slugDir = dirname(rSingle.path)
    assert.match(slugDir.slice(tmpRoot.length + 1), /^[0-9a-f]{12}$/)
    assert.equal((await stat(tmpRoot)).mode & 511, 0o700)
    assert.equal((await stat(slugDir)).mode & 511, 0o700)
    assert.equal((await stat(rSingle.path)).mode & 511, 0o600)
    assert.deepEqual(await readFile(rSingle.path), TINY_PNG)

    // 2) Multi-App fallback when Robot A lacks im:resource -> Robot B downloads successfully
    const rFallbackPerm = await svc.downloadResource({ message: 'om_perm_fallback' })
    assert.equal(rFallbackPerm.ok, true)
    assert.equal(rFallbackPerm.name, 'notes.md')
    assert.equal(await readFile(rFallbackPerm.path, 'utf8'), '# Notes OK\n')

    // 3) Multi-attachment: omitting --index/--key returns clear numbered attachment list
    await assert.rejects(
      svc.downloadResource({ message: 'om_multi' }),
      /包含 2 个附件.*--index.*1\. \[image\].*2\. \[file\] report\.md/s
    )
    // Multi-attachment: --index 2 downloads report.md
    const rIdx2 = await svc.downloadResource({ message: 'om_multi', index: 2 })
    assert.equal(rIdx2.ok, true)
    assert.equal(rIdx2.index, 2)
    assert.equal(rIdx2.key, 'fk_multi_2')
    assert.equal(rIdx2.name, 'report.md')
    assert.equal(await readFile(rIdx2.path, 'utf8'), '# Multi Report\nhello\n')

    // Multi-attachment: --key img_multi_1 downloads image #1
    const rKey1 = await svc.downloadResource({ message: 'om_multi', key: 'img_multi_1' })
    assert.equal(rKey1.ok, true)
    assert.equal(rKey1.index, 1)
    assert.equal(rKey1.ext, '.png')

    // 4) Clear errors: no attachment, missing im:resource across all apps, >12MB too large
    await assert.rejects(
      svc.downloadResource({ message: 'om_text_only' }),
      /不包含可下载的附件/
    )
    await assert.rejects(
      svc.downloadResource({ message: 'om_no_perm_all' }),
      /缺少附件读取权限 im:resource/
    )
    await assert.rejects(
      svc.downloadResource({ message: 'om_too_big' }),
      /超过 12 MB 大小上限/
    )

    // 5) Safe filename sanitization prevents path traversal
    assert.equal(sanitizeDownloadFileName('../../etc/passwd.txt', '.txt', 'file'), 'passwd.txt')
    assert.equal(sanitizeDownloadFileName('图片', '.png', 'image', 2, 3), 'image-2.png')
    assert.equal(isRoutingFallbackError(new FeishuApiError(230002)), true)
    assert.equal(isRoutingFallbackError(new FeishuApiError(230027)), true)
    assert.equal(isRoutingFallbackError(new FeishuApiError(230006)), true)
    assert.equal(isRoutingFallbackError(new FeishuApiError(403)), true)
    assert.equal(isRoutingFallbackError(new ResourceDownloadError('too_large', 'big')), false)

    // 6) 15-minute TTL cleanup removes downloaded short-path directories
    now += ATTACHMENT_TTL_MS + 1000
    const cleaned = await svc.pruneExpiredDownloads(now)
    assert(cleaned >= 3, `Expected >= 3 cleaned dirs, got ${cleaned}`)
    await assert.rejects(stat(rSingle.path))
    await assert.rejects(stat(rIdx2.path))
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true })
  }
})

test('v2.6.0-rc.19 bin/feishu-hub-context.mjs 真实 Unix socket IPC 端到端测试（--help / history / download / --json / 错误退出码）', async () => {
  const ipcDir = mkdtempSync(join(tmpdir(), 'fh-e2e-ipc-'))
  const tmpRoot = mkdtempSync(join(tmpdir(), 'fh-e2e-tmp-'))
  const helperPath = resolve('scripts/feishu-hub-context.mjs')

  const baseMs = 1_735_000_000_000
  const io = makeFeishuHttp('cli_e2e_bot', (url) => {
    if (url.pathname.endsWith('/im/v1/messages/om_e2e_file')) {
      return {
        items: [
          {
            message_id: 'om_e2e_file',
            chat_id: 'oc_e2e',
            msg_type: 'file',
            create_time: String(baseMs + 1000),
            sender: { id: 'ou_u1', sender_type: 'user', name: '王五' },
            body: { content: JSON.stringify({ file_key: 'fk_e2e_1', file_name: 'plan.md' }) }
          }
        ]
      }
    }
    if (url.pathname.includes('/resources/fk_e2e_1')) {
      return new Response('# E2E Plan\nready\n', { status: 200 })
    }
    if (url.pathname.endsWith('/im/v1/messages')) {
      return {
        items: [
          {
            message_id: 'om_e2e_2',
            chat_id: 'oc_e2e',
            msg_type: 'text',
            create_time: String(baseMs + 2000),
            sender: { id: 'ou_u1', sender_type: 'user', name: '王五' },
            body: { content: JSON.stringify({ text: '方案已上传' }) }
          },
          {
            message_id: 'om_e2e_file',
            chat_id: 'oc_e2e',
            msg_type: 'file',
            create_time: String(baseMs + 1000),
            sender: { id: 'ou_u1', sender_type: 'user', name: '王五' },
            body: { content: JSON.stringify({ file_key: 'fk_e2e_1', file_name: 'plan.md' }) }
          }
        ],
        has_more: false
      }
    }
    return { items: [] }
  })
  io.scopeTo('ou_e2e_bot', 'E2E 助手')

  const svc = new ContextIpcService({
    robots: () => [
      {
        key: 'e2e',
        appId: 'cli_e2e_bot',
        name: 'E2E 助手',
        tenant: 't1',
        online: true,
        io,
        aliases: [],
        knownRooms: new Set(['oc_e2e']),
        knownIdentities: () => []
      }
    ],
    clock: () => baseMs + 10_000,
    tmpRoot: () => tmpRoot
  })

  const ipc = new IpcServer(
    {
      ipcApps: () => [],
      sendAndBind: async () => {
        throw Error('unused')
      },
      readHistory: (req) => svc.readHistory(req),
      downloadResource: (req) => svc.downloadResource(req)
    },
    ipcDir
  )
  assert.equal(await ipc.start(), true)

  try {
    // 1) --help -> exit 0
    const helpRes = await runNodeScript([helperPath, '--help'])
    assert.equal(helpRes.code, 0)
    assert(helpRes.stdout.includes('feishu-hub-context history --chat'))
    assert(helpRes.stdout.includes('feishu-hub-context download --message'))

    // 2) No args -> exit 1
    const noArgs = await runNodeScript([helperPath])
    assert.equal(noArgs.code, 1)

    // 3) history compact & --json
    const hCompact = await runNodeScript([
      helperPath,
      'history',
      '--chat',
      'oc_e2e',
      '--limit',
      '10',
      '--ipc-dir',
      ipcDir
    ])
    assert.equal(hCompact.code, 0, hCompact.stderr)
    assert(hCompact.stdout.includes('[补读结果 chat=oc_e2e count=2 nextBefore=om_e2e_file]'), hCompact.stdout)
    assert(hCompact.stdout.includes('王五 (om_e2e_file): [发送了文件：plan.md]'), hCompact.stdout)

    const hJson = await runNodeScript([
      helperPath,
      'history',
      '--chat',
      'oc_e2e',
      '--before',
      'om_e2e_2',
      '--ipc-dir',
      ipcDir,
      '--json'
    ])
    assert.equal(hJson.code, 0, hJson.stderr)
    const hParsed = JSON.parse(hJson.stdout)
    assert.equal(hParsed.ok, true)
    assert.equal(hParsed.count, 1)
    assert.equal(hParsed.nextBefore, 'om_e2e_file')
    assert.equal(hParsed.messages[0].id, 'om_e2e_file')

    // 4) download compact & --json
    const dCompact = await runNodeScript([
      helperPath,
      'download',
      '--message',
      'om_e2e_file',
      '--ipc-dir',
      ipcDir
    ])
    assert.equal(dCompact.code, 0, dCompact.stderr)
    assert(dCompact.stdout.includes('[已下载附件 message=om_e2e_file name=plan.md type=.md'), dCompact.stdout)

    const dJson = await runNodeScript([
      helperPath,
      'download',
      '--message',
      'om_e2e_file',
      '--ipc-dir',
      ipcDir,
      '--json'
    ])
    assert.equal(dJson.code, 0, dJson.stderr)
    const dParsed = JSON.parse(dJson.stdout)
    assert.equal(dParsed.ok, true)
    assert.equal(dParsed.name, 'plan.md')
    assert.equal(await readFile(dParsed.path, 'utf8'), '# E2E Plan\nready\n')

    // 5) Error exit codes: missing required flag, unknown subcommand, invalid ipc dir, server error
    const missingChat = await runNodeScript([helperPath, 'history', '--ipc-dir', ipcDir])
    assert.equal(missingChat.code, 1)
    assert(missingChat.stderr.includes('--chat'))

    const missingMsg = await runNodeScript([helperPath, 'download', '--ipc-dir', ipcDir, '--json'])
    assert.equal(missingMsg.code, 1)
    assert.equal(JSON.parse(missingMsg.stdout).ok, false)

    const badSub = await runNodeScript([helperPath, 'unknown', '--ipc-dir', ipcDir])
    assert.equal(badSub.code, 1)

    const badDir = await runNodeScript([
      helperPath,
      'history',
      '--chat',
      'oc_e2e',
      '--ipc-dir',
      join(ipcDir, 'nonexistent')
    ])
    assert.equal(badDir.code, 1)
    assert(badDir.stderr.includes('未找到本地桥接凭证'))

    // 6) Raw IPC token authentication check
    const rawToken = readFileSync(join(ipcDir, 'ipc.token'), 'utf8').trim()
    const badAuth = await sendIpcRaw(ipc.socketPath, {
      token: rawToken + 'x',
      action: 'read_history',
      chat: 'oc_e2e'
    })
    assert.equal(badAuth.ok, false)
    assert(badAuth.error.includes('鉴权失败'))
  } finally {
    await ipc.stop()
    rmSync(ipcDir, { recursive: true, force: true })
    rmSync(tmpRoot, { recursive: true, force: true })
  }
})

test('v2.6.0-rc.19 命令名自适应：~/.local/bin/feishu-hub-context 或 PATH 存在时用短命令，否则回退 node "<abs>"', async () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'fh-cmd-adapt-'))
  const fakeHomeWithBin = join(sandbox, 'home-with-bin')
  const fakeHomeEmpty = join(sandbox, 'home-empty')
  const fakePathDir = join(sandbox, 'path-bin')
  const absHelper = '/Users/example/Library/Application Support/orca/plugins/abc/bin/feishu-hub-context.mjs'

  try {
    mkdirSync(join(fakeHomeWithBin, '.local', 'bin'), { recursive: true })
    mkdirSync(fakeHomeEmpty, { recursive: true })
    mkdirSync(fakePathDir, { recursive: true })

    // 1) Executable ~/.local/bin/feishu-hub-context -> short command
    const localBinFile = join(fakeHomeWithBin, '.local', 'bin', 'feishu-hub-context')
    writeFileSync(localBinFile, '#!/bin/sh\nexit 0\n')
    chmodSync(localBinFile, 0o755)
    assert.equal(
      resolveContextCommand({ helperPath: absHelper, homeDir: fakeHomeWithBin, pathEnv: '' }),
      'feishu-hub-context'
    )

    // 2) Non-executable ~/.local/bin/feishu-hub-context -> falls back to node "<abs>"
    chmodSync(localBinFile, 0o644)
    assert.equal(
      resolveContextCommand({ helperPath: absHelper, homeDir: fakeHomeWithBin, pathEnv: '' }),
      `node ${JSON.stringify(absHelper)}`
    )

    // 3) Executable in PATH -> short command
    const pathBinFile = join(fakePathDir, 'feishu-hub-context')
    writeFileSync(pathBinFile, '#!/bin/sh\nexit 0\n')
    chmodSync(pathBinFile, 0o755)
    assert.equal(
      resolveContextCommand({ helperPath: absHelper, homeDir: fakeHomeEmpty, pathEnv: fakePathDir }),
      'feishu-hub-context'
    )

    // 4) Neither exists -> graceful fallback to node "<abs>"
    assert.equal(
      resolveContextCommand({ helperPath: absHelper, homeDir: fakeHomeEmpty, pathEnv: '' }),
      `node ${JSON.stringify(absHelper)}`
    )

    // 5) Verify context() embeds the resolved command cleanly
    const f = fixture()
    const m = incoming({ id: 'om_adapt_1', room: 'oc_adapt_1' })
    const job: Job = { id: uid(), topic: 'tk', input: m, stage: 'queued', start: Date.now() }
    const topic = { room: m.room, dm: false, cursor: 0, seen: [] } as unknown as Topic

    const shortRes = await context(f.io, topic, job, 0, () => {}, {
      ipcContext: { command: 'feishu-hub-context' }
    })
    assert(shortRes.prompt.includes('`feishu-hub-context history --chat <chat_id>'), shortRes.prompt)
    assert(!shortRes.prompt.includes('feishu-hub-context.mjs'), shortRes.prompt)

    const fallbackRes = await context(f.io, topic, job, 0, () => {}, {
      ipcContext: { command: `node ${JSON.stringify(absHelper)}` }
    })
    assert(
      fallbackRes.prompt.includes(`\`node ${JSON.stringify(absHelper)} history --chat <chat_id>`),
      fallbackRes.prompt
    )
  } finally {
    rmSync(sandbox, { recursive: true, force: true })
  }
})

test('v2.6.0-rc.19 防回归：24h 无标签死锁纠偏与终止 + 出站脱敏不误拦正常词名 + Controller 在线多 App 联动', async () => {
  // 1) Outbound redaction: protects secrets & absolute/tilde local tool/IPC/tmp paths,
  //    but NEVER falsely blocks or redacts normal prose mentioning orca-feishu-hub or feishu-hub-context!
  const safeProse =
    '我们在 orca-feishu-hub 项目里升级了 feishu-hub-context 命令，通过本机 ipc.sock 和 ipc.token 完成补读，工作区在 /Users/dev/orca-feishu-hub。'
  assert.equal(safe(safeProse), true)
  const cleanOut = sanitizeOutbound(safeProse)
  assert.equal(cleanOut.ok, true)
  assert.equal(cleanOut.text, safeProse)
  assert.deepEqual(cleanOut.redacted, [])

  const leakyPaths = [
    '文件在 ~/.orca/feishu-tmp/a1b2c3d4e5f6/report.md',
    '脚本是 /Users/me/Library/Application Support/orca/plugins/feishu-topics/bin/feishu-hub-context.mjs',
    '凭证 /Users/me/Library/Application Support/orca/feishu-hub/ipc.token',
    '套接字 /tmp/custom-ipc/ipc.sock'
  ].join('\n')
  const redacted = sanitizeOutbound(leakyPaths)
  assert.equal(redacted.ok, true)
  assert(!redacted.text.includes('feishu-tmp'), redacted.text)
  assert(!redacted.text.includes('feishu-hub-context.mjs'), redacted.text)
  assert(!redacted.text.includes('Application Support'), redacted.text)
  assert(!redacted.text.includes('ipc.token'), redacted.text)
  assert(!redacted.text.includes('ipc.sock'), redacted.text)
  assert(redactSecrets('/tmp/x/ipc.token').matched.includes('本机桥接路径'))

  // 2) Missing tag 24h deadlock guard + legacy [FT-READ-...] tolerance still intact
  const jid = uid()
  assert.equal(parseHistoryGrant(historyGrant(jid, 0, 'room'), jid, 0), 'room')
  const sampleJob = { id: jid, input: incoming(), start: Date.now() } as Job
  const sampleTopic = { chat: 'c_deadlock', bot: 'portrait' } as Topic
  const nativeBot = new NativeBots(async (args) => {
    if (args[0] === 'bot' && args[1] === 'list') return { bots: [{ id: 'portrait' }] }
    if (args[0] === 'bot' && args[1] === 'chats')
      return { chats: [{ id: 'c_deadlock', home: false, closed: false }] }
    if (args[0] === 'agent' && args[1] === 'read') {
      return {
        kind: 'chat',
        orcaSessionId: 'c_deadlock',
        state: 'done',
        entries: [
          { kind: 'message', role: 'user', text: `[飞书锚点] chat_id=project | message_id=m1\n[本轮回复请以 [${marker(jid)}] 开头]` },
          { kind: 'message', role: 'assistant', text: '忘记带标签的回复' }
        ]
      }
    }
    return { items: [] }
  })
  const polled = await nativeBot.poll(sampleTopic, sampleJob)
  assert.equal(polled.missingTag, true)

  const f = fixture()
  f.state().rules.features[0].mode = '简洁文本'
  await f.engine.receive(incoming({ id: 'm_no_tag_regress' }))
  await f.ticks()
  f.bot.status = { missingTag: true, missingTagHash: 'h_miss' }
  await f.ticks()
  assert.equal(f.jobs()[0].tagRetryCount, 1)
  await f.ticks()
  assert.equal(f.jobs()[0].stage, 'review')
  assert(f.jobs()[0].error?.includes('未按协议格式回复'))

  // 3) Controller multi-App integration: readHistory via Controller automatically routes to online Robot B
  const { host } = testHost()
  const ipcDir = mkdtempSync(join(tmpdir(), 'fh-ctrl-v2619-'))
  const baseMs = 1_735_000_000_000
  const ctrl = new Controller(host, new Bot() as any, {
    register: async () => {
      throw Error('unused')
    },
    connect: (_app, _secret, _d, changed) => {
      changed('在线')
      return () => {}
    },
    create: (app, secret) =>
      makeFeishuHttp(app, (url) => {
        if (url.pathname.includes('bot/v3/info')) {
          return Response.json({
            code: 0,
            bot: {
              open_id: app === 'cli_ctrla12345678' ? 'ou_ca' : 'ou_cb',
              app_name: app === 'cli_ctrla12345678' ? '控台研发' : '控台运维',
              app_id: app
            }
          })
        }
        if (url.pathname.includes('tenant/query')) return { tenant: { tenant_key: 't1' } }
        if (url.pathname.includes('scopes')) return { scopes: [] }
        if (url.pathname.endsWith('/im/v1/messages')) {
          if (app === 'cli_ctrla12345678') {
            return Response.json({ code: 230002, msg: 'not in chat' })
          }
          return {
            items: [
              {
                message_id: 'om_ctrl_1',
                chat_id: 'oc_ops_only',
                msg_type: 'text',
                create_time: String(baseMs),
                sender: { id: 'ou_u1', sender_type: 'user', tenant_key: 't1', name: '运维同学' },
                body: { content: JSON.stringify({ text: '告警已恢复' }) }
              }
            ],
            has_more: false
          }
        }
        return {}
      })
  })
  try {
    await ctrl.init()
    assert.equal(await ctrl.startIpc(ipcDir), true)
    const a1 = await ctrl.handle('addApp')
    await ctrl.handle('manual', {
      scope: a1.scope,
      app: 'cli_ctrla12345678',
      secret: 'secret-ctrl-a-123'
    })
    // Pair both robots so both transition to '在线'
    const a2 = await ctrl.handle('addApp')
    await ctrl.handle('manual', {
      scope: a2.scope,
      app: 'cli_ctrlb12345678',
      secret: 'secret-ctrl-b-123'
    })
    // Mark paired & online via internal state for clean routing test
    for (const scope of [a1.scope, a2.scope]) {
      const entry = (ctrl as any).entries.get(scope)
      await entry.db.edit((st: any) => {
        st.identity.owner = 'ou_owner'
        st.identity.tenant = 't1'
        st.online = true
      })
      entry.change('在线')
    }
    const res = await ctrl.readHistory({ chat: 'oc_ops_only', limit: 10 })
    assert.equal(res.ok, true)
    assert.equal(res.appName, '控台运维')
    assert.equal(res.count, 1)
    assert(res.text.includes('运维同学 (om_ctrl_1): 告警已恢复'), res.text)
  } finally {
    await ctrl.shutdown()
    rmSync(ipcDir, { recursive: true, force: true })
  }
})
