# 0008 · `publicPort: 0` 时对外监听绑到端口 0、连接被拒

- **引入**：0.2.0 的 `forwarder.js`
- **修复**：`7422b43`
- **影响**：`startForwarder({ listenPort: 0 })` 返回 `port: 0`，客户端 `ECONNREFUSED`。

## 现象

```
kind=socat port=0
client: Connection refused
```

`startForwarder` 返回成功，`port` 却是 0。

## 根因

`port: 0` 在 Node 里的含义是"让内核挑一个空闲端口"，而**`socat` 不支持端口 0**。所以：

- relay 分支（`createServer().listen(0, …)`）能工作
- socat 分支把 `TCP4-LISTEN:0` 交给 socat，它接受这个参数但行为不是"挑空闲端口"，最终监听在一个不可用作目标的值上

`socat` 也无法回报"我自己挑了哪个端口"——它不在日志里给出可用端口，即使给了也要解析日志。

## 修法

用 Node 先探一个空闲端口，再交给 socat：

```js
function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '0.0.0.0', () => {
      const address = probe.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      probe.close(() => resolve(port))
    })
  })
}

const listenPort = options.listenPort === 0 || options.listenPort === undefined
  ? await freePort()
  : options.listenPort
```

### 这是一处刻意接受的竞态

**探端口与 socat 绑定之间存在时间窗口**，理论上另一个进程可以抢走那个端口。登记在 `changelog/0011-hacks.md`。

不接受这个窗口的替代方案都不好：

- 让 socat 自己挑端口 → 拿不到端口号（除非解析 `-d -d` 日志里的 `listening on …:<port>`，比竞态更脆）
- 端口 0 时不启动 → 违背 `publicPort` 的语义（用户设为 0 常是"让它自己挑"）
- 只用 relay → 放弃 socat 的成熟实现

而实际的失败后果是**可观测且有意义的**：日志打 `could not publish port 11451: listen EADDRINUSE`（或 socat 的 `E bind(5, {AF=2 0.0.0.0:<port>}, 16): Address already in use`）并回退到 relay。不会静默错绑。

## 为什么直到出事才暴露

第一次测试用的就是 `listenPort: 0`，所以一开始就撞上了——算"暴露得早"。这是因为 `0` 是配置默认值，几乎所有路径都会走它。

## 验证

`test/forwarder.test.mjs` 对两个后端各断言"报告真实端口"：

- socat：`kind=socat port=37871` + `ECHO:hello` 往返 + `stop()` 后端口释放
- relay：同上四项

修前是 `kind=socat port=0` + `ECONNREFUSED`。

## 教训

**"0 表示自动"是 Node 的约定，不是操作系统的约定。** 任何把端口号转交给外部程序的地方都要确认它是否也这么理解；不理解时，只能用"先探后交"这种带竞态的办法，而竞态必须登记。
