# dsh-desktop-web

A minimal [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) plugin:
**at Desktop startup, it launches `dsh web` — exactly the command you would type
by hand — and records the authenticated URL that command prints.** It can also
publish that Web UI to a LAN or the internet: a password gate (an AES envelope)
plus a source allowlist, with the password never leaving the machine. The
settings page configures the ports, the password, the allowlist and the
forced-proxy switch.

The host half needs no build step and no runtime dependency. Once installed you
type nothing: the Desktop app comes up, the Web build is there, and its address
is in `$DSH_HOME/desktop-autoweb.url`.

> Changing this plugin, auditing how it works, or building something similar?
> Read [CONTRIBUTION.md](CONTRIBUTION.md): design trade-offs, the startup flow,
> the repository layout and the documentation scheme all live there.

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
no restart is needed.

### Manual

The CLI can also manage the profile directly — the Desktop-managed `desktop`
profile is accepted when invoked through the Desktop host wrapper:

```
dsh plugin --profile desktop add <path-to-this-folder>
```

---

## Settings page

Under **Settings → Desktop Auto-Web**:

```
settings.section  ── Account
                  ── General
                     …
                  ── Desktop Auto-Web      ← this page
                       Web build port        [ 0 ]  Save
                       ──────────────────────────────
                       Share Desktop plugins and configuration  [ off ]
                       Experimental
                       Almost every plugin works on both Web and Desktop, but nobody can
                       guarantee a given plugin is not Desktop-only (dsh-wallpaper-engine,
                       for example). Turn this on only after weighing that risk.

                       LAN access
                       Published port        [ 0 ]  Save
                       Gate port             [ 0 ]  Save
                       Password              [ ········ ]  Save
                       Allowed sources       [ 192.168.0.0/16 ]  Save
                       Apply the allowlist to this machine   [ off ]
                       socat path            [ (empty = PATH) ]  Save
                       Published · relay :39001 → :39000
                       Reachable at: http://192.168.1.178:39001
```

The last two lines are live status: whether the gate and the public listener are
actually up, and which address another device should type.

Under the `web` profile the Web-build port is greyed out: that build was started
by the host, not by this row.

---

## Configuration

| Key | Default | Meaning |
| --- | --- | --- |
| `openBrowser` | `true` | Open the authenticated URL in the default browser, like a hand-run `dsh web`. Set `false` to only record the URL. |
| `port` | `0` | Port the Web build itself listens on; `0` picks a free one. Under the `web` profile the host owns this, so the row is disabled. |
| `sharedProfile` | `false` | Experimental — boot the Web build over the Desktop profile. See below. |
| `gatePort` | `0` | Loopback port the password gate listens on; `0` picks a free one. |
| `publicPort` | `0` | Port published on `0.0.0.0`; `0` publishes nothing and keeps the Web build loopback-only. |
| `password` | `''` | The gate's passphrase. Empty disables publishing entirely. |
| `acl` | `''` | IPv4 addresses or CIDR blocks allowed to connect, separated by spaces, commas or semicolons. Empty allows everyone. |
| `forceProxy` | `false` | Whether the allowlist also governs this machine; loopback is let through by default. |
| `socatPath` | `''` | Full path to `socat`. Empty looks for a bare `socat` on `PATH`; set it when socat lives in an unusual place (Nix, conda, a local build). |

Every key except `openBrowser` is volatile: the settings page writes it into the
running plugin without a restart.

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
        socatPath: ''          # empty = the socat on PATH
```

---

## LAN and internet access

The DSH Web server binds **one concrete local address**; `0.0.0.0` is rejected
outright. Publishing is therefore this plugin's job, in three segments:

```
browser ──▶ publicPort (0.0.0.0, this plugin)
              │  the allowlist lives here
              ▼
           password gate (127.0.0.1, this plugin)
              │  the password lives here
              ▼
           Web build (127.0.0.1:port, DSH itself)
```

Leaving `publicPort` at `0` gives you the gate and no public listener; **an empty
password means no gate at all**, so the Web build stays loopback-only. Neither
half is useful alone.

### Using it

On another device, open:

```
http://<this machine's LAN IP>:<published port>/
```

You get the password page first. Enter the passphrase and you land on DSH's own
UI, signed in until the cookie expires. A wrong address, a wrong port and being
blocked by the allowlist all look the same — "cannot connect" — which is why the
settings page lists the addresses this machine actually answers on.

### Why the gate never transmits the passphrase

The Web UI's credential is a `?token=…` launch token in the URL, which anyone
who can reach the port can copy. The gate turns it into an envelope only a
passphrase holder can open: the browser asks with a random salt, the server
seals the token under a key derived from `PBKDF2(passphrase, salt)` and sends it
back, and the browser opens it locally. The passphrase exists only in this
machine's `cordis.patch.yml`: it is in no request and in no response. A wrong
passphrase does not open the envelope, and neither does a tampered ciphertext.

The browser-side cryptography is hand-written, because `http://192.168.1.5:39001`
is not a secure context and `crypto.subtle` does not exist there at all. That is
a known cost, registered as H8 in [docs/hacks.md](docs/hacks.md), and it will be
deleted wholesale once HTTPS lands.

### The allowlist

`acl` accepts IPv4 addresses and `addr/bits`; spaces, commas and semicolons are
all separators.

> [!WARNING]
> When the allowlist is non-empty, `127.0.0.0/8` **is added automatically** —
> otherwise naming one LAN subnet would lock you out of your own gate. Set
> `forceProxy` to drop that exception and let the list govern this machine too.
>
> With `acl` alone, this machine always gets in; conversely, `forceProxy` on
> plus no block covering this machine means your own browser cannot connect.
> That is the only combination that locks you out.

### What listens on the public port

`socat` if it is installed, the built-in Node relay otherwise. They behave
identically and have the same capabilities; the settings page's status line
says which one is running (`relay` or `socat`). `socat` does not have to be in a
standard location — put the full path into `socatPath`.

---

## Experimental: share the Desktop profile with the Web build

With `sharedProfile` on, the Web server boots **the Desktop profile** instead of
the clean `web` one, so the page in the browser carries every Desktop plugin and
setting. Nothing is copied or migrated.

> [!WARNING]
> Almost every plugin works on both Web and Desktop, but nobody can guarantee
> that a given plugin is not Desktop-only (dsh-wallpaper-engine, for example).
> Weigh that risk before turning this on.

It uses the same directory through a junction alias, so the plugin list,
`node_modules` and every config row are the Desktop ones. Toggling this needs a
new child process; if the preparation fails the plugin prints
`desktop-autoweb: not sharing the Desktop profile: …` and falls back to the plain
`web` profile. The Desktop app itself keeps working either way. Implementation
notes are in [CONTRIBUTION.md](CONTRIBUTION.md).

---

## The URL needs its token

DSH's web surface is authenticated. `@deepseek-ai/dsh-client-connection`
exchanges `?token=<launch token>` for a signed cookie and redirects; without it
the page answers **401** with `dsh web authentication required; reopen the URL
printed by dsh web.`

```
with token     → 303
without token  → 401
```

So use the URL from `$DSH_HOME/desktop-autoweb.url`, bookmark it, or let
`openBrowser` open it for you. When publishing, the gate does this on the
visitor's behalf — the URL they end up with already carries the token.

---

## Requirements

- DeepSeek Harness **Desktop** or **web** (the plugin is inert under any other
  profile).
- Under Desktop: the DSH installation must be locatable (`profileContext.installAnchor`,
  or `$DSH_INSTALL_DIR`, or inferred from the launch command). Under `web` it is
  not needed — the host starts the Web build itself and this plugin only runs the
  gate and the forwarder.
- Node ≥ 20 for the plugin module itself (the host already ships one).
- `socat` is optional; the built-in relay is used when it is absent.

---

## Turning it off

Disable the bundle. The extra Web server, the password gate and the outward
listener all stop; the Desktop window and its own GUI are unaffected — they were
never the same process.

To drop only the outward publication and keep the local build, clear `password`
or set `publicPort` back to `0`. Neither needs a restart — both are volatile.

---

## When something is wrong, look here first

| Symptom | Look at |
| --- | --- |
| The public port refuses connections | The status line: does it say "loopback only, not published"? Then `password` is empty. |
| It connects but hangs | The addresses under "Reachable at". A wrong IP looks exactly like a firewall problem. |
| Even this machine cannot get in | `forceProxy` is on and `acl` has no block covering this machine. Clear `acl` or turn `forceProxy` off. |
| The page demands a token | You are on `http://127.0.0.1:<Web-build port>` instead of the published port — only the gate hands out a tokened redirect. |
| The log says the built-in relay is in use | `socat` was not found. Point `socatPath` at its absolute path if it is simply not on `PATH`; the relay works too, it just copies every connection through user space. |

Lines starting with `desktop-autoweb:` in the host log say what it did at each
step; they are more accurate than anything the UI shows.

---

## Repository layout

```
dsh-desktop-web/
├── package.json          # bundle manifest: dsh.bundle.patch, dsh.client, exports
├── cordis.patch.yml      # inserts the `desktop-autoweb` row with its config
├── index.js              # host half: spawns the Web build, wires gate and listener
├── gateway.js            # password gate: reverse proxy + AES envelope + login routes
├── forwarder.js          # public listener: socat, or the built-in relay
├── browser-crypto.js     # pure-JS SHA-256/PBKDF2/AES-256-CTR for the browser
├── client.js             # browser half: the settings page
├── static/               # login page assets: index.html / index.css / main.js
├── icon.svg              # ≤256 KiB, listed in `files` and `exports`
├── locale/
│   ├── en.json           # meta.title / meta.description shown in Plugins
│   └── zh.json
├── test/                 # zero-dependency tests: node test/*.test.mjs
├── changelog/            # cause and fix of every repaired defect
├── docs/                 # variables.md (index) / hacks.md (debt) / robust.md (assets)
├── README.md             # Chinese version (default)
├── README-en-us.md       # this file
├── CONTRIBUTION.md       # for contributors and auditors
└── LICENSE               # MIT
```

---

## Contributing

Read [CONTRIBUTION.md](CONTRIBUTION.md) before changing code: it covers the
design trade-offs, the startup flow, the three hard rules of the settings page,
and what each of the four documents is for.

**Looking up a variable or a config field?** [docs/variables.md](docs/variables.md)
lists every symbol by file with its line number. In an IDE, select a name and use
Find in Files / global search (`Ctrl+Shift+F` / `Cmd+Shift+F`) to jump to its
definition and every use — you do not need to hunt through this README.

Hacks are allowed here, but **unregistered hacks are not**: a detour must be
explained in a nearby comment, or listed in [docs/hacks.md](docs/hacks.md) with
its cost and the rejected alternatives. Conversely, constructs that were checked
and found sound go into [docs/robust.md](docs/robust.md), stating what they hold
back — so that nobody "fixes" a good thing later.

---

## License

MIT
