import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { gzipSync, gunzipSync } from 'node:zlib'
import type { OrcaWorkerApi } from 'orca/worker'
import { requireThat, type State } from './model'
export class Serial {
  private queue = Promise.resolve()
  run<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.queue.then(fn)
    this.queue = p.then(
      () => {},
      () => {}
    )
    return p
  }
}
// Only this namespace belongs to the released configuration model. The index
// authenticates the live generation of every robot. A save replaces just that
// robot's encrypted pages and commits the index last.
export const registryKey = 'robots.v1.index'
export const selectionKey = 'robots.v1.selected'
export const credentialKey = (scope: string) => 'robots.v1.credential.' + scope
const masterKey = 'robots.v1.encryption'
const pageSize = 220000
type Head = { slot: number; count: number; generation: string }
const prefix = (scope: string, slot: number) => 'robots.v1.data.' + scope + '.' + slot + '.'
export class Vault {
  private key?: Buffer
  private heads = new Map<string, Head>()
  private opened = false
  constructor(private host: Pick<OrcaWorkerApi, 'storage' | 'secrets'>) {}
  private seal(label: string, value: unknown) {
    const iv = randomBytes(12)
    const enc = createCipheriv('aes-256-gcm', this.key!, iv)
    enc.setAAD(Buffer.from(label))
    const bytes = Buffer.concat([enc.update(gzipSync(JSON.stringify(value))), enc.final()])
    return Buffer.concat([iv, enc.getAuthTag(), bytes]).toString('base64')
  }
  private unseal(label: string, value: string) {
    const bytes = Buffer.from(value, 'base64')
    const dec = createDecipheriv('aes-256-gcm', this.key!, bytes.subarray(0, 12))
    dec.setAAD(Buffer.from(label))
    dec.setAuthTag(bytes.subarray(12, 28))
    return JSON.parse(
      gunzipSync(Buffer.concat([dec.update(bytes.subarray(28)), dec.final()])).toString()
    )
  }
  async load(): Promise<[string, State][]> {
    requireThat(!this.opened, '请勿重复初始化存储')
    const index = await this.host.storage.get(registryKey)
    if (index === null) {
      this.opened = true
      return []
    }
    requireThat(typeof index === 'string' && index, '机器人目录损坏，已停止恢复')
    const secret = await this.host.secrets.get(masterKey)
    requireThat(secret, '密钥不可用，已停止恢复')
    this.key = Buffer.from(secret, 'base64')
    const rows = this.unseal(registryKey, index)
    requireThat(Array.isArray(rows), '机器人目录异常，已停止恢复')
    const states: [string, State][] = []
    for (const [scope, head] of rows as [string, Head][]) {
      requireThat(
        !this.heads.has(scope) &&
          /^[a-f0-9-]{36}$/.test(scope) &&
          [0, 1].includes(head.slot) &&
          Number.isInteger(head.count) &&
          head.count > 0 &&
          head.count <= 11 &&
          /^[a-f0-9]{32}$/.test(head.generation),
        '机器人目录异常，已停止恢复'
      )
      const base = prefix(scope, head.slot)
      let data = ''
      for (let i = 0; i < head.count; i++) {
        const page = await this.host.storage.get(base + i)
        requireThat(typeof page === 'string', '配置缺页，已停止恢复')
        data += page
      }
      states.push([scope, this.unseal(base + head.generation, data)])
      this.heads.set(scope, head)
    }
    this.opened = true
    return states
  }
  async remove(scope: string) {
    const head = this.heads.get(scope)
    requireThat(this.opened && head, '尚未找到机器人')
    const next = new Map(this.heads)
    next.delete(scope)
    const index = this.seal(registryKey, [...next])
    try {
      await this.host.storage.set(registryKey, index)
    } catch (error) {
      const durable = await this.host.storage.get(registryKey).catch(() => undefined)
      if (durable === undefined) this.opened = false
      if (durable !== index) throw error
    }
    this.heads = next
    const results = await Promise.allSettled([
      this.host.secrets.delete(credentialKey(scope)),
      this.host.storage.delete('robots.v1.stopped.' + scope),
      ...Array.from({ length: head.count }, (_, i) =>
        this.host.storage.delete(prefix(scope, head.slot) + i)
      )
    ])
    return results.every((r) => r.status === 'fulfilled')
  }
  async save(scope: string, state: State) {
    requireThat(this.opened && /^[a-f0-9-]{36}$/.test(scope), '请先选择机器人')
    if (!this.key) {
      const key = randomBytes(32)
      await this.host.secrets.set(masterKey, key.toString('base64'))
      this.key = key
    }
    const prev = this.heads.get(scope)
    const slot = prev ? 1 - prev.slot : 0
    const base = prefix(scope, slot),
      generation = randomBytes(16).toString('hex')
    const data = this.seal(base + generation, state)
    requireThat(data.length < 2300000, '日志空间不足，停止接收以保护已有映射')
    const count = Math.ceil(data.length / pageSize)
    const next = new Map(this.heads).set(scope, { slot, count, generation })
    const index = this.seal(registryKey, [...next])
    let written = 0
    try {
      for (; written < count; written++)
        await this.host.storage.set(
          base + written,
          data.slice(pageSize * written, pageSize * (written + 1))
        )
      // A lost host response can follow a successful write. Never erase
      // pages referenced by the durable index in that case.
      try {
        await this.host.storage.set(registryKey, index)
      } catch (error) {
        const durable = await this.host.storage.get(registryKey).catch(() => undefined)
        if (durable === undefined) {
          this.opened = false
          written = 0
          throw error
        }
        if (durable !== index) throw error
      }
    } catch (error) {
      for (let i = 0; i < written; i++) await this.host.storage.delete(base + i).catch(() => {})
      throw error
    }
    this.heads = next
    if (prev)
      for (let i = 0; i < prev.count; i++)
        await this.host.storage.delete(prefix(scope, prev.slot) + i).catch(() => {})
  }
}
export class Store {
  private writer = new Serial()
  constructor(
    public state: State,
    private persist: (state: State) => Promise<void>,
    private changed = () => {}
  ) {}
  edit<T>(mutate: (s: State) => T): Promise<T> {
    return this.writer.run(async () => {
      const copy = structuredClone(this.state),
        result = mutate(copy)
      await this.persist(copy)
      this.state = copy
      this.changed()
      return result
    })
  }
}
