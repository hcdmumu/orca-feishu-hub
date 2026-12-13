import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { requireThat, eventName, callbackName } from './model'
import type { ProfileRun } from './profile'
export type ConsumerPid = { pid: number; event_key: string }
type Status = {
  app_id: string
  status: string
  running: boolean
  pid?: number
  uptime_sec?: number
  active_consumers?: number
  consumers?: ConsumerPid[]
}
const validPid = (pid?: number): pid is number => Number.isSafeInteger(pid) && pid! > 1
async function owned(pid: number, root: number) {
  // zixun-cli can be a thin wrapper. Read numeric parent PIDs only, never arguments.
  for (let n = 0; n < 4 && validPid(pid); n++) {
    if (pid === root) return true
    const out = await promisify(execFile)('/bin/ps', ['-p', String(pid), '-o', 'ppid='], {
      shell: false,
      timeout: 800,
      maxBuffer: 128
    })
    pid = Number(out.stdout.trim())
  }
  return false
}
const skipped = '后台服务归属或空闲状态未确认，已保留进程'
export class BusLease {
  private started = 0
  private pid?: number
  private lastUptime = 0
  private ownership?: ConsumerPid[]
  private spent = false
  constructor(
    private app: string,
    private profile: string,
    private run: ProfileRun,
    private isChild = owned,
    private pause: (ms: number) => Promise<void> = delay
  ) {}
  private async status(): Promise<Status> {
    const info = await this.run(['auth', 'status', '--json', '--profile', this.profile])
    requireThat(info.appId === this.app && info.brand === 'feishu', '配置已变化，禁止操作后台服务')
    const view = await this.run(['event', 'status', '--current', '--json', '--profile', this.profile])
    const rows = view.apps?.filter((s: Status) => s.app_id === this.app)
    requireThat(rows?.length === 1, '后台服务状态不明确')
    return rows[0]
  }
  async preflight() {
    const s = await this.status()
    requireThat(
      !this.started &&
        !this.spent &&
        s.status === 'not_running' &&
        s.running === false &&
        !s.pid &&
        !s.active_consumers &&
        !s.consumers?.length,
      '请先核实并断开此应用的其他连接'
    )
    this.started = Date.now()
    return this
  }
  private same(s: Status) {
    if (!validPid(this.pid) || s.pid !== this.pid || !s.running || s.status !== 'running') return false
    const up = s.uptime_sec ?? 0
    if (!Number.isSafeInteger(up) || up < this.lastUptime || up > (Date.now() - this.started) / 1000 + 2)
      return false
    this.lastUptime = up
    return true
  }
  async attest(roots: ConsumerPid[]) {
    if (!this.started || this.spent || this.pid || !roots.some((c) => c.event_key === eventName))
      return false
    try {
      const s = await this.status()
      this.pid = s.pid
      if (
        !this.same(s) ||
        !s.consumers?.length ||
        s.active_consumers !== roots.length ||
        s.consumers.length !== roots.length ||
        new Set(roots.map((r) => r.event_key)).size !== roots.length
      )
        return false
      for (const r of roots) {
        const matches = s.consumers.filter((x) => x.event_key === r.event_key)
        if (
          ![eventName, callbackName].includes(r.event_key) ||
          matches.length !== 1 ||
          !validPid(r.pid) ||
          !validPid(matches[0].pid) ||
          !(await this.isChild(matches[0].pid, r.pid))
        )
          return false
      }
      this.ownership = s.consumers.map((c) => ({ pid: c.pid, event_key: c.event_key }))
      return true
    } catch {
      return false
    }
  }
  async release() {
    if (this.spent || !this.ownership) return skipped
    this.spent = true
    try {
      // stdin EOF was sent already. Allow only our exact consumers to drain.
      let zeros = 0
      for (let i = 0; i < 7; i++) {
        const s = await this.status()
        if (s.status === 'not_running' && !s.running && !s.pid) return '本次事件后台服务已退出'
        if (!this.same(s)) return skipped
        const active = s.consumers || []
        if (
          (s.active_consumers ?? 0) !== active.length ||
          active.some(
            (c) => !this.ownership!.some((o) => o.pid === c.pid && o.event_key === c.event_key)
          )
        )
          return skipped
        zeros = active.length ? 0 : zeros + 1
        if (zeros === 2) {
          // The CLI queries active consumers again and refuses if nonzero. No force/all,
          // no OS kill, no restart and no retry of an uncertain stop.
          const reply = await this.run([
            'event',
            'stop',
            '--app-id',
            this.app,
            '--profile',
            this.profile,
            '--json'
          ])
          const record = reply.results?.[0]
          if (record?.app_id !== this.app || record.pid !== this.pid || record.status !== 'stopped')
            return skipped
          const after = await this.status()
          return after.status === 'not_running' && !after.running
            ? '已回收本次独占空闲后台服务'
            : '后台服务状态已变化，请核对'
        }
        await this.pause(140)
      }
    } catch {}
    return skipped
  }
}
