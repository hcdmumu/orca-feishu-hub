import test from 'node:test'
import assert from 'node:assert/strict'
import { fixture, incoming } from './fixture'
import type { Transport } from '../src/feishu'
const bytes = Buffer.from('sample').toString('base64')
test('显式回传附件限定已完成话题，重复提交不会再次上传', async () => {
  const f = fixture(),
    m = incoming()
  const io: Transport = f.io
  let uploads = 0
  io.upload = async (b, ext, image) => {
    uploads++
    assert.equal(ext, '.csv')
    assert.equal(image, false)
    return { type: 'file', content: { file_key: 'uploaded' } }
  }
  await f.engine.receive(m)
  const id = f.jobs()[0].id
  await assert.rejects(f.engine.share(id, 'demo.csv', bytes))
  await f.ticks(2)
  await assert.rejects(f.engine.share(id, '../demo.csv', bytes))
  const r = await Promise.allSettled([
    f.engine.share(id, 'demo.csv', bytes),
    f.engine.share(id, 'demo.csv', bytes)
  ])
  assert.equal(r.filter((v) => v.status === 'fulfilled').length, 1)
  assert.equal(uploads, 1)
  assert.equal(f.io.sends.at(-1)!.m.id, m.id)
  assert.deepEqual(f.io.sends.at(-1)!.body, { type: 'file', content: { file_key: 'uploaded' } })
})
test('文件上传后群权限撤销，停止回传，无私聊回退', async () => {
  const f = fixture()
  await f.engine.receive(incoming())
  await f.ticks(2)
  const io: Transport = f.io
  io.upload = async () => {
    await f.db.edit((s) => {
      s.rules.features[0].groups = ['another']
    })
    return { type: 'file', content: { file_key: 'uploaded' } }
  }
  const before = f.io.sends.length
  await assert.rejects(f.engine.share(f.jobs()[0].id, 'f.txt', bytes))
  assert.equal(before, f.io.sends.length)
})
