# 0003 · 密码门永远返回 503：读 `entries` 抢在其他监听者之前

- **引入**：0.2.0 的 `web` 模式（从 `webserver/entry-url` 事件里取 token）
- **修复**：`7422b43`
- **影响**：`web` 模式下的密码门完全不可用，`/api/envelope` 恒返回 503。

## 现象

```
$ curl 'http://127.0.0.1:40555/api/envelope?salt=…'
{"error":"the Web build has not printed its URL yet"}
```

但 `dsh web:` 那行 URL 明明已经打印过了，`/desktop-autoweb/status` 也显示 `"upstreamPort":40310`。只有 token 是空的。

## 根因

`web` 模式下没有子进程可抓 stdout，token 只能从事件拿。宿主的 announcer 是（`packages/bundle/web-app/src/index.ts:235-263`）：

```js
const entries = []
ctx.emit(ctx.webServer, 'webserver/entry-url', appRootUrl(), entries)
// 之后才逐条 console.log
```

而 Cordis 的 `emit`（`vendor/cordis/src/events.ts`）是「**同步依次**调用所有监听者」。`entry-url` 的监听者各自往 `entries` 里 push 自己的 URL：

- `packages/host/authentication-token/src/index.ts:153` push 带 `?token=` 的那个
- `packages/client/remote-connection/src/index.ts:197` push 另一个

我们的监听者如果注册得比它们早，在回调里立刻读 `entries` 就是**空数组**——事件还没跑完。临时加的 DEBUG 日志证实：

```
DEBUG entry-url base=http://127.0.0.1:40310 entries=0
```

而下一个 tick 已经是 `entries=1`。

## 为什么直到出事才暴露

设计时读到的是"事件会给我一个 entries 数组，里面有 token URL"，于是自然地在回调里同步读。问题在于**读取时机**取决于监听者注册顺序，而注册顺序又取决于插件加载顺序——本机上刚好我们排在前面，所以恒空；换台机器可能偶尔能工作。这种"依赖顺序的间歇性失败"是最容易被当成环境问题的形态。

## 修法

把读取推迟一个 tick：

```js
ctx.on('webserver/entry-url', (baseUrl, entries) => {
  // Every listener of this event appends its own authenticated URL, and they run
  // in registration order: reading `entries` here would see only the ones that
  // happen to be registered before this plugin, and fall back to a token-less
  // base URL whenever the token listener comes later.
  setTimeout(() => { void startGate(state, config, pickReadyUrl(baseUrl, entries)) }, 0)
})
```

`setTimeout(…, 0)` 放在这里不是"等一会儿应该就好了"的猜测，而是**事件语义的直接后果**：`emit` 同步跑完所有监听者才返回，所以任何"读别人写的东西"的监听者都必须让出当前 tick。

## 验证

- 修前：`/api/envelope` → 503，`status.tokenReady` 为 `false`
- 修后：`/api/envelope` → 200，信封可用 `sealOpen('local-test-password', …)` 解出 token，与 `dsh web:` 行完全一致；`status` 里 `"tokenReady":true`

## 教训

**"事件参数是数组"不等于"事件跑完了"。** 同步 emit 把所有监听者当成一个批次，批次内的监听者看得到的是"到目前为止"的状态，不是最终状态。凡是作为消费者要读其他监听者产物的，必须推迟一个 tick——这一点值得写进任何 Cordis 插件的检查清单。
