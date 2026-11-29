/**
 * Guard how this plugin finds the dsh installation it borrows from.
 *
 * The plugin is installed as a `link:` into a profile, so nothing above its
 * checkout provides `node_modules`; every shared package — the schema builder
 * behind the settings page, the CLI entry the Desktop child is started with —
 * has to come from the installation. Finding that installation is therefore
 * load-bearing, and getting it wrong is silent: the plugin loads, serves, and
 * merely loses its settings page.
 *
 * Two resolutions are tested, because they have different authorities:
 *
 * - `apply` runs with a context, so it reads `profileContext.installAnchor`, the
 *   path the launcher itself resolved. That is the normal path and cannot be
 *   wrong.
 * - `Config` is an export, so the schema must be built while this module is
 *   imported — before any context exists. That leaves environmental facts only,
 *   which is where the reported bug lived.
 *
 * The fixture is a synthetic installation in a temporary directory, so these
 * checks do not depend on where dsh happens to live on this machine, and one of
 * them reproduces the reported failure: a process started by hand, with no
 * `DSH_INSTALL_DIR` anywhere, must still find the installation — and when it
 * genuinely cannot, it must say which facts it checked instead of printing a
 * bare module error.
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const PLUGIN = join(HERE, '..', 'index.js')

/**
 * A schemastery stand-in with the shape `index.js` uses.
 *
 * Only the calls the plugin makes are implemented, chained so the schema reads
 * exactly as written in the plugin. The subject of these checks is resolution,
 * not validation.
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
 * Record one assertion.
 * @param label - what is being asserted.
 * @param ok - the outcome.
 * @param detail - extra context printed on failure.
 * @returns nothing.
 */
function check(label, ok, detail = '') {
  checks += 1
  if (ok) return
  failures += 1
  console.error(`not ok: ${label}${detail === '' ? '' : `\n        ${detail}`}`)
}

/**
 * Build a fake installation whose CLI entry sits where `dsh` puts it, and whose
 * manifest declares that entry the way the real one does.
 * @returns the temporary root plus the manifest and CLI paths.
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
 * Run a script with a clean environment plus the given entries.
 * @param script - the script path, which becomes argv[1].
 * @param env - extra environment entries.
 * @returns combined output and exit status.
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
  // 1. The reported failure. `dsh` started from a shell exports
  //    DSH_INSTALL_DIR; a person running the CLI by hand does not, and the
  //    plugin used to answer that with the Electron archive path.
  const probe = join(dsh, 'lib', 'bin.js')
  writeFileSync(probe, `
const plugin = await import(${JSON.stringify(PLUGIN)})
console.log(plugin.Config === undefined ? 'CONFIG_MISSING' : 'CONFIG_DEFINED')
`)
  const bare = run(probe)
  check('finds the installation from the CLI entry alone', bare.out.includes('CONFIG_DEFINED'), bare.out.trim())
  check('does not report a missing schema when it resolved', !bare.out.includes('settings unavailable'), bare.out.trim())
  check('exits cleanly', bare.status === 0, `status ${bare.status}`)

  // 2. An environment variable that outlived its checkout must not be believed.
  //    It is inherited by children, so a stale value is a real possibility, and
  //    the manifest is what decides.
  const stale = run(probe, { DSH_INSTALL_DIR: join(outside, 'gone') })
  check('ignores an environment anchor that is not a dsh package', stale.out.includes('CONFIG_DEFINED'), stale.out.trim())

  // 3. With neither fact available the message must name what was checked. The
  //    old one printed `Cannot find module '@deepseek-ai/schemastery'`, which
  //    reads like a broken install rather than an anchor this plugin failed to
  //    find — that message cost two days.
  const orphan = join(outside, 'orphan.js')
  writeFileSync(orphan, `await import(${JSON.stringify(PLUGIN)})\n`)
  const lost = run(orphan, { DSH_INSTALL_DIR: join(outside, 'nowhere') })
  check('names both facts it relied on', lost.out.includes('DSH_INSTALL_DIR') && lost.out.includes('process.argv[1]'), lost.out.trim())
  check('does not blame schemastery for a missing anchor', !lost.out.includes("Cannot find module '@deepseek-ai/schemastery'"), lost.out.trim())
  check('still imports, with no settings page', lost.status === 0, `status ${lost.status}`)

  // 4. A directory that carries the right manifest is accepted even when it is
  //    not the checkout running this process — a packaged runtime is exactly
  //    that case, and the manifest is the only thing distinguishable from
  //    inside.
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
