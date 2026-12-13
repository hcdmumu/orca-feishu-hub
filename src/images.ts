import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { chmod, lstat, rm } from 'node:fs/promises'
import { dirname, join, basename } from 'node:path'
import { requireThat } from './model'
const exec = promisify(execFile)
// macOS ships ImageIO via sips. Always inspect dimensions before decoding a large file.
export async function preview(original: string, guard: () => void) {
  guard()
  const args = { shell: false, timeout: 8000, maxBuffer: 32768 } as const
  const { stdout } = await exec(
    '/usr/bin/sips',
    ['-g', 'pixelWidth', '-g', 'pixelHeight', original],
    args
  )
  const w = Number(/pixelWidth:\s+(\d+)/.exec(stdout)?.[1]),
    h = Number(/pixelHeight:\s+(\d+)/.exec(stdout)?.[1])
  requireThat(w > 0 && h > 0 && w * h <= 48000000 && Math.max(w, h) <= 24000, '图片尺寸异常')
  if (Math.max(w, h) <= 2048) return
  const output = join(dirname(original), basename(original) + '.preview.png')
  try {
    guard()
    await exec('/usr/bin/sips', ['-s', 'format', 'png', '-Z', '2048', original, '--out', output], args)
    const info = await lstat(output)
    requireThat(info.isFile() && info.size > 0 && info.size <= 8 * 1024 * 1024, '预览文件过大')
    await chmod(output, 0o600)
    guard()
    return output
  } catch (e) {
    await rm(output, { force: true })
    throw e
  }
}
