# 0013 · 用请求头猜"这是不是一次导航"，本身就是缺陷

- **引入**：0.2.0 的 `7bf840b`（修 0012 时引入的 `wantsPage()`）
- **修复**：本次 review 整改（删除 `wantsPage()`，改为"没有凭据就是没有凭据"）
- **影响**：两个方向都会坏——把导航认成资源调用，访客看到 Web 构建自带的验证页；把资源调用认成导航，前端拿到一段 HTML 而不是它认识的 401。

## 现象

0012 修完之后，对外端口的裸导航会 302 到 `/login`，看起来对了。但 `7bf840b` 的实现靠一个启发式：

```js
function wantsPage(request) {
  if (request.method !== 'GET') return false
  const mode = request.headers['sec-fetch-mode']
  if (mode !== undefined) return mode === 'navigate'
  return String(request.headers.accept ?? '').includes('text/html')
}
```

只要 `wantsPage()` 为真、又没有会话 cookie 和 `token`，就 302。问题在于：

- `sec-fetch-*` 是一组**可选**头。老浏览器、命令行工具、某些代理转发、以及所有自己拼 HTTP 请求的客户端都不会带。
- `Accept` 只能说明"我愿意接收 HTML"，不能说明"我在导航"。`Accept: text/html` 的 `fetch()` 完全合法。
- 一个 `GET /assets/app.js` 请求如果碰巧带 `Accept: */*`，`includes('text/html')` 为假，走代理，正常；但换成 `Accept: text/html, */*` 就翻到 302 分支，前端拿到一段 HTML 而不是 401——它本来能识别 401 并跳登录页，现在只会报解析错误。

也就是说这个函数**没有正确答案可给**：它拿到的信息不足以判断意图，任何选择在两个方向上都会误判一部分调用方。

## 根因

把"我想让访客体验好一点"这个产品诉求，翻译成了"猜请求者的意图"这个技术动作。

真正的判断依据其实早就在请求里，而且不需要猜：**这个请求有没有凭据**。有 `?token=`（表单交回来的那一跳）或者有 `dsh-auth-*` 会话 cookie，就是允许通过；两样都没有，就是没有通过。至于对方是浏览器还是脚本、想拿 HTML 还是 JSON，与"该不该放行"无关。

## 为什么直到出事才暴露

因为启发式在**最常见的那条路径上是对的**。真实浏览器导航一定带 `sec-fetch-mode: navigate`，所以手工点开、贴地址栏都能进 `/login`，肉眼验收通过；`curl` 不带 `sec-fetch-*`，但也不带 `Accept: text/html`，走代理拿到 401，看起来"符合预期"。

缺陷只在中间地带出现：带 `Accept: text/html` 的非导航请求，或者带 `sec-fetch-mode: navigate` 却没有 cookie 的后台预取。这些情况既不在手工验收里，也没有出现在端到端脚本里——脚本用的 `fetch` 默认 `Accept: */*`，恰好绕过。

判据：**当一段逻辑的正确性依赖于"大多数客户端碰巧如此"时，它不会在测试里失败，只会在别人的环境里失败。**

## 修法

删掉 `wantsPage()`，让路由只回答"有没有凭据"：

```js
const handedOver = new URL(path, 'http://gateway.invalid').searchParams.has('token')
if (!handedOver && !hasSession) {
  response.writeHead(401, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  response.end(REFUSAL_PAGE)
  return
}
```

`REFUSAL_PAGE` 是一张只有几行的说明页：告诉访问者需要密码、并给出 `/login` 的链接。两个方向上的行为因此都变得确定：

| 请求 | 之前 | 现在 |
| --- | --- | --- |
| 浏览器裸导航 | 302 → `/login`（依赖 `sec-fetch-mode`） | 401 + 说明页，页上有去 `/login` 的链接 |
| 前端 `fetch` 拿数据 | 401（跟 `Accept` 有关，可能误判成 302） | 401，正文是说明页，但**状态码确定** |
| 带 `?token=` 的交接 | 代理 | 代理（不变） |
| 带会话 cookie | 代理 | 代理（不变） |

代价是裸导航多了一次点击。作者在 review 里的判断是：**这一点体验损失远小于"猜错"的解释成本**，而且 401 是"未认证"的标准答案，任何前端都认识。

## 验证

`test/gateway.test.mjs` 里对应的断言改成了强度更高的形式——不再只检查状态码，而是检查**上游到底有没有收到请求**：

```
ok  cold visit is refused            401，正文含"前往密码页"
ok  a JSON fetch is refused          401，上游收到 0 个请求
ok  an asset request is refused      401，上游收到 0 个请求
ok  a POST is refused                401，上游收到 0 个请求
ok  token hand-off is proxied        200，上游收到 1 个请求
ok  visit with a session is proxied  200，上游收到 1 个请求
ok  an unrelated cookie is not a session  401，上游收到 0 个请求
```

关键改进是"上游收到几个请求"这个计数器：它把"被拦住了"和"被放行了但上游恰好也回 401"这两种情况彻底分开。只查状态码时两者的值相同。

## 教训

1. **能从凭据得出的结论，不要用启发式重算一遍。** 启发式唯一的作用是把"不知道"包装成"猜一个"，而猜错的成本由别人承担。
2. **可选请求头不能作为判定依据。** `sec-fetch-*`、`Accept`、`User-Agent` 都是提示（hint），不是契约。用它们做分流就等于承诺"所有客户端都像我测试的那个"。
3. **测试要数请求，不要只看状态码。** 一个 401 可能是"我拒了"，也可能"我转发了，对方拒了"；区分这两者只需要在桩服务器里加一个计数器。
4. 顺带一条给 review 的经验：当一段代码需要**解释自己为什么这么绕**时，先怀疑它该不该存在。`wantsPage()` 的注释写了四行，而删除它只需要两行判断。
