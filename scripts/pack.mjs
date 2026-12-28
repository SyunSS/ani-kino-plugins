import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { resolve, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const distDir = join(rootDir, 'dist')

rmSync(distDir, { recursive: true, force: true })
mkdirSync(distDir, { recursive: true })

const entries = readdirSync(rootDir, { withFileTypes: true })
let packed = 0

for (const entry of entries) {
  if (!entry.isDirectory() || !entry.name.startsWith('ani-kino-plugin-')) continue
  const pluginDir = join(rootDir, entry.name)
  const manifestPath = join(pluginDir, 'plugin.json')
  if (!existsSync(manifestPath)) continue

  const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8'))
  const id = (manifest.id || entry.name).trim()
  const outFile = join(distDir, `${id}.akpkg`)

  // 打包为标准 ZIP 容器并以 .akpkg 命名，确保 plugin.json 位于归档根目录
  // 宿主运行时生成的缓存和配置可能含有登录凭据，发布包只包含插件资源。
  execFileSync('zip', ['-r', '-q', outFile, '.', '-x', '.kv.json', '.config.json'], { cwd: pluginDir })
  console.log(`已打包: ${id}.akpkg (v${manifest.version})`)
  packed++
}

if (packed === 0) {
  console.error('未找到可打包的插件目录')
  process.exit(1)
}
console.log(`打包完成，共生成 ${packed} 个 .akpkg 插件包 -> dist/`)
