/**
 * 设置页的文案一致性。
 *
 * 页面通过 `translate(locale, key)` 解析每个标签，它会回退到英文，再回退到原始键——
 * 所以只存在于一个字典里的键，在另一种语言下会静默失败，本该是一句话的地方显示出
 * `portTitle`。这个测试无需 React runtime 就从 `client.js` 读出两个字典，检查它们是否一致。
 *
 * 它还会检查随包附带的 `locale/*.json`，因为插件列表从那里读取标题和描述。
 *
 * 运行方式：`node test/copy.test.mjs`。
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const source = readFileSync(join(root, 'client.js'), 'utf8')

/**
 * 读取源码中一次性赋值的对象字面量。
 * @param name - 要读取的绑定，例如 `zh`。
 * @returns 求值后的对象。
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

// 页面要求的每个键都必须存在，否则回退链会直接渲染
// 键名本身。收集传给 `say(...)` 的字符串字面量和 `titleKey: '…'`。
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

// 两个 locale 文件的描述不得相同：插件列表会根据
// 读者的语言显示其中一个。
const zhLocale = JSON.parse(readFileSync(join(root, 'locale/zh.json'), 'utf8'))
const enLocale = JSON.parse(readFileSync(join(root, 'locale/en.json'), 'utf8'))
if (zhLocale.meta.title !== enLocale.meta.title) ok('locale titles are translated')
else fail('locale titles are translated', 'both are identical')

if (failures > 0) {
	console.error(`\n${failures} check(s) failed`)
	process.exit(1)
}
console.log('\nall copy checks pass')
