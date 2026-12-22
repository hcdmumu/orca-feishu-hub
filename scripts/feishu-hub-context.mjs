#!/usr/bin/env node
import { createConnection } from 'node:net'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

function usage() {
  return [
    '用法：',
    '  feishu-hub-context history --chat <oc_xxx> [--thread <omt_xxx>] [--before <om_xxx|ts>] [--limit 15] [--app <name>] [--ipc-dir <dir>] [--json]',
    '  feishu-hub-context download --message <om_xxx> [--key <file_key>] [--index <n>] [--type image|file] [--app <name>] [--ipc-dir <dir>] [--json]',
    '',
    '选项：',
    '  --chat <oc_xxx>         history 子命令：群聊或私聊 chat_id',
    '  --thread <omt_xxx>      history 子命令：可选，按飞书话题拉取（不传则拉群主线）',
    '  --before <om_xxx|ts>    history 翻页游标：支持消息 ID（om_xxx）或时间戳（秒/毫秒），取上一页 nextBefore',
    '  --limit <1..50>         history 返回条数上限（默认 15，最大 50）',
    '  --message <om_xxx>      download 子命令：包含附件的消息 ID（无需传 --chat）',
    '  --key <file_key>        download 可选：指定附件资源键（单附件消息可省略）',
    '  --index <n>             download 可选：多附件消息按 1-based 序号下载',
    '  --type <image|file>     download 可选：显式指定附件类型',
    '  --app <name|app_id>     可选：指定在线机器人名称、别名或 app_id（不传则自动路由）',
    '  --ipc-dir <dir>         可选：覆盖 IPC 目录（默认读 FEISHU_HUB_IPC_DIR 或 ~/Library/Application Support/orca/feishu-hub）',
    '  --json                  可选：以 JSON 格式输出结果（默认输出紧凑文本以节省 token）',
    '  -h, --help              显示帮助'
  ].join('\n')
}

function parseArgs(argv) {
  const opts = {
    command: '',
    help: false,
    json: false,
    chat: '',
    thread: '',
    before: '',
    limit: '',
    message: '',
    key: '',
    index: '',
    type: '',
    app: '',
    ipcDir: ''
  }
  let i = 0
  if (argv[0] && !argv[0].startsWith('-')) {
    opts.command = argv[0]
    i = 1
  }
  for (; i < argv.length; i++) {
    const arg = argv[i]
    const next = () => {
      if (i + 1 >= argv.length) throw Error('参数缺少值：' + arg)
      return argv[++i]
    }
    if (arg === '-h' || arg === '--help') opts.help = true
    else if (arg === '--json') opts.json = true
    else if (arg === '--chat') opts.chat = next()
    else if (arg === '--thread') opts.thread = next()
    else if (arg === '--before') opts.before = next()
    else if (arg === '--limit') opts.limit = next()
    else if (arg === '--message') opts.message = next()
    else if (arg === '--key') opts.key = next()
    else if (arg === '--index') opts.index = next()
    else if (arg === '--type') opts.type = next()
    else if (arg === '--app') opts.app = next()
    else if (arg === '--ipc-dir') opts.ipcDir = next()
    else throw Error('未知参数：' + arg)
  }
  return opts
}

function resolveDir(override) {
  const chosen = override || process.env.FEISHU_HUB_IPC_DIR
  if (chosen && chosen.trim()) return chosen.trim()
  return join(homedir(), 'Library', 'Application Support', 'orca', 'feishu-hub')
}

function sendIpc(sockPath, payload) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(sockPath)
    let buf = ''
    let settled = false
    const done = (err, value) => {
      if (settled) return
      settled = true
      socket.destroy()
      if (err) reject(err)
      else resolve(value)
    }
    socket.setTimeout(30_000)
    socket.once('timeout', () => done(Error('连接 Feishu Hub 本地桥接超时')))
    socket.once('error', (err) => done(Error('无法连接 Feishu Hub 本地桥接：' + err.message)))
    socket.once('connect', () => {
      socket.write(JSON.stringify(payload) + '\n')
    })
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      const nl = buf.indexOf('\n')
      if (nl !== -1) {
        try {
          done(null, JSON.parse(buf.slice(0, nl)))
        } catch {
          done(Error('收到无效 JSON 响应'))
        }
      }
    })
    socket.on('end', () => {
      if (!settled) {
        const trimmed = buf.trim()
        if (!trimmed) done(Error('Feishu Hub 本地桥接未返回响应'))
        else {
          try {
            done(null, JSON.parse(trimmed))
          } catch {
            done(Error('收到无效 JSON 响应'))
          }
        }
      }
    })
  })
}

function formatCompact(command, res) {
  if (command === 'history') {
    const meta = [
      'chat=' + (res.chat || ''),
      ...(res.thread ? ['thread=' + res.thread] : []),
      'count=' + Number(res.count || 0),
      ...(res.nextBefore ? ['nextBefore=' + res.nextBefore] : []),
      ...(res.hasMore ? ['hasMore=true'] : [])
    ].join(' ')
    return [`[补读结果 ${meta}]`, String(res.text || '')].join('\n')
  }
  const lines = [
    `[已下载附件 message=${res.message} name=${res.name} type=${res.ext} bytes=${res.bytes}]`,
    `path: ${res.path}`
  ]
  if (res.previewPath) lines.push(`preview: ${res.previewPath}`)
  return lines.join('\n')
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help || !opts.command) {
    console.log(usage())
    if (!opts.help) process.exitCode = 1
    return
  }
  const dir = resolveDir(opts.ipcDir)
  const tokenPath = join(dir, 'ipc.token')
  const sockPath = join(dir, 'ipc.sock')
  let ipcToken = ''
  try {
    ipcToken = readFileSync(tokenPath, 'utf8').trim()
  } catch {
    throw Error('未找到本地桥接凭证（请确认 Feishu Hub 插件已在 Orca 中运行）：' + tokenPath)
  }

  let payload
  if (opts.command === 'history') {
    if (!opts.chat) throw Error('缺少必要参数：--chat <oc_xxx>')
    payload = {
      token: ipcToken,
      action: 'read_history',
      chat: opts.chat,
      ...(opts.thread ? { thread: opts.thread } : {}),
      ...(opts.before ? { before: opts.before } : {}),
      ...(opts.limit ? { limit: Number(opts.limit) } : {}),
      ...(opts.app ? { app: opts.app } : {})
    }
  } else if (opts.command === 'download') {
    if (!opts.message) throw Error('缺少必要参数：--message <om_xxx>')
    payload = {
      token: ipcToken,
      action: 'download_resource',
      message: opts.message,
      ...(opts.key ? { key: opts.key } : {}),
      ...(opts.index ? { index: Number(opts.index) } : {}),
      ...(opts.type ? { type: opts.type } : {}),
      ...(opts.app ? { app: opts.app } : {})
    }
  } else {
    throw Error('未知子命令：' + opts.command + '（支持 history 或 download）')
  }

  const res = await sendIpc(sockPath, payload)
  if (opts.json) {
    console.log(JSON.stringify(res, null, 2))
    if (!res?.ok) process.exitCode = 1
    return
  }
  if (!res?.ok) {
    console.error('[补读失败] ' + (res?.error || '未知错误'))
    process.exitCode = 1
    return
  }
  console.log(formatCompact(opts.command, res))
}

main().catch((err) => {
  const message = err instanceof Error ? err.message : String(err)
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({ ok: false, error: message }))
  } else {
    console.error('[补读失败] ' + message)
  }
  process.exitCode = 1
})
