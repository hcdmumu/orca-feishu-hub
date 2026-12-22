import { createServer, createConnection, type Server, type Socket } from 'node:net'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Issue, reason, requireThat } from './model'
import type {
  DownloadResourceRequest,
  DownloadResourceResult,
  ReadHistoryRequest,
  ReadHistoryResult
} from './scoped-context'

export const PLUGIN_VERSION = '2.6.0-rc.18'
export const MAX_IPC_REQUEST_BYTES = 256 * 1024
export const IPC_TIMEOUT_MS = 30_000

export type IpcMention = { openId: string; name?: string }

export type SendAndBindRequest = {
  app?: string
  bot?: string
  chatId: string
  text: string
  sessionId: string
  replyInThread?: boolean
  mentions?: IpcMention[]
}

export type SendAndBindResult = {
  ok: true
  messageId: string
  topicKey: string
  chatId: string
  sessionId: string
  replyInThread: boolean
  app: string
}

export type IpcAppSummary = {
  key: string
  appId: string
  name: string
  online: boolean
  paired: boolean
  status: string
  bots: { key: string; bot: string; name: string; alias: string; enabled: boolean }[]
}

export type IpcStatusResult = {
  ok: true
  version: string
  ipcReady: boolean
  socketPath: string
  apps: IpcAppSummary[]
}

export type IpcSnapshot = {
  ready: boolean
  socketPath: string
  error?: string
}

export interface IpcHandler {
  ipcApps(): IpcAppSummary[]
  sendAndBind(req: SendAndBindRequest): Promise<SendAndBindResult>
  readHistory?(req: ReadHistoryRequest): Promise<ReadHistoryResult>
  downloadResource?(req: DownloadResourceRequest): Promise<DownloadResourceResult>
}

export function resolveIpcDir(override?: string): string {
  const chosen = override || process.env.FEISHU_HUB_IPC_DIR
  if (chosen && chosen.trim()) return chosen.trim()
  return join(homedir(), 'Library', 'Application Support', 'orca', 'feishu-hub')
}

export function displayIpcPath(fullPath: string): string {
  const home = homedir()
  if (home && fullPath.startsWith(home + '/')) {
    return '~/' + fullPath.slice(home.length + 1)
  }
  return fullPath
}

function tokenEquals(expected: string, provided: unknown): boolean {
  if (typeof provided !== 'string' || !expected) return false
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(provided, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

function probeSocketAlive(sockPath: string): Promise<boolean> {
  if (!existsSync(sockPath)) return Promise.resolve(false)
  return new Promise((resolve) => {
    let settled = false
    const finish = (alive: boolean) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(alive)
    }
    const socket = createConnection(sockPath)
    socket.setTimeout(500)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(true))
    socket.once('error', () => finish(false))
  })
}

export class IpcServer {
  readonly dir: string
  readonly socketPath: string
  readonly tokenPath: string
  private server?: Server
  private token = ''
  private bound = false
  private ready = false
  private error = ''
  private clients = new Set<Socket>()

  constructor(
    private handler: IpcHandler,
    dirOverride?: string
  ) {
    this.dir = resolveIpcDir(dirOverride)
    this.socketPath = join(this.dir, 'ipc.sock')
    this.tokenPath = join(this.dir, 'ipc.token')
  }

  snapshot(): IpcSnapshot {
    return {
      ready: this.ready,
      socketPath: displayIpcPath(this.socketPath),
      ...(this.error ? { error: this.error } : {})
    }
  }

  async start(): Promise<boolean> {
    if (this.ready && this.server) return true
    this.error = ''
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 })
      chmodSync(this.dir, 0o700)
      if (await probeSocketAlive(this.socketPath)) {
        this.ready = false
        this.error = '已有其他实例占用本地桥接 Socket'
        return false
      }
      if (existsSync(this.socketPath)) {
        rmSync(this.socketPath, { force: true })
      }
      const nextToken = randomBytes(32).toString('hex')
      const server = createServer((socket) => this.handleConnection(socket))
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => {
          server.removeListener('listening', onListening)
          reject(err)
        }
        const onListening = () => {
          server.removeListener('error', onError)
          resolve()
        }
        server.once('error', onError)
        server.once('listening', onListening)
        server.listen(this.socketPath)
      })
      this.server = server
      this.bound = true
      this.token = nextToken
      chmodSync(this.socketPath, 0o600)
      writeFileSync(this.tokenPath, nextToken + '\n', { mode: 0o600 })
      chmodSync(this.tokenPath, 0o600)
      server.on('error', () => {
        this.ready = false
      })
      this.ready = true
      return true
    } catch (err) {
      this.ready = false
      this.error = err instanceof Error ? err.message : '本地桥接启动失败'
      if (this.server) {
        const s = this.server
        this.server = undefined
        await new Promise<void>((resolve) => s.close(() => resolve()))
      }
      if (this.bound) {
        try {
          rmSync(this.socketPath, { force: true })
        } catch {}
        this.bound = false
      }
      return false
    }
  }

  async stop(): Promise<void> {
    this.ready = false
    for (const socket of this.clients) {
      socket.destroy()
    }
    this.clients.clear()
    const s = this.server
    this.server = undefined
    if (s) {
      await new Promise<void>((resolve) => s.close(() => resolve()))
    }
    if (this.bound) {
      try {
        rmSync(this.socketPath, { force: true })
      } catch {}
      this.bound = false
    }
  }

  private handleConnection(socket: Socket) {
    this.clients.add(socket)
    socket.on('close', () => this.clients.delete(socket))
    socket.on('error', () => {})
    socket.setTimeout(IPC_TIMEOUT_MS)

    const chunks: Buffer[] = []
    let bytes = 0
    let handled = false

    const replyAndEnd = (payload: Record<string, unknown>) => {
      if (handled) return
      handled = true
      try {
        if (!socket.destroyed) {
          socket.end(JSON.stringify(payload) + '\n')
        }
      } catch {}
    }

    socket.on('timeout', () => {
      replyAndEnd({ ok: false, error: '请求超时' })
      socket.destroy()
    })

    const processLine = async (rawLine: string) => {
      if (handled) return
      handled = true
      let response: Record<string, unknown>
      try {
        const trimmed = rawLine.trim()
        requireThat(trimmed.length > 0, '空请求')
        let parsed: any
        try {
          parsed = JSON.parse(trimmed)
        } catch {
          throw new Issue('无效的 JSON 请求')
        }
        requireThat(parsed && typeof parsed === 'object' && !Array.isArray(parsed), '请求格式无效')
        requireThat(tokenEquals(this.token, parsed.token), '鉴权失败：无效的 IPC Token')

        if (parsed.action === 'status') {
          const status: IpcStatusResult = {
            ok: true,
            version: PLUGIN_VERSION,
            ipcReady: this.ready,
            socketPath: this.socketPath,
            apps: this.handler.ipcApps()
          }
          response = status
        } else if (parsed.action === 'send_and_bind') {
          const req: SendAndBindRequest = {
            ...(typeof parsed.app === 'string' && parsed.app.trim() ? { app: parsed.app.trim() } : {}),
            ...(typeof parsed.bot === 'string' && parsed.bot.trim() ? { bot: parsed.bot.trim() } : {}),
            chatId: typeof parsed.chatId === 'string' ? parsed.chatId.trim() : '',
            text: typeof parsed.text === 'string' ? parsed.text : '',
            sessionId: typeof parsed.sessionId === 'string' ? parsed.sessionId.trim() : '',
            replyInThread: parsed.replyInThread === true,
            ...(Array.isArray(parsed.mentions) ? { mentions: parsed.mentions } : {})
          }
          response = await this.handler.sendAndBind(req)
        } else if (parsed.action === 'read_history') {
          requireThat(typeof this.handler.readHistory === 'function', '当前实例未启用历史补读接口')
          requireThat(
            parsed.chatId === undefined &&
              parsed.chat_id === undefined &&
              parsed.room === undefined &&
              parsed.app === undefined &&
              parsed.appId === undefined &&
              parsed.app_id === undefined,
            '补读接口仅限当前令牌作用域，不允许指定任意群聊或应用'
          )
          const req: ReadHistoryRequest = {
            scopeToken: typeof parsed.scopeToken === 'string' ? parsed.scopeToken.trim() : '',
            ...(typeof parsed.scope === 'string' && parsed.scope.trim()
              ? { scope: parsed.scope.trim() as 'room' | 'thread' }
              : {}),
            ...(parsed.before !== undefined && parsed.before !== null
              ? { before: parsed.before }
              : {}),
            ...(parsed.limit !== undefined && parsed.limit !== null
              ? { limit: Number(parsed.limit) }
              : {})
          }
          response = await this.handler.readHistory(req)
        } else if (parsed.action === 'download_resource') {
          requireThat(
            typeof this.handler.downloadResource === 'function',
            '当前实例未启用附件按需下载接口'
          )
          requireThat(
            parsed.messageId === undefined &&
              parsed.message_id === undefined &&
              parsed.fileKey === undefined &&
              parsed.file_key === undefined &&
              parsed.imageKey === undefined &&
              parsed.image_key === undefined &&
              parsed.chatId === undefined &&
              parsed.chat_id === undefined,
            '附件下载仅接受本轮签发的 handle，不允许指定任意消息或资源键'
          )
          const req: DownloadResourceRequest = {
            scopeToken: typeof parsed.scopeToken === 'string' ? parsed.scopeToken.trim() : '',
            handle: typeof parsed.handle === 'string' ? parsed.handle.trim() : ''
          }
          response = await this.handler.downloadResource(req)
        } else {
          throw new Issue('不支持的 IPC 操作')
        }
      } catch (err) {
        response = { ok: false, error: reason(err) }
      }
      try {
        if (!socket.destroyed) {
          socket.end(JSON.stringify(response) + '\n')
        }
      } catch {}
    }

    socket.on('data', (chunk: Buffer) => {
      if (handled) return
      bytes += chunk.length
      if (bytes > MAX_IPC_REQUEST_BYTES) {
        replyAndEnd({ ok: false, error: '请求体超过 256 KB 上限' })
        socket.destroy()
        return
      }
      chunks.push(chunk)
      const nl = chunk.indexOf(0x0a)
      if (nl !== -1) {
        const full = Buffer.concat(chunks).toString('utf8')
        const firstLine = full.slice(0, full.indexOf('\n'))
        void processLine(firstLine)
      }
    })

    socket.on('end', () => {
      if (!handled && chunks.length > 0) {
        const full = Buffer.concat(chunks).toString('utf8')
        void processLine(full)
      }
    })
  }
}
