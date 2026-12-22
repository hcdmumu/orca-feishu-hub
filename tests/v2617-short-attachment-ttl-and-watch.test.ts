import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import {
  ATTACHMENT_TTL_MS,
  clean,
  context,
  folder,
  legacyFolder,
  resolveTmpRoot,
  shortFolderName
} from '../src/context'
import { Engine } from '../src/engine'
import { Store, Vault } from '../src/store'
import {
  hash,
  Issue,
  safe,
  sanitizeOutbound,
  TransientIssue,
  uid,
  type Job,
  type Topic
} from '../src/model'
import { marker } from '../src/orca'
import { Bot, config, fixture, incoming, IO, testHost } from './fixture'

async function withIsolatedTmp<T>(fn: (tmpRoot: string) => Promise<T>): Promise<T> {
  const tmpRoot = await mkdtemp(join(tmpdir(), 'fh-v2617-'))
  const prev = process.env.FEISHU_HUB_TMP_DIR
  process.env.FEISHU_HUB_TMP_DIR = tmpRoot
  try {
    return await fn(tmpRoot)
  } finally {
    if (prev === undefined) delete process.env.FEISHU_HUB_TMP_DIR
    else process.env.FEISHU_HUB_TMP_DIR = prev
    await rm(tmpRoot, { recursive: true, force: true })
  }
}

test('1. 缩短无连字符附件路径、0700/0600 权限、防路径穿越、前缀碰撞兜底、兼容清理旧目录及出站脱敏', async () => {
  // 1a. Default path resolves to ~/.orca/feishu-tmp/<12-hex> (short & hyphen-free)
  const sampleId = 'aec1e317-223d-4cf6-aaf0-7626422af9ef'
  const prevEnv = process.env.FEISHU_HUB_TMP_DIR
  delete process.env.FEISHU_HUB_TMP_DIR
  try {
    assert.equal(resolveTmpRoot(), join(homedir(), '.orca', 'feishu-tmp'))
    const defaultDir = folder(sampleId)
    assert.equal(defaultDir, join(homedir(), '.orca', 'feishu-tmp', 'aec1e317223d'))
    const slug = basename(defaultDir)
    assert.match(slug, /^[0-9a-f]{8,12}$/)
    assert(!slug.includes('-'), 'Short directory slug must not contain hyphens')
  } finally {
    if (prevEnv !== undefined) process.env.FEISHU_HUB_TMP_DIR = prevEnv
  }

  // 1b. Strict directory name validation blocks traversal & malformed names
  const badIds = [
    '',
    '.',
    '..',
    '../etc/passwd',
    'aec1e317/..',
    'aec1e317/sub',
    '1234567', // too short (< 8)
    '1234567890123', // too long (> 12) and not UUID
    'AEC1E317', // uppercase non-UUID rejected by ^[0-9a-f]{8,12}$
    'ft-aec1e317',
    'aec1e317-223d', // partial UUID with hyphen
    'aec1e317\x00'
  ]
  for (const bad of badIds) {
    assert.throws(() => shortFolderName(bad), Issue, 'Must reject invalid id: ' + JSON.stringify(bad))
    assert.throws(() => folder(bad), Issue, 'folder() must reject invalid id: ' + JSON.stringify(bad))
    await assert.rejects(() => clean(bad), Issue, 'clean() must reject invalid id: ' + JSON.stringify(bad))
  }
  // Valid 8..12 lowercase hex slugs & uppercase UUIDs accepted
  assert.equal(shortFolderName('aec1e317'), 'aec1e317')
  assert.equal(shortFolderName('aec1e317223d'), 'aec1e317223d')
  assert.equal(shortFolderName(sampleId.toUpperCase()), 'aec1e317223d')

  // 1c. File creation via context() using tmpRoot parameter (without touching real ~/.orca/feishu-tmp)
  const customRoot = await mkdtemp(join(tmpdir(), 'fh-v2617-param-'))
  const nestedRoot = join(customRoot, 'private-tmp')
  try {
    const io = new IO()
    io.file = async () => Buffer.from('a,b\n1,2\n')
    const job1 = {
      id: sampleId,
      input: incoming({
        files: [{ kind: 'file', key: 'fk_1', name: 'report.csv' }]
      })
    } as Job
    const t = { cursor: 0, seen: [] } as unknown as Topic
    const res1 = await context(io, t, job1, 0, () => {}, { tmpRoot: nestedRoot })
    assert.equal(res1.files, 1)
    assert.equal(res1.dir, 'aec1e317223d')
    const expectedPath = join(nestedRoot, 'aec1e317223d', '资料1.csv')
    assert(res1.prompt.includes('- ' + expectedPath), res1.prompt)
    assert(!res1.prompt.includes('ft-aec1e317-223d-4cf6'), 'Prompt must not use old ft-<uuid> path')
    assert.equal((await stat(nestedRoot)).mode & 0o777, 0o700)
    assert.equal((await stat(dirname(expectedPath))).mode & 0o777, 0o700)
    assert.equal((await stat(expectedPath)).mode & 0o777, 0o600)
    assert.equal(await readFile(expectedPath, 'utf8'), 'a,b\n1,2\n')

    // 1d. Prefix collision fallback: second UUID sharing same 12-hex prefix gets distinct fallback slug,
    //     and cleaning job2 MUST NOT delete job1's directory!
    const collidingId = 'aec1e317-223d-4fff-9999-111111111111'
    const job2 = {
      id: collidingId,
      input: incoming({
        files: [{ kind: 'file', key: 'fk_2', name: 'other.csv' }]
      })
    } as Job
    const res2 = await context(io, t, job2, 0, () => {}, { tmpRoot: nestedRoot })
    assert.equal(res2.files, 1)
    assert(res2.dir && res2.dir !== res1.dir, 'Collision must allocate distinct slug')
    assert.match(res2.dir, /^[0-9a-f]{8,12}$/)
    const path2 = join(nestedRoot, res2.dir, '资料1.csv')
    assert(res2.prompt.includes('- ' + path2))
    assert.equal((await stat(dirname(path2))).mode & 0o777, 0o700)

    await clean(collidingId, { tmpRoot: nestedRoot, dirSlug: res2.dir })
    await assert.rejects(stat(dirname(path2)))
    // job1's directory is completely intact!
    assert.equal(await readFile(expectedPath, 'utf8'), 'a,b\n1,2\n')

    // 1e. clean(id) removes BOTH new short dir AND legacy tmpdir()/ft-<uuid> dir
    const oldDir = legacyFolder(sampleId)
    await mkdir(oldDir, { recursive: true, mode: 0o700 })
    await writeFile(join(oldDir, 'legacy.txt'), 'old', { mode: 0o600 })
    await clean(sampleId, { tmpRoot: nestedRoot })
    await assert.rejects(stat(dirname(expectedPath)))
    await assert.rejects(stat(oldDir))
  } finally {
    await rm(customRoot, { recursive: true, force: true })
  }

  // 1f. Outbound redaction catches echoed ~/.orca/feishu-tmp/... & /Users/.../.orca/feishu-tmp/... & legacy ft-<uuid>
  //     without breaking normal workspace paths like /Users/dev/orca-feishu-hub
  const echoedNewAbs = sanitizeOutbound(
    '我已读取 /Users/yemanolo/.orca/feishu-tmp/aec1e317223d/资料1.jpg，结果正常。'
  )
  assert.equal(echoedNewAbs.ok, true)
  assert.deepEqual(echoedNewAbs.redacted, ['本机临时附件路径'])
  assert.equal(echoedNewAbs.text, '我已读取 [已脱敏]，结果正常。')
  assert.equal(safe('/Users/yemanolo/.orca/feishu-tmp/aec1e317223d/资料1.jpg'), false)

  const echoedNewTilde = sanitizeOutbound('附件位于 `~/.orca/feishu-tmp/aec1e317/资料1.jpg`')
  assert.equal(echoedNewTilde.ok, true)
  assert.deepEqual(echoedNewTilde.redacted, ['本机临时附件路径'])
  assert.equal(echoedNewTilde.text, '附件位于 `[已脱敏]`')

  const echoedLegacy = sanitizeOutbound(
    '旧路径 /var/folders/rp/cwgx11fx0xl0_dqbycq3k0zm0000gn/T/ft-aec1e317-223d-4cf6-aaf0-7626422af9ef/资料1.jpg 不存在'
  )
  assert.equal(echoedLegacy.ok, true)
  assert.deepEqual(echoedLegacy.redacted, ['本机临时附件路径'])
  assert.equal(echoedLegacy.text, '旧路径 [已脱敏] 不存在')

  const normalPath = sanitizeOutbound('工作目录：/Users/dev/orca-feishu-hub')
  assert.equal(normalPath.ok, true)
  assert.deepEqual(normalPath.redacted, [])
  assert.equal(normalPath.text, '工作目录：/Users/dev/orca-feishu-hub')
})

test('2. 附件 15 分钟 TTL 延迟清理：outbox/done 15 分钟内可读、超期由 maintain 清理，且绝不跨 Robot 误删其他目录', async () => {
  await withIsolatedTmp(async (tmpRoot) => {
    let now = 1_700_000_000_000
    const f1 = fixture(config(), { clock: () => now })
    const f2 = fixture(config(), { clock: () => now })

    // Job 1 on Robot 1 with an attachment
    f1.io.file = async () => Buffer.from('col1,col2\n10,20\n')
    await f1.engine.receive(
      incoming({
        id: 'm_r1',
        files: [{ kind: 'file', key: 'k_r1', name: 'r1.csv' }],
        time: now
      })
    )
    await f1.ticks(1) // queued -> creating -> verifying
    const j1 = f1.jobs()[0]
    assert(j1.dir)
    const dir1 = folder(j1.id)
    assert.equal(await readFile(join(dir1, '资料1.csv'), 'utf8'), 'col1,col2\n10,20\n')

    // Job 2 on Robot 2 with an attachment (stays running!)
    f2.bot.status = {} // still working
    f2.io.file = async () => Buffer.from('robot2-secret-data')
    await f2.engine.receive(
      incoming({
        id: 'm_r2',
        files: [{ kind: 'file', key: 'k_r2', name: 'r2.txt' }],
        time: now
      })
    )
    await f2.ticks(2) // queued -> verifying -> running
    const j2 = f2.jobs()[0]
    assert.equal(j2.stage, 'running')
    const dir2 = folder(j2.id)
    assert.equal(await readFile(join(dir2, '资料1.txt'), 'utf8'), 'robot2-secret-data')

    // Make deliver() fail transiently once via io.patch so job stays in outbox!
    const origPatch = f1.io.patch.bind(f1.io)
    let failFirstPatch = true
    f1.io.patch = async (...args) => {
      if (failFirstPatch) {
        failFirstPatch = false
        throw new Error('temporary network blip')
      }
      return origPatch(...args)
    }
    await f1.ticks(1) // running -> outbox (deliver fails once, stays outbox)
    assert.equal(f1.jobs()[0].stage, 'outbox')
    assert.equal(f1.jobs()[0].cleanAfter, now + ATTACHMENT_TTL_MS)
    // Attachment MUST still be readable in outbox!
    assert.equal(await readFile(join(dir1, '资料1.csv'), 'utf8'), 'col1,col2\n10,20\n')

    // Advance 5s so retry succeeds -> done
    now += 5_000
    f1.jobs()[0].retry = 0
    await f1.ticks(1)
    assert.equal(f1.jobs()[0].stage, 'done')
    assert.equal(f1.jobs()[0].cleanAfter, now + ATTACHMENT_TTL_MS)
    assert.equal(await readFile(join(dir1, '资料1.csv'), 'utf8'), 'col1,col2\n10,20\n')

    // 14m 59s later: maintain() MUST NOT delete dir1 (still within 15 min TTL)
    now += ATTACHMENT_TTL_MS - 1_000
    await f1.engine.maintain()
    assert.equal(await readFile(join(dir1, '资料1.csv'), 'utf8'), 'col1,col2\n10,20\n')
    assert.equal(typeof f1.jobs()[0].cleanAfter, 'number')

    // 2s later (> 15 min TTL): Robot 1's maintain() deletes ONLY dir1, leaving Robot 2's dir2 untouched!
    now += 2_000
    await f1.engine.maintain()
    await assert.rejects(stat(dir1))
    assert.equal(f1.jobs()[0].cleanAfter, undefined)
    assert.equal(f1.jobs()[0].dir, undefined)
    // Robot 2's running attachment directory MUST still be intact!
    assert.equal(await readFile(join(dir2, '资料1.txt'), 'utf8'), 'robot2-secret-data')

    // Verify recover() preserves running dir2, while cleaning done/review/queued/expired dirs
    const f2Restart = fixture(structuredClone(f2.state()), { clock: () => now })
    await f2Restart.engine.recover()
    assert.equal(await readFile(join(dir2, '资料1.txt'), 'utf8'), 'robot2-secret-data')

    // Now finish job2, then simulate restart recover() cleaning done job residual dir
    f2Restart.bot.status = { answer: '机器人2完成。' }
    await f2Restart.ticks(1)
    assert.equal(f2Restart.jobs()[0].stage, 'done')
    assert.equal(await readFile(join(dir2, '资料1.txt'), 'utf8'), 'robot2-secret-data')
    await f2Restart.engine.recover()
    await assert.rejects(stat(dir2))
    assert.equal(f2Restart.jobs()[0].dir, undefined)
    assert.equal(f2Restart.jobs()[0].cleanAfter, undefined)

    // Ensure isolated root was actually used
    assert(dir1.startsWith(tmpRoot + '/'))
    assert(dir2.startsWith(tmpRoot + '/'))
  })
})

test('3. running/verifying 阶段遇临时错误或 CLI 超时不立即删除附件目录；queued 阶段失败则立即清理', async () => {
  await withIsolatedTmp(async () => {
    let now = 1_700_000_000_000
    const f = fixture(config(), { clock: () => now })
    f.io.file = async () => Buffer.from('important-attachment')

    // 3a. verifying stage hits CLI timeout TransientIssue -> stays verifying (retries) without deleting dir
    let verifyFailures = 1
    const origVerify = f.bot.verify.bind(f.bot)
    f.bot.verify = async (...args) => {
      if (verifyFailures-- > 0) throw new TransientIssue('Orca 命令未获确认，请在本机核对')
      return origVerify(...args)
    }

    await f.engine.receive(
      incoming({
        id: 'm_run_err',
        files: [{ kind: 'file', key: 'k_run', name: 'data.txt' }],
        time: now
      })
    )
    const jobId = f.jobs()[0].id
    const dir = folder(jobId)
    await f.ticks(1) // queued -> creating -> verifying (verify throws TransientIssue!)
    assert.equal(f.jobs()[0].stage, 'verifying')
    assert.equal(await readFile(join(dir, '资料1.txt'), 'utf8'), 'important-attachment')

    // Next tick after backoff succeeds -> running
    f.jobs()[0].retry = 0
    await f.ticks(1)
    assert.equal(f.jobs()[0].stage, 'running')
    assert.equal(await readFile(join(dir, '资料1.txt'), 'utf8'), 'important-attachment')

    // 3b. running stage hits CLI timeout Issue('Orca 命令未获确认，请在本机核对') AND generic network error ->
    //     stays running (retries) and NEVER deletes attachment dir
    let pollStep = 0
    f.bot.poll = async () => {
      pollStep++
      if (pollStep === 1) throw new Issue('Orca 命令未获确认，请在本机核对')
      if (pollStep === 2) throw new Error('ECONNRESET')
      return { answer: '成功读取附件并完成回复。' }
    }
    await f.ticks(1)
    assert.equal(f.jobs()[0].stage, 'running')
    assert.equal(await readFile(join(dir, '资料1.txt'), 'utf8'), 'important-attachment')

    f.jobs()[0].retry = 0
    await f.ticks(1)
    assert.equal(f.jobs()[0].stage, 'running')
    assert.equal(await readFile(join(dir, '资料1.txt'), 'utf8'), 'important-attachment')

    // Recovers and finishes cleanly
    f.jobs()[0].retry = 0
    await f.ticks(1)
    assert.equal(f.jobs()[0].stage, 'done')
    assert.equal(await readFile(join(dir, '资料1.txt'), 'utf8'), 'important-attachment')

    // 3c. Even if running stage hits a non-retryable Issue -> review, do NOT immediately delete dir;
    //     schedule 15-min TTL instead so a still-running Bot isn't rug-pulled
    const fRev = fixture(config(), { clock: () => now })
    fRev.io.file = async () => Buffer.from('still-being-read')
    await fRev.engine.receive(
      incoming({
        id: 'm_run_perm',
        files: [{ kind: 'file', key: 'k_perm', name: 'perm.txt' }],
        time: now
      })
    )
    await fRev.ticks(1) // queued -> creating -> verifying -> running
    assert.equal(fRev.jobs()[0].stage, 'running')
    const revDir = folder(fRev.jobs()[0].id)
    fRev.bot.poll = async () => {
      throw new Issue('回复含受限内部标记（内部会话标识），仅在 Orca 核对')
    }
    await fRev.ticks(1)
    assert.equal(fRev.jobs()[0].stage, 'review')
    assert.equal(fRev.jobs()[0].cleanAfter, now + ATTACHMENT_TTL_MS)
    assert.equal(await readFile(join(revDir, '资料1.txt'), 'utf8'), 'still-being-read')
    now += ATTACHMENT_TTL_MS + 1_000
    await fRev.engine.maintain()
    await assert.rejects(stat(revDir))

    // 3d. queued stage failure (before Bot ever saw prompt) cleans dir immediately
    const fQueued = fixture(config(), { clock: () => now })
    fQueued.io.file = async () => Buffer.from('queued-fail-file')
    await fQueued.engine.receive(
      incoming({
        id: 'm_q_fail',
        files: [{ kind: 'file', key: 'k_q', name: 'q.txt' }],
        time: now
      })
    )
    const qId = fQueued.jobs()[0].id
    const qDir = folder(qId)
    // Make file download succeed, then revoke permissions right after so context() aborts during queued stage
    let downloaded = false
    fQueued.io.file = async () => {
      downloaded = true
      await fQueued.db.edit((s) => {
        s.rules.features[0].enabled = false
      })
      return Buffer.from('queued-fail-file')
    }
    await fQueued.ticks(1)
    assert.equal(downloaded, true)
    assert.equal(fQueued.jobs()[0].stage, 'review')
    await assert.rejects(stat(qDir))
  })
})

test('4. watch() bySessionChat 在 alreadyDelivered 且内容未变时零 db.edit / 零 storage.set 写入，且新回复仍正常推送', async () => {
  const h = testHost()
  const vault = new Vault(h.host)
  await vault.load()
  const scope = uid()

  let storageSetCalls = 0
  const rawSet = h.host.storage.set
  h.host.storage.set = async (k: string, v: any) => {
    storageSetCalls++
    return rawSet(k, v)
  }

  let now = 1_700_000_000_000
  const s = config()
  const chatId = 'sess_chat_watch_1'
  const topicKey = 'topic_sess_1'
  const jobId = uid()
  const deliveredBody = '已收到你的消息，问题已处理完毕。'
  const rawAssistantText = `[${marker(jobId)}] ${deliveredBody}`

  s.topics[topicKey] = {
    key: 'portrait',
    bot: 'portrait',
    room: 'project',
    dm: false,
    person: 'me',
    root: 'om_root_1',
    chat: chatId,
    strategy: 'new',
    version: 0,
    cursor: now,
    seen: [],
    policyVersion: 0,
    label: '会话 1',
    targetKind: 'session',
    watchActive: true,
    lastActiveAt: now,
    lastDeliveredAt: now,
    lastDeliveredTextHash: hash(deliveredBody),
    lastObservedActivityAt: now,
    lastObservedSaidHash: hash(rawAssistantText),
    deliveredHashes: [hash(deliveredBody)],
    jobTags: [marker(jobId)]
  }

  let persistCalls = 0
  const db = new Store(s, async (next) => {
    persistCalls++
    await vault.save(scope, next)
  })
  let editCalls = 0
  const origEdit = db.edit.bind(db)
  db.edit = (async <T>(mutate: (st: typeof s) => T) => {
    editCalls++
    return origEdit(mutate)
  }) as typeof db.edit

  const bot = new Bot()
  let currentEntries = [
    { kind: 'message' as const, role: 'user' as const, text: '[飞书桥接规则]\n请处理一下' },
    { kind: 'message' as const, role: 'assistant' as const, text: rawAssistantText }
  ]
  let inspectCalls = 0
  bot.inspectChat = async (_botId, cid) => {
    assert.equal(cid, chatId)
    inspectCalls++
    return {
      id: cid,
      state: 'idle',
      entries: currentEntries
    }
  }

  const io = new IO()
  const engine = new Engine(db, bot, io, undefined, undefined, () => now)

  // Poll repeatedly every 20s (and even forced): ZERO db.edit & ZERO storage.set!
  for (let i = 1; i <= 5; i++) {
    now += 20_000
    await engine.watch(now, false)
  }
  await engine.watch(now + 1_000, true)

  assert.equal(inspectCalls, 6, 'watch() should inspect session chat on each due interval')
  assert.equal(editCalls, 0, 'Unchanged alreadyDelivered session reply must trigger ZERO db.edit')
  assert.equal(persistCalls, 0, 'Unchanged alreadyDelivered session reply must trigger ZERO persist')
  assert.equal(storageSetCalls, 0, 'Unchanged alreadyDelivered session reply must trigger ZERO storage.set')
  assert.equal(
    db.state.topics[topicKey].lastObservedActivityAt,
    1_700_000_000_000,
    'lastObservedActivityAt must not be refreshed to now when nothing changed'
  )
  assert.equal(io.sends.length, 0)

  // Also test unchanged NO_REPLY: writes once to record observed hash, then zero writes on subsequent polls
  const noReplyText = `[${marker(jobId)}] NO_REPLY`
  currentEntries = [
    { kind: 'message', role: 'user', text: 'wake' },
    { kind: 'message', role: 'assistant', text: noReplyText }
  ]
  now += 20_000
  await engine.watch(now, true)
  const editsAfterFirstNoReply = editCalls
  const setsAfterFirstNoReply = storageSetCalls
  assert.equal(editsAfterFirstNoReply, 1)
  assert(setsAfterFirstNoReply > 0)

  now += 20_000
  await engine.watch(now, true)
  now += 20_000
  await engine.watch(now, true)
  assert.equal(editCalls, editsAfterFirstNoReply, 'Repeated unchanged NO_REPLY must trigger zero extra db.edit')
  assert.equal(storageSetCalls, setsAfterFirstNoReply, 'Repeated unchanged NO_REPLY must trigger zero extra storage.set')

  // When a genuinely NEW reply arrives for this session topic, watch() MUST deliver it and then go silent again!
  const newBody = '补充更新：任务已完成最终验证。'
  const newRaw = `[${marker(jobId)}] ${newBody}`
  currentEntries = [
    { kind: 'message', role: 'user', text: `[${marker(jobId)}] follow-up` },
    { kind: 'message', role: 'assistant', text: newRaw }
  ]
  now += 20_000
  await engine.watch(now, true)
  assert.equal(io.sends.length, 1, 'New session async reply must be delivered to Feishu')
  assert(JSON.stringify(io.sends[0].body).includes(newBody))

  const editsAfterDelivery = editCalls
  const setsAfterDelivery = storageSetCalls
  now += 20_000
  await engine.watch(now, true)
  now += 20_000
  await engine.watch(now, true)
  assert.equal(editCalls, editsAfterDelivery, 'After delivering new reply, subsequent unchanged polls must do zero db.edit')
  assert.equal(storageSetCalls, setsAfterDelivery, 'After delivering new reply, subsequent unchanged polls must do zero storage.set')
})
