import test from 'node:test'
import assert from 'node:assert/strict'
import { Store } from '../src/store'
import { Engine } from '../src/engine'
import { config, fixture, incoming, Bot, IO } from './fixture'

test('P2: 显式 @ 与私聊命中无权限/关闭/全部暂停/未知别名时回复清晰提示，且绝不调用 Bot', async () => {
  // 1. 私聊已关闭（默认 reuse 模式下走私聊 chat_id 直发提示，不走 reply_in_thread）
  {
    const s = config()
    s.rules.features.forEach((f) => (f.dm = false))
    const f = fixture(s)
    await f.engine.receive(incoming({ dm: true, at: false, text: '你好' }))
    await f.ticks(2)
    assert.equal(f.bot.calls.length, 0)
    assert.equal(f.io.sends.length, 0)
    assert.equal(f.io.chatSends.length, 1)
    assert(String(f.io.chatSends[0].body).includes('未开启私聊响应'))
  }

  // 2. 群内 @ 已关闭
  {
    const s = config()
    s.rules.features.forEach((f) => (f.groupAt = false))
    const f = fixture(s)
    await f.engine.receive(incoming({ dm: false, at: true, text: '你好' }))
    await f.ticks(2)
    assert.equal(f.bot.calls.length, 0)
    assert.equal(f.io.sends.length, 1)
    assert(String(f.io.sends[0].body).includes('未开启群内 @ 响应'))
  }

  // 3. 当前群不在允许范围内
  {
    const s = config()
    s.rules.features.forEach((f) => (f.groups = ['other_group']))
    const f = fixture(s)
    await f.engine.receive(incoming({ room: 'project', dm: false, at: true, text: '你好' }))
    await f.ticks(2)
    assert.equal(f.bot.calls.length, 0)
    assert.equal(f.io.sends.length, 1)
    assert(String(f.io.sends[0].body).includes('当前群未在允许的群范围内'))
  }

  // 4. 成员不在允许人员范围内（owner_only 群内 @ + owner_and_group_members 非主人私聊）
  {
    const s = config()
    s.rules.features.forEach((f) => (f.memberAccessMode = 'owner_only'))
    const f = fixture(s)
    await f.engine.receive(incoming({ actor: 'outsider', dm: false, at: true, text: '你好' }))
    await f.ticks(2)
    assert.equal(f.bot.calls.length, 0)
    assert.equal(f.io.sends.length, 1)
    assert(String(f.io.sends[0].body).includes('不在允许人员范围内'))
  }
  {
    const s = config()
    s.rules.features.forEach((f) => (f.memberAccessMode = 'owner_and_group_members'))
    const f = fixture(s)
    await f.engine.receive(incoming({ actor: 'outsider', dm: true, at: false, text: '私聊测试' }))
    await f.ticks(2)
    assert.equal(f.bot.calls.length, 0)
    assert.equal(f.io.sends.length, 0)
    assert.equal(f.io.chatSends.length, 1)
    assert(String(f.io.chatSends[0].body).includes('私聊仅对已配对主人或白名单成员开放'))
  }

  // 5. 全部绑定 Bot 均在插件内暂停
  {
    const s = config()
    s.rules.features.forEach((f) => (f.enabled = false))
    const f = fixture(s)
    await f.engine.receive(incoming({ dm: false, at: true, text: '你好' }))
    await f.ticks(2)
    assert.equal(f.bot.calls.length, 0)
    assert.equal(f.io.sends.length, 1)
    assert(String(f.io.sends[0].body).includes('已全部暂停'))
  }

  // 6. 显式未知别名：列出公开可用别名，不泄露私有 Bot 别名
  {
    const s = config()
    s.rules.features[1].public = false // sales is private
    const f = fixture(s)
    await f.engine.receive(incoming({ dm: false, at: true, text: '/no_such_alias 你好' }))
    await f.ticks(2)
    assert.equal(f.bot.calls.length, 0)
    assert.equal(f.io.sends.length, 1)
    const body = String(f.io.sends[0].body)
    assert(body.includes('未找到可用别名 /no_such_alias'), body)
    assert(body.includes('/画像（商品画像）'), body)
    assert(!body.includes('/销量'), 'Must not leak private bot alias: ' + body)
  }

  // 7. 显式指定已暂停的别名
  {
    const s = config()
    s.rules.features[1].enabled = false
    const f = fixture(s)
    await f.engine.receive(incoming({ dm: false, at: true, text: '/销量 查数据' }))
    await f.ticks(2)
    assert.equal(f.bot.calls.length, 0)
    assert.equal(f.io.sends.length, 1)
    assert(String(f.io.sends[0].body).includes('指定的 Bot「销量预测」（/销量）已暂停'))
  }

  // 8. 已绑定话题对应的 Bot 被暂停后，话题内追问给出提示
  {
    const f = fixture()
    const first = incoming({ id: 'm_topic_1', text: '首问' })
    await f.engine.receive(first)
    await f.ticks(2)
    const th = f.io.sends[0].thread!
    f.state().rules.features[0].enabled = false
    await f.engine.receive(
      incoming({ id: 'm_topic_2', root: first.id, parent: first.id, thread: th, at: false, text: '继续问' })
    )
    await f.ticks(2)
    const last = String(f.io.sends.at(-1)?.body || '')
    assert(last.includes('该话题对应的 Bot「商品画像」已暂停'), last)
  }
})

test('P2: 群内非 @ 普通消息仍保持静默；同用户同原因 30s 冷却防刷屏', async () => {
  let now = 1_700_000_000_000
  const s = config()
  s.rules.features.forEach((f) => (f.memberAccessMode = 'owner_only'))
  const db = new Store(s, async () => {})
  const bot = new Bot()
  const io = new IO()
  const engine = new Engine(db, bot, io, undefined, undefined, () => now)

  // Non-@ chatter in group MUST stay completely silent
  await engine.receive(incoming({ actor: 'outsider', dm: false, at: false, time: now, text: '群里普通聊天' }))
  assert.equal(io.sends.length, 0)

  // Explicit @ triggers 1 denial hint
  await engine.receive(incoming({ actor: 'outsider', dm: false, at: true, time: now, text: '第一次@' }))
  assert.equal(io.sends.length, 1)

  // Repeated @ within 30s cooldown is silently suppressed to prevent spam
  now += 5000
  await engine.receive(incoming({ actor: 'outsider', dm: false, at: true, time: now, text: '5秒后再次@' }))
  assert.equal(io.sends.length, 1)

  // After 30s cooldown expires, replies again
  now += 31_000
  await engine.receive(incoming({ actor: 'outsider', dm: false, at: true, time: now, text: '36秒后再次@' }))
  assert.equal(io.sends.length, 2)
})
