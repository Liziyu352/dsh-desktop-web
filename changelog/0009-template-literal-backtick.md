# 0009 · 登录页脚本崩在 `ReferenceError`：`String.raw` 被注释里的反引号截断

- **引入**：0.2.0 的 `browser-crypto.js`
- **修复**：`7422b43`
- **影响**：密码页整个不可用（脚本语法错误，表单提交无反应）。

## 现象

```
Uncaught ReferenceError: login is not defined
```

以及一次构建期的 `SyntaxError: Unexpected identifier 'data'`（指向 `browser-crypto.js:225`）。

## 根因

浏览器侧密码学实现（SHA-256 / HMAC / PBKDF2 / AES-256-CTR）必须以源码字符串形式同时供两个场景使用：

1. 内联进登录页的 `<script>`（浏览器里没有模块加载器，且局域网 http 是非安全上下文，`crypto.subtle` 不可用）
2. 在 Node 里用 `new Function` 加载做向量测试

所以它被写成：

```js
export const BROWSER_CRYPTO_SOURCE = String.raw`
  … 数百行浏览器 JS …
`
```

**`String.raw` 仍然是一个模板字面量**——反引号依旧会结束它，`${}` 依旧会插值。而那段代码里出现过：

```js
// The form lives on /login; …
```

不，真正致命的是注释里带反引号的写法，例如：

```js
// … reads `data` and decrypts it …
```

模板在 `` `data` `` 处提前闭合，后面的 JS 变成真正的代码 → `SyntaxError`。同理，另一处注释里写了 `/login` 的反引号形式，闭合后剩下的片段被当成标识符 → `ReferenceError: login is not defined`。

## 为什么直到出事才暴露

`String.raw` 看起来像"原样字符串"，让人以为里面的内容不会被解析。**它只阻止转义序列的解释，不阻止模板语法本身。** 这个错觉很自然，因为 `String.raw` 的常见用途正是"不要处理我的反斜杠"。

## 修法

**模板内任何位置都不写反引号**，包括注释。改后的注释是这样的：

```js
// The form lives on /login; the Web build only accepts the token on the root
// path, so the path is replaced rather than kept.
```

以及

```js
// … is encrypted or decrypted alike …
```

并在 `browser-crypto.js` 顶部加了明确警告注释。

## 验证

- `node --check browser-crypto.js` 通过
- `node test/browser-crypto.test.mjs` → `all browser-crypto vectors pass`（35 项：sha256 9 组长度、hmac 6 组、pbkdf2 6 组、aes-256-ctr 8 组、FIPS-197 单块、信封三项、base64 往返）
- 网关测试里断言登录页 HTML 含内联 crypto 且能被浏览器解析（`test/gateway.test.mjs` 的 `login page` 组）

## 教训

**`String.raw` 不是原始文本容器。** 把 JS 代码放进模板字面量时，反引号与 `${` 是禁区，注释里也不例外——而注释恰恰是最容易被忽略的地方，因为"注释不执行"让人以为它不会被词法分析。词法分析在注释之前。
