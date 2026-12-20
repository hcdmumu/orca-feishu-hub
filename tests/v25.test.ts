import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { decode, statusCard, summaryFromMarkdown, ticketCard } from '../src/cards'
import { Feishu } from '../src/feishu'
import { Engine } from '../src/engine'
import { formatSessionTitle, marker, NativeBots, readQuestion } from '../src/orca'
import { Controller } from '../src/worker'
import { Accounts } from '../src/accounts'
import { Store, Vault, credentialKey } from '../src/store'
import { allowed, route, scopes, uid, validate, type Job, type Topic } from '../src/model'
import { Bot, config, fixture, incoming, IO, pressed, testHost } from './fixture'

const RICH_MD = [
  '### 1. 基础样式',
  '- **加粗文字** / *斜体文字* / ~~删除线~~ / 行内代码 `schema: "2.0"`',
  '- [链接示例](https://example.com/docs)',
  '',
  '> 这是一段引用块，用于确认引用样式是否生效。',
  '',
  '```json',
  '{ "tag": "markdown", "summary": "正文开头摘要" }',
  '```',
  '',
  '| 检查项 | 预期效果 |',
  '| --- | --- |',
  '| 正文渲染 | 正常排版 |'
].join('\n')

test('1. 品牌更名为 Feishu Hub，保持插件标识 local.feishu-topics 与权限不变', () => {
  const manifest = JSON.parse(readFileSync('plugin/orca-plugin.json', 'utf8'))
  assert.equal(manifest.id, 'feishu-topics')
  assert.equal(manifest.name, 'Feishu Hub')
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
  assert.equal(manifest.version, pkg.version)
  assert.equal(manifest.contributes.panels[0].title, 'Feishu Hub')
  assert.equal(manifest.contributes.statusBarItems[0].text, 'Feishu Hub')
  assert.deepEqual(
    manifest.capabilities.map((c: any) => c.kind),
    ['storage:own', 'secrets:own']
  )
})

test('2. summaryFromMarkdown 剥离 Markdown 标记并生成可读正文摘要，永不硬编码已完成', () => {
  const s = summaryFromMarkdown(RICH_MD, 72)
  assert(!s.includes('###'))
  assert(!s.includes('**'))
  assert(!s.includes('```'))
  assert(!s.includes('https://example.com/docs'))
  assert(!s.includes('---'))
  assert(s.includes('基础样式'))
  assert(s.includes('加粗文字'))
  assert(s.includes('链接示例'))
  assert(Array.from(s).length <= 72)
  assert.notEqual(s, '已完成')
})

test('3. 三种回复样式 payload 核验：Card 2.0 Markdown、原生折叠面板、post/md 简洁文本与真实摘要', async () => {
  // 3a. 流式卡片 (CardKit) 保留合法 Markdown（不破坏引用与链接）且关闭时更新真实正文摘要
  const kitCalls: { path: string; method: string; body: any }[] = []
  const feishu = new Feishu('demo', 'secret', async (u, init) => {
    const path = new URL(String(u)).pathname
    const body = JSON.parse(String(init?.body || '{}'))
    if (path.includes('tenant_access_token'))
      return Response.json({ code: 0, tenant_access_token: 'tok', expire: 3600 })
    kitCalls.push({ path, method: String(init?.method), body })
    return Response.json({
      code: 0,
      data: { card_id: 'ck_1', message_id: 'om_reply_1', chat_id: 'project', thread_id: 'omt_1' }
    })
  })
  const db = new Store(config(), async () => {})
  db.state.grants = scopes
  const bot = new Bot()
  bot.status = { answer: RICH_MD }
  const engine = new Engine(db, bot, feishu)
  await engine.receive(incoming({ id: 'om_q1' }))
  await engine.tick()
  await engine.tick()

  const createCall = kitCalls.find((c) => c.path.endsWith('/cardkit/v1/cards'))!
  const createSpec = JSON.parse(createCall.body.data)
  assert.equal(createSpec.schema, '2.0')
  assert.equal(createSpec.config.summary.content, '处理中…')
  assert.equal(createSpec.body.elements[0].tag, 'markdown')

  const updateCall = kitCalls.find((c) => c.path.endsWith('/elements/body/content'))!
  assert(updateCall.body.content.includes('**加粗文字**'))
  assert(updateCall.body.content.includes('[链接示例](https://example.com/docs)'))
  assert(updateCall.body.content.includes('> 这是一段引用块'))
  assert(updateCall.body.content.includes('```json'))

  const closeCall = kitCalls.find((c) => c.path.endsWith('/settings'))!
  const closeCfg = JSON.parse(closeCall.body.settings).config
  assert.equal(closeCfg.streaming_mode, false)
  assert.notEqual(closeCfg.summary.content, '已完成')
  assert(closeCfg.summary.content.includes('基础样式'))

  // 3b. 分步折叠：Card 2.0 + 顶部 markdown + 底部原生 collapsible_panel (expanded: false, markdown) + 正文摘要
  const foldFeature = { ...config().rules.features[0], mode: '分步折叠' as const }
  const topic = {
    key: 'portrait',
    bot: 'portrait',
    room: 'project',
    dm: false,
    person: 'me',
    root: 'om_q1',
    strategy: 'new',
    version: 1,
    cursor: 0,
    seen: [],
    policyVersion: 1,
    label: '话题 1'
  } as Topic
  const job = { id: uid(), topic: 't', input: incoming(), stage: 'outbox', start: Date.now() - 4000, sourceCount: 2 } as Job
  const foldCard: any = statusCard(foldFeature, topic, job, '已完成', RICH_MD)
  assert.equal(foldCard.schema, '2.0')
  assert.equal(foldCard.config.summary.content, summaryFromMarkdown(RICH_MD, 72))
  assert.notEqual(foldCard.config.summary.content, '已完成')
  assert.equal(foldCard.body.elements[0].tag, 'markdown')
  assert.equal(foldCard.body.elements[0].content, RICH_MD)
  const panel = foldCard.body.elements[1]
  assert.equal(panel.tag, 'collapsible_panel')
  assert.equal(panel.expanded, false)
  assert.equal(panel.header.title.tag, 'markdown')
  assert.equal(panel.header.title.content, '**查看处理记录**')
  assert.equal(panel.elements[0].tag, 'markdown')
  assert(panel.elements[0].content.includes('补充资料 2 条'))

  // 3c. 流式卡片普通卡（无 CardKit 时）也使用 Card 2.0 markdown + 正文摘要
  const fallbackCard: any = statusCard(config().rules.features[0], topic, job, '已完成', RICH_MD)
  assert.equal(fallbackCard.schema, '2.0')
  assert.equal(fallbackCard.body.elements[0].tag, 'markdown')
  assert.equal(fallbackCard.config.summary.content, summaryFromMarkdown(RICH_MD, 72))

  // 3d. 简洁文本：使用 msg_type: "post" + { tag: "md", text }，遇接口拒收自动改用 text
  const replyPayloads: any[] = []
  const postClient = new Feishu('demo', 'secret', async (u, init) => {
    const path = new URL(String(u)).pathname
    if (path.includes('tenant_access_token'))
      return Response.json({ code: 0, tenant_access_token: 'tok', expire: 3600 })
    const body = JSON.parse(String(init?.body || '{}'))
    replyPayloads.push(body)
    return Response.json({ code: 0, data: { message_id: 'om_post', chat_id: 'project', thread_id: 'omt_p' } })
  })
  await postClient.reply(incoming({ id: 'om_src' }), RICH_MD, 'k_post')
  assert.equal(replyPayloads.length, 1)
  assert.equal(replyPayloads[0].msg_type, 'post')
  assert.equal(replyPayloads[0].reply_in_thread, true)
  const postContent = JSON.parse(replyPayloads[0].content)
  assert.deepEqual(postContent, { zh_cn: { title: '', content: [[{ tag: 'md', text: RICH_MD }]] } })

  // 若 post 意外被飞书拒收，自动改用 text
  const fallbackPayloads: any[] = []
  const textFallbackClient = new Feishu('demo', 'secret', async (u, init) => {
    const path = new URL(String(u)).pathname
    if (path.includes('tenant_access_token'))
      return Response.json({ code: 0, tenant_access_token: 'tok', expire: 3600 })
    const body = JSON.parse(String(init?.body || '{}'))
    fallbackPayloads.push(body)
    if (body.msg_type === 'post') return Response.json({ code: 230001, msg: 'invalid post md' })
    return Response.json({ code: 0, data: { message_id: 'om_txt', chat_id: 'project', thread_id: 'omt_t' } })
  })
  await textFallbackClient.reply(incoming({ id: 'om_src2' }), '**hello**', 'k_fb')
  assert.deepEqual(
    fallbackPayloads.map((p) => p.msg_type),
    ['post', 'text']
  )
  assert.deepEqual(JSON.parse(fallbackPayloads[1].content), { text: '**hello**' })
})

test('4. 私聊（P2P）默认 reply_in_thread: true 开话题，遇 230072 优雅重试 reply_in_thread: false 并记日志', async () => {
  // 4a. 正常私聊开启话题
  const dmCalls: any[] = []
  const dmOk = new Feishu('demo', 'secret', async (u, init) => {
    const path = new URL(String(u)).pathname
    if (path.includes('tenant_access_token'))
      return Response.json({ code: 0, tenant_access_token: 'tok', expire: 3600 })
    const body = JSON.parse(String(init?.body || '{}'))
    dmCalls.push(body)
    return Response.json({ code: 0, data: { message_id: 'om_dm_1', chat_id: 'oc_dm', thread_id: 'omt_dm_1' } })
  })
  const delivered = await dmOk.reply(incoming({ id: 'om_dm_q', dm: true, room: 'oc_dm' }), '私聊你好', 'dm_key')
  assert.equal(dmCalls.length, 1)
  assert.equal(dmCalls[0].reply_in_thread, true)
  assert.equal(dmCalls[0].msg_type, 'post')
  assert.equal(delivered.thread, 'omt_dm_1')

  // 4b. 遇 230072 自动重试 reply_in_thread: false 并记录日志
  const logs: string[] = []
  const retryCalls: any[] = []
  const dmFallback = new Feishu('demo', 'secret', async (u, init) => {
    const path = new URL(String(u)).pathname
    if (path.includes('tenant_access_token'))
      return Response.json({ code: 0, tenant_access_token: 'tok', expire: 3600 })
    const body = JSON.parse(String(init?.body || '{}'))
    retryCalls.push(body)
    if (body.reply_in_thread) {
      return Response.json({ code: 230072, msg: 'chat does not support reply_in_thread' })
    }
    return Response.json({ code: 0, data: { message_id: 'om_dm_2', chat_id: 'oc_dm' } })
  })
  dmFallback.onLog((note) => logs.push(note))
  const res = await dmFallback.reply(incoming({ id: 'om_dm_q2', dm: true, room: 'oc_dm' }), '私聊内容', 'dm_k2')
  assert.equal(res.id, 'om_dm_2')
  assert.equal(retryCalls.length, 2)
  assert.equal(retryCalls[0].reply_in_thread, true)
  assert.equal(retryCalls[1].reply_in_thread, false)
  assert(logs.some((l) => l.includes('不支持话题回复')))

  // 4c. 私聊话题隔离模式（dmSessionMode=topic）下后续追问与 Needs you 卡片均留在同一私聊话题
  const s = config()
  s.rules.features.forEach((feat) => (feat.dmSessionMode = 'topic'))
  const f = fixture(s)
  const dmFirst = incoming({ id: 'dm_m1', dm: true, room: 'oc_dm' })
  await f.engine.receive(dmFirst)
  await f.ticks(2)
  const dmTopic = Object.values(f.state().topics)[0]
  assert(dmTopic.thread, 'DM topic must record thread_id')
  f.bot.status = {
    question: {
      number: 21,
      uid: 'u21',
      event: 'e21',
      version: 1,
      decisions: [{ prompt: '私聊确认？', options: ['继续', '取消'], multi: false }]
    }
  }
  await f.engine.receive(incoming({ id: 'dm_m2', dm: true, room: 'oc_dm', thread: dmTopic.thread }))
  await f.ticks(2)
  const askCard = f.cards()[0]
  assert.equal(askCard.type, 'ask')
  assert.equal(f.io.sends.at(-1)!.m.thread, dmTopic.thread)
})

test('5. Needs you 端到端回归：真实 item show JSON（无 FT 标记、固定绑定 Home、回复结束瞬间创建），100% 必发必可点必回写', async () => {
  const homeChatId = 'e19bcb9e-b335-419d-8099-a27caa524707'
  let itemAnswered = false
  let relayPrompt = ''
  let lastJobTag = ''

  const realItemShow = () => ({
    item: {
      number: 17,
      uid: 'item_17_uid',
      title: '飞书 Needs you 交互卡片联调测试',
      status: itemAnswered ? 'in_progress' : 'needs_you',
      version: itemAnswered ? 3 : 2,
      owner: { botId: 'portrait' },
      chat: { id: homeChatId, kind: 'chat', title: 'Home' },
      updatedAt: new Date().toISOString(),
      question: itemAnswered
        ? null
        : {
            eventId: 'e169',
            text: '请选择本次联调测试的确认项',
            gist: '用于验证飞书话题内 Needs you 交互卡片的发送与点击回传',
            decisions: [
              {
                question: '本次联调确认结果选择哪一项？',
                replies: [
                  { label: '选项 A：确认通过', recommended: true },
                  { label: '选项 B：暂缓处理' }
                ]
              }
            ]
          }
    },
    events: [
      { id: 'e168', kind: 'made' },
      {
        id: 'e169',
        kind: 'commented',
        data: {
          ask: {
            questions: [
              {
                prompt: '本次联调确认结果选择哪一项？',
                options: ['选项 A：确认通过', '选项 B：暂缓处理']
              }
            ]
          }
        }
      },
      { id: 'e170', kind: 'status', data: { to: 'needs_you' } },
      ...(itemAnswered
        ? [
            {
              id: 'e171',
              kind: 'commented',
              actor: { kind: 'bot', botId: 'portrait', chatId: homeChatId },
              data: { text: relayPrompt.match(/ACK-[a-f0-9]+/)![0] + '\n1. 选项 A：确认通过' }
            }
          ]
        : [])
    ]
  })

  let turn = 0
  const nativeBot = new NativeBots(async (args) => {
    if (args[0] === 'bot' && args[1] === 'list') return { bots: [{ id: 'portrait', name: 'EC-DW-Master1' }] }
    if (args[0] === 'bot' && args[1] === 'chats')
      return {
        chats: [
          {
            id: homeChatId,
            title: 'Home',
            home: true,
            closed: false,
            updatedAt: new Date().toISOString()
          }
        ]
      }
    if (args[0] === 'agent' && args[1] === 'send') {
      const text = args[3]
      const m = text.match(/FT-[a-f0-9]{32}/)
      if (m) lastJobTag = m[0]
      if (text.includes('[飞书代答')) {
        relayPrompt = text
        itemAnswered = true
        turn = 2
      } else {
        turn = 1
      }
      return { status: 'accepted', receipt: { orcaSessionId: homeChatId, requestId: 'req_' + turn } }
    }
    if (args[0] === 'agent' && args[1] === 'wait') {
      return { status: 'done', outcome: 'success', turn: 'single', orcaSessionId: homeChatId }
    }
    if (args[0] === 'agent' && args[1] === 'read') {
      return {
        kind: 'chat',
        orcaSessionId: homeChatId,
        state: 'done',
        entries: [
          {
            kind: 'message',
            role: 'assistant',
            text:
              turn === 1
                ? '[' + lastJobTag + '] 已触发一条「飞书 Needs you 交互卡片联调测试」确认卡片，请直接在卡片上任意点击一个选项来测试回传效果。'
                : '[' + lastJobTag + '] 已收到你的选择「选项 A：确认通过」，联调成功！'
          }
        ]
      }
    }
    if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
      return {
        items: itemAnswered ? [] : [realItemShow().item]
      }
    }
    if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'show') {
      return realItemShow()
    }
    throw Error('unexpected cli ' + args.join(' '))
  })

  // Also test chat.kind === 'home' directly with readQuestion
  const homeKindQ = readQuestion(
    { ...realItemShow().item, chat: { id: homeChatId, kind: 'home', title: 'Home' } },
    { bot: 'portrait', chat: homeChatId } as Topic,
    marker(uid()),
    { allowUntagged: true }
  )
  assert(homeKindQ, 'readQuestion must accept chat.kind === home')
  assert.equal(homeKindQ.decisions[0].recommended, 0)

  const s = config()
  s.rules.features[0].mode = '简洁文本'
  s.rules.features[0].policy = { kind: 'bind', chat: homeChatId, consent: true }
  s.rules.features[0].delegate = false // Even with delegate OFF, owner MUST get & click Needs you card!
  const db = new Store(s, async () => {})
  const io = new IO()
  const engine = new Engine(db, nativeBot, io)

  // Step 1: User asks in group thread to trigger Needs you
  await engine.receive(incoming({ id: 'om_needyou_1', text: '测试一下need you 卡片' }))
  await engine.tick() // queued -> verifying -> running
  await engine.tick() // running -> detects BOTH text answer AND Needs you item 17 -> delivers text + sends interactive card!

  const jobs = Object.values(db.state.jobs)
  assert.equal(jobs[0].stage, 'asking')
  const askTickets = Object.values(db.state.cards).filter((c) => c.type === 'ask')
  assert.equal(askTickets.length, 1, 'Needs you interactive card MUST be created & sent')

  // Verify both interim text reply AND interactive card were sent to the exact originating Feishu topic
  assert.equal(io.sends.length, 2)
  assert.equal(typeof io.sends[0].body, 'string')
  assert(String(io.sends[0].body).includes('已触发一条'))
  const card: any = io.sends[1].body
  assert.equal(card.schema, '2.0')
  assert.equal(card.header.template, 'orange')
  assert(card.config.summary.content.includes('本次联调确认结果选择哪一项'))
  // Verify direct clickable option buttons with recommended primary highlight
  const buttons = card.body.elements.filter((el: any) => el.tag === 'button')
  assert.equal(buttons.length, 2)
  assert.equal(buttons[0].text.content, '选项 A：确认通过')
  assert.equal(buttons[0].type, 'primary')
  assert.equal(buttons[0].behaviors[0].value.pick, 0)
  assert.equal(buttons[1].text.content, '选项 B：暂缓处理')
  assert.equal(buttons[1].type, 'default')

  // Step 2: Owner clicks option button 0 directly (pick: 0, empty form)
  const ticket = askTickets[0]
  assert.equal(decode(ticket, pressed(ticket, { form: {}, pick: 0 })), '1. 选项 A：确认通过')
  const accepted = await engine.submit(pressed(ticket, { form: {}, pick: 0 }))
  assert.equal(accepted, true)
  assert(relayPrompt.includes('--expected-version 2'))
  assert(relayPrompt.includes('选项 A：确认通过'))

  // Step 3: Next ticks confirm relay, patch card receipt, and deliver post-answer final reply
  await engine.tick() // answering -> confirmed -> running
  assert.equal(db.state.cards[ticket.token].state, 'accepted')
  await engine.tick() // running -> delivers final reply -> done
  assert.equal(db.state.jobs[jobs[0].id].stage, 'done')
  assert(String(io.sends.at(-1)!.body).includes('联调成功'))

  // Step 4: Verify card send failure writes explicit diagnostic log
  const fail = fixture()
  fail.bot.status = {
    question: {
      number: 99,
      uid: 'u99',
      event: 'e99',
      version: 1,
      decisions: [{ prompt: '测试失败日志', options: ['好'], multi: false }]
    }
  }
  const origReply = fail.io.reply.bind(fail.io)
  fail.io.reply = async (m, body, key) => {
    if (typeof body === 'object' && 'header' in body && body.header.template === 'orange') {
      throw new Error('feishu card rejected')
    }
    return origReply(m, body, key)
  }
  await fail.engine.receive(incoming())
  await fail.ticks(2)
  assert(fail.state().logs.some((l) => l.note.includes('Needs you 交互卡片发送失败')))
})

test('6. 复用固定会话放开选择当前 Home 主会话，同名历史会话清晰区分，仍禁止已关闭与跨 Bot 选择', async () => {
  const native = new NativeBots(async (args) => {
    if (args[1] === 'list') return { bots: [{ id: 'master', name: 'Master' }] }
    if (args[1] === 'chats') {
      return {
        chats: [
          {
            id: 'chat-old-home',
            title: 'Home',
            home: false,
            closed: false,
            updatedAt: '2026-12-12T10:10:00.000Z'
          },
          {
            id: 'chat-cur-home',
            title: 'Home',
            home: true,
            closed: false,
            updatedAt: '2026-12-13T08:00:00.000Z'
          },
          {
            id: 'chat-closed',
            title: '已关闭会话',
            home: false,
            closed: true
          },
          {
            id: 'chat-other',
            title: '周报讨论',
            home: false,
            closed: false
          }
        ]
      }
    }
    throw Error('unexpected')
  })

  const chats = await native.chats('master')
  // Current Home appears first and clearly labeled
  assert.equal(chats[0].id, 'chat-cur-home')
  assert.equal(chats[0].name, 'Home（当前主会话）')
  const oldHome = chats.find((c) => c.id === 'chat-old-home')!
  assert.match(oldHome.name, /^Home（历史会话 · \d{2}-\d{2} \d{2}:\d{2}）$/)
  assert.equal(chats.find((c) => c.id === 'chat-other')!.name, '周报讨论')

  // Verify allows current Home, rejects closed & missing
  await native.verify('master', 'chat-cur-home')
  await native.verify('master', 'chat-old-home')
  await assert.rejects(native.verify('master', 'chat-closed'))
  await assert.rejects(native.verify('master', 'other-bot-chat'))

  // Controller chats action includes Home and excludes closed
  const h = testHost()
  const c = new Controller(h.host, native as any, {
    create: () =>
      ({
        identify: async () => ({ name: 'Yebot', app: 'cli_home000000000001', tenant: 'tk', self: 'rb' }),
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
  await c.handle('manual', { scope, app: 'cli_home000000000001', secret: 'secret-home-1' })
  const listed = await c.handle('chats', { scope, bot: 'master' })
  assert(listed.some((x: any) => x.id === 'chat-cur-home' && x.name === 'Home（当前主会话）'))
  assert(listed.some((x: any) => x.id === 'chat-old-home' && x.name.includes('历史会话')))
  assert(!listed.some((x: any) => x.id === 'chat-closed'))
  await c.shutdown()
})

test('7. 访问与安全按 Orca Bot 独立隔离生效，且自动无损继承 2.4.0-rc.1 已保存配置', async () => {
  // 7a. Two Orca Bots on same Feishu Bot have completely independent dm / groupAt / groups / members / delegate
  const s = config()
  s.rules.features[0] = {
    ...s.rules.features[0],
    dm: true,
    groupAt: true,
    groups: ['group_a'],
    memberAccessMode: 'selected',
    members: ['alice'],
    groupConfirmMode: 'group_authorized',
    delegate: true
  }
  s.rules.features[1] = {
    ...s.rules.features[1],
    dm: false,
    groupAt: true,
    groups: ['group_b'],
    memberAccessMode: 'selected',
    members: ['bob'],
    groupConfirmMode: 'group_owner_and_requester',
    delegate: false
  }
  s.rules.fallback = ''

  // Alice can DM Bot 0, cannot DM Bot 1
  assert(allowed(s, incoming({ dm: true, actor: 'alice' }), s.rules.features[0]))
  assert(!allowed(s, incoming({ dm: true, actor: 'alice' }), s.rules.features[1]))
  assert.equal(route(s, incoming({ dm: true, actor: 'alice', text: 'hi' })).feature?.key, 'portrait')

  // Bob can use Bot 1 in group_b, cannot use Bot 0 in group_a or DM
  assert(!allowed(s, incoming({ dm: true, actor: 'bob' })))
  assert(allowed(s, incoming({ dm: false, room: 'group_b', actor: 'bob' }), s.rules.features[1]))
  assert.equal(
    route(s, incoming({ dm: false, room: 'group_b', actor: 'bob', text: 'hi' })).feature?.key,
    'sales'
  )

  // Owner in group_b routes to Bot 1, in group_a routes to Bot 0
  assert.equal(route(s, incoming({ room: 'group_a', text: 'hi' })).feature?.key, 'portrait')
  assert.equal(route(s, incoming({ room: 'group_b', text: 'hi' })).feature?.key, 'sales')

  // 7b. Lossless upgrade from 2.4.0-rc.1 saved Vault data (access rules lived on Feishu Bot level)
  const legacyV24State: any = {
    identity: { app: 'cli_v240000000000001', tenant: 'tk', owner: 'me', self: 'rb', name: 'Yebot' },
    rules: {
      dm: false,
      at: true,
      people: ['alice', 'bob'],
      groups: ['group_a', 'group_b'],
      history: 15,
      fallback: 'portrait',
      relay: true,
      overrides: [],
      features: [
        {
          key: 'portrait',
          bot: 'portrait',
          name: '数据分析师',
          alias: 'dw',
          enabled: true,
          public: true,
          members: ['alice'],
          groups: [],
          mode: '流式卡片',
          policy: { kind: 'new' }
        },
        {
          key: 'sales',
          bot: 'sales',
          name: '周报助手',
          alias: 'wk',
          enabled: true,
          public: true,
          members: ['alice', 'outsider'],
          groups: ['group_b'],
          mode: '简洁文本',
          policy: { kind: 'new' }
        }
      ]
    },
    revision: 5,
    online: false,
    topics: {},
    refs: {},
    seen: {},
    jobs: {},
    cards: {},
    logs: [],
    checks: {},
    grants: []
  }

  const h = testHost()
  const scope = uid()
  const vault = new Vault(h.host)
  await vault.load()
  await vault.save(scope, legacyV24State)
  h.secrets.set(credentialKey(scope), 'secret-v24')

  const accounts = new Accounts(h.host)
  const loaded = await accounts.read()
  assert.equal(loaded.length, 1)
  const upgraded = loaded[0][1].rules
  assert.equal(upgraded.accessVersion, 2)
  assert.equal(upgraded.history, 15)
  assert.equal(upgraded.fallback, 'portrait')

  // Bot 0 inherited dm:false, groupAt:true, groups:['group_a','group_b'], members:['alice'], delegate:true
  assert.equal(upgraded.features[0].dm, false)
  assert.equal(upgraded.features[0].groupAt, true)
  assert.deepEqual(upgraded.features[0].groups, ['group_a', 'group_b'])
  assert.deepEqual(upgraded.features[0].members, ['alice'])
  assert.equal(upgraded.features[0].delegate, true)

  // Bot 1 inherited narrowed group ['group_b'] and intersection members ['alice'] (outsider excluded)
  assert.equal(upgraded.features[1].dm, false)
  assert.equal(upgraded.features[1].groupAt, true)
  assert.deepEqual(upgraded.features[1].groups, ['group_b'])
  assert.deepEqual(upgraded.features[1].members, ['alice'])
  assert.equal(upgraded.features[1].delegate, true)

  // Subsequent validate() keeps Bot-level rules untouched
  const revalidated = validate(upgraded)
  assert.deepEqual(revalidated.features, upgraded.features)
})

test('8. 新会话标题精简为纯「发起人 · MM-DD HH:mm」，不含 Bot 名、plugin 前缀或 FT- 乱码，且正确解析发起人', async () => {
  const fixedTime = new Date(2026, 11, 13, 16, 4, 0)
  const groupTitle = formatSessionTitle('叶林飞', fixedTime)
  assert.equal(groupTitle, '叶林飞 · 12-13 16:04')
  assert(!groupTitle.includes('FT-') && !groupTitle.includes('Yebot') && !groupTitle.includes('plugin:'))

  const dmTitle = formatSessionTitle('本人', fixedTime)
  assert.equal(dmTitle, '本人 · 12-13 16:04')
  assert(!dmTitle.includes('FT-') && !dmTitle.includes('Yebot'))

  // End-to-end Engine sender name resolution via group member lookup + caching + owner fallback
  const s = config()
  s.identity.name = 'Yebot'
  const db = new Store(s, async () => {})
  const bot = new Bot()
  let memberCalls = 0
  const io = new Feishu('demo', 'secret', async (u) => {
    const url = new URL(String(u))
    if (url.pathname.includes('tenant_access_token'))
      return Response.json({ code: 0, tenant_access_token: 'tok', expire: 3600 })
    if (url.pathname.endsWith('/members')) {
      memberCalls++
      return Response.json({
        code: 0,
        data: { items: [{ member_id: 'me', name: '叶林飞' }], has_more: false }
      })
    }
    if (url.pathname.endsWith('/reply')) {
      return Response.json({ code: 0, data: { message_id: 'om_r', chat_id: 'project', thread_id: 'omt_1' } })
    }
    if (url.pathname.endsWith('/reactions')) return Response.json({ code: 0, data: {} })
    if (url.pathname.endsWith('/messages')) return Response.json({ code: 0, data: { items: [] } })
    return Response.json({ code: 0, data: {} })
  })
  const engine = new Engine(db, bot, io)
  await engine.receive(incoming({ id: 'om_title_1', text: '/画像 查一下上周数据' }))
  await engine.tick()
  assert.equal(memberCalls, 1)
  assert.equal(db.state.identity.ownerName, '叶林飞')
  const subj1 = bot.calls[0].subject!
  assert.match(subj1, /^叶林飞 · \d{2}-\d{2} \d{2}:\d{2} · 查一下上周数据$/)
  assert(!subj1.includes('FT-') && !subj1.includes('Yebot'))

  // Next DM automatically reuses cached ownerName without hitting member API again
  await engine.receive(incoming({ id: 'om_title_2', dm: true, room: 'oc_dm', text: '私聊问个问题' }))
  await engine.tick()
  const subj2 = bot.calls[1].subject!
  assert.match(subj2, /^叶林飞 · \d{2}-\d{2} \d{2}:\d{2} · 私聊问个问题$/)
  assert.equal(memberCalls, 1)
})
