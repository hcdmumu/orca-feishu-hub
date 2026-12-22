#!/usr/bin/env node
import { createConnection } from 'node:net'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

function usage() {
  return [
    '用法：',
    '  feishu-hub-send.mjs --status [--ipc-dir <dir>]',
    '  feishu-hub-send.mjs --chat <chat_id> --session <orca_session_id> --text <正文> [选项]',
    '',
    '选项：',
    '  --chat <chat_id>            目标飞书群 ID（如 oc_...）',
    '  --session <session_id>      当前本地 Orca Chat 会话 ID（可省略前缀 orca_session_id:）',
    '  --text <text>               发送正文（也可用 --text-file <path> 或 --text-file - 从 stdin 读取）',
    '  --bot <name|alias|id>       可选：指定绑定的 Orca Bot 名称、别名或 ID',
    '  --app <app_id|name>         可选：指定飞书应用 App ID 或机器人名称',
    '  --mention <openId[:name]>   可选：@ 群成员（可重复传入多个）',
    '  --thread                    可选：回流回复改用飞书话题框（默认 false，即直接引用回复）',
    '  --ipc-dir <dir>             可选：覆盖 IPC 目录（默认读 FEISHU_HUB_IPC_DIR 或 ~/Library/Application Support/orca/feishu-hub）',
    '  --status                    查询本地外发桥接状态与已接入飞书机器人列表',
    '  -h, --help                  显示帮助'
  ].join('\n')
}

function parseArgs(argv) {
  const opts = {
    status: false,
    help: false,
    chatId: '',
    sessionId: '',
    text: '',
    textFile: '',
    bot: '',
    app: '',
    replyInThread: false,
    ipcDir: '',
    mentions: []
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = () => {
      if (i + 1 >= argv.length) throw Error('参数缺少值：' + arg)
      return argv[++i]
    }
    if (arg === '-h' || arg === '--help') opts.help = true
    else if (arg === '--status') opts.status = true
    else if (arg === '--thread') opts.replyInThread = true
    else if (arg === '--chat') opts.chatId = next()
    else if (arg === '--session') opts.sessionId = next()
    else if (arg === '--text') opts.text = next()
    else if (arg === '--text-file') opts.textFile = next()
    else if (arg === '--bot') opts.bot = next()
    else if (arg === '--app') opts.app = next()
    else if (arg === '--ipc-dir') opts.ipcDir = next()
    else if (arg === '--mention') {
      const raw = next()
      const idx = raw.indexOf(':')
      if (idx > 0) {
        opts.mentions.push({ openId: raw.slice(0, idx).trim(), name: raw.slice(idx + 1).trim() })
      } else {
        opts.mentions.push({ openId: raw.trim() })
      }
    } else {
      throw Error('未知参数：' + arg)
    }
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

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    console.log(usage())
    return
  }
  const dir = resolveDir(opts.ipcDir)
  const tokenPath = join(dir, 'ipc.token')
  const sockPath = join(dir, 'ipc.sock')
  let token = ''
  try {
    token = readFileSync(tokenPath, 'utf8').trim()
  } catch {
    throw Error('未找到本地桥接凭证（请确认 Feishu Hub 插件已在 Orca 中运行）：' + tokenPath)
  }

  let payload
  if (opts.status) {
    payload = { token, action: 'status' }
  } else {
    const sessionId = (opts.sessionId || process.env.ORCA_AGENT_SESSION_ID || '').trim()
    let text = opts.text
    if (!text && opts.textFile) {
      text = opts.textFile === '-' ? readFileSync(0, 'utf8') : readFileSync(opts.textFile, 'utf8')
    }
    if (!opts.chatId || !sessionId || !text.trim()) {
      throw Error('缺少必要参数：需要 --chat、--session 与 --text（使用 --help 查看用法）')
    }
    payload = {
      token,
      action: 'send_and_bind',
      chatId: opts.chatId,
      sessionId,
      text,
      replyInThread: opts.replyInThread,
      ...(opts.app ? { app: opts.app } : {}),
      ...(opts.bot ? { bot: opts.bot } : {}),
      ...(opts.mentions.length ? { mentions: opts.mentions } : {})
    }
  }

  const res = await sendIpc(sockPath, payload)
  console.log(JSON.stringify(res, null, 2))
  if (!res?.ok) process.exitCode = 1
}

main().catch((err) => {
  console.log(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }))
  process.exitCode = 1
})
