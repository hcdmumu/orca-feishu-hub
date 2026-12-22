#!/usr/bin/env node
import { createConnection } from 'node:net'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

function usage() {
  return [
    '用法：',
    '  feishu-hub-context.mjs history --token <scope_token> [--scope room|thread] [--before <cursor>] [--limit 15] [--ipc-dir <dir>] [--json]',
    '  feishu-hub-context.mjs download --token <scope_token> --handle <handle> [--ipc-dir <dir>] [--json]',
    '',
    '选项：',
    '  --token <scope_token>   当前轮签发的短效限域补读令牌（fhs_...）',
    '  --scope <room|thread>   history 子命令范围（默认 room）',
    '  --before <cursor>       history 翻页游标（毫秒时间戳，取上一页返回的 nextBefore）',
    '  --limit <1..30>         history 返回条数上限（默认 15，最大 30）',
    '  --handle <handle>       download 子命令的限域附件句柄（如 res_1）',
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
    scopeToken: '',
    scope: 'room',
    before: '',
    limit: '',
    handle: '',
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
    else if (arg === '--token') opts.scopeToken = next()
    else if (arg === '--scope') opts.scope = next()
    else if (arg === '--before') opts.before = next()
    else if (arg === '--limit') opts.limit = next()
    else if (arg === '--handle') opts.handle = next()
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
      'scope=' + (res.scope || 'room'),
      'count=' + Number(res.count || 0),
      ...(res.nextBefore !== undefined ? ['nextBefore=' + res.nextBefore] : []),
      ...(res.hasMore ? ['hasMore=true'] : [])
    ].join(' ')
    const lines = [`[补读结果 ${meta}]`, String(res.text || '')]
    return lines.join('\n')
  }
  const lines = [
    `[已下载附件 handle=${res.handle} name=${res.name} type=${res.ext} bytes=${res.bytes}]`,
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
    if (!opts.scopeToken) throw Error('缺少必要参数：--token <scope_token>')
    payload = {
      token: ipcToken,
      action: 'read_history',
      scopeToken: opts.scopeToken,
      scope: opts.scope || 'room',
      ...(opts.before ? { before: opts.before } : {}),
      ...(opts.limit ? { limit: Number(opts.limit) } : {})
    }
  } else if (opts.command === 'download') {
    if (!opts.scopeToken || !opts.handle) {
      throw Error('缺少必要参数：需要 --token <scope_token> 与 --handle <handle>')
    }
    payload = {
      token: ipcToken,
      action: 'download_resource',
      scopeToken: opts.scopeToken,
      handle: opts.handle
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
