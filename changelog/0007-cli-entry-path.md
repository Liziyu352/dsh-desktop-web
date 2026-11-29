# 0007 · 桌面端子进程路径指向不存在的目录

- **引入**：0.1.0（`desktopCliPath()` 与 0006 同源，同一天写下的同一类错误）
- **修复**：`8266110`
- **影响**：`desktop` profile 下 `spawn` 直接 `ENOENT`，**整个功能不可用**。

## 现象

```js
function desktopCliPath() {
  return join(installAnchor(), '..', 'dsh-desktop-host', 'lib', 'cli.js')
}
```

锚点为 `/home/liziyu352/deepseek-harness/apps/cli` 时算出：

```
/home/liziyu352/deepseek-harness/apps/dsh-desktop-host/lib/cli.js     ← 不存在
```

真实位置是：

```
/home/liziyu352/deepseek-harness/apps/desktop-host/lib/cli.js
```

## 根因

`'..', 'dsh-desktop-host'` 只在**一种布局**下成立：Electron 打包运行时把 `@deepseek-ai/dsh` 与 `@deepseek-ai/dsh-desktop-host` 并排放进同一个 `node_modules`，此时 `dirname(dsh)/dsh-desktop-host` 正确。

开发检出里 `apps/` 下的目录名是**去 scope 的短名**：`apps/cli`（包名 `@deepseek-ai/dsh`）、`apps/desktop-host`（包名 `@deepseek-ai/dsh-desktop-host`）。包名与目录名不同，所以拼包名必错。

而且 `@deepseek-ai/dsh-desktop-host` **从任何锚点都无法 `require.resolve`**——它没被 link 进 profile，`apps/desktop-host/package.json` 也没有 `exports`。所以"用包名解析"这条路也是死的。

同一个文件里，`'..'` 的结果取决于锚点是 `apps/cli` 还是 `node_modules/@deepseek-ai/dsh`——**两种布局下都"看起来合理"，但只有一个能工作**。这与 0006 是同一个病：把"某一种布局的形状"当成"系统的形状"。

## 为什么直到出事才暴露

本机是纯 web 部署，**没有 `desktop` profile**（`ls ~/.dsh/profiles/` 只有 `web`）。所以这条 spawn 路径在本机从来没执行过，缺陷完全靠读代码发现——是修 0006 时顺手核对的。

## 修法：不再拼路径，改为读 manifest 声明的入口

删掉 `desktopCliPath()`，换成：

```js
function cliEntry(anchor) {
  const manifest = JSON.parse(readFileSync(join(anchor, 'package.json'), 'utf8'))
  const declared = typeof manifest?.bin === 'string' ? manifest.bin : manifest?.bin?.dsh
  if (typeof declared !== 'string') throw new Error(`${anchor} declares no dsh binary in its manifest`)
  return join(anchor, declared)
}
```

`apps/cli/package.json` 的 `bin` 是 `{ "dsh": "lib/bin.js" }`。**`dsh` 这个 shim 执行的就是这个文件**——所以读它是唯一"保证启动的是同一个程序"的形式，而不是拼一个看起来对的路径。而且 `lib/bin.js` 相对包根的位置在两种布局下相同。

### 为什么不再用 Desktop host 包装器

V1 用的是 `dsh-desktop-host/lib/cli.js`。核对后发现它**不该用**：

- `apps/desktop-host/src/cli.ts` 的 `runDesktopCli(supportDir)` 传 `manageDesktopProfile: true`（为了允许操作保留的 `desktop` profile）与 `packageManager` 指向 `<supportDir>/primary-runtime/dependencies/pnpm/bin/pnpm.mjs`——**只有打包版才有的 payload**，本机不存在（试过直接调，报 `Cannot find module '/home/runtime/primary-runtime/dependencies/pnpm/bin/pnpm.mjs'`）。
- 一个 `web` 子进程这两样都不需要。

换句话说，V1 选的入口不仅路径错，**选型也错**：它绕道去用一个专为桌面 profile 与内置包管理器存在的包装器，来做一件 `dsh` 本体就能做的事。

## 验证

- 探测确认：`/home/liziyu352/deepseek-harness/apps/cli/lib/bin.js` **存在**；`…/apps/dsh-desktop-host/lib/cli.js` **不存在**；`…/apps/desktop-host/lib/cli.js` 存在（但这正是被否决的那条路）
- `cliEntry('/home/liziyu352/deepseek-harness/apps/cli')` → `…/apps/cli/lib/bin.js`
- 桌面端分支**无法在本机实测**（没有 `desktop` profile），因此只做了静态核对；这一点在 README 的"依赖条件"里已注明 desktop 端未经真机验证

## 教训

**"包名"与"目录名"是两个东西。** 开发检出用短目录名（`apps/desktop-host`），打包运行时用 scope 全名（`node_modules/@deepseek-ai/dsh-desktop-host`）——任何拼包名的路径假设都会在其中一种里错。要定位包内文件，读 manifest；要定位包本身，解析包名或校验 manifest 的 `name`。两者都比拼字符串可靠。

**顺带一条**：这条缺陷和 0006 是同一个提交上下文里写出来的，同一个错误认知（"布局我知道"）产出了两个缺陷。修的时候必须一起看——只修 0006 的话，`desktop` 模式下依然 spawn 失败。
