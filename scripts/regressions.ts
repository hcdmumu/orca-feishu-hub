import { NativeBots, marker } from '../src/orca'
import { parseMessage } from '../src/feishu'
import { fixture, incoming, question } from '../tests/fixture'
import { uid, type Topic, type Job } from '../src/model'

const job = { id: uid(), input: incoming() } as Job
const topic = { bot: 'sample', chat: 'child' } as Topic
const prefix = '[' + marker(job.id) + '] '
let body = ''
const bot = new NativeBots(async (args) => {
  if (args[1] === 'list') return { bots: [{ id: topic.bot }] }
  if (args[1] === 'chats') return { chats: [{ id: topic.chat, home: false, closed: false }] }
  if (args[1] === 'read')
    return {
      kind: 'chat',
      orcaSessionId: topic.chat,
      state: 'done',
      entries: [{ kind: 'message', role: 'assistant', text: prefix + body }]
    }
  throw Error('unexpected command')
})
const outputs = []
for (const sample of [
  '样例 FT-19ADBA76-B',
  '代号：测试，测试编号：FT-720A61FA-A',
  '纯中文对照',
  marker(job.id)
]) {
  body = sample
  try {
    const p = await bot.poll(topic, job)
    outputs.push(p.answer === body ? 'returned' : 'unconfirmed')
  } catch {
    outputs.push('held')
  }
}
const mixed = parseMessage(
  {
    msg_type: 'post',
    body: {
      content: JSON.stringify({
        content: [[{ tag: 'img', image_key: 'img_sample' }]],
        files: [{ file_key: 'file_sample', file_name: 'sample.csv', is_folder: false }]
      })
    }
  },
  '',
  'demo'
)
const f = fixture()
f.state().rules.relay = true
await f.engine.receive(incoming())
await f.ticks()
f.jobs()[0].start -= 6000
f.bot.status = { phase: 'Bot 正在处理' }
await f.ticks()
f.bot.status = { question }
await f.ticks()
console.log(
  JSON.stringify(
    {
      source: 'synthetic matched shape, isolated I/O',
      shortCodeA: outputs[0],
      shortCodeB: outputs[1],
      chineseControl: outputs[2],
      embeddedInternalMarker: outputs[3],
      post: mixed.files.map((f) => f.kind),
      questionState: f.jobs()[0].stage,
      priorProgressStillProcessing: JSON.stringify(f.io.edits.at(-1)).includes('Bot 正在处理')
    },
    null,
    2
  )
)
