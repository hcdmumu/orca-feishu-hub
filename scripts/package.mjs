import { execFileSync } from 'node:child_process'
import { mkdirSync, copyFileSync, readFileSync, writeFileSync, rmSync, chmodSync } from 'node:fs'
import { createHash } from 'node:crypto'
const files = [
  'orca-plugin.json',
  'panel.html',
  'panel.css',
  'panel.js',
  'worker.mjs',
  'scopes.json',
  'THIRD-PARTY-NOTICES.txt',
  'src/worker.test.ts',
  'bin/feishu-hub-send.mjs',
  'bin/feishu-hub-context.mjs'
]
const m = JSON.parse(readFileSync('plugin/orca-plugin.json', 'utf8'))
const dir = m.id + '-' + m.version
const zip = 'release/' + dir + '.zip'
mkdirSync('release/' + dir + '/src', { recursive: true })
mkdirSync('release/' + dir + '/bin', { recursive: true })
for (const name of files) copyFileSync('plugin/' + name, 'release/' + dir + '/' + name)
chmodSync('release/' + dir + '/bin/feishu-hub-send.mjs', 0o755)
chmodSync('release/' + dir + '/bin/feishu-hub-context.mjs', 0o755)
rmSync(zip, { force: true })
execFileSync('/usr/bin/zip', ['-q', '-X', dir + '.zip', ...files.map((name) => dir + '/' + name)], {
  cwd: 'release'
})
const value = createHash('sha256').update(readFileSync(zip)).digest('hex') + '  ' + dir + '.zip\n'
writeFileSync(zip + '.sha256', value)
console.log(value.trim())
