import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from '../worker.mjs'
test('未授权时默认离线，入口默认开启，无开放人员', async () => {
  const host = mockHost()
  const worker = await mountWorker(main, { host })
  const r: any = await worker.request('topics', { action: 'snapshot' })
  assert.equal(r.ok, true)
  assert.equal(r.data.connected, false)
  assert.equal(r.data.paired, false)
  assert.equal(r.data.rules.dm, true)
  assert.equal(r.data.rules.at, true)
  assert.deepEqual(r.data.rules.people, [])
  assert.equal(r.data.rules.history, 10)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})
test('拒绝隐式连接与未声明的操作', async () => {
  const worker = await mountWorker(main)
  for (const action of ['open', 'send', 'fork']) {
    const r: any = await worker.request('topics', { action })
    assert.equal(r.ok, false)
  }
  await worker.deactivate()
})

test('空配置没有其他插件的机器人，错误目标不能读写或打开连接', async () => {
  const host = mockHost()
  const worker = await mountWorker(main, { host })
  const snapshot: any = await worker.request('topics', { action: 'snapshot' })
  assert.deepEqual(snapshot.data.apps, [])
  for (const action of ['snapshot', 'selectApp', 'save', 'open', 'manual', 'pair', 'profile', 'close']) {
    const r: any = await worker.request('topics', { action, data: { scope: 'missing' } })
    assert.equal(r.ok, false)
  }
  const after: any = await worker.request('topics', { action: 'snapshot' })
  assert.deepEqual(after.data, snapshot.data)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('首台接入也采用独立标识，返回后不保留未授权机器人', async () => {
  const worker = await mountWorker(main)
  try {
    const request = async (action: string, scope?: string): Promise<any> =>
      worker.request('topics', { action, data: scope ? { scope } : {} })
    const a = await request('addApp')
    const b = await request('addApp')
    assert(a.ok && b.ok && a.data.scope && b.data.scope && a.data.scope !== b.data.scope)
    assert.equal((await request('selectApp', a.data.scope)).ok, false)
    assert.equal((await request('save', a.data.scope)).ok, false)
    assert.equal((await request('abandon', a.data.scope)).ok, true)
    assert.equal((await request('snapshot', a.data.scope)).ok, false)
    assert.equal((await request('abandon', b.data.scope)).ok, true)
    const empty = await request('snapshot')
    assert.deepEqual(empty.data.apps, [])
    assert.equal(empty.data.scope, '')
    assert.equal(empty.data.connected, false)
  } finally {
    await worker.deactivate()
  }
})
