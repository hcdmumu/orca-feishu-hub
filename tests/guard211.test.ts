import { ProfileClient } from '../src/profile'
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { BusLease } from '../src/bus'
import { checkPrefix, points } from '../src/branches'
import { config, fixture, incoming, testHost, Bot } from './fixture'
import { Controller } from '../src/worker'
import { eventName, callbackName, Issue, type Chat } from '../src/model'
import type { ProfileRun } from '../src/profile'

const roots = [
  { pid: 101, event_key: eventName },
  { pid: 202, event_key: callbackName }
]
const running = (consumers = roots, pid = 555) => ({
  status: 'running',
  running: true,
  app_id: 'demo',
  pid,
  consumers,
  active_consumers: consumers.length
})
const idle = () => running([])
const absent = { app_id: 'demo', status: 'not_running', running: false }
function bus(statuses: any[], child = true, reply = 'stopped') {
  const stops: string[][] = []
  let app = 'demo'
  const run: ProfileRun = async (args) => {
    assert.equal(args[args.indexOf('--profile') + 1], 'isolated')
    if (args[0] === 'auth') return { appId: app, brand: 'feishu' }
    if (args[1] === 'status') return { apps: [statuses.shift()] }
    if (args[1] === 'stop') {
      stops.push(args)
      assert.deepEqual(args, ['event', 'stop', '--app-id', 'demo', '--profile', 'isolated', '--json'])
      return { results: [{ app_id: 'demo', pid: 555, status: reply }] }
    }
    throw Error('unknown')
  }
  const lease = new BusLease(
    'demo',
    'isolated',
    run,
    async (pid, parent) => child && pid === parent,
    async () => {}
  )
  return {
    lease,
    stops,
    change: () => {
      app = 'other'
    }
  }
}
test('总线独占 · 先无总线、双路 PID 归属、EOF 排空、两次零消费者后定向停止一次', async () => {
  const f = bus([absent, running(), running([roots[0]]), idle(), idle(), absent])
  await f.lease.preflight()
  assert(await f.lease.attest(roots))
  const answer = await Promise.all([f.lease.release(), f.lease.release()])
  assert(answer.some((s) => s.includes('已回收')))
  assert.equal(f.stops.length, 1)
})
test('已有空闲、已有消费、孤儿、缺失和跨应用状态均不接管', async () => {
  for (const row of [
    idle(),
    running(),
    { ...absent, status: 'orphan' },
    null,
    { ...absent, app_id: 'different' }
  ]) {
    const f = bus([row])
    await assert.rejects(f.lease.preflight())
    await f.lease.release()
    assert(!f.stops.length)
  }
})
test('启动后归属不明或竞争接入不得停止总线', async () => {
  for (const status of [
    running([roots[0]]),
    running([...roots, { pid: 444, event_key: 'someone' }]),
    { ...running(), uptime_sec: 3600 },
    { ...running(), active_consumers: 3 }
  ]) {
    const f = bus([absent, status])
    await f.lease.preflight()
    assert(!(await f.lease.attest(roots)))
    await f.lease.release()
    assert(!f.stops.length)
  }
  const f = bus([absent, running()], false)
  await f.lease.preflight()
  assert(!(await f.lease.attest(roots)))
  await f.lease.release()
  assert(!f.stops.length)
})
test('进程更换、其他消费者、应用漂移、无法退出均保持不动', async () => {
  for (const tail of [
    [running([], 556)],
    [idle(), running([{ pid: 998, event_key: eventName }])],
    Array(7).fill(running()),
    [absent]
  ]) {
    const f = bus([absent, running(), ...tail])
    await f.lease.preflight()
    assert(await f.lease.attest(roots))
    await f.lease.release()
    assert(!f.stops.length)
  }
  const f = bus([absent, running(), idle(), idle()])
  await f.lease.preflight()
  await f.lease.attest(roots)
  f.change()
  await f.lease.release()
  assert(!f.stops.length)
})
test('CLI 拒绝 stop 不以 force 或 all 重试', async () => {
  const f = bus([absent, running(), idle(), idle()], true, 'refused')
  await f.lease.preflight()
  await f.lease.attest(roots)
  assert.match(await f.lease.release(), /保留/)
  await f.lease.release()
  assert.equal(f.stops.length, 1)
  assert(!f.stops[0].some((x) => ['--force', '--all'].includes(x)))
})

const user = { kind: 'message', role: 'user', text: '合成问题' }
const response = { kind: 'message', role: 'assistant', text: '合成答案' }
const full = [user, response, user, { kind: 'tool', state: 'done' }, response]
const view = (id: string, entries: any[]) => ({
  kind: 'chat',
  state: 'done',
  limited: false,
  orcaSessionId: id,
  entries
})
const anchor = points('bot', 'source', view('source', full))[0].anchor
const roster = ['source', 'child1', 'child2'].map((id) => ({
  id,
  name: '同名',
  home: false,
  closed: false
}))
const load = async (id: string) => view(id, id === 'source' ? full : full.slice(0, 2))
test('手动导入 · 两个同名不同 ID 的分支并行校验，完整问答与截断点一致', async () => {
  const reader = { roster: async () => roster, read: load }
  const results = await Promise.all(
    ['child1', 'child2'].map((id) => checkPrefix(reader, 'bot', 'source', anchor, id))
  )
  assert.deepEqual(results, [
    { entries: 2, matched: true },
    { entries: 2, matched: true }
  ])
  assert.equal(points('bot', 'source', view('source', full)).length, 1)
})
test('来源、分支关闭、Home、归属缺失和 ID 歧义全部在读取前拒绝', async () => {
  for (const rows of [
    [roster[0]],
    [...roster, roster[1]],
    [...roster, roster[0]],
    [{ ...roster[0], home: true }, roster[1]],
    [roster[0], { ...roster[1], closed: true }]
  ]) {
    let reads = 0
    await assert.rejects(
      checkPrefix(
        {
          roster: async () => rows,
          read: async (id) => {
            reads++
            return load(id)
          }
        },
        'bot',
        'source',
        anchor,
        'child1'
      )
    )
    assert.equal(reads, 0)
  }
})
test('缺失、伪造、截断、含后续记录、未结束、不可核实的分支不准导入', async () => {
  const child = view('child1', [user, response])
  for (const data of [
    { ...child, kind: 'terminal' },
    { ...child, limited: true },
    { ...child, limited: undefined },
    { ...child, state: 'working' },
    { ...child, orcaSessionId: 'other' },
    view('child1', []),
    view('child1', [user]),
    view('child1', [user, response, user, response]),
    view('child1', [{ ...user, text: '另一问题' }, response]),
    view('child1', [user, { ...response, shortened: true }]),
    view('child1', [user, { kind: 'approval' }, response])
  ]) {
    const reader = {
      roster: async () => roster,
      read: async (id: string) => (id === 'source' ? load(id) : data)
    }
    await assert.rejects(checkPrefix(reader, 'bot', 'source', anchor, 'child1'))
  }
  const reader = { roster: async () => roster, read: load }
  await assert.rejects(checkPrefix(reader, 'other', 'source', anchor, 'child1'))
  await assert.rejects(checkPrefix(reader, 'bot', 'source', anchor, 'source'))
})
test('核验期间源变更、候选变更或读取不可用均停止', async () => {
  for (const moving of ['source', 'child1']) {
    let n = 0
    const reader = {
      roster: async () => roster,
      read: async (id: string) =>
        id === moving && ++n === 2 ? view(id, [user, { ...response, text: 'changed' }]) : load(id)
    }
    await assert.rejects(checkPrefix(reader, 'bot', 'source', anchor, 'child1'))
  }
  await assert.rejects(
    checkPrefix(
      {
        roster: async () => roster,
        read: async () => {
          throw Error('unavailable')
        }
      },
      'bot',
      'source',
      anchor,
      'child1'
    )
  )
})
test('分配前二次核验失败，重启不盲目重试、不向源或 Home 投递', async () => {
  const s = config()
  s.rules.overrides = [
    {
      group: 'project',
      defaultKey: 'portrait',
      policies: [
        {
          key: 'portrait',
          policy: {
            kind: 'branch',
            source: 'base',
            anchor: 'sample',
            preview: '测试',
            date: '2026-01-01',
            branches: ['a'],
            consent: true
          }
        }
      ]
    }
  ]
  const f = fixture(s)
  let count = 0
  f.bot.verifyBranch = async () => {
    if (++count === 2) throw new Issue('来源已变化')
    return { entries: 2, matched: true }
  }
  await f.engine.receive(incoming())
  await f.ticks(2)
  assert.equal(count, 2)
  assert.equal(f.jobs()[0].stage, 'review')
  assert(!f.bot.calls.length)
  const g = fixture(structuredClone(f.state()))
  await g.engine.recover()
  await g.ticks(2)
  assert(!g.bot.calls.length)
})
test('生产代码无桌面点击、按键、恢复窗口或截图入口', async () => {
  for (const file of ['src/branches.ts', 'src/orca.ts', 'src/worker.ts']) {
    const src = await readFile(file, 'utf8')
    assert(
      !/--element-index|--restore-window|--window-id|get-app-state|['"]computer['"]|['"]keypress['"]/.test(
        src
      )
    )
  }
  const c = new Controller(testHost().host, new Bot() as any)
  await c.init()
  const { scope } = await c.handle('addApp')
  await assert.rejects(c.handle('fork', { scope, source: 'base' }))
  await assert.rejects(c.handle('checkBranches', { scope, consent: false, branches: ['a'] }))
  await c.shutdown()
})

test('控制器已移除本机命名配置与临时连接入口', async () => {
  const h = testHost()
  const c = new Controller(h.host, new Bot() as any)
  await c.init()
  const { scope } = await c.handle('addApp')
  await assert.rejects(
    c.handle('profile', { scope, name: 'isolated', group: '示例群', bot: '助手', confirm: true })
  )
  await assert.rejects(c.handle('pair', { scope, room: 'project' }))
  await c.shutdown()
})
