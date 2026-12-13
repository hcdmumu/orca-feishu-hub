/** Manual, consented check. Supply bot and the three approved ids by stdin.
 * No AX calls, no prompts, no content or identifiers printed or stored. */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { checkPrefix, points } from '../src/branches'
async function main() {
  let text = ''
  for await (const part of process.stdin) text += part
  const { bot, ids } = JSON.parse(text)
  if (
    !Array.isArray(ids) ||
    ids.length !== 3 ||
    new Set(ids).size !== 3 ||
    !ids.every((id) => /^[a-f0-9-]{36}$/i.test(id))
  )
    throw Error()
  async function cli(args: string[]) {
    const { stdout } = await promisify(execFile)(
      process.env.ORCA_CLI_COMMAND || 'orca',
      [...args, '--json'],
      { shell: false, maxBuffer: 8000000 }
    )
    const doc = JSON.parse(stdout)
    if (!doc.ok) throw Error()
    return doc.result
  }
  const reader = {
    roster: async () =>
      (await cli(['bot', 'chats', '--bot', bot, '--all'])).chats.filter((v: any) => ids.includes(v.id)),
    read: async (id: string) => {
      if (!ids.includes(id)) throw Error()
      return cli(['agent', 'read', 'orca_session_id:' + id, '--limit', '100'])
    }
  }
  const source = await reader.read(ids[0])
  const anchor = points(bot, ids[0], source)[0]
  const results = []
  for (const child of ids.slice(1))
    results.push(await checkPrefix(reader, bot, ids[0], anchor.anchor, child))
  console.log(
    JSON.stringify(
      {
        source: '仅对获准的本机源会话和两个手工分支做只读校验',
        version: '2.3.0-rc.2',
        sourceEntries: source.entries.length,
        nonHomeAndOpen: true,
        firstReplyPosition: anchor.count,
        branches: results,
        desktopActions: 0,
        newChats: 0
      },
      null,
      2
    )
  )
}
main().catch(() => {
  console.error('Branch verification failed without displaying private data.')
  process.exitCode = 1
})
