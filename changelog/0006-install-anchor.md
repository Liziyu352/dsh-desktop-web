# 0006 · 设置页报 `settings unavailable`：锚点只认一个环境变量

- **引入**：0.1.0，`18f7ba7`（2026-11-20）
- **修复**：`8266110 fix: find the installation instead of trusting one environment variable`（2026-11-29）
- **潜伏期**：**9 天**
- **影响**：设置页整节消失（schema 加载失败 → 不导出 `Config` → Cordis 跳过校验 → 没有表单）。插件本体照常运行。

这份记录是本仓库最重要的一份：它说明"能用"与"正确"之间的差距可以静默存在很久，也记录了一次**被判定为 hack 并重写**的修复过程。

## 现象

有人手工启动 CLI：

```
$ node --import tsx/esm apps/cli/src/bin.ts web
desktop-autoweb: settings unavailable, Cannot find module '@deepseek-ai/schemastery'
```

插件继续启动、继续服务，只是没有设置页。`loadSchemastery()` 的 `catch` 只打一行 `console.error` 并返回 `undefined`——按设计这是"非致命"的（Cordis 允许插件不导出 `Config`），所以没有任何东西冒泡。

## 根因

`Config` 是**模块级导出**：

```js
export const Config = z === undefined ? undefined : z.object({ … })
const z = loadSchemastery()
```

这意味着 schema 必须在 **import 期**构建——早于任何 `apply`、早于任何 context 存在。而 `z` 从哪来？`loadSchemastery()` 通过 `createRequire(join(installAnchor(), 'package.json'))` 解析 `@deepseek-ai/schemastery`，因为本插件是 `link:` 安装的，Node 会把它的真实路径规范化到 checkout，而 checkout 上面没有任何 `node_modules`。

于是问题收敛成"`installAnchor()` 返回什么"。V1 的实现：

```js
function installAnchor() {
  const installDir = process.env.DSH_INSTALL_DIR
  if (installDir !== undefined && installDir !== '') return installDir
  return join(dirname(process.execPath), 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh')
}
```

两条路：

1. `DSH_INSTALL_DIR` —— 存在，但**只在特定环境里**。
2. Electron 打包布局 —— 在本机是 `…/node_modules/v26.13.1/bin/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh`，**根本不存在**。

### 那条环境变量到底从哪来（关键）

`packages/shell/shell-env/src/index.ts:180`：

```js
values[DSH_INSTALL_DIR_KEY] = dirname(profile.installAnchor)
```

它是 **bash 工具环境**的产物——由 shell 包装器在启动命令时注入。所以：

- 我用 bash 工具跑的一切测试，都**恰好**有这个变量 → 我全部测试通过
- 用户在自己的终端敲 `node --import tsx/esm apps/cli/src/bin.ts web` → 没有 → 回落到不存在的 Electron 路径
- 正在跑的 3080 GUI 进程真查了 `/proc/<pid>/environ`：**`DSH_` 开头变量数为 0**

第三条说明这不是"用户操作方式特殊"，而是**这条回落路径在开发检出下根本不可用**；重启后必然复现。

## 权威事实是什么

`packages/boot/app-boot/src/profile-context.ts:21`：

```ts
readonly installAnchor: string
```
> absolute path of a file inside the dsh app package (its package.json)

launcher 自己解析出来的。`apps/cli/src/plugin.ts:84` `installAnchor: INSTALL_ANCHOR`；`apps/cli/src/profile-boot.ts:328` `installAnchor: options.resolvedProfile?.installAnchor ?? INSTALL_ANCHOR`。

也就是说：**`apply` 里的 `ctx.get('profileContext').installAnchor` 永远是对的**，因为它是 launcher 的决定，不是我们的推断。

## 修法

分成两个窗口，各自用各自能拿到的权威：

### 窗口一：`apply` —— 用 profileContext

```js
const anchor = anchorFromProfile(profile)
if (anchor === undefined && mode === 'desktop') {
  console.error('desktop-autoweb: not starting the Web build, the launcher reported no usable installAnchor …')
  return
}
state.anchor = anchor
```

`anchorFromProfile` 校验 `packageNameOf(dir) === '@deepseek-ai/dsh'`（字段指向的是**文件**，`endsWith('package.json')` 时取 `dirname`）。desktop 模式下拿不到就**明确拒绝启动并说明拿到了什么**，而不是拿个猜的路径去 spawn。

### 窗口二：模块级 schema —— 环境事实，但只认两个

```js
function installAnchor() {
  const fromEnv = process.env.DSH_INSTALL_DIR
  if (fromEnv !== undefined && fromEnv !== '' && packageNameOf(fromEnv) === DSH_PACKAGE_NAME) return fromEnv
  if (process.argv[1] !== undefined) {
    const fromArgv = walkToDsh(process.argv[1])
    if (fromArgv !== undefined) return fromArgv
  }
  return undefined
}
```

两条都是**可验证的事实**，不是偏好：

1. `DSH_INSTALL_DIR` —— 但**必须**通过 manifest 校验。它会被子进程继承，可能指向一个已经搬走的 checkout；manifest 是唯一能判断"这还是不是 dsh"的东西。
2. `process.argv[1]` —— `dsh` 以 `node --import tsx/esm <cli>/bin.ts` 运行，无论是开发检出还是打包运行时，那个文件都在安装包内。`walkToDsh` 就是普通 Node 包查找：**包拥有其目录下所有文件**，所以向上遇到的第一个 manifest 就是"这个文件所属的包"，不是搜索。

都没有 → 返回 `undefined`，让 `loadSchemastery` 打一条**说清检查了什么**的错：

```
desktop-autoweb: settings unavailable, the installation package is unknown:
  neither DSH_INSTALL_DIR nor the file in process.argv[1] leads to a @deepseek-ai/dsh manifest
```

旧消息是 `Cannot find module '@deepseek-ai/schemastery'`——读起来像"装坏了"，实际是"锚点没找到"。**这条错误消息本身让这个 bug 多活了很久。**

## 第一版修法是 hack，被否决

第一版我写了四个候选、`loadSchemastery()` **遍历全部候选逐个 try**：

```js
const candidates = [env, walkToDsh(argv[1]), walkToDsh(import.meta.url), electronPath]
for (const candidate of candidates) { try { … return schema } catch {} }
```

被用户当场判定：

> 逐个尝试？？？这个方法是否为hack？……我允许使用hack……但用了hack必须有地方标明

**判定：确实是 hack。** 理由不是"扫目录不好看"，而是它在语义上错了：

- 扫描让"哪个是安装包"这个问题**消失了**，而不是回答它。结果是 plugin 可能在**不是安装包**的目录里成功解析到一个 schemastery 副本（比如像 `vendor/schemastery` 这种被多个 app 共享的目录），于是"修好了"——但它拿到的是别人的副本。这正是这个插件要防的失败模式。
- 一个成功的扫描会掩盖"我并不知道安装包在哪"这件事，下一个缺陷来临时，排查会从零开始。
- 而且它引入了第四候选（Electron 路径），而那个路径**无法从插件内部验证**——猜它存在就是原来的 bug。

重写后的形式是：单一权威（`profileContext`）→ 单一可验证回退（manifest 校验过的事实）→ **明确失败**（说清检查了什么）。**没有"猜"。**

## 为什么潜伏 9 天

`18f7ba7`（2026-11-20）引入这个锚点逻辑时，`loadSchemastery` 只有在"我"这个环境（有 `DSH_INSTALL_DIR`）里被验证过。触发条件需要**同时**满足：

1. 没有 `DSH_INSTALL_DIR`
2. 又确实加载了这个插件

条件 1 需要手工启动 CLI（而不是用 shell 包装器），条件 2 需要插件已装进 profile。两者都在 2026-11-29 才第一次同时成立。

**这就是"能用"与"正确"的差距：** 插件在一个环境里工作了 9 天，而它其实从来没有在这个环境之外工作过。

## 验证

`test/anchor.test.mjs`（8 项断言，临时目录造合成安装，零依赖）：

1. 只凭 `process.argv[1]`、无 `DSH_INSTALL_DIR` → `CONFIG_DEFINED`，无 `settings unavailable`，退出码 0
2. 陈旧的环境变量（指向已搬走的目录）→ 不被相信，仍在 argv 找到
3. 两者都不可用 → 错误里**同时**提到 `DSH_INSTALL_DIR` 与 `process.argv[1]`，且**不得**出现 `Cannot find module '@deepseek-ai/schemastery'`，仍能 import、退出码 0
4. 环境变量指向真带 manifest 的目录 → 被接受

真机验证：`env -u DSH_INSTALL_DIR pnpm dsh web --port 40510 --no-open` → 日志里 `settings unavailable` **0 次**，`dsh web:` URL 正常，`/desktop-web/status` 返回完整 JSON。

## 教训

1. **"我这儿能跑"不是证据。** 我的测试环境持有那个变量纯属工具链巧合，而它在生产（桌面端 `desktopNodeEnvironment` 也**不设** `DSH_INSTALL_DIR`）里不存在。写任何"从环境推断系统事实"的代码时，先确认那个环境变量**由谁 export**。
2. **错误消息要指向真正缺失的东西。** `Cannot find module 'X'` 把"锚点找不到"包装成"包装坏了"，直接导致误导。
3. **扫描候选 = 让问题消失，而不是回答它。** 见上文。
4. **非致命的 catch 要能产出一条可被审计的记录。** 这个 catch 静默了 9 天；现在它列的是"检查了哪些事实"。
