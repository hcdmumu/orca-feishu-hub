import { registerHooks, isBuiltin } from 'node:module'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'

const dir = resolve(process.argv[2] || 'release/feishu-topics-2.6.0-rc.18')
const manifest = JSON.parse(readFileSync(join(dir, 'orca-plugin.json')))
assert.deepEqual(
  manifest.capabilities.map((c) => c.kind),
  ['storage:own', 'secrets:own']
)
const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((x) => x.isFile())
assert.equal(files.length, 10)
for (const relBin of ['bin/feishu-hub-send.mjs', 'bin/feishu-hub-context.mjs']) {
  const binPath = join(dir, relBin)
  const binSource = readFileSync(binPath, 'utf8')
  for (const match of binSource.matchAll(/from\s+['"]([^'"]+)['"]/g)) {
    assert(isBuiltin(match[1]), relBin + ' must use Node built-ins only: ' + match[1])
  }
}
const ipcDir = mkdtempSync('/tmp/fh-verify-')
process.env.FEISHU_HUB_IPC_DIR = ipcDir
const worker = pathToFileURL(join(dir, manifest.main)).href
const rejected = []
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (specifier !== worker && !isBuiltin(specifier)) {
      rejected.push(specifier)
      throw Error('External dependency refused')
    }
    return next(specifier, context)
  }
})
// Only bundled code and Node built-ins. No credentials, network, SDK connection
// or real host surface is supplied to this cold start.
const handlers = new Map()
const main = await import(worker)
await main.default({
  storage: { get: async () => null },
  panels: { handle: (name, fn) => handlers.set(name, fn), post() {} },
  host: { call: async () => {} }
})
try {
  const response = await handlers.get('topics')({ action: 'snapshot' })
  assert(response.ok)
  assert.deepEqual(response.data.apps, [])
  assert.equal(response.data.connected, false)
  assert.equal(response.data.auth, null)
  assert.equal(response.data.ipc?.ready, true)
  assert.deepEqual(rejected, [])
} finally {
  await main.deactivate()
  hook.deregister()
  rmSync(ipcDir, { recursive: true, force: true })
}
const sha256 = (path) => createHash('sha256').update(readFileSync(path)).digest('hex')
console.log(
  JSON.stringify(
    {
      version: manifest.version,
      files: Object.fromEntries(
        files.map((f) => [
          join(f.parentPath, f.name).slice(dir.length + 1),
          sha256(join(f.parentPath, f.name))
        ])
      ),
      coldStart: 'empty host, offline',
      externalDependencies: rejected,
      capabilities: manifest.capabilities
    },
    null,
    2
  )
)
