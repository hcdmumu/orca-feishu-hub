import { BusLease, type ConsumerPid } from './bus'
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdtemp, readFile, stat, rm } from 'node:fs/promises'
import { existsSync, readdirSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, dirname, delimiter } from 'node:path'
import { createInterface } from 'node:readline'
import { Feishu, maxBytes, type Attachment } from './feishu'
import {
  eventName,
  callbackName,
  Issue,
  requireThat,
  type State,
  type Incoming,
  type Resource,
  type Named,
  type Identity
} from './model'
type Config = { name: string; room: string; group: string; callbacks: boolean }
export type ProfileRun = (args: string[], stdin?: string | Buffer, cwd?: string) => Promise<any>
type Stream = (args: string[]) => ChildProcessWithoutNullStreams
const base = (profile: string) => ['--profile', profile]
const machine = (profile: string) => [...base(profile), '--as', 'bot']
function cli() {
  const dir = join(homedir(), '.nvm', 'versions', 'node')
  const paths = [
    ...(process.env.PATH || '').split(delimiter).filter((p) => p.startsWith('/')),
    join(homedir(), '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin'
  ]
  if (existsSync(dir))
    paths.push(
      ...readdirSync(dir)
        .filter((n) => /^v[\d.]+$/.test(n))
        .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
        .map((n) => join(dir, n, 'bin'))
    )
  const bin = paths.map((p) => join(p, 'zixun-cli')).find((p) => existsSync(p))
  requireThat(bin, '找不到本机 zixun-cli，请检查安装')
  return { bin, env: { ...process.env, PATH: [dirname(bin), ...paths].join(delimiter) } }
}
export const localProfile: ProfileRun = (args, input, cwd) =>
  new Promise((resolve, reject) => {
    const { bin, env } = cli()
    const proc = execFile(
      bin,
      ['lark', ...args],
      { env, cwd, shell: false, timeout: 20000, maxBuffer: 6 * 1024 * 1024 },
      (error, out, stderr) => {
        if (error) {
          if (error.code === 10) return reject(new Issue('需要本人单独授权，操作未执行'))
          try {
            const e = JSON.parse(stderr).error
            if (e?.code && Number.isInteger(e.code))
              return reject(new Issue('飞书接口未通过 · ' + e.code))
            if (e?.subtype === 'missing_scope') return reject(new Issue('飞书接口未通过 · 缺少权限'))
          } catch {}
          return reject(new Issue('本机操作未获确认，请核对配置与权限'))
        }
        try {
          resolve(out.trim() ? JSON.parse(out) : {})
        } catch {
          reject(new Issue('无法读取本机配置，请检查授权'))
        }
      }
    )
    proc.stdin?.on('error', () => {})
    proc.stdin?.end(input)
  })
const startStream: Stream = (args) => {
  const { bin, env } = cli()
  return spawn(bin, ['lark', ...args], { shell: false, env, stdio: ['pipe', 'pipe', 'pipe'] })
}
const valid = (x: string) => /^[a-zA-Z0-9_-]{1,160}$/.test(x)
function result(r: any) {
  requireThat(
    r &&
      r.ok !== false &&
      (!r.identity || r.identity === 'bot') &&
      (r.code === undefined || r.code === 0),
    '无法确认应用身份或操作结果'
  )
  return r.data ?? r
}
function value(s: any) {
  if (typeof s === 'string') return JSON.parse(s || '{}')
  return s || {}
}
export function fromBus(raw: any, identity: Identity, room: string) {
  if (
    !raw ||
    (raw.app_id && raw.app_id !== identity.app) ||
    (raw.tenant_key && raw.tenant_key !== identity.tenant) ||
    raw.chat_id !== room ||
    !raw.event_id ||
    !raw.message_id ||
    !identity.app ||
    !identity.tenant
  )
    return
  const header = { app_id: identity.app, tenant_key: identity.tenant, event_id: raw.event_id }
  if (raw.type === callbackName) {
    if (raw.host !== 'im_message' || !raw.operator_id || raw.action_tag !== 'button') return
    return {
      ...header,
      operator: { open_id: raw.operator_id, tenant_key: identity.tenant },
      context: { open_chat_id: room, open_message_id: raw.message_id },
      action: { value: value(raw.action_value), form_value: value(raw.form_value) }
    }
  }
  if (
    raw.type !== eventName ||
    raw.sender_type !== 'user' ||
    !raw.sender_id ||
    raw.chat_type !== 'group'
  )
    return
  let text = String(raw.content || '')
  const self = raw.mentions?.find((x: any) => x.id === identity.self)
  if (raw.mentions?.length && !self) return
  if (self?.key) text = text.replace(self.key, '')
  if (self?.name) text = text.replace('@' + self.name, '')
  const m: Incoming = {
    ...header,
    app: identity.app,
    tenant: identity.tenant,
    event: raw.event_id,
    id: raw.message_id,
    time: Number(raw.create_time),
    room,
    actor: raw.sender_id,
    at: !!self,
    dm: false,
    thread: raw.thread_id || undefined,
    parent: raw.reply_to || undefined,
    root: raw.root_id || undefined,
    text: text.trim().slice(0, 14000),
    files: [],
    forward: raw.message_type === 'merge_forward',
    hydrate: !['text', 'interactive'].includes(raw.message_type)
  }
  return m
}
// Each event key has its own NDJSON consumer. The CLI owns a single shared app bus.
// We own only these stdin handles, never the daemon or someone else's consumer.
export class Consumers {
  private children: ChildProcessWithoutNullStreams[] = []
  private owners = new Map<string, number>()
  roots(): ConsumerPid[] {
    return [...this.owners].map(([event_key, pid]) => ({ event_key, pid }))
  }
  private ended = false
  private serial = Promise.resolve()
  constructor(private stream: Stream = startStream) {}
  async open(
    profile: string,
    room: string,
    callbacks: boolean,
    receive: (x: any) => Promise<void>,
    status: (x: string) => void
  ) {
    requireThat(!this.children.length && !this.ended, '消息订阅已存在')
    requireThat(valid(profile) && valid(room), '配置名或目标群不合法')
    const subscribe = (key: string) =>
      new Promise<void>((resolve, reject) => {
        const groupFilter =
          'select(.chat_id == ' + JSON.stringify(room) + ') | del(.token,.card_content)'
        const child = this.stream(['event', 'consume', key, ...machine(profile), '--jq', groupFilter])
        this.children.push(child)
        let ready = false,
          failed = false
        const end = () => {
          if (failed) return
          failed = true
          this.owners.delete(key)
          clearTimeout(timer)
          if (!ready) reject(new Issue(key === eventName ? '消息事件未就绪' : '卡片回调独占或未就绪'))
          else if (!this.ended) status(key === eventName ? '消息连接已断开' : '卡片不可用 · 引用答复')
        }
        const timer = setTimeout(() => {
          child.stdin.end()
          end()
        }, 20000)
        child.stdin.on('error', end)
        child.on('error', end)
        child.on('close', end)
        const stderr = createInterface({ input: child.stderr })
        stderr.on('line', (line) => {
          if (failed || this.ended) return
          if (line.includes('[event] ready event_key=' + key)) {
            ready = true
            if (child.pid) this.owners.set(key, child.pid)
            clearTimeout(timer)
            resolve()
          } else if (ready && /drop|warn/i.test(line)) status('事件可能丢失，请复核')
        })
        const stdout = createInterface({ input: child.stdout })
        stdout.on('line', (line) => {
          if (this.ended || failed || !ready || line.length > 300000) return
          try {
            const raw = JSON.parse(line)
            if (raw.type === key && raw.chat_id === room)
              this.serial = this.serial
                .then(async () => {
                  if (!this.ended) await receive(raw)
                })
                .catch(() => status('事件核验失败'))
          } catch {
            status('事件格式不符')
          }
        })
      })
    try {
      await subscribe(eventName)
      if (callbacks) {
        try {
          await subscribe(callbackName)
        } catch {
          if (!this.ended) status('卡片不可用 · 引用答复')
          return
        }
      }
      if (!this.ended) status(callbacks ? '在线' : '在线 · 仅消息')
    } catch (e) {
      this.close()
      throw e
    }
  }
  close() {
    this.ended = true
    for (const c of this.children) c.stdin.end()
    this.children = []
    this.owners.clear()
  }
}
export class ProfileClient extends Feishu {
  constructor(
    readonly pin: Config,
    app: string,
    private run: ProfileRun = localProfile
  ) {
    super(app, '')
  }
  static async resolve(
    name: string,
    group: string,
    expected: string,
    callbacks: boolean,
    run: ProfileRun = localProfile
  ) {
    requireThat(
      valid(name) && group.length > 0 && group.length <= 120 && !!expected,
      '请填本机配置名、机器人名称与目标群全名'
    )
    const local = await run(['auth', 'status', '--json', ...base(name)])
    requireThat(
      /^cli_[a-zA-Z0-9]{6,64}$/.test(local.appId) && local.brand === 'feishu',
      '请核对飞书命名配置'
    )
    const client = new ProfileClient({ name, group, room: '', callbacks }, local.appId, run)
    const who = await client.verifyIdentity(expected)
    return { client, who }
  }
  private async checkPin() {
    const info = await this.run(['auth', 'status', '--json', ...base(this.pin.name)])
    requireThat(info.appId === this.app && info.brand === 'feishu', '命名配置的应用已改变，停止投递')
  }
  async verifyIdentity(expected: string) {
    await this.checkPin()
    const who = await super.identify()
    requireThat(who.name === expected, '机器人名称与预期不一致')
    const groups = result(
      await this.run([
        'im',
        '+chat-search',
        '--query',
        this.pin.group,
        '--page-all',
        '--disable-search-by-user',
        ...machine(this.pin.name)
      ])
    )
    const hits = groups.chats?.filter((x: any) => x.name === this.pin.group)
    requireThat(
      !groups.has_more && !groups.truncations?.length && hits?.length === 1 && valid(hits[0].chat_id),
      '未找到唯一精确匹配的群'
    )
    const id = hits[0].chat_id
    requireThat(!this.pin.room || this.pin.room === id, '目标群已变化，停止投递')
    const detail = (await this.request('im/v1/chats/' + id)).data
    requireThat(
      detail?.name === this.pin.group && (!detail.chat_id || detail.chat_id === id),
      '群详情与预期不符'
    )
    const roster = result(
      await this.run([
        'im',
        '+chat-members-list',
        '--chat-id',
        id,
        '--member-types',
        'bot',
        '--page-all',
        ...machine(this.pin.name)
      ])
    )
    requireThat(
      roster.chat_id === id &&
        !roster.has_more &&
        !roster.truncations?.length &&
        roster.bots?.some(
          (b: any) =>
            b.app_id === this.app &&
            (!b.member_id || b.member_id === who.self || b.member_id === this.app)
        ),
      '无法证明该应用已加入目标群'
    )
    this.pin.room = id
    return who
  }
  async pairTenant(raw: any) {
    requireThat(
      raw.type === eventName &&
        raw.chat_id === this.pin.room &&
        raw.sender_type === 'user' &&
        valid(raw.message_id),
      '配对来源错误'
    )
    const msg = (await this.request('im/v1/messages/' + raw.message_id)).data?.items?.[0]
    requireThat(
      msg &&
        msg.chat_id === this.pin.room &&
        msg.message_id === raw.message_id &&
        msg.sender?.id === raw.sender_id &&
        msg.sender.tenant_key &&
        !msg.deleted,
      '无法核实配对租户'
    )
    return String(msg.sender.tenant_key)
  }
  async busReady() {
    return new BusLease(this.app, this.pin.name, this.run).preflight()
  }
  async list(room?: string): Promise<Named[]> {
    if (!room) return [{ id: this.pin.room, name: this.pin.group }]
    requireThat(room === this.pin.room, '不可访问其他群')
    await this.checkPin()
    const r = result(
      await this.run([
        'im',
        '+chat-members-list',
        '--chat-id',
        room,
        '--member-types',
        'user',
        '--page-all',
        ...machine(this.pin.name)
      ])
    )
    requireThat(
      r.chat_id === room && !r.has_more && !r.truncations?.length && Array.isArray(r.users),
      '成员列表不完整'
    )
    return r.users.map((u: any) => ({ id: u.member_id, name: u.name || '未命名' }))
  }
  protected override async request(path: string, method = 'GET', data?: any): Promise<any> {
    const [route, query] = path.split('?')
    requireThat(
      /^(bot\/v3\/info|tenant\/v2\/tenant\/query|application\/v6\/scopes|im\/v1\/(?:messages|chats)|cardkit\/v1\/cards)(?:\/[\w-]+)*$/.test(
        route
      ),
      '不允许的 API'
    )
    await this.checkPin()
    const args = ['api', method, '/open-apis/' + route, ...machine(this.pin.name)]
    if (query) args.push('--params', JSON.stringify(Object.fromEntries(new URLSearchParams(query))))
    if (data) args.push('--data', '-')
    const r = await this.run(args, data ? JSON.stringify(data) : undefined)
    const body = result(r)
    return { data: body, bot: body.bot ?? r.bot ?? (route === 'bot/v3/info' ? body : undefined) }
  }
  async hydrate(m: Incoming) {
    requireThat(!m.dm && m.room === this.pin.room && valid(m.id), '消息不在绑定群内')
    return super.hydrate(m)
  }
  override async file(id: string, r: Resource) {
    requireThat(valid(id) && valid(r.key), '附件引用异常')
    const dir = await mkdtemp(join(tmpdir(), 'topic-resource-'))
    try {
      await this.checkPin()
      await this.run(
        [
          'api',
          'GET',
          '/open-apis/im/v1/messages/' + id + '/resources/' + r.key,
          '--params',
          JSON.stringify({ type: r.kind }),
          '--output',
          'media.bin',
          ...machine(this.pin.name)
        ],
        undefined,
        dir
      )
      const file = join(dir, 'media.bin')
      requireThat((await stat(file)).size <= maxBytes, '附件超过 12 MB')
      return await readFile(file)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }
  override async upload(b: Buffer, ext: string, image: boolean): Promise<Attachment> {
    await this.checkPin()
    const route = image ? 'images' : 'files'
    const data = image
      ? { image_type: 'message' }
      : { file_type: 'stream', file_name: 'attachment' + ext }
    const r = result(
      await this.run(
        [
          'api',
          'POST',
          '/open-apis/im/v1/' + route,
          '--file',
          image ? 'image=-' : 'file=-',
          '--data',
          JSON.stringify(data),
          ...machine(this.pin.name)
        ],
        b
      )
    )
    requireThat(image ? r.image_key : r.file_key, '上传回执不明确')
    return image
      ? { type: 'image', content: { image_key: r.image_key } }
      : { type: 'file', content: { file_key: r.file_key } }
  }
}
