/**
 * The browser half of the password envelope, kept as source text.
 *
 * A LAN origin served over plain HTTP is not a secure context, so
 * `crypto.subtle` is unavailable there and the login page cannot lean on Web
 * Crypto. This module therefore ships a small, self-contained implementation
 * of the primitives the envelope needs — SHA-256, HMAC-SHA256,
 * PBKDF2-HMAC-SHA256, AES-256 and CTR keystream — so the page behaves the same
 * on `http://192.168.x.x` as it would on `https://`.
 *
 * The text is injected into the login page inside a classic script element and
 * is also loadable from Node for tests: `tests/browser-crypto.test.mjs` renders
 * it with `new Function` and checks every primitive against `node:crypto`
 * across random vectors.
 *
 * @module dsh-desktop-web/browser-crypto
 */

/**
 * Browser-global definitions: `sha256`, `hmacSha256`, `pbkdf2Sha256`,
 * `aesCtr` and `sealOpen`.
 *
 * Everything is expressed over `Uint8Array`; no primitive here allocates a
 * worker or depends on `window`, so the same text runs under Node.
 */
export const BROWSER_CRYPTO_SOURCE = String.raw`
var B64 = {
	encode: function (bytes) {
		var binary = '';
		for (var i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
		return btoa(binary);
	},
	decode: function (text) {
		var binary = atob(text);
		var bytes = new Uint8Array(binary.length);
		for (var i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
		return bytes;
	},
	hex: function (bytes) {
		var out = '';
		for (var i = 0; i < bytes.length; i += 1) out += ('0' + bytes[i].toString(16)).slice(-2);
		return out;
	},
};

var SHA256_K = new Uint32Array([
	0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
	0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
	0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
	0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
	0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
	0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
	0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
	0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr32(value, count) {
	return (value >>> count) | (value << (32 - count));
}

/** One SHA-256 digest over bytes. */
function sha256(bytes) {
	var length = bytes.length;
	var padded = new Uint8Array((((length + 9) + 63) >> 6) << 6);
	padded.set(bytes);
	padded[length] = 0x80;
	var view = new DataView(padded.buffer);
	view.setUint32(padded.length - 8, Math.floor(length / 536870912));
	view.setUint32(padded.length - 4, (length << 3) >>> 0);

	var h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
	var h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
	var w = new Uint32Array(64);

	for (var offset = 0; offset < padded.length; offset += 64) {
		for (var i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4);
		for (var j = 16; j < 64; j += 1) {
			var s0 = rotr32(w[j - 15], 7) ^ rotr32(w[j - 15], 18) ^ (w[j - 15] >>> 3);
			var s1 = rotr32(w[j - 2], 17) ^ rotr32(w[j - 2], 19) ^ (w[j - 2] >>> 10);
			w[j] = (w[j - 16] + s0 + w[j - 7] + s1) >>> 0;
		}
		var a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
		for (var k = 0; k < 64; k += 1) {
			var S1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
			var ch = (e & f) ^ (~e & g);
			var t1 = (h + S1 + ch + SHA256_K[k] + w[k]) >>> 0;
			var S0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
			var maj = (a & b) ^ (a & c) ^ (b & c);
			var t2 = (S0 + maj) >>> 0;
			h = g; g = f; f = e; e = (d + t1) >>> 0;
			d = c; c = b; b = a; a = (t1 + t2) >>> 0;
		}
		h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
		h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
	}

	var digest = new Uint8Array(32);
	var out = new DataView(digest.buffer);
	out.setUint32(0, h0); out.setUint32(4, h1); out.setUint32(8, h2); out.setUint32(12, h3);
	out.setUint32(16, h4); out.setUint32(20, h5); out.setUint32(24, h6); out.setUint32(28, h7);
	return digest;
}

/** Prepare the two HMAC pads for a key, so PBKDF2 can reuse them. */
function hmacPads(key) {
	var normalized = key.length > 64 ? sha256(key) : key;
	var inner = new Uint8Array(64);
	var outer = new Uint8Array(64);
	for (var i = 0; i < 64; i += 1) {
		var byte = normalized[i] || 0;
		inner[i] = byte ^ 0x36;
		outer[i] = byte ^ 0x5c;
	}
	return { inner: inner, outer: outer };
}

/** HMAC-SHA256 through prepared pads. */
function hmacWithPads(pads, message) {
	var inner = new Uint8Array(64 + message.length);
	inner.set(pads.inner);
	inner.set(message, 64);
	var outer = new Uint8Array(64 + 32);
	outer.set(pads.outer);
	outer.set(sha256(inner), 64);
	return sha256(outer);
}

/** HMAC-SHA256 over bytes. */
function hmacSha256(key, message) {
	return hmacWithPads(hmacPads(key), message);
}

/** PBKDF2-HMAC-SHA256; returns dkLen bytes. */
function pbkdf2Sha256(password, salt, iterations, dkLen) {
	var pads = hmacPads(password);
	var blocks = Math.ceil(dkLen / 32);
	var output = new Uint8Array(blocks * 32);
	for (var block = 1; block <= blocks; block += 1) {
		var seed = new Uint8Array(salt.length + 4);
		seed.set(salt);
		new DataView(seed.buffer).setUint32(salt.length, block);
		var u = hmacWithPads(pads, seed);
		var t = u.slice();
		for (var round = 1; round < iterations; round += 1) {
			u = hmacWithPads(pads, u);
			for (var i = 0; i < 32; i += 1) t[i] ^= u[i];
		}
		output.set(t, (block - 1) * 32);
	}
	return output.subarray(0, dkLen);
}

/*
 * The AES substitution box, spelled out rather than derived: deriving it at
 * load time needs careful GF(2^8) arithmetic, and a single slip there yields a
 * table that is self-consistent enough to look plausible while producing
 * ciphertext no other implementation agrees with. The literal table below is
 * checked against node:crypto by the test suite.
 */
var AES_SBOX = new Uint8Array([
	0x63, 0x7c, 0x77, 0x7b, 0xf2, 0x6b, 0x6f, 0xc5, 0x30, 0x01, 0x67, 0x2b, 0xfe, 0xd7, 0xab, 0x76,
	0xca, 0x82, 0xc9, 0x7d, 0xfa, 0x59, 0x47, 0xf0, 0xad, 0xd4, 0xa2, 0xaf, 0x9c, 0xa4, 0x72, 0xc0,
	0xb7, 0xfd, 0x93, 0x26, 0x36, 0x3f, 0xf7, 0xcc, 0x34, 0xa5, 0xe5, 0xf1, 0x71, 0xd8, 0x31, 0x15,
	0x04, 0xc7, 0x23, 0xc3, 0x18, 0x96, 0x05, 0x9a, 0x07, 0x12, 0x80, 0xe2, 0xeb, 0x27, 0xb2, 0x75,
	0x09, 0x83, 0x2c, 0x1a, 0x1b, 0x6e, 0x5a, 0xa0, 0x52, 0x3b, 0xd6, 0xb3, 0x29, 0xe3, 0x2f, 0x84,
	0x53, 0xd1, 0x00, 0xed, 0x20, 0xfc, 0xb1, 0x5b, 0x6a, 0xcb, 0xbe, 0x39, 0x4a, 0x4c, 0x58, 0xcf,
	0xd0, 0xef, 0xaa, 0xfb, 0x43, 0x4d, 0x33, 0x85, 0x45, 0xf9, 0x02, 0x7f, 0x50, 0x3c, 0x9f, 0xa8,
	0x51, 0xa3, 0x40, 0x8f, 0x92, 0x9d, 0x38, 0xf5, 0xbc, 0xb6, 0xda, 0x21, 0x10, 0xff, 0xf3, 0xd2,
	0xcd, 0x0c, 0x13, 0xec, 0x5f, 0x97, 0x44, 0x17, 0xc4, 0xa7, 0x7e, 0x3d, 0x64, 0x5d, 0x19, 0x73,
	0x60, 0x81, 0x4f, 0xdc, 0x22, 0x2a, 0x90, 0x88, 0x46, 0xee, 0xb8, 0x14, 0xde, 0x5e, 0x0b, 0xdb,
	0xe0, 0x32, 0x3a, 0x0a, 0x49, 0x06, 0x24, 0x5c, 0xc2, 0xd3, 0xac, 0x62, 0x91, 0x95, 0xe4, 0x79,
	0xe7, 0xc8, 0x37, 0x6d, 0x8d, 0xd5, 0x4e, 0xa9, 0x6c, 0x56, 0xf4, 0xea, 0x65, 0x7a, 0xae, 0x08,
	0xba, 0x78, 0x25, 0x2e, 0x1c, 0xa6, 0xb4, 0xc6, 0xe8, 0xdd, 0x74, 0x1f, 0x4b, 0xbd, 0x8b, 0x8a,
	0x70, 0x3e, 0xb5, 0x66, 0x48, 0x03, 0xf6, 0x0e, 0x61, 0x35, 0x57, 0xb9, 0x86, 0xc1, 0x1d, 0x9e,
	0xe1, 0xf8, 0x98, 0x11, 0x69, 0xd9, 0x8e, 0x94, 0x9b, 0x1e, 0x87, 0xe9, 0xce, 0x55, 0x28, 0xdf,
	0x8c, 0xa1, 0x89, 0x0d, 0xbf, 0xe6, 0x42, 0x68, 0x41, 0x99, 0x2d, 0x0f, 0xb0, 0x54, 0xbb, 0x16,
]);

function xtime(value) {
	return ((value << 1) ^ (value & 0x80 ? 0x1b : 0)) & 0xff;
}

/** Expand a 32-byte key into 15 AES-256 round keys. */
function aesExpandKey(key) {
	var rounds = 15;
	var words = 4 * rounds;
	var expanded = new Uint8Array(words * 4);
	expanded.set(key);
	var rcon = 1;
	for (var i = 8; i < words; i += 1) {
		var temp = expanded.slice((i - 1) * 4, i * 4);
		if (i % 8 === 0) {
			temp = new Uint8Array([
				AES_SBOX[temp[1]] ^ rcon, AES_SBOX[temp[2]], AES_SBOX[temp[3]], AES_SBOX[temp[0]],
			]);
			rcon = xtime(rcon);
		} else if (i % 8 === 4) {
			temp = new Uint8Array([AES_SBOX[temp[0]], AES_SBOX[temp[1]], AES_SBOX[temp[2]], AES_SBOX[temp[3]]]);
		}
		for (var b = 0; b < 4; b += 1) {
			expanded[i * 4 + b] = expanded[(i - 8) * 4 + b] ^ temp[b];
		}
	}
	return expanded;
}

/** Encrypt one 16-byte block in place-copy form. */
function aesEncryptBlock(roundKeys, block) {
	var state = new Uint8Array(block);
	for (var i = 0; i < 16; i += 1) state[i] ^= roundKeys[i];
	for (var round = 1; round < 15; round += 1) {
		for (var s = 0; s < 16; s += 1) state[s] = AES_SBOX[state[s]];
		var shifted = new Uint8Array(16);
		for (var row = 0; row < 4; row += 1) {
			for (var col = 0; col < 4; col += 1) {
				shifted[row + 4 * col] = state[row + 4 * ((col + row) % 4)];
			}
		}
		state = shifted;
		if (round !== 15 - 1) {
			for (var c = 0; c < 4; c += 1) {
				var a0 = state[c * 4], a1 = state[c * 4 + 1], a2 = state[c * 4 + 2], a3 = state[c * 4 + 3];
				var all = a0 ^ a1 ^ a2 ^ a3;
				state[c * 4] = a0 ^ all ^ xtime(a0 ^ a1);
				state[c * 4 + 1] = a1 ^ all ^ xtime(a1 ^ a2);
				state[c * 4 + 2] = a2 ^ all ^ xtime(a2 ^ a3);
				state[c * 4 + 3] = a3 ^ all ^ xtime(a3 ^ a0);
			}
		}
		for (var t = 0; t < 16; t += 1) state[t] ^= roundKeys[round * 16 + t];
	}
	return state;
}

/** AES-256-CTR keystream application; data is encrypted or decrypted alike. */
function aesCtr(key, iv, data) {
	var roundKeys = aesExpandKey(key);
	var counter = new Uint8Array(iv);
	var output = new Uint8Array(data.length);
	var offset = 0;
	while (offset < data.length) {
		var block = aesEncryptBlock(roundKeys, counter);
		for (var i = 0; i < 16 && offset + i < data.length; i += 1) {
			output[offset + i] = data[offset + i] ^ block[i];
		}
		offset += 16;
		for (var b = 15; b >= 0; b -= 1) {
			counter[b] += 1;
			if (counter[b] !== 0) break;
		}
	}
	return output;
}

/** Derive the 64-byte AES+HMAC key material from the password and salt. */
function deriveKey(password, salt, iterations) {
	var passwordBytes = new TextEncoder().encode(password);
	return pbkdf2Sha256(passwordBytes, salt, iterations, 64);
}

/**
 * Decrypt one envelope: returns the token, or undefined when the password is
 * wrong or the payload was tampered with.
 */
function sealOpen(password, salt, iv, ciphertext, tag, iterations) {
	var material = deriveKey(password, salt, iterations);
	var expected = hmacSha256(material.subarray(32, 64), concatBytes(salt, iv, ciphertext));
	if (!constantTimeEqual(expected, tag)) return undefined;
	var plain = aesCtr(material.subarray(0, 32), iv, ciphertext);
	for (var i = 0; i < 16; i += 1) if (plain[i] !== salt[i]) return undefined;
	return new TextDecoder().decode(plain.subarray(16));
}

function concatBytes(a, b, c) {
	var out = new Uint8Array(a.length + b.length + c.length);
	out.set(a);
	out.set(b, a.length);
	out.set(c, a.length + b.length);
	return out;
}

function constantTimeEqual(a, b) {
	if (a.length !== b.length) return false;
	var diff = 0;
	for (var i = 0; i < a.length; i += 1) diff |= a[i] ^ b[i];
	return diff === 0;
}
`
