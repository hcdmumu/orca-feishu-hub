import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import {
  diagnostic,
  historicalText,
  privateControl,
  safe,
  sanitizeOutbound,
  uid,
  type Job,
  type Topic
} from '../src/model'
import { DEFAULT_BRIDGE_RULES, DEFAULT_SESSION_BRIDGE_RULES } from '../src/context'
import { Feishu } from '../src/feishu'
import { marker, NativeBots, stripLeadingMarker, type Run } from '../src/orca'
import { Controller } from '../src/worker'
import { Accounts } from '../src/accounts'
import { credentialKey } from '../src/store'
import { config, fixture, incoming, testHost } from './fixture'

const REAL_REPRO_BODY = 'REFLOW-63C1-OK\n当前所在项目：orca-feishu-hub'

test('1. privateControl / sanitizeOutbound / historicalText：允许 orca-feishu-hub 等合法项目名，严格拦截真实 ORCA-XXXXXX 配对码与协议标记', () => {
  const allowedSamples = [
    REAL_REPRO_BODY,
    'orca-feishu-hub',
    '当前所在项目：orca-feishu-hub',
    '仓库地址：https://github.com/org/orca-feishu-hub/pull/15',
    '工作目录：/Users/dev/orca-feishu-hub',
    'orca-feishu',
    'orca-plugin',
    'orca-worker',
    'orca-server',
    'orca-client',
    'orca-topics',
    'ORCA-FEISHU-HUB',
    'Orca-Feishu'
  ]
  for (const sample of allowedSamples) {
    assert.equal(privateControl(sample), false, '合法项目名/标识不应误判为内部协议控制标记: ' + sample)
    const out = sanitizeOutbound(sample)
    assert.equal(out.ok, true, 'sanitizeOutbound 应放行: ' + sample)
    assert.equal(out.text, sample)
    assert.equal(safe(sample), true, 'safe 应放行: ' + sample)
    assert.equal(historicalText(sample), true, 'historicalText 应放行: ' + sample)
    assert.equal(diagnostic(sample), sample, 'diagnostic 不应隐藏: ' + sample)
  }

  const blockedSamples = [
    'ORCA-7F3K9A',
    'ORCA-ABCDEF',
    'ORCA-234567',
    '请发送 ORCA-7F3K9A 完成配对',
    'send ORCA-7F3K9A please',
    'code: ORCA-7F3K9A.',
    '（ORCA-7F3K9A）',
    'ＯＲＣＡ－７Ｆ３Ｋ９Ａ',
    'O\u200BRCA-7F3K9A',
    '配对码：orca-7f3k9a',
    '配对-0123456789abcdef12',
    '[FT-5856bfc54e01403ba01b4843d00439c0]',
    'FT-5856bfc54e01403ba01b4843d00439c0',
    'FT-READ-1234567890abcdef',
    'FT-PAIR-88',
    'ACK-1234567890ab'
  ]
  for (const bad of blockedSamples) {
    assert.equal(privateControl(bad), true, '真实内部协议标记/配对码必须拦截: ' + bad)
    const out = sanitizeOutbound(bad)
    assert.equal(out.ok, false, 'sanitizeOutbound 必须拦截: ' + bad)
    assert.equal(out.blocked, '内部协议控制标记', '拦截原因必须为内部协议控制标记: ' + bad)
    assert.equal(safe(bad), false, 'safe 必须拒绝: ' + bad)
    assert.equal(historicalText(bad), false, 'historicalText 必须拒绝: ' + bad)
    assert.equal(diagnostic(bad), '内容已隐藏，请在本机核对')
  }

  // Other non-privateControl security blocks must stay intact
  assert.equal(sanitizeOutbound('orca_session_id:63c1b83a').blocked, '内部会话标识')
  assert.equal(sanitizeOutbound('<think>internal</think>').blocked, '内部思考标签')
})

test('2. stripLeadingMarker 与 NativeBots.poll：完整还原 [FT-<32hex>] REFLOW-63C1-OK\\n当前所在项目：orca-feishu-hub（覆盖 session 与普通 Bot 会话、换行/空行/Markdown 与安全拒绝）', async () => {
  const jobId = '5856bfc5-4e01-403b-a01b-4843d00439c0'
  const token = marker(jobId)
  assert.equal(token, 'FT-5856bfc54e01403ba01b4843d00439c0')

  assert.equal(
    stripLeadingMarker(`[${token}] ${REAL_REPRO_BODY}`, token)?.trim(),
    REAL_REPRO_BODY
  )
  assert.equal(
    stripLeadingMarker(`\n  [${token}]\n\n## 排查结论\n- 项目：orca-feishu-hub\n`, token)?.trim(),
    '## 排查结论\n- 项目：orca-feishu-hub'
  )
  assert.equal(stripLeadingMarker(`前置 [${token}] 正文`, token), undefined)

  for (const targetKind of ['session', 'bot'] as const) {
    let assistantText = `[${token}] ${REAL_REPRO_BODY}`
    let chatState = 'done'
    const runStub: Run = async (args) => {
      if (args[0] === 'bot' && args[1] === 'list') return { bots: [{ id: 'bot-1', name: '助手' }] }
      if (args[0] === 'bot' && args[1] === 'chats') {
        return { chats: [{ id: '63c1b83a', home: false, closed: false }] }
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') return { items: [] }
      if (args[0] === 'agent' && args[1] === 'show') {
        return {
          orcaSessionId: '63c1b83a',
          kind: 'chat',
          places: [{ orcaSessionId: '63c1b83a', kind: 'chat', state: 'idle', title: 'worktree' }]
        }
      }
      if (args[0] === 'agent' && args[1] === 'wait') {
        return { status: 'done', outcome: 'success', turn: 'single', orcaSessionId: '63c1b83a' }
      }
      if (args[0] === 'agent' && args[1] === 'read') {
        return {
          kind: 'chat',
          orcaSessionId: '63c1b83a',
          state: chatState,
          entries: [{ kind: 'message', role: 'assistant', text: assistantText }]
        }
      }
      throw new Error('unexpected CLI: ' + args.join(' '))
    }

    const bots = new NativeBots(runStub)
    const topic: Topic = {
      key: targetKind === 'session' ? '' : 'f1',
      bot: targetKind === 'session' ? '' : 'bot-1',
      room: 'oc_test_group',
      dm: false,
      person: 'me',
      root: 'om_root',
      chat: '63c1b83a',
      strategy: 'new',
      version: 1,
      policyVersion: 1,
      cursor: 0,
      seen: [],
      label: '测试话题',
      ...(targetKind === 'session' ? { targetKind: 'session', replyInThread: false } : {})
    }
    const job: Job = {
      id: jobId,
      topic: 'tk',
      input: incoming({ room: 'oc_test_group' }),
      stage: 'running',
      start: Date.now(),
      request: 'req-63c1'
    }

    // Exact reproduction from live test
    const res = await bots.poll(topic, job)
    assert.equal(res.answer, REAL_REPRO_BODY)

    // Leading newline + blank lines + markdown heading/code block
    assistantText = `\n[${token}]\n\n### 状态确认\n- 项目：\`orca-feishu-hub\`\n\n\`\`\`bash\ngit status\n\`\`\`\n`
    const mdRes = await bots.poll(topic, job)
    assert.equal(
      mdRes.answer,
      '### 状态确认\n- 项目：`orca-feishu-hub`\n\n```bash\ngit status\n```'
    )

    // Streaming working draft with orca-feishu-hub
    chatState = 'working'
    assistantText = `[${token}] REFLOW-63C1-OK\n当前所在项目：orca-feishu-hub\n正在补充下一行`
    const draftRes = await bots.poll(topic, job)
    assert.equal(draftRes.draft, REAL_REPRO_BODY)

    // Duplicate FT- token inside body MUST still be blocked!
    chatState = 'done'
    assistantText = `[${token}] 正文泄露 [${token}]`
    await assert.rejects(() => bots.poll(topic, job), /回复含受限内部标记（内部协议控制标记）/)

    // Real pairing code inside body MUST still be blocked!
    assistantText = `[${token}] 配对码 ORCA-7F3K9A`
    await assert.rejects(() => bots.poll(topic, job), /回复含受限内部标记（内部协议控制标记）/)
  }
})

test('3. 端到端完整回归：非 Bot Worktree 会话 63c1b83a 预绑定外发 + 群友非话题引用 @Bot 回流 + 正文含 orca-feishu-hub 原样回传（且 prompt 不误提 Needs you 事项）', async () => {
  const ipcDir = mkdtempSync('/tmp/fh-test-rc15-')
  const { host, secrets } = testHost()
  const scope = uid()
  const s = config()
  s.identity = {
    app: 'cli_rc15000000000001',
    tenant: 'tenant',
    owner: 'ou_owner',
    self: 'ou_robot',
    name: 'Super Agent'
  }
  s.directory = {
    groups: [{ id: 'oc_super_group', name: 'Test For Super Agent' }],
    people: [
      { id: 'ou_owner', name: '主人' },
      { id: 'ou_tester', name: '测试同学' }
    ]
  }
  s.rules.features[0].mode = '简洁文本'
  s.rules.features[0].memberAccessMode = 'owner_and_group_members'
  s.rules.features.forEach((feat) => {
    feat.groups = ['oc_super_group']
    feat.groupAt = true
  })

  const accounts = new Accounts(host)
  await accounts.read()
  await accounts.save(scope, s)
  await secrets.set(credentialKey(scope), 'test-secret-rc15')

  const sentMessages: { chatId: string; body: any; id: string }[] = []
  const replyCalls: { m: any; body: any; opts?: any; id: string }[] = []
  const sentPrompts: { session: string; prompt: string }[] = []
  let lastJobTag = ''

  const runStub: Run = async (args) => {
    if (args[0] === 'agent' && args[1] === 'show') {
      return {
        orcaSessionId: '63c1b83a',
        kind: 'chat',
        places: [
          {
            orcaSessionId: '63c1b83a',
            kind: 'chat',
            state: 'idle',
            title: 'orca-feishu-hub worktree',
            updatedAt: Date.now()
          }
        ]
      }
    }
    if (args[0] === 'bot' && args[1] === 'list') {
      return { bots: [{ id: 'portrait', name: '商品画像' }] }
    }
    if (args[0] === 'bot' && args[1] === 'chats') {
      return { chats: [{ id: 'bot-chat-1', home: false, closed: false }] }
    }
    if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
      return { items: [] }
    }
    if (args[0] === 'orchestration' && args[1] === 'send') {
      const prompt = String(args.at(-1) || '')
      return {
        message: {
          id: 'msg-bot-1',
          from_handle: 'plugin:feishu-topics',
          to_handle: 'orca_session_id:bot-chat-1',
          subject: prompt
        }
      }
    }
    if (args[0] === 'chat' && args[1] === 'rename') {
      return { applied: true }
    }
    if (args[0] === 'agent' && args[1] === 'send') {
      const session = args[2]
      const prompt = args[3]
      sentPrompts.push({ session, prompt })
      const tagMatch = prompt.match(/\[(FT-[0-9a-f]{32})\]/i)
      lastJobTag = tagMatch?.[1] || ''
      return {
        status: 'accepted',
        receipt: { orcaSessionId: session.replace(/^orca_session_id:/, ''), requestId: 'req-e2e-1' }
      }
    }
    if (args[0] === 'agent' && args[1] === 'wait') {
      return { status: 'done', outcome: 'success', turn: 'single', orcaSessionId: '63c1b83a' }
    }
    if (args[0] === 'agent' && args[1] === 'read') {
      return {
        kind: 'chat',
        orcaSessionId: '63c1b83a',
        state: 'done',
        entries: [
          {
            kind: 'message',
            role: 'assistant',
            text: `[${lastJobTag}] ${REAL_REPRO_BODY}`
          }
        ]
      }
    }
    throw new Error('unexpected CLI: ' + args.join(' '))
  }

  let capturedOnMsg: ((e: any) => Promise<void>) | undefined
  const fakeIo: any = {
    identify: async () => ({
      app: 'cli_rc15000000000001',
      self: 'ou_robot',
      name: 'Super Agent',
      tenant: 'tenant'
    }),
    grants: async () => null,
    scopeTo() {},
    cacheGroups() {},
    onLog() {},
    roomName: async () => 'Test For Super Agent',
    resolveName: async () => '测试同学',
    senderName: async () => '测试同学',
    react: async () => {},
    history: async () => [],
    read: async (_m: any, id: string) => {
      const found = sentMessages.find((x) => x.id === id)
      return found
        ? [{ id, time: Date.now() - 5000, text: String(found.body), files: [], own: true }]
        : []
    },
    file: async () => Buffer.from(''),
    patch: async () => {},
    sendMessage: async (chatId: string, body: any) => {
      const id = 'om_outbound_' + (sentMessages.length + 1)
      sentMessages.push({ chatId, body, id })
      return { id, room: chatId }
    },
    reply: async (m: any, body: any, _key: string, opts?: any) => {
      const id = 'om_reply_' + (replyCalls.length + 1)
      replyCalls.push({ m, body, opts, id })
      return { id, thread: opts?.replyInThread === false ? undefined : 'omt_th' }
    }
  }

  const controller = new Controller(host, new NativeBots(runStub), {
    create: () => fakeIo,
    register: async () => {
      throw new Error('unused')
    },
    connect: (_app, _sec, events, changed) => {
      capturedOnMsg = async (rawEvent: any) => {
        await (events as any).invoke(rawEvent, { needCheck: false })
      }
      changed('在线')
      return () => {}
    }
  })

  try {
    await controller.init()
    await controller.handle('open', { scope })
    await controller.startIpc(ipcDir)

    // 3a. Outbound send_and_bind containing "orca-feishu-hub" MUST also pass sanitizeOutbound!
    const sent = await controller.sendAndBind({
      chatId: 'oc_super_group',
      sessionId: '63c1b83a',
      text: '已从 orca-feishu-hub 会话 63c1b83a 发起联调，请回复确认。'
    })
    assert.equal(sent.ok, true)
    assert.equal(sent.messageId, 'om_outbound_1')
    assert.equal(sent.replyInThread, false)

    // 3b. Group member Replies + @Bot to the pre-bound message
    await capturedOnMsg!({
      schema: '2.0',
      header: {
        event_id: 'ev_rc15_1',
        app_id: 'cli_rc15000000000001',
        tenant_key: 'tenant',
        event_type: 'im.message.receive_v1'
      },
      event: {
        sender: {
          sender_type: 'user',
          sender_id: { open_id: 'ou_tester' },
          tenant_key: 'tenant'
        },
        message: {
          message_id: 'om_x100b7d96117e3cb0c293764d52a729e',
          chat_id: 'oc_super_group',
          chat_type: 'group',
          parent_id: 'om_outbound_1',
          root_id: 'om_outbound_1',
          message_type: 'text',
          create_time: String(Date.now()),
          mentions: [{ id: { open_id: 'ou_robot' }, key: '@_user_1', name: 'Super Agent' }],
          content: JSON.stringify({ text: '@_user_1 请回报当前所在项目与回流状态' })
        }
      }
    })

    const robotEntry = (controller as any).entries.get(scope)
    await robotEntry.engine.tick()
    await robotEntry.engine.tick()
    await robotEntry.engine.tick()

    // Prompt sent to non-Bot session 63c1b83a MUST NOT ask for Bot Needs you items
    assert.equal(sentPrompts.length, 1)
    assert.equal(sentPrompts[0].session, 'orca_session_id:63c1b83a')
    assert.doesNotMatch(
      sentPrompts[0].prompt,
      /Needs you/,
      '非 Bot session 回流提示词不得要求发起不存在的 Bot Needs you 事项'
    )
    assert.match(sentPrompts[0].prompt, /\[本轮回复请以 \[FT-[0-9a-f]{32}\] 开头\]$/)

    // Outbound reply MUST be the clean real body, non-thread quote reply, zero false block!
    assert.equal(replyCalls.length, 1)
    assert.equal(replyCalls[0].opts?.replyInThread, false)
    assert.equal(replyCalls[0].m.id, 'om_x100b7d96117e3cb0c293764d52a729e')
    assert.equal(replyCalls[0].body, REAL_REPRO_BODY)

    const jobs = Object.values(robotEntry.s.jobs) as Job[]
    assert.equal(jobs.length, 1)
    assert.equal(jobs[0].stage, 'done')
  } finally {
    await controller.shutdown().catch(() => {})
    rmSync(ipcDir, { recursive: true, force: true })
  }
})

test('4. 普通 Bot 会话端到端回归：保留 Needs you 桥接规则与尾注，且回复含 orca-feishu-hub 正常直出', async () => {
  const f = fixture()
  f.state().rules.features[0].mode = '简洁文本'
  f.bot.status = { answer: REAL_REPRO_BODY }

  await f.engine.receive(incoming({ id: 'om_bot_repro', text: '汇报当前项目名' }))
  await f.ticks(3)

  assert.equal(f.bot.calls.length, 1)
  const sentPrompt = f.bot.calls[0].text
  assert.match(sentPrompt, /Needs you 事项/, '普通 Bot 会话应继续保留 Needs you 规则提示')
  assert.match(
    sentPrompt,
    /\[本轮回复请以 \[FT-[0-9a-f]{32}\] 开头；如发起 Needs you 事项请在问题中保留 FT-[0-9a-f]{32}\]/
  )

  assert.equal(f.jobs().length, 1)
  assert.equal(f.jobs()[0].stage, 'done')
  assert.equal(f.io.sends.length, 1)
  assert.equal(f.io.sends[0].body, REAL_REPRO_BODY)
})

test('5. 问题 A 端到端回归：保存 groupReplyMode=quote 持久化到 storage.set 后，群内全新顶层消息 "@Bot 你好" 在全部回复样式下 Feishu.reply 严格传递 reply_in_thread=false', async () => {
  const { host, secrets, storage } = testHost()
  const scope = uid()
  const base = config()
  base.identity = {
    app: 'cli_quote_repro_001',
    tenant: 'tenant',
    owner: 'ou_owner',
    self: 'ou_robot',
    name: '叶小码-数基'
  }
  base.rules.features[0].mode = '简洁文本'
  base.rules.features[0].groupReplyMode = 'thread'
  base.rules.features[0].groups = ['oc_group_quote']
  base.rules.features[0].groupAt = true

  const accounts = new Accounts(host)
  await accounts.read()
  await accounts.save(scope, base)
  await secrets.set(credentialKey(scope), 'test-secret-quote')

  let storageSetCount = 0
  const origSet = host.storage.set.bind(host.storage)
  host.storage.set = async (k: string, v: unknown) => {
    storageSetCount++
    return origSet(k, v)
  }

  const runStub: Run = async (args) => {
    if (args[0] === 'bot' && args[1] === 'list') {
      return { bots: [{ id: 'portrait', name: '商品画像' }, { id: 'sales', name: '销售趋势' }] }
    }
    throw new Error('unexpected CLI: ' + args.join(' '))
  }

  const controller = new Controller(host, new NativeBots(runStub))
  try {
    await controller.init()
    const snapBefore = await controller.handle('snapshot', { scope })
    assert.equal(snapBefore.rules.features[0].groupReplyMode, 'thread')

    const nextRules = structuredClone(snapBefore.rules)
    nextRules.features[0].groupReplyMode = 'quote'
    const saved = await controller.handle('save', {
      scope,
      revision: snapBefore.revision,
      rules: nextRules,
      expand: false
    })
    assert.equal(saved.rules.features[0].groupReplyMode, 'quote')
    assert(storageSetCount > 0, 'save 必须真正写入 storage.set')
  } finally {
    await controller.shutdown().catch(() => {})
  }

  // Reload from storage and verify groupReplyMode='quote' survived persistence
  const reloadedAccounts = new Accounts(host)
  const loaded = await reloadedAccounts.read()
  const persistedState = loaded.find(([k]) => k === scope)?.[1]
  assert.ok(persistedState)
  assert.equal(persistedState.rules.features[0].groupReplyMode, 'quote')
  assert.ok(storage.size > 0)

  // Verify runtime Engine + real Feishu HTTP transport sends reply_in_thread: false for brand-new top-level "@Bot 你好" across all 3 reply modes
  const allModes = ['简洁文本', '流式卡片', '分步折叠'] as const
  for (let idx = 0; idx < allModes.length; idx++) {
    const mode = allModes[idx]
    const httpCalls: { url: string; body: any }[] = []
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.includes('tenant_access_token')) {
        return new Response(JSON.stringify({ code: 0, tenant_access_token: 'tok', expire: 7200 }))
      }
      const parsedBody = init?.body ? JSON.parse(String(init.body)) : undefined
      httpCalls.push({ url, body: parsedBody })
      return new Response(
        JSON.stringify({
          code: 0,
          data: { message_id: 'om_reply_' + httpCalls.length, chat_id: 'oc_group_quote' }
        })
      )
    }

    const s = structuredClone(persistedState)
    s.rules.features[0].mode = mode
    s.rules.features[0].groupReplyMode = 'quote'
    const f = fixture(s)
    const realFeishu = new Feishu('cli_quote_repro_001', 'secret', fetcher)
    realFeishu.scopeTo('ou_robot')
    // Wire engine's io.reply to real Feishu.reply so we assert the exact HTTP JSON payload
    f.io.reply = (m, body, key, opts) => realFeishu.reply(m, body, key, opts)
    f.bot.status = { answer: '你好！有什么可以帮你？' }

    const topLevelHello = incoming({
      app: 'cli_quote_repro_001',
      room: 'oc_group_quote',
      actor: 'ou_owner',
      id: 'om_top_hello_' + idx,
      text: '你好',
      at: true,
      dm: false,
      parent: undefined,
      root: undefined,
      thread: undefined
    })

    await f.engine.receive(topLevelHello)
    await f.ticks(3)

    assert.equal(f.jobs()[0].stage, 'done')
    const replyRequests = httpCalls.filter((c) => c.url.includes('/im/v1/messages/') && c.url.endsWith('/reply'))
    assert(replyRequests.length >= 1, `mode=${mode} 应调用 Feishu reply 接口`)
    for (const req of replyRequests) {
      assert.equal(
        req.body.reply_in_thread,
        false,
        `mode=${mode} 群回复方式为 quote 时，全新顶层消息 "@Bot 你好" 必须传递 reply_in_thread: false`
      )
    }
  }
})

test('6. 问题 B 回归：[飞书桥接规则] 明确禁止调用 orca orchestration reply，避免模型纠结或多余工具调用', async () => {
  assert.match(DEFAULT_BRIDGE_RULES, /不要调用\s*`orca orchestration reply`/)
  assert.match(DEFAULT_BRIDGE_RULES, /\[FT-\.\.\.\]/)
  assert.match(DEFAULT_BRIDGE_RULES, /Needs you 事项/)
  assert.match(DEFAULT_SESSION_BRIDGE_RULES, /不要调用\s*`orca orchestration reply`/)
  assert.doesNotMatch(DEFAULT_SESSION_BRIDGE_RULES, /Needs you/)

  const f = fixture()
  f.state().rules.features[0].mode = '简洁文本'
  f.bot.status = { answer: '你好！' }
  await f.engine.receive(incoming({ id: 'om_hi_1', text: '你好' }))
  await f.ticks(3)

  assert.equal(f.bot.calls.length, 1)
  const sentPrompt = f.bot.calls[0].text
  assert.match(sentPrompt, /不要调用\s*`orca orchestration reply`/)
  assert.match(sentPrompt, /\[Reply: orca orchestration reply/)
  assert.equal(f.io.sends.length, 1)
  assert.equal(f.io.sends[0].body, '你好！')
})


