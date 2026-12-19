import test from 'node:test'
import assert from 'node:assert/strict'
import { diagnostic } from '../src/model'
import { fixture, incoming } from './fixture'

test('Bot 暂停错误日志包含目标 Bot、群名称与用户名，且不被脱敏隐藏', async () => {
  const f = fixture()
  f.state().rules.features[0].memberAccessMode = 'selected'
  f.state().rules.features[0].members = ['ou_colleague_001']
  f.state().directory = {
    groups: [{ id: 'oc_group_001', name: '产品研发群' }],
    people: [{ id: 'ou_colleague_001', name: '同事小林' }]
  }
  f.bot.bots = async () => []

  await f.engine.receive(incoming({ room: 'oc_group_001', actor: 'ou_colleague_001' }))
  await f.ticks()

  const note = f.state().logs[0]?.note || ''
  assert(note.includes('Bot 已暂停，未读取资料'), note)
  assert(note.includes('Bot：商品画像 /画像'), note)
  assert(note.includes('群：产品研发群'), note)
  assert(note.includes('用户：同事小林'), note)
  assert.equal(diagnostic(note), note)
})

test('群名未缓存时通过 transport.roomName 与 senderName 补全，私聊显示私聊', async () => {
  const f = fixture()
  f.state().identity.ownerName = '叶林飞'
  f.io.roomName = async (room) => (room === 'oc_live_group' ? '需求评审群' : undefined)
  f.bot.bots = async () => []

  await f.engine.receive(incoming({ room: 'oc_live_group', actor: 'me', dm: false }))
  await f.ticks()
  const groupNote = f.state().logs[0]?.note || ''
  assert(groupNote.includes('Bot：商品画像 /画像'), groupNote)
  assert(groupNote.includes('群：需求评审群'), groupNote)
  assert(groupNote.includes('用户：叶林飞'), groupNote)
  assert.equal(diagnostic(groupNote), groupNote)

  await f.engine.receive(incoming({ room: 'oc_dm_room', actor: 'me', dm: true, at: false }))
  await f.ticks()
  const dmNote = f.state().logs[0]?.note || ''
  assert(dmNote.includes('Bot：商品画像 /画像'), dmNote)
  assert(dmNote.includes('私聊'), dmNote)
  assert(dmNote.includes('用户：叶林飞'), dmNote)
  assert.equal(diagnostic(dmNote), dmNote)
})

test('无法解析群名/用户名或名称含敏感片段时安全降级，不泄露原始 ID', async () => {
  const f = fixture()
  f.state().rules.features[0].memberAccessMode = 'selected'
  f.state().rules.features[0].members = ['ou_unknown_user_999']
  f.io.roomName = async () => '测试群 sk-proj-aBcDeFgHiJkLmNoPqRsTuVwXyZ123456'
  f.bot.bots = async () => []

  await f.engine.receive(incoming({ room: 'oc_unknown_room_999', actor: 'ou_unknown_user_999' }))
  await f.ticks()

  const note = f.state().logs[0]?.note || ''
  assert(note.includes('Bot 已暂停，未读取资料'), note)
  assert(note.includes('Bot：商品画像 /画像'), note)
  assert(/群：群 [0-9a-f]{6}/.test(note), note)
  assert(/用户：成员 [0-9a-f]{6}/.test(note), note)
  assert(!note.includes('oc_unknown_room_999') && !note.includes('ou_unknown_user_999'), note)
  assert.equal(diagnostic(note), note)
})
