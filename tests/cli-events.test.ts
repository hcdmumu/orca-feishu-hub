import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { Consumers } from '../src/profile'
test('隔离子进程接收分片 NDJSON，按 ready 建立同一配置双路，EOF 退出', async () => {
  const handles: ReturnType<typeof spawn>[] = []
  const bus = new Consumers((args) => {
    const child = spawn(process.execPath, ['tests/isolated-event.mjs', ...args], {
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      env: {}
    })
    handles.push(child)
    return child
  })
  const events: string[] = []
  const status: string[] = []
  try {
    await bus.open(
      'yebot',
      'oc_sample',
      true,
      async (e) => {
        events.push(e.type)
      },
      (x) => status.push(x)
    )
    for (let i = 0; i < 80 && events.length < 2; i++) await new Promise((r) => setTimeout(r, 15))
    assert.deepEqual(events.sort(), ['card.action.trigger', 'im.message.receive_v1'])
    assert.deepEqual(status, ['在线'])
  } finally {
    const closed = handles.map((c) => once(c, 'close'))
    bus.close()
    for (const exit of await Promise.all(closed)) assert.equal(exit[0], 0)
  }
})
