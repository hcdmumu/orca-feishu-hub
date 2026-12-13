import { Feishu } from '../src/feishu'
import { mkdirSync, writeFileSync } from 'node:fs'
import { modes } from '../src/model'
import { fixture, incoming, pressed, question } from '../tests/fixture'
const digest: Record<string, unknown> = {
  source: '本地生产路由与卡片构建器，测试传输层捕获。没有向飞书发送或在飞书客户端渲染。'
}
for (const mode of modes) {
  const f = fixture()
  f.state().rules.features[0].mode = mode
  await f.engine.receive(incoming())
  await f.ticks()
  f.jobs()[0].start -= 6000
  f.bot.status = { phase: 'Bot 正在处理' }
  await f.ticks()
  f.bot.status = { answer: '本周样例数据已核对。' }
  await f.ticks()
  digest[mode] = { reply: f.io.sends.map((x) => x.body), patch: f.io.edits.map((x) => x.body) }
}
const actions: any[] = []
const api = new Feishu('demo', 'test', async (u, i) => {
  const url = new URL(String(u))
  if (url.pathname.includes('access_token'))
    return Response.json({ code: 0, tenant_access_token: 'fixture', expire: 3600 })
  const payload = JSON.parse(String(i?.body))
  delete payload.uuid
  actions.push({ method: i?.method, endpoint: url.pathname, payload })
  return Response.json({
    code: 0,
    data: { card_id: 'sample', message_id: 'example', chat_id: 'project' }
  })
})
const kit = api.cardkit
const id = await kit.create('销量预测 · 话题 1', '已接收')
await kit.attach(incoming({ id: 'question' }), id, 'sample')
await kit.update(id, 1, '正在检查数据')
await kit.update(id, 2, '本周已按相同统计范围核对。')
await kit.close(id, 3)
digest['CardKit HTTP 请求样本'] = actions
const q = fixture()
q.state().rules.people = ['colleague']
q.state().rules.relay = true
q.bot.status = {
  question: {
    ...question,
    decisions: [
      ...question.decisions,
      { prompt: '需要哪几项？', multi: true, options: ['趋势', '对比'] }
    ]
  }
}
await q.engine.receive(incoming())
await q.ticks(2)
const ticket = q.cards()[0]
await q.engine.submit(pressed(ticket, { actor: 'colleague', form: { pick0: '0', pick1: ['0', '1'] } }))
await q.ticks()
digest['同群代答'] = {
  reply: q.io.sends.at(-1)?.body,
  patch: q.io.edits.find((x) => x.id === ticket.card)?.body,
  progress: q.io.edits.filter((x) => x.id !== ticket.card).map((x) => x.body),
  answers: q.bot.answers
}
const choice = fixture()
choice.state().rules.fallback = ''
await choice.engine.receive(incoming())
digest['冲突选择'] = choice.io.sends[0].body
mkdirSync('evidence/2.3.0-rc.2', { recursive: true })
writeFileSync(
  'evidence/2.3.0-rc.2/cards.json',
  JSON.stringify(digest, (k, v) => (k === 'token' ? '（已隐去）' : v), 2) + '\n'
)
