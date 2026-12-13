import { hash, requireThat, historicalText, type Chat } from './model'

type Turn = { kind: 'message'; role: 'user' | 'assistant'; text: string }
type History = {
  kind: string
  state?: string
  orcaSessionId: string
  limited?: boolean
  entries: unknown[]
}
type Reader = { roster: () => Promise<Chat[]>; read: (id: string) => Promise<History> }

// A desktop AX element index has no immutable Chat/reply precondition. Only inspect
// existing chats. Never open, focus or mutate the desktop to manufacture a fork.
export function transcript(view: History, chat: string, prefixOnly = false): Turn[] {
  requireThat(
    view.kind === 'chat' &&
      view.orcaSessionId === chat &&
      view.state === 'done' &&
      view.limited === false &&
      Array.isArray(view.entries) &&
      view.entries.length > 0,
    '会话未结束、已截断或归属不明，请重新选择'
  )
  // A later tool run does not invalidate an earlier fully visible prefix. No
  // candidate may extend into a tool, approval, partial message or hidden row.
  const next = view.entries.findIndex(
    (e: any) =>
      e?.kind !== 'message' ||
      !['assistant', 'user'].includes(e.role) ||
      e.shortened ||
      typeof e.text !== 'string' ||
      !e.text.trim()
  )
  const limit = prefixOnly && next !== -1 ? next : view.entries.length
  const rows = view.entries.slice(0, limit).map((raw: any) => {
    requireThat(
      raw?.kind === 'message' &&
        ['user', 'assistant'].includes(raw.role) &&
        !raw.shortened &&
        typeof raw.text === 'string' &&
        raw.text.trim(),
      '存在不完整、工具或审批记录，无法核实分支'
    )
    return { kind: raw.kind, role: raw.role, text: raw.text } as Turn
  })
  requireThat(
    rows[0]?.role === 'user' && (prefixOnly || rows.at(-1)?.role === 'assistant'),
    '未取得完整问答，请重新选择'
  )
  return rows
}
export function points(bot: string, chat: string, view: History) {
  const rows = transcript(view, chat, true)
  return rows.flatMap((row, i) =>
    row.role === 'assistant'
      ? [
          {
            anchor: hash('prefix-v1', bot, chat, rows.slice(0, i + 1)),
            count: i + 1,
            preview:
              '第 ' +
              (i + 1) +
              ' 条 · ' +
              (historicalText(row.text) ? row.text.slice(0, 115) : '回复内容已隐藏'),
            date: new Date().toISOString().slice(0, 10)
          }
        ]
      : []
  )
}
export async function checkPrefix(
  reader: Reader,
  bot: string,
  source: string,
  anchor: string,
  child: string
) {
  requireThat(!!bot && !!source && !!child && source !== child, '分支须与源会话不同')
  const membership = async () => {
    const roster = await reader.roster()
    for (const id of [source, child]) {
      const matches = roster.filter((c) => c.id === id)
      requireThat(
        matches.length === 1 && matches[0].home === false && matches[0].closed === false,
        '分支或源会话归属不唯一、为主会话或已关闭'
      )
    }
  }
  await membership()
  const before = await reader.read(source)
  const rows = transcript(before, source, true)
  const point = points(bot, source, before).find((p) => p.anchor === anchor)
  requireThat(point, '指定回复已改变，请从桌面重新核实分支')
  const first = transcript(await reader.read(child), child)
  requireThat(
    first.length === point.count && hash(first) === hash(rows.slice(0, point.count)),
    '分支未精确止于指定回复，或问答前缀不一致'
  )
  const after = await reader.read(source)
  transcript(after, source, true)
  requireThat(
    hash(before.entries) === hash(after.entries) &&
      hash(first) === hash(transcript(await reader.read(child), child)),
    '核对期间会话已变化，未导入'
  )
  await membership()
  return { entries: point.count, matched: true }
}
