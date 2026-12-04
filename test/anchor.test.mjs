/**
 * 守护本插件查找其所借用的 dsh 安装包的方式。
 *
 * 插件是以 `link:` 的方式装进 profile 的，所以它自己的检出之上没有任何
 * `node_modules`；每一个共享包——设置页背后的 schema 构造器、Desktop 子进程启动时用的
 * CLI 入口——都必须来自安装包。因此找到那个安装包是承重的，而找错是静默的：
 * 插件照常加载、照常服务，只是丢掉了设置页。
 *
 * 这里测试两种解析方式，因为它们的权威依据不同：
 *
 * - `apply` 带着 context 运行，所以它读 `profileContext.installAnchor`，也就是启动器
 *   自己解析出的路径。这是正常路径，不可能错。
 * - `Config` 是一个导出，所以 schema 必须在本模块被导入时构造——那时还没有任何
 *   context。于是只剩环境事实可用，而报告的 bug 就出在这里。
 *
 * fixture 是临时目录里合成的安装包，所以这些检查不依赖 dsh 恰好装在本机的何处；
 * 其中一条重现了上报的失败：一个手工启动、没有任何 `DSH_INSTALL_DIR` 的进程，
 * 仍必须找到安装包——而真的找不到时，它必须说明检查了哪些事实，而不是打印
 * 一句光秃秃的模块错误。
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const PLUGIN = join(HERE, '..', 'index.js')

/**
 * 一个形态与 `index.js` 用法一致的 schemastery 替身。
 *
 * 只实现插件会用到的调用，并做成链式，让 schema 读起来与插件里写的完全一样。
 * 这些检查的对象是解析，而不是校验。
 */
const SCHEMA_STUB = `
const chain = () => {
  const node = {
    step: () => node, min: () => node, max: () => node,
    default: () => node, volatile: () => node,
  }
  return node
}
// The real builder is a function that also carries the constructors as
// properties, which is how the plugin uses it as z.
export default function schema() {
  return { object: () => ({ describe: () => ({}) }) }
}
schema.object = () => ({ describe: () => ({}) })
schema.number = chain
schema.string = chain
schema.boolean = chain
`

let failures = 0
let checks = 0

/**
 * 记录一条断言。
 * @param label - 被断言的内容。
 * @param ok - 结果。
 * @param detail - 失败时打印的额外上下文。
 * @returns 无。
 */
function check(label, ok, detail = '') {
  checks += 1
  if (ok) return
  failures += 1
  console.error(`not ok: ${label}${detail === '' ? '' : `\n        ${detail}`}`)
}

/**
 * 造一个假安装包：CLI 入口放在 `dsh` 会放的位置，manifest 也像真包那样声明该入口。
 * @returns 临时根目录，以及 manifest 和 CLI 路径。
 */
function buildInstallation() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-anchor-'))
  const dsh = join(root, 'node_modules', '@deepseek-ai', 'dsh')
  const schema = join(root, 'node_modules', '@deepseek-ai', 'schemastery')
  mkdirSync(join(dsh, 'lib'), { recursive: true })
  mkdirSync(schema, { recursive: true })
  writeFileSync(join(dsh, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh',
    version: '0.0.0',
    type: 'module',
    bin: { dsh: 'lib/bin.js' },
    dependencies: { '@deepseek-ai/schemastery': '0.0.0' },
  }))
  writeFileSync(join(schema, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/schemastery',
    version: '0.0.0',
    type: 'module',
    main: 'index.js',
    exports: { '.': './index.js' },
  }))
  writeFileSync(join(schema, 'index.js'), SCHEMA_STUB)
  return { root, dsh, cli: join(dsh, 'lib', 'bin.js') }
}

/**
 * 用干净环境加上给定条目来运行一段脚本。
 * @param script - 脚本路径，它会成为 argv[1]。
 * @param env - 额外的环境条目。
 * @returns 合并后的输出与退出码。
 */
function run(script, env = {}) {
  const result = spawnSync(process.execPath, [script], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', ...env },
  })
  return { out: `${result.stdout}${result.stderr}`, status: result.status }
}

const { root, dsh } = buildInstallation()
const outside = mkdtempSync(join(tmpdir(), 'dsh-outside-'))
try {
  // 1. 上报的失败场景。从 shell 启动 `dsh` 时，
  //    shell 会导出 DSH_INSTALL_DIR；手工运行 CLI 的人则没有，
  //    而插件过去会用 Electron 归档路径来回应。
  const probe = join(dsh, 'lib', 'bin.js')
  writeFileSync(probe, `
const plugin = await import(${JSON.stringify(PLUGIN)})
console.log(plugin.Config === undefined ? 'CONFIG_MISSING' : 'CONFIG_DEFINED')
`)
  const bare = run(probe)
  check('finds the installation from the CLI entry alone', bare.out.includes('CONFIG_DEFINED'), bare.out.trim())
  check('does not report a missing schema when it resolved', !bare.out.includes('settings unavailable'), bare.out.trim())
  check('exits cleanly', bare.status === 0, `status ${bare.status}`)

  // 2. 一个比其检出活得更久的环境变量，不能被相信。
  //    它会被子进程继承，所以陈旧值是真实可能，
  //    由 manifest 来裁决。
  const stale = run(probe, { DSH_INSTALL_DIR: join(outside, 'gone') })
  check('ignores an environment anchor that is not a dsh package', stale.out.includes('CONFIG_DEFINED'), stale.out.trim())

  // 3. 两个事实都不可用的时候，报错必须点明检查了什么。
  //    旧报错是 `Cannot find module '@deepseek-ai/schemastery'`，
  //    读起来像安装坏了，而不是本插件没能找到锚点——
  //    那条消息花了两天。
  const orphan = join(outside, 'orphan.js')
  writeFileSync(orphan, `await import(${JSON.stringify(PLUGIN)})\n`)
  const lost = run(orphan, { DSH_INSTALL_DIR: join(outside, 'nowhere') })
  check('names both facts it relied on', lost.out.includes('DSH_INSTALL_DIR') && lost.out.includes('process.argv[1]'), lost.out.trim())
  check('does not blame schemastery for a missing anchor', !lost.out.includes("Cannot find module '@deepseek-ai/schemastery'"), lost.out.trim())
  check('still imports, with no settings page', lost.status === 0, `status ${lost.status}`)

  // 4. 一个带有正确 manifest 的目录应当被接受，即便它
  //    不是运行本进程的那个检出——打包 runtime 正是
  //    这种情况，而在内部能区分它的只有 manifest。
  //    这样才不会误判。
  const adopting = run(probe, { DSH_INSTALL_DIR: dsh })
  check('accepts an environment anchor that carries the dsh manifest', adopting.out.includes('CONFIG_DEFINED'), adopting.out.trim())
} finally {
  rmSync(root, { recursive: true, force: true })
  rmSync(outside, { recursive: true, force: true })
}

if (failures > 0) {
  console.error(`${failures} of ${checks} anchor checks failed`)
  process.exit(1)
}
console.log(`all anchor checks pass (${checks})`)
