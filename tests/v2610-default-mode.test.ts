import test from 'node:test'
import assert from 'node:assert/strict'
import {
  defaultReplyMode,
  effectiveReplyMode,
  migrateLegacyState,
  modes,
  upgradeRules,
  validate
} from '../src/model'
import { config, fixture, incoming } from './fixture'

test('1. modes 默认排序与 effectiveReplyMode 兜底为简洁文本，同时保留显式流式卡片/分步折叠', () => {
  assert.deepEqual([...modes], ['简洁文本', '流式卡片', '分步折叠'])
  assert.equal(defaultReplyMode, '简洁文本')
  assert.equal(effectiveReplyMode(undefined), '简洁文本')
  assert.equal(effectiveReplyMode({}), '简洁文本')
  assert.equal(effectiveReplyMode({ mode: '' }), '简洁文本')
  assert.equal(effectiveReplyMode({ mode: '已废弃样式' }), '简洁文本')
  assert.equal(effectiveReplyMode({ mode: '简洁文本' }), '简洁文本')
  assert.equal(effectiveReplyMode({ mode: '流式卡片' }), '流式卡片')
  assert.equal(effectiveReplyMode({ mode: '分步折叠' }), '分步折叠')
})

test('2. validate / upgradeRules / migrateLegacyState：缺失或非法 mode 落为简洁文本，已有显式保存的流式卡片与分步折叠保持不变', () => {
  const base = config()
  const f0: Record<string, unknown> = { ...base.rules.features[0] }
  delete f0.mode
  const f1: Record<string, unknown> = { ...base.rules.features[1], mode: '未知旧模式' }
  const fStream = {
    ...base.rules.features[0],
    key: 'keep-stream',
    bot: 'keep-stream',
    name: '保留流式',
    alias: 'stream',
    mode: '流式卡片' as const
  }
  const fFold = {
    ...base.rules.features[0],
    key: 'keep-fold',
    bot: 'keep-fold',
    name: '保留折叠',
    alias: 'fold',
    mode: '分步折叠' as const
  }

  const rawRules = {
    ...base.rules,
    features: [f0, f1, fStream, fFold]
  }

  const upgraded = upgradeRules(rawRules) as { features: Array<{ key: string; mode: string }> }
  assert.equal(upgraded.features[0].mode, '简洁文本', 'Missing mode must normalize to 简洁文本')
  assert.equal(upgraded.features[1].mode, '简洁文本', 'Invalid mode must normalize to 简洁文本')
  assert.equal(upgraded.features[2].mode, '流式卡片', 'Explicit 流式卡片 must remain unchanged')
  assert.equal(upgraded.features[3].mode, '分步折叠', 'Explicit 分步折叠 must remain unchanged')

  const validated = validate(rawRules)
  assert.equal(validated.features[0].mode, '简洁文本')
  assert.equal(validated.features[1].mode, '简洁文本')
  assert.equal(validated.features[2].mode, '流式卡片')
  assert.equal(validated.features[3].mode, '分步折叠')

  const legacyState = structuredClone(base)
  ;(legacyState.rules.features as unknown[]) = [f0, f1, fStream, fFold]
  const migrated = migrateLegacyState(legacyState)
  assert.equal(migrated.rules.features[0].mode, '简洁文本')
  assert.equal(migrated.rules.features[1].mode, '简洁文本')
  assert.equal(migrated.rules.features[2].mode, '流式卡片')
  assert.equal(migrated.rules.features[3].mode, '分步折叠')
})

test('3. 简洁文本模式（含缺失 mode 运行时兜底）跳过进度卡与 CardKit，直接新发话题消息', async () => {
  // 3a. 群聊显式简洁文本模式
  {
    const s = config()
    s.rules.features[0].mode = '简洁文本'
    s.grants = ['cardkit:card:write']
    const f = fixture(s)
    let cardkitUsed = false
    f.io.cardkit = {
      create: async () => {
        cardkitUsed = true
        return 'ck_should_not_use'
      },
      attach: async () => {
        cardkitUsed = true
        return { id: 'm_ck', thread: 'th_ck' }
      },
      update: async () => {
        cardkitUsed = true
      },
      close: async () => {
        cardkitUsed = true
      }
    }
    f.bot.status = { answer: '核对完毕：营收增长 **12.4%**。' }
    await f.engine.receive(incoming({ text: '帮我核对营收数据' }))
    await f.ticks(3)

    assert.equal(cardkitUsed, false, '简洁文本 mode must never call CardKit')
    assert.equal(f.io.edits.length, 0, '简洁文本 mode must skip progress card and never patch')
    assert.equal(f.io.sends.length, 1, '简洁文本 mode must send exactly one final topic reply')
    assert.equal(typeof f.io.sends[0].body, 'string', 'Final topic reply must be plain/markdown text string')
    assert.equal(f.io.sends[0].body, '核对完毕：营收增长 **12.4%**。')
  }

  // 3b. 运行时缺失 mode 时兜底为简洁文本，同样跳过进度卡直接新发话题消息
  {
    const s = config()
    delete (s.rules.features[0] as Record<string, unknown>).mode
    const f = fixture(s)
    f.bot.status = { answer: '兜底简洁文本已送达。' }
    await f.engine.receive(incoming({ text: '验证默认兜底' }))
    await f.ticks(3)

    assert.equal(f.io.edits.length, 0, 'Missing mode fallback must skip progress card')
    assert.equal(f.io.sends.length, 1, 'Missing mode fallback must send one final topic message')
    assert.equal(f.io.sends[0].body, '兜底简洁文本已送达。')
  }

  // 3c. 私聊连续复用模式 + 简洁文本：跳过进度卡，直接在主消息流发出最终文本
  {
    const s = config()
    s.rules.features[0].mode = '简洁文本'
    s.rules.features[0].dmSessionMode = 'reuse'
    const f = fixture(s)
    f.bot.status = { answer: '私聊简洁文本直发完成。' }
    await f.engine.receive(incoming({ dm: true, room: 'oc_dm_simple', text: '私聊提问' }))
    await f.ticks(3)

    assert.equal(f.io.edits.length, 0, 'DM 简洁文本 must skip progress card')
    assert.equal(f.io.sends.length, 0, 'DM reuse mode must not open a Feishu thread')
    assert.equal(f.io.chatSends.length, 1, 'DM reuse + 简洁文本 must send one direct message')
    assert.equal(f.io.chatSends[0].body, '私聊简洁文本直发完成。')
  }
})
