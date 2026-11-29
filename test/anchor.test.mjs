/**
 * Guard the installation anchor.
 *
 * The plugin is installed as a `link:` into a profile, so it has no
 * `node_modules` above it and can only borrow packages from the running dsh
 * installation. Finding that installation is therefore load-bearing twice: the
 * schema builder behind the settings page, and the CLI entry the Desktop child
 * is started with.
 *
 * The regression this locks down was reported as
 * `settings unavailable, Cannot find module '@deepseek-ai/schemastery'` after
 * the plugin had been working for days. The anchor used to be the environment
 * variable alone, falling back to the Electron archive layout. That variable is
 * exported by the shell wrapper, so it exists in a terminal but not in the
 * process that a person starts by hand — and not in the Desktop application
 * either. The anchor is now found by walking up from the running CLI entry, and
 * this file proves it works with no environment variable at all.
 *
 * The fixture is a synthetic installation under a temporary directory, so the
 * test does not depend on where dsh happens to be checked out on this machine.
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const PLUGIN = join(HERE, '..', 'index.js')

/**
 * A schemastery stand-in with the shape the plugin's `Config` uses.
 *
 * Only the calls `index.js` makes are implemented, and every one of them returns
 * a chainable object so the schema can be written exactly as written in the
 * plugin. The point here is the resolution path, not validation.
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
// properties, which is how the plugin uses it as \`z\`.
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
 * @param {string} label - what is being asserted.
 * @param {boolean} ok - the outcome.
 * @param {string} [detail] - extra context printed on failure.
 * @returns {void}
 */
function check(label, ok, detail = '') {
  checks += 1
  if (ok) return
  failures += 1
  console.error(`not ok: ${label}${detail === '' ? '' : `\n        ${detail}`}`)
}

/**
 * Build a fake installation whose CLI entry sits where `dsh` would put it.
 * @returns the temporary root and the probe script path.
 */
function buildInstallation() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-anchor-'))
  const dsh = join(root, 'node_modules', '@deepseek-ai', 'dsh')
  const schema = join(root, 'node_modules', '@deepseek-ai', 'schemastery')
  mkdirSync(dsh, { recursive: true })
  mkdirSync(schema, { recursive: true })
  writeFileSync(join(dsh, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.0.0' }))
  writeFileSync(join(schema, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/schemastery',
    version: '0.0.0',
    type: 'module',
    main: 'index.js',
    exports: { '.': './index.js' },
  }))
  writeFileSync(join(schema, 'index.js'), SCHEMA_STUB)
  // The probe stands in for `apps/cli/src/bin.ts`: it lives inside the
  // installation package, so argv[1] names the anchor.
  const probe = join(dsh, 'bin.js')
  writeFileSync(probe, `
const plugin = await import(${JSON.stringify(PLUGIN)})
const defined = plugin.Config !== undefined
console.log(defined ? 'CONFIG_DEFINED' : 'CONFIG_MISSING')
`)
  return { root, probe }
}

/**
 * Run the probe with a clean environment and an optional anchor override.
 * @param probe - the probe path, used as argv[1].
 * @param env - extra environment entries.
 * @returns combined stdout and stderr.
 */
function run(probe, env = {}) {
  const result = spawnSync(process.execPath, [probe], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', ...env },
  })
  return { out: `${result.stdout}${result.stderr}`, status: result.status }
}

const { root, probe } = buildInstallation()
try {
  // The reported failure: no DSH_INSTALL_DIR anywhere in the environment.
  const bare = run(probe)
  check('finds the installation from the CLI entry alone', bare.out.includes('CONFIG_DEFINED'), bare.out.trim())
  check('says nothing about schemastery when it resolved', !bare.out.includes('settings unavailable'), bare.out.trim())

  // A stale variable must not win over the entry Node was actually handed.
  const stale = run(probe, { DSH_INSTALL_DIR: join(root, 'does-not-exist') })
  check('ignores an environment anchor that is not a dsh package', stale.out.includes('CONFIG_DEFINED'), stale.out.trim())
  check('exits cleanly in both runs', bare.status === 0 && stale.status === 0, `status ${bare.status}/${stale.status}`)

  // With neither, the failure has to name every path it tried rather than
  // repeating the bare module error the user reported. The probe is written
  // outside the fixture so that Node's own resolution cannot accidentally walk
  // up into the fake installation and mask the report.
  const orphanRoot = mkdtempSync(join(tmpdir(), 'dsh-orphan-'))
  const orphan = join(orphanRoot, 'orphan.js')
  writeFileSync(orphan, `await import(${JSON.stringify(PLUGIN)})\n`)
  try {
    const lost = run(orphan, { DSH_INSTALL_DIR: join(orphanRoot, 'nowhere') })
    check('reports each candidate when none is an installation', lost.out.includes('no candidate installation provides'), lost.out.trim())
    check('names the unusable environment anchor in the report', lost.out.includes('nowhere'), lost.out.trim())
  } finally {
    rmSync(orphanRoot, { recursive: true, force: true })
  }
} finally {
  rmSync(root, { recursive: true, force: true })
}

if (failures > 0) {
  console.error(`${failures} of ${checks} anchor checks failed`)
  process.exit(1)
}
console.log(`all anchor checks pass (${checks})`)
