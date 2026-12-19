import test from 'node:test'
import assert from 'node:assert/strict'
import { Feishu, parseMessage, type Transport } from '../src/feishu'
import { safe, sanitizeOutbound } from '../src/model'
import { fixture, incoming } from './fixture'

test('引用含 UUID、堆栈、查询链接的告警消息 + 空 @ 机器人，完整透传到 [被引用消息] 且回复可带 requestId UUID', async () => {
  const f = fixture()
  const alertText = [
    '【第三方 API CRITICAL 异常率升级告警（WARN → CRITICAL）】',
    '服务：mind-x-tools-ruiguan-server',
    '端点：POST /ruiguan/textTrademarkDetection',
    '最近真实错误：com.zixun.toolroute.exception.ToolRouteHttpException: Upstream HTTP 429',
    'at com.zixun.toolroute.Client.call(Client.java:88)',
    '最近 requestId：3281d948-d8d5-4d25-be51-8c7949a419c8',
    '监控链接：https://o2.example.com/logs?traceId=abc&service=ruiguan'
  ].join('\n')

  f.io.rows = [
    {
      id: 'om_alert_1',
      time: Date.now() - 5000,
      text: alertText,
      files: [],
      senderId: 'me',
      senderName: '叶林飞',
      senderType: 'user'
    }
  ]
  f.bot.status = {
    answer: '已定位告警：requestId 3281d948-d8d5-4d25-be51-8c7949a419c8 触发上游 429 限流。'
  }

  await f.engine.receive(
    incoming({
      id: 'om_trigger_1',
      parent: 'om_alert_1',
      root: 'om_alert_1',
      text: ''
    })
  )
  await f.ticks(3)

  assert.equal(f.bot.calls.length, 1)
  const sentPrompt = f.bot.calls[0].text
  assert(sentPrompt.includes('[被引用消息]'), sentPrompt)
  assert(sentPrompt.includes('3281d948-d8d5-4d25-be51-8c7949a419c8'), sentPrompt)
  assert(sentPrompt.includes('ToolRouteHttpException: Upstream HTTP 429'), sentPrompt)
  assert(sentPrompt.includes('用户引用了上方 [被引用消息] 并 @ 你'), sentPrompt)
  assert(!sentPrompt.includes('用户仅 @ 了你'), sentPrompt)

  // Outbound reply referencing the UUID should also pass safe() and be delivered
  assert(safe('已定位告警：requestId 3281d948-d8d5-4d25-be51-8c7949a419c8 触发上游 429 限流。'))
  assert(f.io.sends.length >= 1)
  assert.equal(f.jobs()[0].stage, 'done')
})

test('parseMessage 支持解析飞书 interactive 告警卡片（API 简版二维数组与 Card 2.0）和 post 富文本 md/at/code_block', () => {
  // 1. Feishu GET /im/v1/messages/:id simplified interactive card format
  const apiCard = parseMessage(
    {
      message_id: 'om_card_1',
      msg_type: 'interactive',
      create_time: '1700000000000',
      sender: { id: 'cli_alert', sender_type: 'app' },
      body: {
        content: JSON.stringify({
          title: '【CRITICAL】接口异常告警',
          elements: [
            [
              { tag: 'text', text: '服务：' },
              { tag: 'text', text: 'ruiguan-server' }
            ],
            [
              { tag: 'text', text: 'requestId：3281d948-d8d5-4d25-be51-8c7949a419c8 ' },
              { tag: 'a', text: '查看日志', href: 'https://o2.example.com/log?id=1' }
            ],
            [{ tag: 'at', user_id: 'ou_oncall', user_name: '值班同学' }]
          ]
        })
      }
    },
    'ou_self',
    'cli_self'
  )
  assert(apiCard.text.includes('【CRITICAL】接口异常告警'), apiCard.text)
  assert(apiCard.text.includes('服务：ruiguan-server'), apiCard.text)
  assert(apiCard.text.includes('3281d948-d8d5-4d25-be51-8c7949a419c8'), apiCard.text)
  assert(apiCard.text.includes('查看日志 (https://o2.example.com/log?id=1)'), apiCard.text)
  assert(apiCard.text.includes('@值班同学'), apiCard.text)

  // 2. Card 2.0 format
  const card2 = parseMessage(
    {
      message_id: 'om_card_2',
      msg_type: 'interactive',
      create_time: '1700000000000',
      body: {
        content: JSON.stringify({
          schema: '2.0',
          header: { title: { tag: 'plain_text', content: '告警通知' } },
          body: {
            elements: [
              { tag: 'markdown', content: '**错误码**: 429 RATE_LIMIT' },
              {
                tag: 'div',
                fields: [{ text: { tag: 'lark_md', content: '实例：pod-1' } }]
              }
            ]
          }
        })
      }
    },
    'ou_self',
    'cli_self'
  )
  assert(card2.text.includes('告警通知'), card2.text)
  assert(card2.text.includes('**错误码**: 429 RATE_LIMIT'), card2.text)
  assert(card2.text.includes('实例：pod-1'), card2.text)

  // 3. Post with md, at, code_block
  const postMsg = parseMessage(
    {
      message_id: 'om_post_1',
      msg_type: 'post',
      create_time: '1700000000000',
      body: {
        content: JSON.stringify({
          zh_cn: {
            title: '排查记录',
            content: [
              [
                { tag: 'at', user_id: 'ou_colleague', user_name: '小王' },
                { tag: 'md', text: ' 请看下 **429** 报错' }
              ],
              [{ tag: 'code_block', text: 'HTTP 429 Too Many Requests' }]
            ]
          }
        })
      }
    },
    'ou_self',
    'cli_self'
  )
  assert(postMsg.text.includes('排查记录'), postMsg.text)
  assert(postMsg.text.includes('@小王 请看下 **429** 报错'), postMsg.text)
  assert(postMsg.text.includes('HTTP 429 Too Many Requests'), postMsg.text)
})

test('Feishu.read 允许读取引用中 @ 其他人的消息（不再被 mentions 过滤丢弃）', async () => {
  const fetcher: typeof fetch = async (input) => {
    const u = String(input)
    if (u.includes('tenant_access_token')) {
      return new Response(JSON.stringify({ code: 0, tenant_access_token: 't', expire: 7200 }))
    }
    return new Response(
      JSON.stringify({
        code: 0,
        data: {
          items: [
            {
              message_id: 'om_parent_with_at',
              msg_type: 'text',
              chat_id: 'project',
              create_time: '1000',
              mentions: [{ key: '@_user_1', id: { open_id: 'ou_other_person' }, name: '张三' }],
              body: { content: JSON.stringify({ text: '@_user_1 请处理线上 429 告警' }) }
            }
          ]
        }
      })
    )
  }
  const io = new Feishu('demo', 'secret', fetcher)
  io.scopeTo('robot')
  const rows = await io.read(incoming({ room: 'project', time: 5000 }), 'om_parent_with_at')
  assert.equal(rows.length, 1)
  assert.equal(rows[0].text, '@张三 请处理线上 429 告警')
})

test('方案 1 出站脱敏：研发接口文档/JSON（originalCostToken、curl、堆栈、带参链接）直出，高置信度真密钥局部替换为 [已脱敏]', () => {
  const apiDocReply = [
    '四、成功响应 JSON 示例（POST /ecDw/trademarkGraphicDetect）',
    '```json',
    '{',
    '  "errcode": 200,',
    '  "image": "https://ec-dw-open-api.linkfox.com/api/public/trademark-images/<token>",',
    '  "Authorization": "Bearer <token>",',
    '  "app_secret": "your_app_secret_here",',
    '  "originalCostToken": 18',
    '}',
    '```',
    '排查命令：curl -X POST https://o2.example.com/logs?traceId=3281d948-d8d5-4d25-be51-8c7949a419c8',
    '日志路径：/var/log/ruiguan/app.log',
    'at com.zixun.toolroute.Client.call(Client.java:88)'
  ].join('\n')

  const clean = sanitizeOutbound(apiDocReply)
  assert.equal(clean.ok, true)
  assert.deepEqual(clean.redacted, [])
  assert.equal(clean.text, apiDocReply)
  assert.equal(safe(apiDocReply), true)

  const withRealSecrets = [
    '测试密钥：sk-proj-aBcDeFgHiJkLmNoPqRsTuVwXyZ123456',
    '令牌：Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0',
    '配置：app_secret="k9P2mX8qL4vN7rW1zY3bC5dF"',
    '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEAt\n-----END RSA PRIVATE KEY-----'
  ].join('\n')
  const redacted = sanitizeOutbound(withRealSecrets)
  assert.equal(redacted.ok, true)
  assert.deepEqual(redacted.redacted.sort(), ['Bearer 令牌', '敏感凭据赋值', '私钥块', '高熵密钥'].sort())
  assert(redacted.text.includes('测试密钥：[已脱敏]'), redacted.text)
  assert(redacted.text.includes('令牌：Bearer [已脱敏]'), redacted.text)
  assert(redacted.text.includes('配置：app_secret="[已脱敏]"'), redacted.text)
  assert(!redacted.text.includes('aBcDeFgHiJkLmNoPqRsTuVwXyZ123456'))
  assert(!redacted.text.includes('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9'))
  assert(!redacted.text.includes('k9P2mX8qL4vN7rW1zY3bC5dF'))
  assert(!redacted.text.includes('MIIEpAIBAAKCAQEAt'))
})

test('卡片回执线程冲突不回滚 progress，始终单卡原地更新且使用 width_mode: fill、去掉冗余文案', async () => {
  const f = fixture()
  f.state().grants = ['cardkit:card:write']
  // Pre-occupy thread 'omt_shared' on an older topic to simulate quoting the same root thread twice
  await f.engine.receive(incoming({ id: 'm_old', text: '旧问题' }))
  await f.ticks(2)
  const oldTopicKey = Object.keys(f.state().topics)[0]
  f.state().refs = { ...f.state().refs }

  const created: any[] = []
  const attached: any[] = []
  const updated: any[] = []
  const closed: any[] = []
  const io: Transport = f.io
  io.cardkit = {
    create: async (title, status) => {
      created.push({ title, status })
      return 'card_new'
    },
    attach: async (m, id) => {
      attached.push({ msg: m.id, id })
      // Return a thread_id already registered to oldTopicKey!
      return { id: 'om_card_1', thread: 'th-m_old' }
    },
    update: async (id, seq, text) => {
      updated.push({ id, seq, text })
    },
    close: async (id, seq, summary) => {
      closed.push({ id, seq, summary })
    }
  }

  f.bot.status = { phase: '正在处理…' }
  await f.engine.receive(incoming({ id: 'm_new', text: '新告警排查' }))
  await f.ticks()
  assert.equal(attached.length, 1)
  assert.equal(created[0].title, '商品画像')
  assert(!created[0].title.includes('话题'))
  assert(!created[0].status.includes('在原话题回复'))

  const job = Object.values(f.state().jobs).find((j) => j.input.id === 'm_new')!
  assert.equal(job.progress, 'om_card_1')
  assert.equal(Object.keys(f.state().topics).length, 2)
  assert(oldTopicKey)

  job.start -= 6000
  await f.ticks()
  f.bot.status = { answer: '已完成排查。' }
  await f.ticks(2)

  // Still only 1 card attached, updated & closed in-place, zero duplicate sends!
  assert.equal(attached.length, 1)
  assert.equal(closed.length, 1)
  assert.equal(closed[0].summary, '已完成排查。')
  assert.equal(f.io.sends.filter((s) => s.m.id === 'm_new').length, 0)
})

test('Bot 暂停无法处理时主动在飞书回复原因，且卡片配置 width_mode: fill', async () => {
  const f = fixture()
  f.bot.bots = async () => []
  await f.engine.receive(incoming({ id: 'm_paused', text: '查一下数据' }))
  await f.ticks(2)
  assert.equal(f.jobs()[0].stage, 'review')
  assert.equal(f.io.sends.length, 1)
  const card = f.io.sends[0].body as any
  assert.equal(card.config.width_mode, 'fill')
  assert.equal(card.header.template, 'red')
  assert.equal(card.header.title.content, '商品画像 · 暂时无法处理')
  assert(card.body.elements[0].content.includes('⚠️ 暂时无法处理：Bot 已暂停，未读取资料'))
})
