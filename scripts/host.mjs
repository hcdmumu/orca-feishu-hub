import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
const cli = process.env.ORCA_CLI_COMMAND || 'orca'
const read = (args) => execFileSync(cli, args, { encoding: 'utf8', maxBuffer: 10_000_000 })
const call = (...args) => JSON.parse(read([...args, '--json'])).result
const fields = (o) => Object.keys(o || {}).sort()
const catalog = JSON.parse(read(['agent-context', '--json']))
const types = readFileSync('plugin/.orca/types/orca-host/index.d.ts', 'utf8')
const report = {
  version: read(['--version']).trim(),
  commands: catalog.commandCount,
  forkCommands: catalog.commands.filter((c) => /fork/i.test(c.usage)).map((c) => c.command),
  hostHasFork: /\bfork(?:From)?\b/i.test(types),
  commandsRun: types.match(/"commands.run": \{\s*params: \{ action: ([^}]+)/)?.[1],
  chatNew: read(['orchestration', 'send', '--help']).includes('--chat <id|new>'),
  conditionalVersion: read(['bot', 'item', 'set', '--help']).includes('--expected-version'),
  botWriteConstraint: read(['bot', 'item', 'set', '--help'])
    .split('\n')
    .find((x) => x.includes("Run from a bot's chat"))
    ?.trim(),
  replay: read(['orchestration', 'request-show', '--help'])
    .split('\n')
    .find((x) => x.includes('completed means'))
    ?.trim(),
  fixtures: '仅输出字段名，不输出真实内容与标识'
}
const bot = call('bot', 'list').bots.find((b) => !b.paused)
if (bot) {
  report.bot = fields(bot)
  const chat = call('bot', 'chats', '--bot', bot.id).chats.find((c) => !c.home && !c.closed)
  report.chat = fields(chat)
  const item = call('bot', 'item', 'list', '--bot', bot.id, '--limit', '1').items[0]
  if (item) {
    const detail = call('bot', 'item', 'show', String(item.number))
    report.item = fields(detail.item)
    report.event = fields(detail.events[0])
  }
}
console.log(JSON.stringify(report, null, 2))
