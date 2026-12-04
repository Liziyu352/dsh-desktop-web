# 0012 · 对外端口打开的是 DSH 自带的验证页，不是密码页

> **后续**：本页的修法（`wantsPage()` 启发式 + 302）已在一次代码 review 后被撤销，
> 改为「没有凭据就是没有凭据」——401 加一张说明页，不再猜请求者意图。
> 撤销的理由与代价见 [0013](0013-no-more-guessing.md)。本页保留原始推导过程，
> 因为「为什么第一版会想到猜」和「为什么猜这个动作本身有缺陷」是两个教训。

- **引入**：0.2.0 的密码门（`gateway.js` 首次成文时）
- **修复**：`7bf840b`（`gateway.js` 增加导航重定向）
- **影响**：对外端口看起来"能用但不友好"——访客第一眼看到的是一张要求输入长 token 的页面，而这张页面上根本没有获取 token 的途径。

## 现象

用户从平板访问 `http://<内网 IP>:11451/`，看到的是 DSH Web 构建自带的 **Connect to this Host**：

```
$ curl -s http://127.0.0.1:11451/ | grep -o '<title>.*</title>'
<title>Connect to this Host</title>
```

而同一端口上的 `/login` 才是本项目的密码页：

```
$ curl -s http://127.0.0.1:11451/login | grep -o '<title>.*</title>'
<title>DeepSeek Harness</title>
```

同时 `socat` 与密码门都在正常工作、`/api/envelope` 也能返回信封——**功能没坏，只是入口错了**。用户的原话是"访问 11451 会打开 Deepseek Harness 自带的验证系统（连接之后输入一段很长的 token，或者等待已认证的机器批准）"，并追问这是不是写炸了。

## 根因

`gateway.js` 的路由只有三条：`/api/envelope`、`/login`、**其余全部转发**。

```js
if (pathname === '/api/envelope') { … }
if (pathname === '/login' || pathname === '/login/') { … }
// 其余：rewriteAuthorities(headers) 后代理到 Web 构建
```

也就是说 `GET /` 被原样交给了后面的 Web 构建。而 Web 构建自己有一套鉴权（`packages/host/authentication-token`）：没有 `?token=`、也没有 `dsh-auth-*` cookie 的请求，它会回 401 并渲染自己的 "Connect to this Host" 页面。

设计密码门时的心理模型是"访客总会先看到 /login"，但**没有任何东西保证这一点**：访客会直接敲根路径，浏览器也会直接开根路径。于是密码门成了一个"必须先知道 `/login` 才用得上"的门——这等于没门。

## 为什么直到出事才暴露

这个缺陷的特征是**功能测试全绿**：`/login` 200、`/api/envelope` 200、带 token 的 `/?token=` 303、带 cookie 200、`/desktop-web/status` 200。每一项都能过，因为测的正是"知道该访问哪个路径"的人会访问的路径。

真正漏掉的是**第一跳**：一个不知道 `/login` 存在的人敲根域名会发生什么。之前的端到端脚本每一条都显式指定了路径，从没测过"裸导航"。

这类缺陷的判据是：**如果你把每个 URL 单独拿出来测，全都对；把用户放进去从零开始走，第二步就断**。测试用例按"我知道协议"来写时，永远测不到它。

## 修法

在代理分支之前，识别"浏览器在导航（点链接 / 敲地址栏）"这一动作，若它没有会话 cookie 且没有携带 `token`，就 302 到 `/login`：

```js
if (wantsPage(incoming) && !new URL(path, 'http://gateway.invalid').searchParams.has('token')) {
  const hasSession = (incoming.headers.cookie ?? '')
    .split(';')
    .some((entry) => SESSION_COOKIE.test(entry.trim().split('=')[0] ?? ''))
  if (!hasSession) {
    outgoing.writeHead(302, { location: '/login', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' })
    outgoing.end()
    return
  }
}
```

四个判断条件各有理由，缺一个都会坏：

| 条件 | 不加会怎样 |
| --- | --- |
| `wantsPage(incoming)`（`GET` + `sec-fetch-mode: navigate`，无该头时看 `accept` 含 `text/html`） | 把 fetch/XHR/静态资源也 302 掉，前端拿到一段 HTML 当 JSON 解析，报错比 401 更难查 |
| 没有 `token` 查询参数 | 表单交回 `/?token=…` 时浏览器**还没有 cookie**，会被立刻弹回 `/login`，形成死循环 |
| 没有 `dsh-auth-*` cookie | 已登录的访客每次刷新都被踢回表单 |
| 只匹配 `dsh-auth-<43 位 base64url>` | 任意同名 cookie（或攻击者构造的 `dsh-auth-x`）不该被当作"已登录" |

`wantsPage` 的兜底分支（看 `accept`）是为不发 `sec-fetch-mode` 的旧浏览器准备；这是**降级判断**，当时登记为 H8——该 hack 现已随 `wantsPage()` 一起删除，见 [0013](0013-no-more-guessing.md)。

## 验证

`test/gateway.test.mjs` 新增 7 条断言，全部通过：

```
ok   cold navigation redirects to the form      # GET / + navigate + 无 cookie → 302
ok   cold navigation targets /login             # location: /login
ok   cold navigation is not cached              # cache-control: no-store
ok   token hand-off is proxied                  # /?token=abc + navigate → 200（不死循环）
ok   navigation with a session is proxied       # 带 dsh-auth-<43> cookie → 200
ok   non-navigation is not redirected           # sec-fetch-mode: cors → 200
ok   asset request is not redirected            # /assets/app.js + accept: */* → 200
```

真机（`/tmp/dshv3` 临时 profile，`publicPort: 41501`，`gatePort` 由系统分配为 39873）走完整链路：

```
1) navigate / no cookie  -> 302 /login
2) navigate /login       -> 200 "DeepSeek Harness" 14375 字节
3) envelope              -> 200 token = cPEBW2-U4Qhn…
4) navigate /?token      -> 303 cookie set: dsh-auth-6oN71e3nN9IqRC1bjgp6xvsRXPykp8PZh1In_9_wWjU
5) navigate / with cookie-> 200 "DSH Local Build" 44907 字节
6) status                -> 200 {"mode":"web",…,"gatePort":39873,"publicPort":41501,…}
```

第 1 步修前是 `401 <title>Connect to this Host</title>`，修后是 `302 → /login`；第 2–6 步修前修后一致，说明改动只影响"第一跳"。

**探测方法上的一个坑**（值得记住）：第一轮验证用 `fetch()` 发请求，得到的结果是 `401`，看起来**修没生效**。实际原因是 undici 会把 `sec-fetch-mode` 覆写成 `cors`，无论调用方传什么：

```
$ node -e "…server 打印收到的头…"
fetch saw: {"sec-fetch-mode":"cors", …}   # 调用方传的是 "navigate"
```

所以"模拟浏览器的导航请求"必须用 `node:http` 手写请求头，不能用 `fetch`。`test/gateway.test.mjs` 里的 `call()` 本来就是 `node:http`，因此测试结果是可信的。

## 教训

**每一条路由都必须回答"访客第一次敲门会看到什么"。** 密码门这类组件的正确性不在于"路径都对"，而在于"用户不做任何额外假设时也能走到该走的页面"。第 0012 条与第 0003 条同源：都是"默认某个前提已经成立"（0003 假设 events 已跑完，0012 假设访客知道 `/login`），而前提从未被验证。

测试清单里应当有一条固定项：**从裸端口开始，不指定任何路径**。它一次就能抓到这类缺陷。
