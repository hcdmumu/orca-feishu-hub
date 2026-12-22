import { build } from 'esbuild'
import {
  readFileSync,
  writeFileSync,
  readdirSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  chmodSync
} from 'node:fs'
import { dirname } from 'node:path'
import { isBuiltin } from 'node:module'
const licenses = new Map()
for (const panel of [false, true]) {
  const target = panel ? 'panel' : 'worker'
  const { metafile } = await build({
    bundle: true,
    metafile: true,
    minify: true,
    legalComments: 'inline',
    target: 'es2022',
    entryPoints: ['src/' + target + '.ts'],
    platform: panel ? 'browser' : 'node',
    format: panel ? 'iife' : 'esm',
    mainFields: panel ? ['browser', 'module', 'main'] : ['module', 'main'],
    outfile: 'plugin/' + target + (panel ? '.js' : '.mjs'),
    plugins: [
      {
        name: 'no-optional-console-color',
        setup(api) {
          api.onResolve({ filter: /^supports-color$/ }, () => ({
            path: 'optional',
            namespace: 'no-color'
          }))
          api.onLoad({ filter: /.*/, namespace: 'no-color' }, () => ({
            contents: 'module.exports=false'
          }))
        }
      }
    ],
    ...(!panel
      ? {
          banner: {
            js: "import { createRequire as __createRequire } from 'node:module'; const require=__createRequire(import.meta.url); const __dirname=require('node:url').fileURLToPath(new URL('./vendor/sdk/es',import.meta.url));"
          },
          define: { 'process.env.WS_NO_BUFFER_UTIL': '"1"', 'process.env.WS_NO_UTF_8_VALIDATE': '"1"' }
        }
      : {})
  })
  for (const [name, output] of Object.entries(metafile.outputs)) {
    console.log(name, output.bytes)
    for (const imported of output.imports)
      if (imported.external && !isBuiltin(imported.path)) throw Error(imported.path)
    for (const [file, { bytesInOutput }] of Object.entries(output.inputs)) {
      if (!file.includes('node_modules/') || !bytesInOutput) continue
      let dir = dirname(file)
      while (dir.includes('node_modules') && !existsSync(dir + '/package.json')) dir = dirname(dir)
      let p = JSON.parse(readFileSync(dir + '/package.json', 'utf8'))
      while (!p.name) {
        dir = dirname(dir)
        while (!existsSync(dir + '/package.json')) dir = dirname(dir)
        p = JSON.parse(readFileSync(dir + '/package.json', 'utf8'))
      }
      const ls = readdirSync(dir).filter((f) => /^(licen[cs]e|notice|copying)(\.md|\.txt)?$/i.test(f))
      if (!ls.length) {
        dir = 'docs/licenses'
        ls.push(p.name + '.txt')
      }
      licenses.set(
        p.name + '@' + p.version,
        [p.license, ...ls.map((f) => readFileSync(dir + '/' + f, 'utf8'))].join('\n')
      )
    }
  }
}
for (const name of ['panel.css', 'panel.html', 'scopes.json'])
  copyFileSync('src/' + name, 'plugin/' + name)
mkdirSync('plugin/bin', { recursive: true })
for (const binName of ['feishu-hub-send.mjs', 'feishu-hub-context.mjs']) {
  copyFileSync('scripts/' + binName, 'plugin/bin/' + binName)
  chmodSync('plugin/bin/' + binName, 0o755)
}
writeFileSync(
  'plugin/THIRD-PARTY-NOTICES.txt',
  [...licenses]
    .sort()
    .map(([name, license]) => '=== ' + name + ' ===\n' + license)
    .join('\n\n')
)
