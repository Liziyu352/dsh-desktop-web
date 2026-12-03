# dsh-desktop-web

A minimal [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) plugin:
**at Desktop startup, it launches `dsh web` — exactly the command you would type
by hand — and records the authenticated URL that command prints.** It can also
publish that Web UI to a LAN or the internet: a password gate (an AES envelope)
plus a source allowlist, with the password never leaving the machine. The
settings page configures the ports, the password, the allowlist and the
forced-proxy switch.

The host half needs no build step and no runtime dependency: `index.js` (process
and config), `gateway.js` (the password gate, a reverse proxy), `forwarder.js`
(the public listener), `browser-crypto.js` (pure-JS crypto for the browser) and
`client.js` (the settings page).

```
Desktop app starts
        │
        ▼
  profileContext.name === 'desktop' ?
        │ yes
        ▼
  spawn ── DeepSeek Harness.exe --expose-internals …/dsh-desktop-host/lib/cli.js web --port 0
        │                                   (or: --profile desktop-shared --patch …)
        ▼
  child prints  "dsh web: http://127.0.0.1:64961/?token=…"
        │
        ▼
  plugin writes  $DSH_HOME/desktop-autoweb.url
```

---

## Why a child process is required

`dsh web` is not a library function; it is a **process launch**:

```
dsh web
  → resources/runtime/cli/bin/dsh.cmd
  → "DeepSeek Harness.exe" --expose-internals …/dsh-desktop-host/lib/cli.js web
  → runProfile({ profile: "web", … })
```

Three hard constraints make an in-process switch impossible:

| Constraint | Detail |
| --- | --- |
| One profile per process | `profileContext.name` is `provide()`d once by `profile-boot` and never changes. The Desktop host is `desktop`, permanently. |
| Startup-injected config | The host's port, host, TLS and patch layers are fixed at boot (`--no-open --host 127.0.0.1 --port 0`). |
| Different content | The Desktop window already serves a page at `127.0.0.1:60415` — but that is the **`desktop`** profile (dshmarket, sidebar, pet, workbuddy …). `dsh web` serves the clean **`web`** profile (`dsh-base` + `dsh-web-app` only). Two profiles ⇒ two processes. |

So the plugin does not "write an HTTP server". It runs the same CLI the shim
runs, with the same binary and the same entry point.

---

## How it works, step by step

`index.js` exports a Cordis plugin (`name`, `inject`, `apply`). Its patch layer
inserts one row into the profile:

```yaml
# cordis.patch.yml
- insert:
    - id: desktop-autoweb
      name: '@liziyu352/dsh-desktop-web'
      config:
        openBrowser: true
        port: 0
        sharedProfile: false
```

### 1. Detect the Desktop side

```js
const profile = ctx.get('profileContext')
if (profile?.name !== 'desktop') return
```

This is the **same idiom DeepSeek Harness itself uses** in
`@deepseek-ai/dsh-web-app/cordis.patch.yml:303`:

```yaml
disabled: !!js "ctx.get('profileContext')?.name !== 'desktop' || !process.env.DSH_PRIMARY_RUNTIME"
```

Under any other profile — including `web`, the profile the child boots — the row
returns immediately, so no spawn chain can form.

### 2. Guard against a nested spawn

The child inherits `DSH_DESKTOP_AUTOWEB_CHILD=1`, and the row bails out if it
sees that marker. Belt and braces on top of step 1.

### 3. Spawn exactly what `dsh web` does

```js
const args = ['--expose-internals', desktopCliPath()]
if (shared) args.push('--profile', SHARED_PROFILE, '--patch', sharedPatch)
else args.push('web')
args.push('--port', String(port))
if (openBrowser === false) args.push('--no-open')
spawn(process.execPath, args, {
  cwd: profile.cwd,
  windowsHide: true,
  stdio: ['ignore', 'pipe', 'pipe'],
  env: childEnvironment(),
})
```

`desktopCliPath()` resolves `…/@deepseek-ai/dsh-desktop-host/lib/cli.js` from
`$DSH_INSTALL_DIR` (or, failing that, from
`dirname(process.execPath)/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh`).

### 4. Give the child a clean environment

The child must boot the **`web`** profile, not inherit the parent's `desktop`
identity. So every `DSH_*` variable is dropped — except `DSH_HOME`, which only
says where the profile tree lives:

```js
for (const [key, value] of Object.entries(process.env)) {
  if (value === undefined) continue
  if (key.toUpperCase().startsWith('DSH_') && key !== 'DSH_HOME') continue
  environment[key] = value
}
environment.ELECTRON_RUN_AS_NODE = '1'
environment[CHILD_MARK] = '1'
```

This mirrors `scrubbedParentEnv()` in `@deepseek-ai/dsh-subprocess`.

### 5. Parse the URL and persist it

`@deepseek-ai/dsh-web-app` prints one line when its `printUrl` option is on
(default `true`):

```
dsh web: http://127.0.0.1:64961/?token=hGFrn1-…
```

The plugin line-buffers both `stdout` and `stderr`, matches
`/^dsh web: (\S+)$/u`, logs it, and writes it to:

```
$DSH_HOME/desktop-autoweb.url
```

**The file matters.** On Windows the Electron GUI host's stdout is not visible
to the user and is not logged anywhere, so a bare `console.log` would leave a
running server nobody can reach.

### 6. One server per process — not per plugin load

```js
const RUNTIME = Symbol.for('dsh-desktop-web.runtime')
const state = globalThis[RUNTIME] ?? (globalThis[RUNTIME] = { child: undefined, … })
```

State lives on `globalThis`, not on a module variable, because Cordis disposes
and re-evaluates the module on every HMR reload. A web server's lifetime is the
**process**, so a reload must neither kill it nor start a second one.

### 7. Clear the stale URL

At startup the plugin deletes any leftover `desktop-autoweb.url`, so a URL from
a previous run never points at a server that no longer exists.

### 8. React to settings without a restart

`port` and `sharedProfile` are declared `.volatile()`, so a settings edit
commits into the running references and the Loader emits
`loader/volatile-update` instead of restarting the plugin:

```js
ctx.on('loader/volatile-update', () => {
  if (port === state.port && shared === state.shared) return
  stopServer(state)
  startServer(state, config)
})
```

`openBrowser` stays an ordinary field: changing it is meant to restart the row.
Because one process can only serve one profile, flipping `sharedProfile` **must**
replace the child — there is no in-place migration.

### 9. Reap a child left by an older release

HMR swaps the module but runs no disposer for a plain `apply`, so a file
upgraded while the app is running inherits the process without the old child's
handle — and that orphan still holds its port. `apply` therefore looks for the
key the previous release used and kills what it finds:

```js
const LEGACY_OWNED = Symbol.for('dsh-desktop-web.owned')
function reapLegacyChild() {
  const legacy = globalThis[LEGACY_OWNED]
  if (legacy === undefined) return
  delete globalThis[LEGACY_OWNED]
  try { if (legacy.exitCode === null && legacy.signalCode === null) legacy.kill() } catch {}
}
```

---

## Settings page

`client.js` registers one `settings.section` entry (nav id `dsh-desktop-web`,
order `120`). It reads and writes the plugin's own Config through the host's
`configForms` service, addressed by the Loader **entry id** (`desktop-autoweb`),
which is what DSH calls a settings namespace — not the package name.

```
settings.section  ── Account
                  ── General
                     …
                  ── Desktop Auto-Web      ← this page
                       Web build port        [ 0 ]  Save
                       ──────────────────────────────
                       Share Desktop plugins and configuration  [ off ]
                       实验性功能
                       尽管绝大多数插件都是 Web/Desktop 全兼容，但谁都无法保证某个
                       插件是 Desktop-only(例如 dsh-wallpaper-engine)，所以请三思而后行

                       LAN access
                       Published port        [ 0 ]  Save
                       Gate port             [ 0 ]  Save
                       Password              [ ········ ]  Save
                       Allowed sources       [ 192.168.0.0/16 ]  Save
                       Apply the allowlist to this machine   [ off ]
                       Published · relay :39001 → :39000
```

Under the `web` profile the Web-build port is greyed out: that build was started
by the host, not by this row.

Both halves must agree on the bare package name: `dsh-client-modules` attaches a
package's browser half only to the Loader row whose specifier **is** the bare
package name, which the patch layer already does.

---

## Experimental: share the Desktop profile with the Web build

Turning `sharedProfile` on makes the Web server boot **the Desktop profile** for
itself, so the page in your browser carries every plugin and every setting the
Desktop app has. Nothing is copied and nothing is duplicated.

> [!WARNING]
> 尽管绝大多数插件都是 Web/Desktop 全兼容，但谁都无法保证某个插件是
> Desktop-only(例如 dsh-wallpaper-engine)，所以请三思而后行
>
> While the vast majority of plugins are fully Web/Desktop compatible, nobody can
> guarantee that a particular plugin is not Desktop-only (for example
> `dsh-wallpaper-engine`), so think twice before enabling this.

### How it works

`--profile desktop` is rejected outright:

```
error: profile "desktop" is managed exclusively by the Electron application
```

So the plugin registers a **second profile name** that resolves to the same
directory — a directory junction:

```
$DSH_HOME/profiles/desktop-shared  ──junction──▶  $DSH_HOME/profiles/desktop
```

and boots that. Only the junction's name differs; the bundles, the
`node_modules` and every plugin row are the Desktop ones.

Two Desktop rows assume the Electron carrier, so the child receives a corrective
overlay (`$DSH_HOME/desktop-autoweb.shared.yml`) written on every start:

```yaml
- id: webserver
  config:
    host: '127.0.0.1'          # dsh-web-lan-access sets 0.0.0.0, which the server refuses
    port: !!js ctx.webStartup?.port ?? 3080   # a config override replaces the whole row
    compression: gzip
    compressionLevel: 1
    compressionThresholdBytes: 1024
- id: connection
  config:
    trustedHosts: ['127.0.0.1', 'localhost']  # the Desktop value reads ctx.webRuntime, absent here
```

Without it the child dies with
`webserver: host "0.0.0.0" is an unspecified (wildcard) address…` and
`cannot get property "webRuntime" without inject`.

If the junction cannot be prepared, the plugin logs
`desktop-autoweb: not sharing the Desktop profile: …` and silently falls back to
the plain `web` profile — the Desktop app keeps working either way.

---

## LAN and internet access

The DSH Web server binds **one concrete local address**; `0.0.0.0` is rejected
outright:

```
webserver: host "0.0.0.0" is an unspecified (wildcard) address, which is not supported:
binding every interface would expose remote code execution to the network;
bind one concrete IPv4 or IPv6 address of a local interface instead
```

Publishing therefore cannot be a config change. This plugin stacks three
segments, outermost first:

```
browser ──▶ publicPort (0.0.0.0, this plugin)
              │  the allowlist lives here
              ▼
           password gate (127.0.0.1, this plugin)
              │  the password lives here
              ▼
           Web build (127.0.0.1:port, DSH itself)
```

Leaving `publicPort` at 0 gives you the gate and no public listener — and since a
gate alone accomplishes nothing, **an empty password means no gate at all**: the
Web build stays loopback-only.

### The gate: the passphrase is never transmitted

The Web UI's credential is a `?token=…` launch token in the URL, which anyone
who can reach the port can copy. The gate turns it into an envelope only a
passphrase holder can open:

```
browser                                   password gate
  │ pick 16 random salt bytes
  │  GET /api/envelope?salt=…&iterations=…
  │ ─────────────────────────────────────▶
  │                              pair the salt with the token,
  │                              encrypt under a key derived by
  │                              PBKDF2(passphrase, salt) with
  │                              AES-256-CTR + HMAC-SHA256
  │ ◀─────────────────────────────────────  { iv, ciphertext, tag, iterations }
  │
  │ derive the same key locally, verify the tag, decrypt, take the token
  │ location.replace('/?token=…')  ← DSH's own flow continues from here
  ▼
```

The passphrase exists **only** in this machine's `cordis.patch.yml`: no request
carries it, no response carries it. A wrong passphrase cannot open the envelope
(the tag check fails), and neither can an edited ciphertext.

The browser-side crypto in `browser-crypto.js` is hand-written, because
`http://192.168.1.5:39001` is not a secure context and `crypto.subtle` **does
not exist** there. It implements SHA-256, HMAC-SHA256, PBKDF2 and
AES-256-CTR; `node test/browser-crypto.test.mjs` pins all four against
`node:crypto` with fixed vectors (35 checks).

### The reverse proxy, and why it is unavoidable

The DSH request fence compares both `Host` and `Origin`, and it only accepts
loopback plus the bind address it declared itself. A request arriving from the
LAN has external values in both, and is rejected with **403 forbidden** —
measured against a live instance:

```
proxy rewrites Host only              → /api 403
proxy rewrites Host and Origin        → /api 401 (through the fence, into auth)
```

`socat` is a TCP forwarder and cannot touch HTTP headers, so this segment has to
be an HTTP reverse proxy. `gateway.js` rewrites only the `Origin`/`Referer` that
name **its own** authority: a foreign origin is passed through untouched and
left to the Web build's cross-origin fence — rewriting unconditionally would
launder a cross-site request into a same-origin one.

### The public listener: socat or the built-in relay

`socat` is used when present (`TCP4-LISTEN:<port>,fork,reuseaddr`, optionally
with `range=` for the ACL); otherwise the `node:net` relay takes over. Both bind
`0.0.0.0` and behave the same.

Multiple `range=` options on `socat` are **AND**, not OR: after
`range=10.0.0.0/8,range=127.0.0.0/8` no address is in both networks, so every
connection is refused. Hence: **one range uses socat, more than one uses the
relay**, whose matcher is the OR the allowlist means.

### The allowlist and `forceProxy`

`acl` accepts IPv4 and `addr/bits`, separated by spaces, commas or semicolons.
When a list is named, `127.0.0.0/8` is **added automatically** — otherwise
naming a LAN subnet would lock you out of your own gate. `forceProxy` withdraws
that exception and lets the list govern this machine too.

> [!WARNING]
> With an `acl` but no `forceProxy`, this machine can always get in. With
> `forceProxy` on and no range covering this machine, even your own browser is
> shut out. That is the only combination that locks you out of yourself.

### Measured

Run against a throwaway profile at `DSH_HOME=/tmp/dshv2` (40310 is the Web
build, 40311 the published port):

```
GET  http://192.168.1.178:40311/login                  → 200 (the form)
GET  http://192.168.1.178:40311/api/envelope?salt=…    → 200 (the envelope)
     opening that envelope                             → the token dsh web printed
GET  http://192.168.1.178:40311/?token=…               → 200 (the 44 KB boot HTML)
GET  http://192.168.1.178:40311/ (with the cookie)     → 200
GET  http://192.168.1.178:40311/desktop-web/status     → 200 {"mode":"web",…}
GET  http://192.168.1.178:40311/ (no token, no cookie) → 401
```

Navigation and API calls get different answers, deliberately. When a browser
opens the address bar or follows a link (`GET` plus `sec-fetch-mode: navigate`)
without a session and without `token`, it is **redirected to `/login`** instead
of being shown the Web build's own "Connect to this Host" page — that page asks
for a token the visitor has no way to obtain. API calls and static assets are
still proxied untouched, so the Web build returns its own `401`, which is the
state the client code knows how to handle.

```
GET  /            (navigation, no cookie, no token) → 302 → /login
GET  /?token=…    (navigation, no cookie, the form's hand-off) → 303
GET  /            (navigation, with a dsh-auth-* cookie) → 200
GET  /            (sec-fetch-mode: cors)             → 401 (the Web build decides)
```

`/desktop-web/status` is a read-only route for the settings page: that page runs
in a browser, cannot see `profileContext`, and has no other way to learn whether
the gate is actually up.

---

## The URL needs its token

DSH's web surface is authenticated. `@deepseek-ai/dsh-client-connection`
exchanges `?token=<launch token>` for a signed cookie and redirects; without it
the page answers **401** with `dsh web authentication required; reopen the URL
printed by dsh web.`

Verified against a live instance:

```
with token     → 303
without token  → 401
```

So use the URL from `$DSH_HOME/desktop-autoweb.url`, bookmark it, or let
`openBrowser` open it for you.

---

## Install

### Inside DeepSeek Harness (recommended)

Ask the agent to install the bundle, or use **Plugins → Add plugin** and point
it at this directory. Under the hood that is:

```
plugin_manager  action: install_bundle  target: <absolute path to this folder>
```

Confirmed result:

```json
{ "stage": "enable", "enabled": true, "changed": true, "application": "applied" }
```

The profile's `package.json` then carries the link dependency and the bundle is
added to `dsh.profile.bundles`. Installing a new bundle activates through HMR;
a reload runs `apply` again, which is exactly why the guards in steps 1–6 exist.

### Manual

The CLI can also manage the profile directly — the Desktop-managed `desktop`
profile is accepted when invoked through the Desktop host wrapper:

```
dsh plugin --profile desktop add <path-to-this-folder>
```

---

## Configuration

| Key | Default | Meaning |
| --- | --- | --- |
| `openBrowser` | `true` | Open the authenticated URL in the default browser, like a hand-run `dsh web`. Set `false` to only record the URL. |
| `port` | `0` | Port the Web build itself listens on; `0` picks a free one. Under the `web` profile the host owns this, so the row is disabled. |
| `sharedProfile` | `false` | Experimental — boot the Web build over the Desktop profile. |
| `gatePort` | `0` | Loopback port the password gate listens on; `0` picks a free one. |
| `publicPort` | `0` | Port published on `0.0.0.0`; `0` publishes nothing and keeps the Web build loopback-only. |
| `password` | `''` | The gate's passphrase. Empty disables publishing entirely. |
| `acl` | `''` | IPv4 addresses or CIDR blocks allowed to connect, separated by spaces, commas or semicolons. Empty allows everyone. |
| `forceProxy` | `false` | Whether the allowlist also governs this machine; loopback is let through by default. |

Every key except `openBrowser` is volatile: the settings page writes it into the
running plugin without a restart. `openBrowser` restarts the row.

Edit them in the bundle's `cordis.patch.yml`, or through **Plugins** or the
plugin's own settings page in the GUI.

```yaml
- insert:
    - id: desktop-autoweb
      name: '@liziyu352/dsh-desktop-web'
      config:
        openBrowser: false
        port: 3080
        sharedProfile: false
        gatePort: 39000        # the password gate (loopback only)
        publicPort: 39001      # published to the network
        password: 'change this'
        acl: '192.168.0.0/16 10.0.0.0/8'
        forceProxy: false
```

---

## Requirements

- DeepSeek Harness **Desktop** or **web** (the plugin is inert under any other
  profile).
- Under Desktop: `$DSH_INSTALL_DIR`, or a standard install layout, to locate
  `dsh-desktop-host/lib/cli.js`. Under `web` it is not needed — the host starts
  the Web build itself and this plugin only runs the gate and the forwarder.
- Node ≥ 20 for the plugin module itself (the host already ships one).
- `socat` is optional; the built-in relay is used when it is absent.

---

## Turning it off

Disable the bundle. The extra Web server, the password gate and the outward
listener all stop; the Desktop window and its own GUI
(`http://127.0.0.1:60415` in a typical run) are unaffected — they were never the
same process.

To drop only the outward publication and keep the local build, clear `password`
or set `publicPort` back to `0`. Neither needs a restart — both are volatile.

---

## Repository layout

```
dsh-desktop-web/
├── package.json          # bundle manifest: dsh.bundle.patch, dsh.client, exports
├── cordis.patch.yml      # inserts the `desktop-autoweb` row with its config
├── index.js              # host half: spawns the Web build, wires gate and listener
├── gateway.js            # password gate: reverse proxy + AES envelope
├── forwarder.js          # public listener: socat, or the built-in relay
├── browser-crypto.js     # pure-JS SHA-256/PBKDF2/AES-256-CTR for the browser
├── client.js             # browser half: the settings page
├── icon.svg              # ≤256 KiB, listed in `files` and `exports`
├── locale/
│   ├── en.json           # meta.title / meta.description shown in Plugins
│   └── zh.json
├── test/                 # zero-dependency tests: node test/*.test.mjs
├── changelog/            # cause and fix of every repaired defect; 0011 lists hacks
├── README.md             # Chinese version (default)
├── README-en-us.md       # this file
├── LICENSE               # MIT
└── .gitignore
```

## Auditing, and hacks

Every repaired defect has a record in [`changelog/`](changelog/) — the **cause and the reasoning behind the fix**, not a changelog of edits: symptom, root cause, why it stayed hidden, the fix, how it was verified, and the lesson. The point is that someone who has not read the code line by line can still judge whether a fix is right.

`changelog/0011-hacks.md` is the **register of hacks still in use**. Hacks are allowed here, but a detour has to be explained in one of two places: a nearby comment saying why it goes the long way, or that register — which requires the **cost** and the **rejected alternatives**, not just a description. A detour with neither is treated as a defect.

The tail of that file also lists constructs that looked suspicious, were checked, and turned out to be correct, so nobody has to re-litigate them.

## License

MIT
