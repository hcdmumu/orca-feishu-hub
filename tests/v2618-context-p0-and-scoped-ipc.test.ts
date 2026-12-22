import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createConnection } from 'node:net'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import {
  DEGRADED_CARD_ANNOTATION,
  Feishu,
  isTransientProgressMessage,
  parseMessage,
  ResourceDownloadError,
  SharedCardTextCache,
  type Attachment
} from '../src/feishu'
import {
  ATTACHMENT_TTL_MS,
  clean,
  context,
  fileType,
  folder
} from '../src/context'
import { Engine } from '../src/engine'
import { Store } from '../src/store'
import { IpcServer } from '../src/ipc'
import { ScopedContextStore } from '../src/scoped-context'
import { historyPage } from '../src/scoped-history'
import { historyGrant, marker, NativeBots, parseHistoryGrant } from '../src/orca'
import { Controller } from '../src/worker'
import { cardByteLength, MAX_CARD_BYTES, statusCard } from '../src/cards'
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
import { Bot, config, fixture, incoming, IO, testHost } from './fixture'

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

test('P0-1: Feishu.history() 保留 @其他机器人/@其他人 提问，仅按租户/群/话题过滤，并轻量补拉主群近期话题子回复', async () => {
  const io = makeFeishuHttp('cli_bot_b', (url) => {
    const containerType = url.searchParams.get('container_id_type')
    const containerId = url.searchParams.get('container_id')
    if (containerType === 'chat' && containerId === 'oc_group_1') {
      return {
        items: [
          {
            message_id: 'om_q_other_bot',
            chat_id: 'oc_group_1',
            thread_id: 'omt_sub_1',
            msg_type: 'text',
            create_time: '4000',
            sender: { id: 'ou_user_1', sender_type: 'user', tenant_key: 't1', name: '张三' },
            mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot_a' }, name: '叶小码-研发' }],
            body: { content: JSON.stringify({ text: '@_user_1 帮查一下订单延迟' }) }
          },
          {
            message_id: 'om_q_other_user',
            chat_id: 'oc_group_1',
            msg_type: 'text',
            create_time: '4500',
            sender: { id: 'ou_user_2', sender_type: 'user', tenant_key: 't1', name: '李四' },
            mentions: [{ key: '@_user_1', id: { open_id: 'ou_user_1' }, name: '张三' }],
            body: { content: JSON.stringify({ text: '@_user_1 我这边也复现了' }) }
          },
          {
            message_id: 'om_wrong_tenant',
            chat_id: 'oc_group_1',
            msg_type: 'text',
            create_time: '4600',
            sender: { id: 'ou_evil', sender_type: 'user', tenant_key: 't_other', name: '外租户' },
            body: { content: JSON.stringify({ text: '不应该出现' }) }
          },
          {
            message_id: 'om_wrong_room',
            chat_id: 'oc_other_room',
            msg_type: 'text',
            create_time: '4700',
            sender: { id: 'ou_user_1', sender_type: 'user', tenant_key: 't1' },
            body: { content: JSON.stringify({ text: '他群消息' }) }
          }
        ],
        has_more: false
      }
    }
    if (containerType === 'thread' && containerId === 'omt_sub_1') {
      return {
        items: [
          {
            message_id: 'om_sub_reply_1',
            chat_id: 'oc_group_1',
            thread_id: 'omt_sub_1',
            root_id: 'om_q_other_bot',
            msg_type: 'text',
            create_time: '4200',
            sender: { id: 'cli_bot_a', sender_type: 'app', tenant_key: 't1', sender_name: '叶小码-研发' },
            body: { content: JSON.stringify({ text: '已查到是慢 SQL 引起' }) }
          }
        ],
        has_more: false
      }
    }
    return { items: [] }
  })
  io.scopeTo('ou_bot_b')

  const cur = incoming({
    app: 'cli_bot_b',
    tenant: 't1',
    room: 'oc_group_1',
    id: 'om_cur',
    time: 5000,
    text: '所以可以处理吗？'
  })
  const rows = await io.history(cur, false, 0, 10)
  assert.equal(rows.length, 2, 'Both @otherBot and @otherUser messages must be retained')
  assert.equal(rows[0].id, 'om_q_other_bot')
  assert(rows[0].text.includes('@叶小码-研发 帮查一下订单延迟'))
  assert.equal(rows[0].replies?.length, 1, 'Recent threaded root message should include sub-replies')
  assert.equal(rows[0].replies?.[0].text, '已查到是慢 SQL 引起')
  assert.equal(rows[1].id, 'om_q_other_user')
  assert(rows[1].text.includes('@张三 我这边也复现了'))

  // Passive mentionNameCache should have learned ou_bot_a -> 叶小码-研发
  assert.equal(await io.resolveBotName('', 'ou_bot_a'), '叶小码-研发')
})

test('P0-2: 跨机器人共享卡片正文缓存（含持久化重载）+ raw_card_content 补拉 + 降级语义标注 + 简洁文本超24KB走 post', async () => {
  // 2a. SharedCardTextCache across Bot A and Bot B + persistence across restart
  let persisted: unknown = null
  const cache1 = new SharedCardTextCache(500, {
    load: async () => persisted,
    save: async (entries) => {
      persisted = entries
    }
  })

  const botA = makeFeishuHttp(
    'cli_bot_a',
    (url) => {
      if (url.pathname.endsWith('/reply')) {
        return { message_id: 'om_card_from_a', chat_id: 'oc_g1', thread_id: 'th_1' }
      }
      return {}
    },
    cache1
  )
  botA.scopeTo('ou_bot_a')

  const fCfg = config().rules.features[0]
  const card = statusCard(
    fCfg,
    { label: '话题 1' } as Topic,
    { start: 1000 } as Job,
    '已完成',
    '根因已确认：索引缺失导致全表扫描'
  )
  await botA.reply(incoming({ app: 'cli_bot_a', room: 'oc_g1', id: 'om_u1' }), card, 'k_a_1')
  await cache1.flush()
  assert(Array.isArray(persisted) && persisted.length === 1)

  // Reload into a brand-new SharedCardTextCache (simulating plugin restart) used by Bot B
  const cache2 = new SharedCardTextCache(500, {
    load: async () => persisted,
    save: async (entries) => {
      persisted = entries
    }
  })
  await cache2.load()

  let rawCardRequests = 0
  const botB = makeFeishuHttp(
    'cli_bot_b',
    (url) => {
      const contentType = url.searchParams.get('card_msg_content_type')
      if (url.pathname.endsWith('/im/v1/messages') && !contentType) {
        return {
          items: [
            {
              message_id: 'om_card_from_a',
              chat_id: 'oc_g1',
              msg_type: 'interactive',
              create_time: '2000',
              sender: { id: 'cli_bot_a', sender_type: 'app', tenant_key: 'tenant' },
              body: { content: JSON.stringify({ title: '请升级至最新版本客户端，以查看内容' }) }
            },
            {
              message_id: 'om_ext_card_raw',
              chat_id: 'oc_g1',
              msg_type: 'interactive',
              create_time: '2100',
              sender: { id: 'cli_ext_bot', sender_type: 'app', tenant_key: 'tenant' },
              body: { content: JSON.stringify({ title: '请升级至最新版本客户端，以查看内容' }) }
            },
            {
              message_id: 'om_ext_card_unreadable',
              chat_id: 'oc_g1',
              msg_type: 'interactive',
              create_time: '2200',
              sender: { id: 'cli_ext_bot2', sender_type: 'app', tenant_key: 'tenant' },
              body: {
                content: JSON.stringify({
                  title: '请升级至最新版本客户端，以查看内容',
                  config: { summary: { content: '告警摘要：CPU 95%' } }
                })
              }
            }
          ]
        }
      }
      if (url.pathname.endsWith('/im/v1/messages/om_ext_card_raw')) {
        rawCardRequests++
        if (contentType === 'raw_card_content') {
          return {
            items: [
              {
                message_id: 'om_ext_card_raw',
                chat_id: 'oc_g1',
                msg_type: 'interactive',
                create_time: '2100',
                sender: { id: 'cli_ext_bot', sender_type: 'app', tenant_key: 'tenant' },
                body: {
                  content: JSON.stringify({
                    json_card: JSON.stringify({
                      schema: '2.0',
                      body: {
                        elements: [
                          { tag: 'markdown', content: '外部卡片真实正文：发布已完成' },
                          { tag: 'img', img_key: 'img_raw_123' },
                          { tag: 'standard_icon', token: 'icon_skip' }
                        ]
                      }
                    })
                  })
                }
              }
            ]
          }
        }
      }
      if (url.pathname.endsWith('/im/v1/messages/om_ext_card_unreadable')) {
        rawCardRequests++
        return {
          items: [
            {
              message_id: 'om_ext_card_unreadable',
              chat_id: 'oc_g1',
              msg_type: 'interactive',
              create_time: '2200',
              sender: { id: 'cli_ext_bot2', sender_type: 'app', tenant_key: 'tenant' },
              body: { content: JSON.stringify({ title: '请升级至最新版本客户端，以查看内容' }) }
            }
          ]
        }
      }
      return { items: [] }
    },
    cache2
  )
  botB.scopeTo('ou_bot_b')

  const hist = await botB.history(
    incoming({ app: 'cli_bot_b', room: 'oc_g1', id: 'om_cur', time: 5000 }),
    false,
    0,
    10
  )
  assert.equal(hist.length, 3)
  const fromA = hist.find((x) => x.id === 'om_card_from_a')!
  assert(fromA.text.includes('根因已确认：索引缺失导致全表扫描'), fromA.text)

  const extRaw = hist.find((x) => x.id === 'om_ext_card_raw')!
  assert(extRaw.text.includes('外部卡片真实正文：发布已完成'), extRaw.text)
  assert.equal(extRaw.files.length, 1)
  assert.equal(extRaw.files[0].key, 'img_raw_123')

  const extUnreadable = hist.find((x) => x.id === 'om_ext_card_unreadable')!
  assert(!extUnreadable.text.includes('请升级至最新版本客户端'), extUnreadable.text)
  assert(extUnreadable.text.includes('交互卡片消息：飞书接口未返回卡片正文'), extUnreadable.text)
  assert(extUnreadable.text.includes('告警摘要：CPU 95%'), extUnreadable.text)
  assert(rawCardRequests >= 2)

  // Standalone parseMessage without summary yields exact DEGRADED_CARD_ANNOTATION
  const parsedDegraded = parseMessage(
    {
      message_id: 'om_deg',
      msg_type: 'interactive',
      create_time: '1000',
      body: { content: JSON.stringify({ title: '请升级至最新版本客户端，以查看内容' }) }
    },
    'self',
    'app'
  )
  assert.equal(parsedDegraded.text, DEGRADED_CARD_ANNOTATION)

  // 2b. 简洁文本 mode >24KB overflow preview sends Markdown string (post), NOT interactive Card
  const f = fixture()
  f.state().rules.features[0].mode = '简洁文本'
  f.io.upload = async (): Promise<Attachment> => ({
    type: 'file',
    content: { file_key: 'fk_huge_md' }
  })
  const hugeAnswer = '# 超长报告\n\n核心结论：系统运行稳定。\n\n' + '明细内容行。\n'.repeat(1400)
  assert(Buffer.byteLength(hugeAnswer, 'utf8') > MAX_CARD_BYTES)
  f.bot.status = { answer: hugeAnswer }
  await f.engine.receive(incoming({ id: 'om_huge_text', text: '生成报告' }))
  await f.ticks(3)
  assert.equal(f.io.sends.length, 2, 'Should send preview markdown + file attachment')
  assert.equal(
    typeof f.io.sends[0].body,
    'string',
    '简洁文本 >24KB preview must be string (post Markdown), never Schema 2.0 card'
  )
  assert((f.io.sends[0].body as string).includes('reply.md'))
})

test('P0-3: 机器人真实名称解析链（sender_i18n_names / 托管兄弟机器人 / resolveBotName / 外部未知机器人稳定代号 A/B）', async () => {
  // 3a. parseMessage reads sender_name & sender_i18n_names
  const p1 = parseMessage(
    {
      message_id: 'm1',
      msg_type: 'text',
      create_time: '1000',
      sender: { id: 'cli_x', sender_type: 'app', sender_name: '运维助手' },
      body: { content: '{"text":"ok"}' }
    },
    'self',
    'app'
  )
  assert.equal(p1.senderName, '运维助手')

  const p2 = parseMessage(
    {
      message_id: 'm2',
      msg_type: 'text',
      create_time: '1000',
      sender: { id: 'cli_y', sender_type: 'app', sender_i18n_names: { zh_cn: '发布助手' } },
      body: { content: '{"text":"ok"}' }
    },
    'self',
    'app'
  )
  assert.equal(p2.senderName, '发布助手')

  // 3b. Full chain inside Engine + context(): managed sibling bot + resolveBotName + unknown webhook bots A/B
  const s = config()
  const db = new Store(s, async () => {})
  const bot = new Bot()
  const io = new IO()
  io.resolveBotName = async (_room, senderId) =>
    senderId === 'cli_ext_named' ? '监控告警机器人' : undefined

  const managedBots: Named[] = [
    { id: 'ou_dev', openId: 'ou_dev', appId: 'cli_dev', name: '叶小码-研发', kind: 'bot' },
    { id: 'ou_ops', openId: 'ou_ops', appId: 'cli_ops', name: '叶小码-运维', kind: 'bot' }
  ]
  const engine = new Engine(
    db,
    bot,
    io,
    undefined,
    () => new Set(['cli_dev', 'ou_dev', 'cli_ops', 'ou_ops']),
    undefined,
    undefined,
    () => managedBots
  )

  const base = Date.now() - 10_000
  io.rows = [
    { id: 'h1', time: base + 1000, text: '我查了研发代码', files: [], senderId: 'cli_dev', senderType: 'app' },
    { id: 'h2', time: base + 2000, text: '线上告警触发', files: [], senderId: 'cli_ext_named', senderType: 'app' },
    { id: 'h3', time: base + 3000, text: 'Webhook 通知一', files: [], senderId: 'cli_wh_111', senderType: 'app' },
    { id: 'h4', time: base + 4000, text: 'Webhook 通知二', files: [], senderId: 'cli_wh_222', senderType: 'app' },
    { id: 'h5', time: base + 5000, text: 'Webhook 再次发言', files: [], senderId: 'cli_wh_111', senderType: 'app' }
  ]

  await engine.receive(incoming({ id: 'm_ask', time: base + 9000, text: '总结一下谁说了什么' }))
  await engine.tick()
  const prompt = bot.calls[0].text
  assert(prompt.includes('叶小码-研发[bot]: 我查了研发代码'), prompt)
  assert(prompt.includes('监控告警机器人[bot]: 线上告警触发'), prompt)
  assert(prompt.includes('外部机器人A[bot]: Webhook 通知一'), prompt)
  assert(prompt.includes('外部机器人B[bot]: Webhook 通知二'), prompt)
  assert(prompt.includes('外部机器人A[bot]: Webhook 再次发言'), prompt)
  assert(!prompt.includes('cli_wh_111') && !prompt.includes('cli_wh_222'), 'Must never leak raw bot IDs')
})

test('P0-4: 纯附件历史占位行 + 分级下载不盲下群历史附件 + 精准失败原因 + 扩展研发文本格式', async () => {
  // 4a. Expanded fileType() accepts dev text extensions and extensionless small UTF-8 text, rejects .exe / NUL
  for (const ext of ['.yml', '.yaml', '.xml', '.sql', '.py', '.ts', '.js', '.sh', '.html', '.css', '.ini', '.toml']) {
    assert.equal(
      fileType(Buffer.from('key: value\n', 'utf8'), { kind: 'file', key: 'k', name: 'sample' + ext }),
      ext
    )
  }
  assert.equal(
    fileType(Buffer.from('plain utf8 readme\n', 'utf8'), { kind: 'file', key: 'k', name: 'Makefile' }),
    '.txt'
  )
  assert.throws(() => fileType(Buffer.from('bin'), { kind: 'file', key: 'k', name: 'run.exe' }))
  assert.throws(() =>
    fileType(Buffer.from([0x41, 0x00, 0x42]), { kind: 'file', key: 'k', name: 'noext' })
  )

  // 4b. Tiered download: history pure-attachment rows are NOT downloaded, render placeholder + handle;
  //     current message / quoted message failures report filename + exact reason.
  const downloadedKeys: string[] = []
  const logs: string[] = []
  const f = fixture()
  f.io.file = async (_id, r) => {
    downloadedKeys.push(r.key)
    if (r.key === 'fk_403') {
      throw new ResourceDownloadError('no_permission', '缺少附件读取权限 im:resource')
    }
    if (r.key === 'fk_exe') {
      return Buffer.from('MZ...')
    }
    return Buffer.from('name: ok\n', 'utf8')
  }

  const now = Date.now()
  f.io.rows = [
    {
      id: 'h_pure_file',
      time: now - 3000,
      text: '',
      files: [{ kind: 'file', key: 'fk_hist_md', name: 'reply.md', mediaType: 'file' }],
      senderId: 'cli_other',
      senderName: '叶小码-研发',
      senderType: 'app'
    },
    {
      id: 'h_pure_img',
      time: now - 2000,
      text: '',
      files: [{ kind: 'image', key: 'img_hist_1', name: '图片', mediaType: 'image' }],
      senderId: 'u2',
      senderName: '产品',
      senderType: 'user'
    },
    {
      id: 'h_audio',
      time: now - 1500,
      text: '',
      files: [{ kind: 'file', key: 'aud_1', name: '语音消息', mediaType: 'audio' }],
      senderId: 'u2',
      senderName: '产品',
      senderType: 'user'
    }
  ]

  const m = incoming({
    id: 'm_cur',
    time: now,
    text: '看下这两个文件',
    files: [
      { kind: 'file', key: 'fk_403', name: 'secret.yaml', mediaType: 'file' },
      { kind: 'file', key: 'fk_exe', name: 'tool.exe', mediaType: 'file' }
    ]
  })
  const job: Job = { id: uid(), topic: 'tk', input: m, stage: 'queued', start: now }
  const topic = { room: m.room, dm: false, cursor: 0, seen: [] } as unknown as Topic

  let handleSeq = 0
  const res = await context(f.io, topic, job, 10, () => {}, {
    registerResource: (_msg, r) => (r.mediaType === 'audio' ? undefined : 'res_' + ++handleSeq),
    onLog: (note) => logs.push(note)
  })
  await clean(job.id, res.dir ? { dirSlug: res.dir } : undefined)

  // Only current message files attempted; history files were NOT blindly downloaded!
  assert.deepEqual(downloadedKeys, ['fk_403', 'fk_exe'])
  assert(res.prompt.includes('叶小码-研发[bot]: [发送了文件：reply.md（handle=res_1）]'), res.prompt)
  assert(res.prompt.includes('产品: [发送了图片（handle=res_2）]'), res.prompt)
  assert(res.prompt.includes('产品: [发送了语音]'), res.prompt)
  assert(res.partial.includes('资料1 未能读取（secret.yaml：缺少附件读取权限 im:resource）'), res.partial)
  assert(res.partial.includes('资料2 未能读取（tool.exe：暂不支持该格式(.exe)）'), res.partial)
  assert.equal(logs.length, 2)
})

test('P0-5: 无标签完成态 1 次自动纠偏 + 二次仍无标签明确终止报错（根除 24h 死锁）+ 旧 [FT-READ-...] 容错解析 + historyPage 真名', async () => {
  // 5a. parseHistoryGrant tolerant parsing vs strict safety
  const jid = uid()
  const roomTok = historyGrant(jid, 0, 'room')
  const threadTok = historyGrant(jid, 0, 'thread')
  assert.equal(parseHistoryGrant(roomTok, jid, 0), 'room')
  assert.equal(parseHistoryGrant(`读更早群主线 ${roomTok}`, jid, 0), 'room')
  assert.equal(parseHistoryGrant(`[${marker(jid)}] 补读更早本话题：\`${threadTok}\`。`, jid, 0), 'thread')
  // Reject prose mentioning the token or wrong page/job
  assert.equal(parseHistoryGrant(`我决定回复 ${roomTok} 来看看`, jid, 0), undefined)
  assert.equal(parseHistoryGrant(historyGrant(jid, 1, 'room'), jid, 0), undefined)
  assert.equal(parseHistoryGrant(historyGrant(uid(), 0, 'room'), jid, 0), undefined)

  // 5b. NativeBots.poll() returns missingTag: true on finished untagged reply
  const sampleJob = { id: uid(), input: incoming(), start: Date.now() } as Job
  const sampleTopic = { chat: 'c_1', bot: 'portrait' } as Topic
  let replyText = '这是一条忘记加标签的回复'
  const nativeBot = new NativeBots(async (args) => {
    if (args[0] === 'bot' && args[1] === 'list') return { bots: [{ id: 'portrait' }] }
    if (args[0] === 'bot' && args[1] === 'chats')
      return { chats: [{ id: 'c_1', home: false, closed: false }] }
    if (args[0] === 'agent' && args[1] === 'read') {
      return {
        kind: 'chat',
        orcaSessionId: 'c_1',
        state: 'done',
        entries: [
          { kind: 'message', role: 'user', text: `[本轮回复请以 [${marker(sampleJob.id)}] 开头]` },
          { kind: 'message', role: 'assistant', text: replyText }
        ]
      }
    }
    return { items: [] }
  })
  const polledMissing = await nativeBot.poll(sampleTopic, sampleJob)
  assert.equal(polledMissing.missingTag, true)
  assert.equal(polledMissing.answer, undefined)

  // 5c. Engine auto-corrects once, succeeds if retry adds [FT-<jobId>]
  const f1 = fixture()
  await f1.engine.receive(incoming({ id: 'm_recover' }))
  await f1.ticks()
  f1.bot.status = { missingTag: true, missingTagHash: 'h1' }
  await f1.ticks()
  assert.equal(f1.bot.calls.length, 2, 'Should send 1 corrective prompt')
  assert(f1.bot.calls[1].text.includes('[格式纠偏]'))
  assert.equal(f1.jobs()[0].tagRetryCount, 1)
  assert.equal(f1.jobs()[0].stage, 'running')
  f1.bot.status = { answer: '纠偏后正常答复' }
  await f1.ticks()
  assert.equal(f1.jobs()[0].stage, 'done')

  // 5d. If retry STILL lacks tag -> terminates immediately (stage='review', group notified, no 24h hang)
  const f2 = fixture()
  f2.state().rules.features[0].mode = '简洁文本'
  await f2.engine.receive(incoming({ id: 'm_fail_tag' }))
  await f2.ticks()
  f2.bot.status = { missingTag: true, missingTagHash: 'h1' }
  await f2.ticks()
  assert.equal(f2.jobs()[0].tagRetryCount, 1)
  await f2.ticks()
  assert.equal(f2.jobs()[0].stage, 'review')
  assert(f2.jobs()[0].error?.includes('未按协议格式回复'))
  assert(
    f2.io.sends.some((s) => String(s.body).includes('未按协议格式回复')),
    'Should notify group chat cleanly instead of hanging 24h'
  )

  // 5e. legacy historyPage() uses resolveSpeaker & renders pure attachment lines
  const f3 = fixture()
  const now = Date.now()
  f3.io.rows = [
    {
      id: 'old_1',
      time: now - 5000,
      text: '',
      files: [{ kind: 'file', key: 'fk_1', name: 'trace.log', mediaType: 'file' }],
      senderId: 'cli_ops',
      senderType: 'app'
    }
  ]
  const page = await historyPage(
    f3.io,
    { room: 'project', chat: 'c1', seen: [] } as unknown as Topic,
    { id: uid(), input: incoming({ time: now }) } as Job,
    'room',
    () => {},
    {
      resolveSpeaker: async (msg) => (msg.senderId === 'cli_ops' ? '叶小码-运维' : '')
    }
  )
  assert(page.text.includes('叶小码-运维[bot]: [发送了文件：trace.log]'), page.text)
})

test('IPC 限域轮内补读全闭环：read_history + download_resource + bin/feishu-hub-context.mjs + 越权拦截 + Turn 2 令牌刷新 + 出站脱敏', async () => {
  const ipcDir = mkdtempSync(join(tmpdir(), 'fh-ctx-ipc-'))
  const tmpRoot = mkdtempSync(join(tmpdir(), 'fh-ctx-tmp-'))
  const origTmpEnv = process.env.FEISHU_HUB_TMP_DIR
  process.env.FEISHU_HUB_TMP_DIR = tmpRoot

  let now = Date.now()
  const scopedStore = new ScopedContextStore(() => now)
  const ipc = new IpcServer(
    {
      ipcApps: () => [],
      sendAndBind: async () => {
        throw Error('unused')
      },
      readHistory: (req) => scopedStore.readHistory(req),
      downloadResource: (req) => scopedStore.downloadResource(req)
    },
    ipcDir
  )
  assert.equal(await ipc.start(), true)

  const helperPath = resolve('scripts/feishu-hub-context.mjs')
  const ipcToken = readFileSync(join(ipcDir, 'ipc.token'), 'utf8').trim()

  try {
    const s = config()
    s.rules.features[0].mode = '简洁文本'
    s.rules.history = 1
    const db = new Store(s, async () => {})
    const bot = new Bot()
    const io = new IO()
    const engine = new Engine(
      db,
      bot,
      io,
      undefined,
      undefined,
      () => now,
      undefined,
      () => [{ id: 'cli_sibling', appId: 'cli_sibling', name: '叶小码-研发', kind: 'bot' }],
      {
        store: scopedStore,
        helperPath: () => helperPath,
        ipcDir: () => ipcDir,
        isReady: () => true
      }
    )

    const tBase = now - 60_000
    const allMsgs: Msg[] = [
      {
        id: 'm_old_1',
        time: tBase + 1000,
        text: '最早的架构背景说明',
        files: [],
        senderId: 'u1',
        senderName: '架构师',
        senderType: 'user'
      },
      {
        id: 'm_old_2',
        time: tBase + 2000,
        text: '',
        files: [{ kind: 'file', key: 'fk_arch_md', name: 'arch.md', mediaType: 'file' }],
        senderId: 'cli_sibling',
        senderType: 'app'
      },
      {
        id: 'm_recent_1',
        time: tBase + 3000,
        text: '刚才讨论的细节',
        files: [{ kind: 'file', key: 'fk_recent_yml', name: 'config.yaml', mediaType: 'file' }],
        senderId: 'cli_sibling',
        senderType: 'app'
      }
    ]
    io.history = async (m, _thread, _after, limit) => {
      return allMsgs
        .filter((x) => x.time < m.time)
        .sort((a, b) => b.time - a.time)
        .slice(0, limit)
    }
    io.file = async (_id, r) => {
      if (r.key === 'fk_recent_yml') return Buffer.from('timeout: 30s\n', 'utf8')
      if (r.key === 'fk_arch_md') return Buffer.from('# Arch Doc\nOK\n', 'utf8')
      throw Error('unexpected key')
    }

    // Turn 1: prompt has [轮内按需补读], helper path, scope_token, and res_1 handle for config.yaml
    await engine.receive(incoming({ id: 'm_turn_1', time: tBase + 5000, text: '可以处理吗？' }))
    await engine.tick()
    const p1 = bot.calls[0].text
    assert(p1.includes('[轮内按需补读]'), p1)
    assert(p1.includes(helperPath), p1)
    assert(!p1.includes('[FT-READ-'), 'Should replace legacy FT-READ prompt when IPC context is ready')
    assert(p1.includes('config.yaml（handle=res_1）'), p1)

    const tokenMatch = p1.match(/--token (fhs_[0-9a-f]{32})/)
    assert(tokenMatch, 'Prompt must carry fhs_ scope token')
    const scopeToken1 = tokenMatch[1]

    // 1. CLI helper: download res_1 (compact output)
    const dl1 = await runNodeScript([
      helperPath,
      'download',
      '--token',
      scopeToken1,
      '--handle',
      'res_1',
      '--ipc-dir',
      ipcDir
    ])
    assert.equal(dl1.code, 0, dl1.stderr)
    assert(dl1.stdout.includes('[已下载附件 handle=res_1 name=config.yaml type=.yaml'), dl1.stdout)
    const pathMatch = dl1.stdout.match(/^path:\s+(.+)$/m)
    assert(pathMatch, dl1.stdout)
    const dlPath1 = pathMatch[1].trim()
    assert(dlPath1.startsWith(tmpRoot + '/'), dlPath1)
    assert.equal(await readFile(dlPath1, 'utf8'), 'timeout: 30s\n')
    assert.equal((await stat(dlPath1)).mode & 511, 0o600)

    // 2. CLI helper: history --scope room --before <tBase+3000> --limit 10 (--json and compact)
    const histCompact = await runNodeScript([
      helperPath,
      'history',
      '--token',
      scopeToken1,
      '--scope',
      'room',
      '--before',
      String(tBase + 3000),
      '--limit',
      '10',
      '--ipc-dir',
      ipcDir
    ])
    assert.equal(histCompact.code, 0, histCompact.stderr)
    assert(histCompact.stdout.includes('[补读结果 scope=room count=2'), histCompact.stdout)
    assert(histCompact.stdout.includes('最早的架构背景说明'), histCompact.stdout)
    assert(histCompact.stdout.includes('叶小码-研发[bot]: [发送了文件：arch.md（handle=res_2）]'), histCompact.stdout)

    // Download handle minted during read_history (res_2 -> arch.md) in JSON mode
    const dl2 = await runNodeScript([
      helperPath,
      'download',
      '--token',
      scopeToken1,
      '--handle',
      'res_2',
      '--ipc-dir',
      ipcDir,
      '--json'
    ])
    assert.equal(dl2.code, 0, dl2.stderr)
    const dl2Json = JSON.parse(dl2.stdout)
    assert.equal(dl2Json.ok, true)
    assert.equal(dl2Json.name, 'arch.md')
    assert.equal(await readFile(dl2Json.path, 'utf8'), '# Arch Doc\nOK\n')

    // 3. Security checks: cross-room / arbitrary chatId / messageId / forged handle / thread scope rejected
    const badChat = await sendIpcRaw(ipc.socketPath, {
      token: ipcToken,
      action: 'read_history',
      scopeToken: scopeToken1,
      chatId: 'oc_other_secret_group'
    })
    assert.equal(badChat.ok, false)
    assert(badChat.error.includes('不允许指定任意群聊'))

    const badFileKey = await sendIpcRaw(ipc.socketPath, {
      token: ipcToken,
      action: 'download_resource',
      scopeToken: scopeToken1,
      handle: 'res_1',
      fileKey: 'fk_arbitrary'
    })
    assert.equal(badFileKey.ok, false)
    assert(badFileKey.error.includes('不允许指定任意消息或资源键'))

    const forgedHandle = await sendIpcRaw(ipc.socketPath, {
      token: ipcToken,
      action: 'download_resource',
      scopeToken: scopeToken1,
      handle: 'res_999'
    })
    assert.equal(forgedHandle.ok, false)
    assert(forgedHandle.error.includes('无效或未授权的附件句柄'))

    const badThread = await sendIpcRaw(ipc.socketPath, {
      token: ipcToken,
      action: 'read_history',
      scopeToken: scopeToken1,
      scope: 'thread'
    })
    assert.equal(badThread.ok, false)
    assert(badThread.error.includes('不在话题内'))

    // 4. Finish Turn 1 -> scope_token immediately revoked!
    bot.status = { answer: '可以处理，已完成检查。' }
    await engine.tick()
    assert.equal(Object.values(db.state.jobs)[0].stage, 'done')

    const afterDone = await sendIpcRaw(ipc.socketPath, {
      token: ipcToken,
      action: 'read_history',
      scopeToken: scopeToken1
    })
    assert.equal(afterDone.ok, false)
    assert(afterDone.error.includes('不存在或已失效'))

    // Wait 15m TTL -> maintain() cleans up dir created by download_resource!
    const job1 = Object.values(db.state.jobs)[0]
    assert(job1.dir, 'download_resource must register j.dir for 15-min TTL cleanup')
    now += ATTACHMENT_TTL_MS + 1000
    await engine.maintain()
    await assert.rejects(stat(folder(job1.id, tmpRoot)))

    // 5. Turn 2 follow-up in same thread -> lightweight 1-line token refresh (does NOT repeat full rules)
    const threadId = io.sends[0].thread!
    await engine.receive(
      incoming({
        id: 'm_turn_2',
        root: 'm_turn_1',
        thread: threadId,
        time: tBase + 9000,
        text: '继续确认一下'
      })
    )
    await engine.tick()
    const p2 = bot.calls[1].text
    assert(!p2.includes('[飞书桥接规则]'), 'Turn 2 must not repeat bridge rules')
    assert(!p2.includes('- 读更早历史：'), 'Turn 2 must not repeat full IPC command block')
    assert(p2.includes('[本轮补读令牌]'), p2)
    const tokenMatch2 = p2.match(/--token (fhs_[0-9a-f]{32})/)
    assert(tokenMatch2 && tokenMatch2[1] !== scopeToken1, 'Turn 2 must get a fresh scope token')

    // Expired token rejection
    now += 31 * 60 * 1000
    const expiredRes = await sendIpcRaw(ipc.socketPath, {
      token: ipcToken,
      action: 'read_history',
      scopeToken: tokenMatch2[1]
    })
    assert.equal(expiredRes.ok, false)
    assert(expiredRes.error.includes('已过期'))

    // 6. Outbound redaction protects fhs_ scope_token and helper / IPC paths
    const leakText = `令牌 ${scopeToken1}，脚本 ${helperPath}，IPC ~/Library/Application Support/orca/feishu-hub/ipc.token`
    assert.equal(safe(leakText), false)
    const redacted = sanitizeOutbound(leakText)
    assert.equal(redacted.ok, true)
    assert(!redacted.text.includes(scopeToken1), redacted.text)
    assert(!redacted.text.includes('feishu-hub-context.mjs'), redacted.text)
    assert(!redacted.text.includes('ipc.token'), redacted.text)
    assert(redacted.redacted.includes('补读临时令牌'))
    assert(redacted.redacted.includes('本机工具路径'))
    assert(redacted.redacted.includes('本机桥接路径'))
    assert(redactSecrets('/tmp/x/bin/feishu-hub-send.mjs').matched.includes('本机工具路径'))
  } finally {
    await ipc.stop()
    if (origTmpEnv === undefined) delete process.env.FEISHU_HUB_TMP_DIR
    else process.env.FEISHU_HUB_TMP_DIR = origTmpEnv
    rmSync(ipcDir, { recursive: true, force: true })
    rmSync(tmpRoot, { recursive: true, force: true })
  }
})

test('Controller 多托管机器人注入 managedBotIdentities 与共享 cardCache，且通过 IPC 暴露 read_history', async () => {
  const { host, secrets } = testHost()
  const ipcDir = mkdtempSync(join(tmpdir(), 'fh-ctrl-ipc-'))
  const c = new Controller(host, new Bot() as any, {
    register: async () => {
      throw Error('unused')
    },
    connect: (_app, _secret, _d, changed) => {
      changed('在线')
      return () => {}
    },
    create: (app, secret) => {
      return new Feishu(app, secret, async (u) => {
        const url = new URL(String(u))
        if (url.pathname.includes('tenant_access_token')) {
          return Response.json({ code: 0, tenant_access_token: 't', expire: 3600 })
        }
        if (url.pathname.includes('bot/v3/info')) {
          return Response.json({
            code: 0,
            bot: {
              open_id: app === 'cli_alpha1234567890' ? 'ou_alpha' : 'ou_beta',
              app_name: app === 'cli_alpha1234567890' ? '叶小码-研发' : '叶小码-数基',
              app_id: app
            }
          })
        }
        if (url.pathname.includes('tenant/query')) {
          return Response.json({ code: 0, data: { tenant: { tenant_key: 't1' } } })
        }
        if (url.pathname.includes('scopes')) {
          return Response.json({ code: 0, data: { scopes: [] } })
        }
        return Response.json({ code: 0, data: {} })
      })
    }
  })

  try {
    await c.init()
    assert.equal(await c.startIpc(ipcDir), true)
    const a1 = await c.handle('addApp')
    await c.handle('manual', { scope: a1.scope, app: 'cli_alpha1234567890', secret: 'secret-alpha-123' })
    const a2 = await c.handle('addApp')
    await c.handle('manual', { scope: a2.scope, app: 'cli_beta12345678901', secret: 'secret-beta-123' })

    const identities = c.managedBotIdentities()
    assert.equal(identities.length, 2)
    assert(identities.some((x) => x.name === '叶小码-研发' && x.openId === 'ou_alpha'))
    assert(identities.some((x) => x.name === '叶小码-数基' && x.openId === 'ou_beta'))
    assert(secrets.size >= 2)
  } finally {
    await c.shutdown()
    rmSync(ipcDir, { recursive: true, force: true })
  }
})

test('P0-6: 群主线预取、首次入话题与 IPC read_history --scope room 保留 m.own 自己历史有效发言（还原卡片正文、显示真实机器人名），过滤纯瞬态进度卡', async () => {
  const sharedCache = new SharedCardTextCache(500)
  const base = Date.now() - 60_000
  const ownAppId = 'cli_shuji_bot'
  const ownOpenId = 'ou_shuji_bot'
  const ownName = '叶小码-数基'

  // Seed shared card cache as if this bot previously sent a Schema 2.0 card reply and a feishu-hub-send message.
  sharedCache.set('om_own_card_old', '【方案二】建议直接走增量水位线 + 限域 IPC 补读，无需暴露密钥。')
  sharedCache.set('om_own_card_recent', '【方案四】已完成索引优化验证，P99 从 820ms 降至 45ms。')

  const feishu = makeFeishuHttp(
    ownAppId,
    (url) => {
      const containerType = url.searchParams.get('container_id_type')
      const endTimeSec = Number(url.searchParams.get('end_time') || '99999999999')
      if (containerType === 'chat') {
        const allItems = [
          {
            message_id: 'om_own_progress_card',
            chat_id: 'oc_super_agent',
            msg_type: 'interactive',
            create_time: String(base + 4800),
            sender: { id: ownAppId, sender_type: 'app', tenant_key: 'tenant' },
            body: {
              content: JSON.stringify({
                header: { title: { tag: 'plain_text', content: '叶小码-数基 · 正在处理…' } },
                body: { elements: [{ tag: 'markdown', content: '正在处理…' }] }
              })
            }
          },
          {
            message_id: 'om_own_progress_text',
            chat_id: 'oc_super_agent',
            msg_type: 'text',
            create_time: String(base + 4700),
            sender: { id: ownAppId, sender_type: 'app', tenant_key: 'tenant' },
            body: { content: JSON.stringify({ text: '已收到' }) }
          },
          {
            message_id: 'om_own_card_recent',
            chat_id: 'oc_super_agent',
            msg_type: 'interactive',
            create_time: String(base + 4000),
            sender: { id: ownAppId, sender_type: 'app', tenant_key: 'tenant' },
            body: { content: JSON.stringify({ title: '请升级至最新版本客户端，以查看内容' }) }
          },
          {
            message_id: 'om_own_send_msg',
            chat_id: 'oc_super_agent',
            msg_type: 'post',
            create_time: String(base + 3000),
            sender: { id: ownOpenId, sender_type: 'app', tenant_key: 'tenant' },
            body: {
              content: JSON.stringify({
                zh_cn: { content: [[{ tag: 'md', text: '【方案三】外发通知：灰度已切流 20%。' }]] }
              })
            }
          },
          {
            message_id: 'om_own_card_old',
            chat_id: 'oc_super_agent',
            msg_type: 'interactive',
            create_time: String(base + 1000),
            sender: { id: ownAppId, sender_type: 'app', tenant_key: 'tenant' },
            body: { content: JSON.stringify({ title: '请升级至最新版本客户端，以查看内容' }) }
          }
        ]
        return {
          items: allItems.filter((x) => Number(x.create_time) / 1000 <= endTimeSec),
          has_more: false
        }
      }
      if (containerType === 'thread') {
        return {
          items: [
            {
              message_id: 'om_th_own_reply',
              chat_id: 'oc_super_agent',
              thread_id: 'omt_rebuilt',
              root_id: 'om_th_root',
              msg_type: 'text',
              create_time: String(base + 2500),
              sender: { id: ownAppId, sender_type: 'app', tenant_key: 'tenant' },
              body: { content: JSON.stringify({ text: '我在该话题之前已经给出了 SQL 方案' }) }
            },
            {
              message_id: 'om_th_user_q',
              chat_id: 'oc_super_agent',
              thread_id: 'omt_rebuilt',
              msg_type: 'text',
              create_time: String(base + 2000),
              sender: { id: 'ou_u1', sender_type: 'user', tenant_key: 'tenant', name: '叶林飞' },
              body: { content: JSON.stringify({ text: '请帮我优化这条 SQL' }) }
            }
          ],
          has_more: false
        }
      }
      return { items: [] }
    },
    sharedCache
  )
  feishu.scopeTo(ownOpenId, ownName)

  // Verify transient progress detector directly
  assert.equal(
    isTransientProgressMessage({
      id: 'p1',
      time: base,
      text: '叶小码-数基 · 正在处理…\n正在处理…',
      files: [],
      own: true,
      senderType: 'app'
    }),
    true
  )
  assert.equal(
    isTransientProgressMessage({
      id: 'p2',
      time: base,
      text: '正在思考…',
      files: [],
      own: true,
      senderType: 'app'
    }),
    true
  )
  assert.equal(
    isTransientProgressMessage({
      id: 'p3',
      time: base,
      text: '【方案四】已完成索引优化验证',
      files: [],
      own: true,
      senderType: 'app'
    }),
    false
  )

  // 1. Fresh Orca session in main room prefetches own previous valid messages with real bot name + restored card text
  const s = config()
  s.identity.app = ownAppId
  s.identity.self = ownOpenId
  s.identity.name = ownName
  s.rules.features[0].mode = '简洁文本'
  s.rules.history = 2
  const db = new Store(s, async () => {})
  const bot = new Bot()
  const scopedStore = new ScopedContextStore()
  const helperPath = resolve('scripts/feishu-hub-context.mjs')
  const engine = new Engine(
    db,
    bot,
    feishu,
    undefined,
    () => new Set([ownAppId, ownOpenId]),
    undefined,
    undefined,
    () => [{ id: ownOpenId, openId: ownOpenId, appId: ownAppId, name: ownName, kind: 'bot' }],
    {
      store: scopedStore,
      helperPath: () => helperPath,
      isReady: () => true
    }
  )

  await engine.receive(
    incoming({
      app: ownAppId,
      room: 'oc_super_agent',
      id: 'om_new_session_q',
      time: base + 5000,
      text: '总结一下你刚才给的方案'
    })
  )
  await engine.tick()
  const prompt = bot.calls[0].text
  assert(prompt.includes('叶小码-数基[bot]: 【方案四】已完成索引优化验证，P99 从 820ms 降至 45ms。'), prompt)
  assert(prompt.includes('叶小码-数基[bot]: 【方案三】外发通知：灰度已切流 20%。'), prompt)
  assert(!prompt.includes('正在处理…'), 'Transient progress card must be filtered out')
  assert(!prompt.includes('已收到'), 'Transient ack text must be filtered out')
  assert(!prompt.includes('请升级至最新版本客户端'), 'Degraded placeholder must be restored from shared cache')

  // 2. Scoped IPC read_history --scope room also retains earlier m.own card message with real bot name & cache restoration
  const tokenMatch = prompt.match(/--token (fhs_[0-9a-f]{32})/)
  assert(tokenMatch)
  const earlier = await scopedStore.readHistory({
    scopeToken: tokenMatch[1],
    scope: 'room',
    before: base + 3000,
    limit: 10
  })
  assert.equal(earlier.ok, true)
  assert.equal(earlier.count, 1)
  assert(
    earlier.text.includes('叶小码-数基[bot]: 【方案二】建议直接走增量水位线 + 限域 IPC 补读，无需暴露密钥。'),
    earlier.text
  )

  // 3. New session first entering a thread (after = 0) sees own previous thread reply;
  //    incremental thread follow-up (after > 0) skips own reply to avoid duplicating Chat memory.
  const firstThreadRows = await feishu.history(
    incoming({ app: ownAppId, room: 'oc_super_agent', thread: 'omt_rebuilt', id: 'om_t_first', time: base + 5000 }),
    true,
    0,
    10
  )
  assert(
    firstThreadRows.some((r) => r.id === 'om_th_own_reply' && r.own === true),
    'Initial/rebuilt thread fetch (after=0) must include own prior valid reply'
  )

  const incrementalThreadRows = await feishu.history(
    incoming({ app: ownAppId, room: 'oc_super_agent', thread: 'omt_rebuilt', id: 'om_t_next', time: base + 5000 }),
    true,
    base + 1500,
    10
  )
  assert(
    !incrementalThreadRows.some((r) => r.id === 'om_th_own_reply'),
    'Incremental thread follow-up (after>0) must skip own reply'
  )
  assert(
    incrementalThreadRows.some((r) => r.id === 'om_th_user_q'),
    'Incremental thread follow-up must still include user messages'
  )
})
