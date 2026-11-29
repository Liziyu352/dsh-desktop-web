# 0010 · 加载即死循环：运行时推导 AES S-box 的仿射变换写错

- **引入**：0.2.0 的 `browser-crypto.js` 第一版
- **修复**：`7422b43`
- **影响**：`browser-crypto.js` 一被 import 就卡死（进程无输出、无退出），连带所有引它的测试挂起。

## 现象

`node /tmp/crypto-test.mjs` 无任何输出，60 秒后被工具当作超时转后台任务。没有任何错误信息——因为是死循环，不是异常。

## 根因

第一版在加载时**生成** AES S-box：

```js
function buildSbox() {
  const sbox = new Uint8Array(256)
  for (let i = 0; i < 256; i += 1) {
    // 乘法逆元 + 仿射变换
    let x = inverse(i)
    for (let bit = 0; bit < 8; bit += 1) {
      sbox[i] |= ((x ^ rotr8(x, 1) ^ rotr8(x, 2) ^ rotr8(x, 3) ^ rotr8(x, 4)) >> bit & 1) << bit
    }
  }
  return sbox
}
```

这段的意图是 GF(2⁸) 上的乘法逆元加仿射变换 `s = b ⊕ (b≪1) ⊕ (b≪2) ⊕ (b≪3) ⊕ (b≪4) ⊕ 0x63`（位序 c = 0x63）。写错的地方在于：

- 逆元 `inverse(i)` 的实现含 `while` 循环，在 `i = 0`（逆元定义为 0）或某个错误的分支里不收敛
- `rotr8` 与移位的方向/宽度混用：GF(2⁸) 的循环移位是**8 位**模 `x⁸+x⁴+x³+x+1`，不是简单的 `>>`

结果：要么死循环，要么产出一张"自洽但错"的表。

## 为什么修法不是"把生成逻辑改对"

可以改对，但代价不成比例。S-box 是**固定的 256 个常量**，全世界所有 AES 实现共用同一张表；在加载时用二十来行位运算重新推导它，收益为零，风险是"看起来对但其实错"——危险性极高，因为错的 S-box 会让加密/解密**互相自洽**（自己加自己解都对），只有与标准实现比对时才暴露。

## 修法

**硬编码标准表**，并在注释里写清理由：

> deriving it at load time needs careful GF(2⁸) arithmetic, and a single slip there yields a table that is self-consistent enough to look plausible while producing ciphertext no other implementation agrees with

表的生成方式：一段一次性 node 脚本按 GF(2⁸) 定义算出 256 项，写入前核对 `sbox[0] = 0x63`、`sbox[1] = 0x7c`、`sbox[255] = 0x16` 三个已知锚点，然后按 16 行 × 16 列排版写进文件。

## 验证

**与 `node:crypto` 逐项比对**（这是唯一可信的判据，自洽性不算）：

- `aes-256 single block (FIPS-197 C.3)`：`aesEncryptBlock(roundKeys, fipsPlain)` → `8ea2b7ca516745bfeafc49904b496089`，与 `node:crypto` 的 `aes-256-ecb` 一致
- `aes-256-ctr` 8 组长度（0/1/15/16/17/32/100/1000）全部与 `node:crypto` 的 `aes-256-ctr` 一致；其中全零 key/iv/16 字节明文 → `f29000b62a499fd0a9f39a6add2e7780`
- 信封交叉验证：`/tmp/gw-envelope-test.mjs` 用 `node:crypto` **手工构造**信封，浏览器侧 `sealOpen()` 解出原 token；错密码 / 篡改密文 / 篡改 salt 三种都返回 `undefined`

## 附带教训（这是排查中最容易走偏的一步）

首次跑测试时 `aes-256 block vector` 报 FAIL：

```
expected 8ea2b7ca516745bfeafc49904b496089
actual   f28122856e1cf9a7216a30d111f3997f
```

差点被当成 S-box 错。实际是**我的测试写错了**：我把 CTR 的输出（`plaintext XOR E(counter)`）拿去和 ECB 单块（`E(plaintext)`）比。两者本就不该相等。

**CTR 不能用单块 ECB 向量断言。** 正确的做法是绕开 CTR 直接测 `aesEncryptBlock`（此时确实等于 FIPS-197 向量），或整体比对 CTR 输出（此时应等于 `node:crypto` 的 CTR 输出）。

## 教训

1. **固定常量就硬编码。** 不要为了"优雅"在加载时推导它，尤其当推导涉及位运算时。
2. **自洽不等于正确。** 只有与外部权威实现比对才能证明密码学代码是对的。
3. **测试失败时先怀疑测试。** 上面那次 FAIL 是测试的错，不是代码的错；如果不先分离这两者，会去"修"一个本来正确的实现。
