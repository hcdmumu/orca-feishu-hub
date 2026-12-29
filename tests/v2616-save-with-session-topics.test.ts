import test from 'node:test'
import assert from 'node:assert/strict'
import { createConnection } from 'node:net'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { Accounts } from '../src/accounts'
import { ref, uid, type Topic } from '../src/model'
import { NativeBots, type Run } from '../src/orca'
import { credentialKey } from '../src/store'
import { Controller } from '../src/worker'
import { config, testHost } from './fixture'

const REAL_BOT_UUID = 'fba3ca87-f0d6-431a-9e48-f55e36aae966'
const OTHER_BOT_UUID = '11111111-2222-4333-8444-555555555555'
const REAL_APP_ID = 'cli_abacfd3e73fa5bb4'

function sendRawIpc(sockPath: string, payload: string): Promise<any> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(sockPath)
    let buf = ''
    socket.on('error', reject)
    socket.on('connect', () => socket.write(payload))
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      const nl = buf.indexOf('\n')
      if (nl !== -1) {
        socket.destroy()
        resolve(JSON.parse(buf.slice(0, nl)))
      }
    })
  })
}

function makeNativeBotsStub(extraBots: { id: string; name: string; paused?: boolean }[] = []) {
  const botList = [
    { id: REAL_BOT_UUID, name: '叶小码-数基' },
    { id: OTHER_BOT_UUID, name: '其他助手' },
    ...extraBots
  ]
  const runStub: Run = async (args) => {
    if (args[0] === 'bot' && args[1] === 'list') return { bots: botList }
    if (args[0] === 'bot' && args[1] === 'chats') {
      return {
        chats: [
          { id: 'bot-chat-home', title: 'Home', home: true, closed: false },
          { id: 'bot-chat-fixed', title: '固定会话', home: false, closed: false }
        ]
      }
    }
    if (args[0] === 'agent' && args[1] === 'show') {
      const sid = String(args[2] || '').replace(/^orca_session_id:/, '')
      return {
        orcaSessionId: sid,
        kind: 'chat',
        places: [{ orcaSessionId: sid, kind: 'chat', state: 'idle', title: 'local worktree' }]
      }
    }
    throw new Error('unexpected CLI: ' + args.join(' '))
  }
  return new NativeBots(runStub)
}

function makeRealLikeState() {
  const s = config()
  s.identity = {
    app: REAL_APP_ID,
    tenant: 'tenant_real',
    owner: 'ou_owner_real',
    self: 'ou_bot_self',
    name: '叶小码-数基'
  }
  s.directory = {
    groups: [
      { id: 'oc_group_1', name: '产研测试群' },
      { id: 'oc_group_2', name: '线上告警群' }
    ],
    people: [
      { id: 'ou_owner_real', name: '主人' },
      { id: 'ou_colleague_1', name: '同事A' }
    ]
  }
  s.rules.fallback = 'feat_shuji'
  s.rules.features = [
    {
      ...s.rules.features[0],
      key: 'feat_shuji',
      bot: REAL_BOT_UUID,
      name: '叶小码-数基',
      alias: 'shuji',
      enabled: true,
      public: true,
      dm: true,
      dmSessionMode: 'reuse',
      groupAt: true,
      groupReplyMode: 'thread',
      groupReplyModeOverrides: {},
      groupPolicyOverrides: {},
      groups: ['oc_group_1'],
      members: [],
      memberAccessMode: 'owner_and_group_members',
      groupConfirmMode: 'group_owner_and_requester',
      delegate: false,
      needsYouToOwnerDm: false,
      autoWatch: [],
      mode: '简洁文本',
      policy: { kind: 'new' }
    }
  ]
  return s
}

test('1. 真实复现回归：已有 targetKind=session 本地会话外发 topic 时，修改群回复方式/按群覆盖/私聊模式/回复样式/群人员范围/免@监听全部保存成功且跨重载持久化', async () => {
  const { host, secrets } = testHost()
  const scope = uid()
  const s = makeRealLikeState()

  // Exact state left behind after sendOutboundSession in v2.6.0-rc.14/15:
  // t.key === feat.key, t.bot === '', t.targetKind === 'session'
  const sessionTopicKey = ref({ room: 'oc_group_1', dm: false, actor: 'ou_owner_real' }, 'om_outbound_1')
  const sessionTopic: Topic = {
    root: 'om_outbound_1',
    key: 'feat_shuji',
    bot: '',
    room: 'oc_group_1',
    dm: false,
    person: 'ou_owner_real',
    chat: '63c1b83a',
    strategy: 'new',
    version: 1,
    policyVersion: 1,
    cursor: 0,
    seen: [],
    label: '本地会话 1',
    replyInThread: false,
    targetKind: 'session',
    outboundBoundAt: Date.now(),
    outboundApp: REAL_APP_ID,
    lastInputId: 'om_outbound_1',
    lastActiveAt: Date.now(),
    watchActive: false
  }
  s.topics[sessionTopicKey] = sessionTopic

  const accounts = new Accounts(host)
  await accounts.read()
  await accounts.save(scope, s)
  await secrets.set(credentialKey(scope), 'secret-shuji')

  const controller = new Controller(host, makeNativeBotsStub())
  try {
    await controller.init()

    // 1) Switch groupReplyMode -> quote (auto-save payload)
    let snap = await controller.handle('snapshot', { scope })
    let nextRules = structuredClone(snap.rules)
    nextRules.features[0].groupReplyMode = 'quote'
    snap = await controller.handle('save', {
      scope,
      revision: snap.revision,
      rules: nextRules,
      expand: false
    })
    assert.equal(snap.rules.features[0].groupReplyMode, 'quote')

    // 2) Switch dmSessionMode -> topic + per-group override
    nextRules = structuredClone(snap.rules)
    nextRules.features[0].dmSessionMode = 'topic'
    nextRules.features[0].groupReplyModeOverrides = { oc_group_2: 'thread' }
    snap = await controller.handle('save', {
      scope,
      revision: snap.revision,
      rules: nextRules,
      expand: false
    })
    assert.equal(snap.rules.features[0].dmSessionMode, 'topic')
    assert.deepEqual(snap.rules.features[0].groupReplyModeOverrides, { oc_group_2: 'thread' })

    // 3) Edit reply style, member/group scope, autoWatch, and bind policy
    nextRules = structuredClone(snap.rules)
    nextRules.features[0].mode = '流式卡片'
    nextRules.features[0].groups = ['oc_group_1', 'oc_group_2']
    nextRules.features[0].memberAccessMode = 'selected'
    nextRules.features[0].members = ['ou_colleague_1']
    nextRules.features[0].policy = { kind: 'bind', chat: 'bot-chat-fixed', consent: true }
    nextRules.features[0].autoWatch = [
      {
        id: 'aw_shuji_1',
        name: '告警监听',
        enabled: true,
        chatIds: ['oc_group_2'],
        senderMode: 'any_sender',
        senderIds: [],
        includePatterns: ['ERROR'],
        excludePatterns: [],
        debounceSec: 30,
        cooldownMin: 20,
        escalatePatterns: [],
        maxConcurrent: 2,
        maxPerHour: 60,
        instructionPrompt: '',
        allowLowNoiseReaction: true,
        needsYouToOwnerDm: true
      }
    ]
    snap = await controller.handle('save', {
      scope,
      revision: snap.revision,
      rules: nextRules,
      expand: false
    })
    assert.equal(snap.rules.features[0].mode, '流式卡片')
    assert.equal(snap.rules.features[0].groupReplyMode, 'quote')
    assert.equal(snap.rules.features[0].dmSessionMode, 'topic')
    assert.deepEqual(snap.rules.features[0].policy, {
      kind: 'bind',
      chat: 'bot-chat-fixed',
      consent: true
    })
    assert.equal(snap.rules.features[0].autoWatch.length, 1)
  } finally {
    await controller.shutdown()
  }

  // Reload from storage and verify persistence + session topic preserved intact
  const persisted = new Map(await new Accounts(host).read()).get(scope)!
  assert.equal(persisted.rules.features[0].groupReplyMode, 'quote')
  assert.equal(persisted.rules.features[0].dmSessionMode, 'topic')
  assert.equal(persisted.rules.features[0].mode, '流式卡片')
  assert.equal(persisted.topics[sessionTopicKey]?.targetKind, 'session')
  assert.equal(persisted.topics[sessionTopicKey]?.chat, '63c1b83a')
})

test('2. 端到端 IPC 外发预绑定后立即保存 groupReplyMode=quote 与 dmSessionMode=topic 不报错并持久化', async () => {
  const ipcDir = mkdtempSync('/tmp/fh-test-rc16-')
  const { host, secrets } = testHost()
  const scope = uid()
  const s = makeRealLikeState()

  const accounts = new Accounts(host)
  await accounts.read()
  await accounts.save(scope, s)
  await secrets.set(credentialKey(scope), 'secret-shuji-ipc')

  const fakeIo: any = {
    identify: async () => ({
      app: REAL_APP_ID,
      self: 'ou_bot_self',
      name: '叶小码-数基',
      tenant: 'tenant_real'
    }),
    grants: async () => null,
    scopeTo() {},
    cacheGroups() {},
    onLog() {},
    sendMessage: async () => ({ id: 'om_ipc_delivered_1', thread: undefined })
  }

  const controller = new Controller(host, makeNativeBotsStub(), {
    create: () => fakeIo,
    register: async () => {
      throw new Error('unused')
    },
    connect: (_a, _s, _d, changed) => {
      changed('在线')
      return () => {}
    }
  })

  try {
    await controller.init()
    await controller.startIpc(ipcDir)
    await controller.handle('open', { scope })

    const ipcToken = readFileSync(join(ipcDir, 'ipc.token'), 'utf8').trim()
    const ipcResp = await sendRawIpc(
      join(ipcDir, 'ipc.sock'),
      JSON.stringify({
        token: ipcToken,
        action: 'send_and_bind',
        app: REAL_APP_ID,
        chatId: 'oc_group_1',
        text: '来自本地会话的同步通知',
        sessionId: '63c1b83a',
        replyInThread: false
      }) + '\n'
    )
    assert.equal(ipcResp.ok, true, JSON.stringify(ipcResp))

    // Now save groupReplyMode=quote and dmSessionMode=topic on the same robot
    const snapBefore = await controller.handle('snapshot', { scope })
    const nextRules = structuredClone(snapBefore.rules)
    nextRules.features[0].groupReplyMode = 'quote'
    nextRules.features[0].dmSessionMode = 'topic'
    const saved = await controller.handle('save', {
      scope,
      revision: snapBefore.revision,
      rules: nextRules,
      expand: false
    })
    assert.equal(saved.rules.features[0].groupReplyMode, 'quote')
    assert.equal(saved.rules.features[0].dmSessionMode, 'topic')
  } finally {
    await controller.shutdown().catch(() => {})
    rmSync(ipcDir, { recursive: true, force: true })
  }

  const persisted = new Map(await new Accounts(host).read()).get(scope)!
  assert.equal(persisted.rules.features[0].groupReplyMode, 'quote')
  assert.equal(persisted.rules.features[0].dmSessionMode, 'topic')
})

test('3. 安全守卫不回归：真正篡改已有绑定 Bot UUID 或复写历史 Bot 话题 key 仍严格拦截「不可更换已绑定的 Bot，请单独添加」', async () => {
  const { host, secrets } = testHost()
  const scope = uid()
  const s = makeRealLikeState()

  // Also add a historical non-session Bot topic under key 'old_feat' belonging to REAL_BOT_UUID
  s.topics['hist_bot_topic'] = {
    root: 'om_hist_1',
    key: 'old_feat',
    bot: REAL_BOT_UUID,
    room: 'oc_group_1',
    dm: false,
    person: 'ou_owner_real',
    chat: 'bot-chat-old',
    strategy: 'new',
    version: 1,
    policyVersion: 1,
    cursor: 0,
    seen: [],
    label: '话题 1'
  }

  const accounts = new Accounts(host)
  await accounts.read()
  await accounts.save(scope, s)
  await secrets.set(credentialKey(scope), 'secret-shuji-guard')

  const controller = new Controller(host, makeNativeBotsStub())
  try {
    await controller.init()
    const snap = await controller.handle('snapshot', { scope })

    // Attempt 1: swap bot UUID on existing feature
    const swapped = structuredClone(snap.rules)
    swapped.features[0].bot = OTHER_BOT_UUID
    await assert.rejects(
      controller.handle('save', { scope, revision: snap.revision, rules: swapped, expand: false }),
      /不可更换已绑定的 Bot，请单独添加/
    )

    // Attempt 2: add new feature reusing historical Bot topic key with a different bot UUID
    const reusedKey = structuredClone(snap.rules)
    reusedKey.features.push({
      ...reusedKey.features[0],
      key: 'old_feat',
      bot: OTHER_BOT_UUID,
      name: '其他助手',
      alias: 'other'
    })
    await assert.rejects(
      controller.handle('save', { scope, revision: snap.revision, rules: reusedKey, expand: false }),
      /不可更换已绑定的 Bot，请单独添加/
    )
  } finally {
    await controller.shutdown()
  }
})

test('4. 解绑 Orca Bot 时保留共存的 targetKind=session 本地会话话题并仅剥离其 feature key 引用', async () => {
  const { host, secrets } = testHost()
  const scope = uid()
  const s = makeRealLikeState()
  const sessionTopicKey = ref({ room: 'oc_group_1', dm: false, actor: 'ou_owner_real' }, 'om_out_keep')
  s.topics[sessionTopicKey] = {
    root: 'om_out_keep',
    key: 'feat_shuji',
    bot: '',
    room: 'oc_group_1',
    dm: false,
    person: 'ou_owner_real',
    chat: '63c1b83a',
    strategy: 'new',
    version: 1,
    policyVersion: 1,
    cursor: 0,
    seen: [],
    label: '本地会话 1',
    replyInThread: false,
    targetKind: 'session'
  }

  const accounts = new Accounts(host)
  await accounts.read()
  await accounts.save(scope, s)
  await secrets.set(credentialKey(scope), 'secret-shuji-unbind')

  const controller = new Controller(host, makeNativeBotsStub())
  try {
    await controller.init()
    const next = await controller.handle('removeFeature', {
      scope,
      key: 'feat_shuji',
      confirm: true
    })
    assert.equal(next.rules.features.length, 0)
  } finally {
    await controller.shutdown()
  }

  const persisted = new Map(await new Accounts(host).read()).get(scope)!
  assert.ok(persisted.topics[sessionTopicKey], '本地会话外发话题不应被误删')
  assert.equal(persisted.topics[sessionTopicKey].key, '', '已解绑的 feature key 引用应安全剥离')
  assert.equal(persisted.topics[sessionTopicKey].targetKind, 'session')
})
