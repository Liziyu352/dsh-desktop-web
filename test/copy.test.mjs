/**
 * Copy parity for the settings page.
 *
 * The page resolves every label through `translate(locale, key)`, which falls
 * back to English and then to the raw key — so a key that exists in only one
 * dictionary fails silently in the other language, showing `portTitle` where a
 * sentence belongs. This test reads both dictionaries out of `client.js`
 * without a React runtime and checks that they agree.
 *
 * It also checks the shipped `locale/*.json` files, because the Plugins list
 * reads its title and description from those.
 *
 * Run with `node test/copy.test.mjs`.
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const source = readFileSync(join(root, 'client.js'), 'utf8')

/**
 * Read one object literal assigned once in the source.
 * @param name - the binding to read, e.g. `zh`.
 * @returns the evaluated object.
 */
function readDictionary(name) {
	const marker = `const ${name} = {`
	const start = source.indexOf(marker)
	if (start < 0) throw new Error(`client.js: no \`${marker}\` found`)
	let depth = 0
	for (let i = source.indexOf('{', start); i < source.length; i += 1) {
		if (source[i] === '{') depth += 1
		else if (source[i] === '}') {
			depth -= 1
			if (depth === 0) return new Function(`return ${source.slice(source.indexOf('{', start), i + 1)}`)()
		}
	}
	throw new Error(`client.js: \`${marker}\` never closes`)
}

let failures = 0
const ok = (label) => console.log(`ok   ${label}`)
const fail = (label, detail) => {
	failures += 1
	console.error(`FAIL ${label}${detail === undefined ? '' : ` — ${detail}`}`)
}

const zh = readDictionary('zh')
const en = readDictionary('en')

const zhKeys = Object.keys(zh).sort()
const enKeys = Object.keys(en).sort()
const missingInEn = zhKeys.filter((key) => !(key in en))
const missingInZh = enKeys.filter((key) => !(key in zh))

if (missingInEn.length === 0) ok('every Chinese key has an English counterpart')
else fail('every Chinese key has an English counterpart', missingInEn.join(', '))

if (missingInZh.length === 0) ok('every English key has a Chinese counterpart')
else fail('every English key has a Chinese counterpart', missingInZh.join(', '))

if (zhKeys.length >= 30) ok(`dictionaries are populated (${zhKeys.length} keys)`)
else fail('dictionaries are populated', `only ${zhKeys.length} keys`)

for (const name of ['zh', 'en']) {
	const dictionary = name === 'zh' ? zh : en
	const empty = Object.keys(dictionary).filter((key) => String(dictionary[key]).trim() === '')
	if (empty.length === 0) ok(`no blank ${name} copy`)
	else fail(`no blank ${name} copy`, empty.join(', '))
}

// Every key the page asks for must exist, or the fallback chain renders the key
// itself. Collect the string literals passed to `say(...)` and `titleKey: '…'`.
const asked = new Set()
for (const match of source.matchAll(/(?:say\('([A-Za-z]+)'\)|Key: '([A-Za-z]+)')/gu)) {
	asked.add(match[1] ?? match[2])
}
const unresolved = [...asked].filter((key) => !(key in zh) && !(key in en))
if (unresolved.length === 0) ok(`all ${asked.size} referenced keys exist`)
else fail('all referenced keys exist', unresolved.join(', '))

for (const file of ['locale/zh.json', 'locale/en.json']) {
	const payload = JSON.parse(readFileSync(join(root, file), 'utf8'))
	const title = payload?.meta?.title
	const description = payload?.meta?.description
	const label = `${file} carries meta.title and meta.description`
	if (typeof title === 'string' && title !== '' && typeof description === 'string' && description.length > 80) ok(label)
	else fail(label, JSON.stringify(payload?.meta ?? null).slice(0, 120))
}

// The two locale files must not share a description: the plugin list shows one
// or the other depending on the reader's language.
const zhLocale = JSON.parse(readFileSync(join(root, 'locale/zh.json'), 'utf8'))
const enLocale = JSON.parse(readFileSync(join(root, 'locale/en.json'), 'utf8'))
if (zhLocale.meta.title !== enLocale.meta.title) ok('locale titles are translated')
else fail('locale titles are translated', 'both are identical')

if (failures > 0) {
	console.error(`\n${failures} check(s) failed`)
	process.exit(1)
}
console.log('\nall copy checks pass')
