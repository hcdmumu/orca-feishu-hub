// This executable exists only in a disposable fixture directory.
import {
  appendFileSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  existsSync,
  unlinkSync
} from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'
const root = process.env.TOPICS_SIM
assert(root && root.includes('/.work/link-test-'))
const file = (k) => join(root, k)
const args = process.argv.slice(2)
const flag = (k) => args[args.indexOf('--' + k) + 1]
const log = (kind, data) =>
  appendFileSync(file('trace'), JSON.stringify({ at: Date.now(), kind, ...data }) + '\n')
const send = (result) => console.log(JSON.stringify({ ok: true, result }))
const input = async () => {
  let body = ''
  for await (const chunk of process.stdin) body += chunk
  return body
}
const roster = () =>
  readdirSync(root)
    .filter((f) => f.startsWith('chat-'))
    .map((f) => JSON.parse(readFileSync(file(f), 'utf8')))
if (args[0] === 'lark') {
  const name = flag('profile')
  assert(['C', 'D', 'E'].includes(name))
  const app = 'cli_' + '0'.repeat(15) + name
  const pid = name === 'C' ? 501 : 502
  const eventKey = args[3]
  const reply = (data) => console.log(JSON.stringify({ ok: true, data }))
  const consumers = () =>
    readdirSync(root)
      .filter((x) => x.startsWith('owner-' + name + '-'))
      .map((k) => JSON.parse(readFileSync(file(k), 'utf8')))
  if (args[1] === 'auth') console.log(JSON.stringify({ appId: app, brand: 'feishu' }))
  else if (args[1] === 'event' && args[2] === 'status') {
    const running = existsSync(file('active-' + name))
    const rows = consumers()
    console.log(
      JSON.stringify({
        apps: [
          {
            app_id: app,
            running,
            status: running ? 'running' : 'not_running',
            pid: running ? pid : undefined,
            uptime_sec: 0,
            active_consumers: rows.length,
            consumers: rows
          }
        ]
      })
    )
  } else if (args[1] === 'event' && args[2] === 'stop') {
    assert.equal(flag('app-id'), app)
    assert.equal(consumers().length, 0)
    unlinkSync(file('active-' + name))
    log('lease-released', { name })
    console.log(JSON.stringify({ results: [{ app_id: app, pid, status: 'stopped' }] }))
  } else if (args[1] === 'event' && args[2] === 'consume') {
    assert.equal(flag('as'), 'bot')
    const key = file('owner-' + name + '-' + process.pid)
    writeFileSync(file('active-' + name), '1')
    writeFileSync(key, JSON.stringify({ pid: process.pid, event_key: eventKey }))
    log('cli-ready', { name, eventKey })
    const mailbox = file('input-' + name + '-' + eventKey)
    let offset = existsSync(mailbox) ? readFileSync(mailbox, 'utf8').length : 0
    const timer = setInterval(() => {
      if (!existsSync(mailbox)) return
      const text = readFileSync(mailbox, 'utf8')
      if (offset < text.length) process.stdout.write(text.slice(offset))
      offset = text.length
    }, 25)
    process.stdin.resume()
    process.stdin.on('end', () => {
      clearInterval(timer)
      unlinkSync(key)
      log('cli-eof', { name, eventKey })
    })
    console.error('[event] ready event_key=' + eventKey)
  } else if (args[1] === 'im' && args[2] === '+chat-search')
    reply({ chats: [{ name: '测试群', chat_id: 'shared' }] })
  else if (args[1] === 'im' && args[2] === '+chat-members-list')
    reply({ chat_id: 'shared', bots: [{ app_id: app, member_id: 'self' + name }] })
  else if (args[1] === 'api') {
    assert.equal(flag('as'), 'bot')
    const path = args[3]
    if (path.endsWith('/bot/v3/info'))
      reply({ open_id: 'self' + name, app_id: app, app_name: '模拟' + name })
    else if (path.endsWith('tenant/query')) reply({ tenant: { tenant_key: 'tenant' } })
    else if (path.endsWith('chats/shared')) reply({ chat_id: 'shared', name: '测试群' })
    else if (path.endsWith('/scopes')) reply({ scopes: [] })
    else if (path.endsWith('/reply')) {
      const body = JSON.parse(await input())
      const parsed = JSON.parse(body.content)
      const answer = body.msg_type === 'post' ? parsed.zh_cn?.content?.[0]?.[0]?.text || '' : parsed.text
      log('reply', { name, answer })
      assert(answer.startsWith('ack-' + name + '-'))
      reply({
        message_id: 'sent' + name + Date.now(),
        chat_id: 'shared',
        thread_id: 'thread' + path.split('/').at(-2)
      })
    } else if (path.endsWith('/reactions')) {
      log('reaction', { name })
      reply({})
    } else if (path.endsWith('/messages')) {
      log('history', { name })
      reply({ items: [] })
    } else throw Error('unexpected simulated API ' + path)
  } else throw Error('unexpected simulated CLI request')
} else if (args[0] === 'bot' && args[1] === 'list')
  send({
    bots: [
      { name: '同一助手', id: 'same' },
      { name: '其他助手', id: 'other' }
    ]
  })
else if (args[0] === 'bot' && args[1] === 'chats')
  send({
    chats: roster().map(({ id, title, tag, label }) => ({
      id,
      closed: false,
      home: false,
      title: title || '测试会话',
      lastSaid: '[' + tag + '] ack-' + label
    }))
  })
else if (args[0] === 'agent' && args[1] === 'wait')
  send({ status: 'done', outcome: 'success', turn: 'single', orcaSessionId: args[2] })
else if (args[0] === 'agent' && args[1] === 'read') {
  const id = args[2].split(':')[1],
    row = roster().find((r) => r.id === id)
  assert(row)
  send({
    kind: 'chat',
    orcaSessionId: id,
    state: 'done',
    entries: [{ kind: 'message', role: 'assistant', text: '[' + row.tag + '] ack-' + row.label }]
  })
} else if (args[0] === 'chat' && args[1] === 'rename') {
  const session = flag('session')
  const name = flag('name')
  assert(session && !session.startsWith('orca_session_id:'), 'chat rename session must be raw id')
  assert(
    name && !name.includes('plugin:feishu-topics') && !name.includes('FT-'),
    'chat rename name must be clean: ' + name
  )
  const row = roster().find((r) => r.id === session)
  if (row) writeFileSync(file(session), JSON.stringify({ ...row, title: name }))
  log('chat-rename', { session: session.slice(-6), name })
  send({ name, applied: true })
} else if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list')
  send({ items: [] })
else {
  const fresh = args[0] === 'orchestration' && args[1] === 'send'
  assert(fresh || (args[0] === 'agent' && args[1] === 'send'))
  const prompt = fresh ? await input() : args[3]
  const label = prompt.match(/ASK-([ABCD]-[a-z]+)/)?.[1],
    tag = prompt.match(/FT-[a-f0-9]{32}/)?.[0]
  assert(label && tag)
  const name = label[0]
  assert(!prompt.includes('FOREIGN'))
  if (label.endsWith('-media')) {
    assert(prompt.includes('history-' + name))
    const match = prompt.match(/\[附件\]\n([\s\S]*?)(?:\n\n|$)/)
    assert(match, 'missing [附件] section in media prompt')
    const files = match[1]
      .split('\n')
      .map((line) => line.replace(/^- /, '').trim())
      .filter(Boolean)
    assert.equal(files.length, 2)
    assert(
      files.every(
        (p) => p.startsWith(root + '/') && readFileSync(p).includes(Buffer.from('data-' + name))
      )
    )
  }
  const id = fresh ? 'chat-' + name + '-' + tag.slice(-10) : args[2].split(':')[1]
  if (fresh) assert.equal(flag('to'), 'bot:same')
  else assert(roster().some((row) => row.id === id && row.name === name))
  writeFileSync(file(id), JSON.stringify({ name, id, label, tag }))
  log(fresh ? 'new-chat' : 'continue', { name, label, chat: id.slice(-6) })
  if (fresh) {
    const subj = flag('subject')
    assert(!subj.includes('FT-') && !subj.includes('plugin:feishu-topics'), 'session title must be clean: ' + subj)
    assert(
      /^\S.{0,15} · \d{2}-\d{2} \d{2}:\d{2}(?: · .+)?$/.test(subj),
      'session title must be 姓名 · MM-DD HH:mm [· 任务摘要]: ' + subj
    )
    send({
      message: {
        id: 'simulated',
        subject: subj,
        from_handle: 'plugin:feishu-topics',
        to_handle: 'orca_session_id:' + id
      }
    })
  } else send({ status: 'accepted', receipt: { orcaSessionId: id, requestId: id } })
}
