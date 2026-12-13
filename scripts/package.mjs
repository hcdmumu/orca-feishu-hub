import { execFileSync } from 'node:child_process'
import { mkdirSync, copyFileSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { createHash } from 'node:crypto'
const files = [
  'orca-plugin.json',
  'panel.html',
  'panel.css',
  'panel.js',
  'worker.mjs',
  'scopes.json',
  'THIRD-PARTY-NOTICES.txt',
  'src/worker.test.ts'
]
const m = JSON.parse(readFileSync('plugin/orca-plugin.json', 'utf8'))
const dir = m.id + '-' + m.version
const zip = 'release/' + dir + '.zip'
mkdirSync('release/' + dir + '/src', { recursive: true })
for (const name of files) copyFileSync('plugin/' + name, 'release/' + dir + '/' + name)
rmSync(zip, { force: true })
execFileSync('/usr/bin/zip', ['-q', '-X', dir + '.zip', ...files.map((name) => dir + '/' + name)], {
  cwd: 'release'
})
const value = createHash('sha256').update(readFileSync(zip)).digest('hex') + '  ' + dir + '.zip\n'
writeFileSync(zip + '.sha256', value)
console.log(value.trim())
