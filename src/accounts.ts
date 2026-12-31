import type { OrcaWorkerApi } from 'orca/worker'
import { fresh, migrateLegacyState, requireThat, type State, type Rules } from './model'
import { Serial, Vault } from './store'

export const emptyApp = () => fresh({ app: '', tenant: '', owner: '', self: '', name: '' })

// Include unallocated branches, their read-only sources and historical topic bindings.
// A second app must not read a source preview or write a chat from the first.
export function reserved(rules: Rules, topics: State['topics'] = {}) {
  const ids = new Set<string>()
  for (const t of Object.values(topics)) {
    if (t.targetKind === 'session') continue
    if (t.chat) ids.add(t.chat)
    if (t.source) ids.add(t.source)
  }
  for (const f of rules.features) {
    if (f.policy.kind === 'bind') ids.add(f.policy.chat)
    if (f.dmPolicy?.kind === 'bind') ids.add(f.dmPolicy.chat)
    for (const gp of Object.values(f.groupPolicyOverrides || {})) {
      if (gp.kind === 'bind') ids.add(gp.chat)
    }
  }
  for (const o of rules.overrides)
    for (const { policy: p } of o.policies) {
      if (p.kind === 'bind') ids.add(p.chat)
      if (p.kind === 'branch') {
        ids.add(p.source)
        for (const b of p.branches) ids.add(b)
      }
    }
  return ids
}

// Each engine owns a Store and never switches it. Serialize their encrypted commits
// here so a concurrent event cannot roll another app back to an older generation.
export class Accounts {
  private writer = new Serial()
  private committed = new Map<string, State>()
  private vault: Vault
  constructor(host: OrcaWorkerApi) {
    this.vault = new Vault(host)
  }

  async read() {
    for (const [key, state] of await this.vault.load()) {
      migrateLegacyState(state)
      this.check(key, state)
      this.committed.set(key, state)
    }
    return Array.from(this.committed)
  }

  unique(key: string, app: string) {
    requireThat(
      app &&
        ![...this.committed].some(
          ([k, s]) => k !== key && s.identity.app.toLowerCase() === app.toLowerCase()
        ),
      '此应用已添加，请从顶部选择已有机器人'
    )
  }

  unavailable(key: string) {
    const ids = new Set<string>()
    for (const [other, state] of this.committed)
      if (other !== key) for (const id of reserved(state.rules, state.topics)) ids.add(id)
    return ids
  }

  private check(key: string, state: State) {
    const id = state.identity
    requireThat(
      id.app && id.self && id.name && (!state.online || (id.owner && id.tenant)),
      '机器人身份不完整，已暂停恢复'
    )
    requireThat(
      !this.committed.has(key) || this.committed.get(key)!.identity.app === id.app,
      '机器人归属不一致'
    )
    this.unique(key, id.app)
    const others = this.unavailable(key)
    if (others.size)
      for (const chat of reserved(state.rules, state.topics))
        requireThat(!others.has(chat), '会话已用于其他飞书机器人，请选择专用会话')
  }

  remove(key: string) {
    return this.writer.run(async () => {
      requireThat(this.committed.has(key), '机器人不存在')
      const cleaned = await this.vault.remove(key)
      this.committed.delete(key)
      return cleaned
    })
  }

  save(key: string, state: State) {
    return this.writer.run(async () => {
      this.check(key, state)
      await this.vault.save(key, state)
      this.committed.set(key, state)
    })
  }
}
