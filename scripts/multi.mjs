import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { resolve, join } from 'node:path'
import { pathToFileURL } from 'node:url'
mkdirSync('.work', { recursive: true })
const root = mkdtempSync(resolve('.work/link-test-'))
const ipcDir = mkdtempSync('/tmp/fh-link-')
try {
  for (const name of ['orca', 'zixun-cli'])
    writeFileSync(
      join(root, name),
      '#!' +
        process.execPath +
        '\nimport ' +
        JSON.stringify(pathToFileURL(resolve('scripts/transport-stub.mjs')).href) +
        '\n',
      { mode: 0o700 }
    )
  const proc = spawnSync(
    process.execPath,
    ['scripts/transport-lab.mjs', resolve(process.argv[2] || 'release/feishu-topics-2.6.0-rc.14')],
    {
      env: {
        HOME: root,
        TMPDIR: root,
        TOPICS_SIM: root,
        FEISHU_HUB_IPC_DIR: ipcDir,
        PATH: root,
        ORCA_CLI_COMMAND: join(root, 'orca')
      },
      stdio: 'inherit',
      timeout: 120000
    }
  )
  if (proc.error) throw proc.error
  process.exitCode = proc.status ?? 1
} finally {
  rmSync(ipcDir, { recursive: true, force: true })
  rmSync(root, { recursive: true, force: true })
}
