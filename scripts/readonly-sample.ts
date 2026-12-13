/** Opt-in. Feed a private JSON document on stdin in an explicitly authorized test window.
 * The document is never saved. Only the two named messages and their own structured
 * media may pass the read gate. Never run as a part of build, CI, or the normal suite. */
import { readFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve, sep } from 'node:path'
import { context, clean, folder } from '../src/context'
import { uid, type Incoming, type Job, type Topic, type Resource } from '../src/model'
import { fromBus, ProfileClient, localProfile, type ProfileRun } from '../src/profile'
import { parseMessage } from '../src/feishu'
function must(x: unknown): asserts x {
  if (!x) throw Error()
}
let phase = 'input'
async function main() {
  let buffer = ''
  for await (const chunk of process.stdin) buffer += chunk
  const { app, profile, room, ids, expected } = JSON.parse(buffer)
  must(
    resolve(tmpdir()).startsWith(process.cwd() + sep) &&
      typeof profile === 'string' &&
      /^[\w-]+$/.test(profile)
  )
  must(
    Array.isArray(ids) &&
      new Set(ids).size === 2 &&
      ids.length === 2 &&
      ids.every((x) => /^om_[\w-]+$/.test(x))
  )
  must(
    typeof app === 'string' &&
      app.startsWith('cli_') &&
      typeof room === 'string' &&
      room.startsWith('oc_')
  )
  must(Array.isArray(expected) && expected.length === 3)
  const base = '/open-apis/im/v1/messages/'
  const cache = new Map<string, any>(),
    approved = new Map<string, string>()
  const call: ProfileRun = async (args, input, cwd) => {
    must(input === undefined && args[args.indexOf('--profile') + 1] === profile)
    if (args[0] === 'auth') {
      must(args[1] === 'status' && !args.includes('--verify'))
      const r = await localProfile(args)
      must(r.appId === app && r.brand === 'feishu')
      return { appId: r.appId, brand: r.brand }
    }
    must(args[0] === 'api' && args[1] === 'GET' && args[args.indexOf('--as') + 1] === 'bot')
    const path = args[2]
    if (ids.some((id) => path === base + id)) {
      if (!cache.has(path)) {
        const result = await localProfile(args)
        const v = result.data?.items?.[0]
        must(
          result.ok === true &&
            result.identity === 'bot' &&
            result.data.items.length === 1 &&
            v?.chat_id === room &&
            base + v.message_id === path &&
            v.sender?.id &&
            !v.deleted
        )
        for (const f of parseMessage(v, '', app).files)
          approved.set(path + '/resources/' + f.key, f.kind)
        cache.set(path, result)
      }
      return cache.get(path)
    }
    must(
      approved.has(path) && approved.get(path) === JSON.parse(args[args.indexOf('--params') + 1]).type
    )
    must(args[args.indexOf('--output') + 1] === 'media.bin' && cwd?.startsWith(tmpdir()))
    return localProfile(args, input, cwd)
  }
  const client = new ProfileClient({ name: profile, group: '', room, callbacks: false }, app, call)
  const samples = []
  for (const id of ids) {
    phase = 'app-match'
    await call(['auth', 'status', '--json', '--profile', profile])
    phase = 'read-message'
    const item = (await call(['api', 'GET', base + id, '--profile', profile, '--as', 'bot'])).data
      .items[0]
    const post = item.msg_type === 'post'
    must(post || item.msg_type === 'file')
    phase = post ? 'post-normalization' : 'file-normalization'
    const identity = {
      app,
      owner: item.sender.id,
      tenant: item.sender.tenant_key || 'isolated',
      name: '',
      self: ''
    }
    const m = fromBus(
      {
        type: 'im.message.receive_v1',
        event_id: uid(),
        message_id: id,
        chat_id: room,
        sender_type: 'user',
        sender_id: item.sender.id,
        chat_type: 'group',
        message_type: item.msg_type,
        thread_id: item.thread_id,
        root_id: item.root_id,
        reply_to: item.parent_id,
        create_time: item.create_time,
        content: ''
      },
      identity,
      room
    ) as Incoming
    const hydrated = await client.hydrate(m)
    must(hydrated.files.length === (post ? 2 : 1))
    const j: Job = { id: uid(), stage: 'queued', start: Date.now(), topic: 'test', input: m }
    const t = { room, dm: false, seen: [], cursor: 0 } as unknown as Topic
    let destroyed = false
    try {
      // Deliberately deny parents, history, CLI writes and real Bot execution.
      phase = post ? 'post-resource' : 'file-resource'
      const only = {
        hydrate: async (msg: Incoming) => {
          must(msg.id === id)
          return client.hydrate(msg)
        },
        file: async (mid: string, f: Resource) => {
          must(mid === id)
          return client.file(mid, f)
        },
        read: async () => [],
        history: async () => [],
        react: async () => {
          throw Error()
        },
        reply: async () => {
          throw Error()
        },
        patch: async () => {
          throw Error()
        }
      }
      const data = await context(only, t, j, 0, () => {
        must(!destroyed)
      })
      const block = data.prompt.match(/\[附件\]\n([\s\S]*?)(?:\n\n|$)/)
      must(block)
      const paths: string[] = block[1]
        .split('\n')
        .map((line) => line.replace(/^- /, '').trim())
        .filter(Boolean)
      must(paths.length >= hydrated.files.length && paths.every((p) => p.startsWith(folder(j.id) + sep)))
      const csv = paths.find((p) => p.endsWith('.csv'))
      must(csv)
      const bytes = await readFile(csv)
      must(bytes.length > 0 && expected.every((value) => bytes.toString('utf8').includes(value)))
      const image = paths.find((p) => /\.(png|jpg|gif|webp)$/i.test(p) && !p.endsWith('.preview.png'))
      if (post) must(image && (await stat(image)).size > 0)
      for (const f of hydrated.files) must(!data.prompt.includes(f.key))
      samples.push({
        type: item.msg_type,
        sourceMatches: true,
        normalized: hydrated.files.map((x) => x.kind).sort(),
        imageReadable: post ? true : null,
        csvReadable: true,
        expectedChecksPassed: 3,
        promptContainsAllOriginals: true
      })
    } finally {
      destroyed = true
      await clean(j.id)
      must(
        !(await stat(folder(j.id)).then(
          () => true,
          () => false
        ))
      )
    }
  }
  must(samples.some((s) => s.type === 'post') && samples.some((s) => s.type === 'file'))
  console.log(
    JSON.stringify(
      {
        version: '2.3.0-rc.2',
        source: '只读两条已授权的真实合成测试消息，事件封装为本地回放',
        samples,
        verifiedAppAndGroup: true,
        context: '实际 context() 在内存中生成输入，未发送给模型',
        temporaryFilesRemoved: true,
        eventsStarted: 0,
        botCalls: 0,
        externalWrites: 0
      },
      null,
      2
    )
  )
}
main().catch(() => {
  console.error('Sample verification stopped at ' + phase)
  process.exitCode = 1
})
