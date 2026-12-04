/**
 * 用 `node:crypto` 交叉校验浏览器端密码学实现。
 *
 * 纯 HTTP 的局域网来源上登录页无法使用 Web Crypto，所以它自带 SHA-256 / HMAC /
 * PBKDF2 / AES-256-CTR。这些向量让这份重新实现保持诚实：每个原语都与平台实现对照，
 * 信封则检查往返、错误密码和篡改。
 *
 * 运行方式：`node test/browser-crypto.test.mjs`（纯 Node，无依赖）。
 */

import { createHash, createHmac, pbkdf2Sync, randomBytes, createCipheriv } from 'node:crypto'
import { BROWSER_CRYPTO_SOURCE } from '../browser-crypto.js'

const api = new Function(`${BROWSER_CRYPTO_SOURCE}
return { sha256, hmacSha256, pbkdf2Sha256, aesCtr, aesExpandKey, aesEncryptBlock, sealOpen, B64, deriveKey, concatBytes }`)()

let failures = 0
function check(name, ok, detail = '') {
	if (ok) {
		console.log(`ok   ${name}`)
		return
	}
	failures += 1
	console.log(`FAIL ${name}${detail === '' ? '' : `\n${detail}`}`)
}

const hex = bytes => Buffer.from(bytes).toString('hex')

// SHA-256，覆盖两个填充边界以及多分组输入。
for (const size of [0, 1, 55, 56, 63, 64, 65, 200, 1000]) {
	const input = randomBytes(size)
	check(`sha256 length=${size}`, hex(api.sha256(new Uint8Array(input))) === createHash('sha256').update(input).digest('hex'))
}

// HMAC，密钥长度小于、等于、大于 64 字节的分组大小。
for (const keySize of [0, 1, 32, 64, 65, 100]) {
	const key = randomBytes(keySize)
	const message = randomBytes(77)
	const expected = createHmac('sha256', key).update(message).digest('hex')
	check(`hmac-sha256 keyLength=${keySize}`, hex(api.hmacSha256(new Uint8Array(key), new Uint8Array(message))) === expected)
}

// PBKDF2-HMAC-SHA256，含多分组和多轮次的情况。
for (const [length, iterations] of [[16, 1], [32, 1], [64, 1], [64, 2], [64, 10], [100, 3]]) {
	const password = 'correct horse battery staple'
	const salt = randomBytes(16)
	const expected = pbkdf2Sync(password, salt, iterations, length, 'sha256').toString('hex')
	const actual = hex(api.pbkdf2Sha256(new TextEncoder().encode(password), new Uint8Array(salt), iterations, length))
	check(`pbkdf2 dkLen=${length} iterations=${iterations}`, actual === expected, `  expected ${expected}\n  actual   ${actual}`)
}

// AES-256-CTR 对照平台密码，跨越分组边界。
for (const size of [0, 1, 15, 16, 17, 32, 100, 1000]) {
	const key = randomBytes(32)
	const iv = randomBytes(16)
	const plaintext = randomBytes(size)
	const cipher = createCipheriv('aes-256-ctr', key, iv)
	const expected = Buffer.concat([cipher.update(plaintext), cipher.final()]).toString('hex')
	const actual = hex(api.aesCtr(new Uint8Array(key), new Uint8Array(iv), new Uint8Array(plaintext)))
	check(`aes-256-ctr length=${size}`, actual === expected, `  expected ${expected}\n  actual   ${actual}`)
}

// 单个原始分组，这样坏掉的 S-box 或 MixColumns 无法藏在 CTR 后面。
const fipsKey = Buffer.from('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f', 'hex')
const fipsPlain = Buffer.from('00112233445566778899aabbccddeeff', 'hex')
const ecb = createCipheriv('aes-256-ecb', fipsKey, null)
ecb.setAutoPadding(false)
const fipsExpected = Buffer.concat([ecb.update(fipsPlain), ecb.final()]).toString('hex')
const fipsActual = hex(api.aesEncryptBlock(api.aesExpandKey(new Uint8Array(fipsKey)), new Uint8Array(fipsPlain)))
check('aes-256 single block (FIPS-197 C.3)', fipsActual === fipsExpected, `  expected ${fipsExpected}\n  actual   ${fipsActual}`)

// 信封本身：往返、错误密码、被篡改的密文。
const password = 'hunter2 with spaces'
const salt = new Uint8Array(randomBytes(16))
const iv = new Uint8Array(randomBytes(16))
const iterations = 4096
const token = 'abc-DEF_123'
const material = api.deriveKey(password, salt, iterations)
const plain = api.concatBytes(salt, new TextEncoder().encode(token), new Uint8Array(0))
const ciphertext = api.aesCtr(material.subarray(0, 32), iv, plain)
const tag = api.hmacSha256(material.subarray(32, 64), api.concatBytes(salt, iv, ciphertext))
check('envelope round trip', api.sealOpen(password, salt, iv, ciphertext, tag, iterations) === token)
check('envelope rejects wrong password', api.sealOpen('wrong', salt, iv, ciphertext, tag, iterations) === undefined)
const tampered = new Uint8Array(ciphertext)
tampered[0] ^= 0x01
check('envelope rejects tampered ciphertext', api.sealOpen(password, salt, iv, tampered, tag, iterations) === undefined)

// Base64 是信封每个字段的传输格式。
const payload = new Uint8Array(randomBytes(48))
check('base64 round trip', hex(api.B64.decode(api.B64.encode(payload))) === hex(payload))

console.log(failures === 0 ? '\nall browser-crypto vectors pass' : `\n${failures} failure(s)`)
process.exit(failures === 0 ? 0 : 1)
