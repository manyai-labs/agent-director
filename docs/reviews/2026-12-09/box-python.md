# bot-hq — audit of the Python/shell box side

Scope: `server/box/hqlib.py`, `hq-shell.py`, `hq-screen.py`, `hq-home.py`, `ext/*`, `scripts/*.sh`, `scripts/add-hq-to-hermes.py` — all root, on the shared computer, driven from `desk.ts` over a shell. `auth.ts`, `/mcp`, gitleaks and the VNC relay were already cleared.

Method: full read of every file plus bandit 1.9.4 on `server/box` and `scripts`. Bandit's only hits are B404/B603/B607 (informational: argv arrays), three B310 on fixed `http://127.0.0.1` URLs, one B108 (`/tmp/.X11-unix`), two B110. Nothing High. Everything below comes from reading, not from tool output.

**Bottom line:** no High. Shell discipline is good — no `shell=True`, no `os.system`, no `os.popen`; every external program is an argv array; `desk.ts` single-quotes each argument with correct `'\''` escaping; the only shell-parsed strings are the agent's own command in a generated script, the `bash -c '<script>'` wrapper around it (`shlex.quote`d), and a fixed `python3 -c`. The defects are two broken auth paths, latent path assumptions, and a home server with no CSP and no GET authorisation.

## MEDIUM

### 1. Literal `Bearer ***` — the derived token is computed and discarded, so both documented auth flows always 401
`scripts/install-on-computer.sh:107`+`:114`, `scripts/sign-in-link.sh:10`+`:12`

```sh
tok="$(printf 'mcp:primary' | openssl dgst -sha256 -hmac "$secret" -r | cut -d' ' -f1)"   # unused
      Authorization: Bearer ***
```
`sign-in-link.sh:10` computes `key` the same way, also unused; `:12` sends `-H "authorization: Bearer ***"`.

The server compares hex HMACs (`mcp.ts:37-43`; `auth.ts:150-153` `Buffer.from(given,'hex')` + `timingSafeEqual`). `Buffer.from('***','hex')` is length 0, so both checks fail every time. `add-hq-to-hermes.py:75` only asserts an `Authorization` header *exists*, so the broken `hermes-mcp-hq.yaml` entry is pasted verbatim (README step 4) and every `/mcp/primary` call 401s; `sign-in-link.sh` — the only way in when Google sign-in fails (README step 5) — prints a 401. No compromise, but the two paths the docs tell operators to use do not work.
Confidence: high (checked against the comparison code and `Buffer.from` semantics).

### 2. Home page: no CSP, no frame protection, colour/SVG fields interpolated raw
`server/box/hq-home.py:223-231`, `:243-253`; `server/box/home.html:11-13`, `:79-81`

```python
'ACCENT': colors['accent'], 'INK': colors['ink'], 'WASH': colors['wash'],
'AVATAR_SVG': look.get('avatarSvg') or NEUTRAL['avatarSvg'], 'BACKDROP_SVG': backdrop,
```
`_send` sets `nosniff`/`Cache-Control` but no `Content-Security-Policy`/`X-Frame-Options`; the colours land in a `<style>` block and the SVGs as markup, unescaped. Escape from `:root{--accent: …}` is just `}` + `</style><script>`, and the page is same-origin with `/launch`, which spawns apps as root — latent only because `paletteFor` always yields `#RRGGBB`. The Node server forbids framing (7fce4a6); this one does not, so any page can frame `127.0.0.1:7391` and clickjack the Launch tiles (Origin/Sec-Fetch-Site still pass inside the frame). Add `script-src 'self'; frame-ancestors 'none'` in `_send` and `html.escape` the colour fields.
Confidence: high on both mechanics, medium that a non-hex colour ever arrives.

### 3. Nothing verifies the code executed at install time
`scripts/install-on-computer.sh:25`, `:31`

```sh
curl -fsSL "https://nodejs.org/dist/$NODE_V/node-$NODE_V-linux-x64.tar.gz" | tar -xz -C "$NODE_DIR" --strip-components=1
…
tar -xzf "$tgz" -C "$APP"
```
TLS only: no `SHASUMS256.txt` check on Node, no signature or digest on `hq-app.tgz` (and `pack.sh` has no signing step). Both are unpacked as root and GNU tar honours `../` and absolute members, so a tampered archive writes anywhere. Good part: `npm ci --ignore-scripts` (`:33`) means no postinstall execution.
Confidence: high.

## LOW

### 4. `KEYS_FILE` is `rm -f`'d on every run, not only the first
`scripts/install-on-computer.sh:71` — `[ -z "${KEYS_FILE:-}" ] || rm -f "$KEYS_FILE"`

README says "deleted after the first install", but the line sits outside the `if [ ! -f "$APP/.env" ]` block: an upgrade destroys the file without reading it. Point it at `/root/.hermes/.env` and that file is gone. Default `/dev/null` is harmless.
Confidence: high.

### 5. Latent path escapes: unsanitised `bot.id` and `stamp` used as path components
`server/box/hqlib.py:703-704` — `'%s/%s' % (PROFILES, bot_id)`; `server/box/hq-shell.py:213` — `'wall-%s-%dx%d.png' % (stamp[:12], …)`

`bot.id` reaches `os.makedirs`, `--user-data-dir` and `stop_browser()` matching (`hqlib.py:807`, `:896`, `:773`); `stamp` reaches `pixbuf.savev`/`os.replace`. Ids are `bot_`+base64url (`lib/ids.ts:3`) and stamps 20 hex chars (`desk.ts:299`), so nothing escapes today — but `../../etc/x` as an id would create and use a profile outside `PROFILES`, and as a stamp would write the wallpaper outside the screen dir, where the `wall-*.png` cleanup never finds it. A `re.fullmatch(r'[A-Za-z0-9_-]+')` on both closes it.
Confidence: high on mechanics, low on reachability.

### 6. `write_atomic` uses a predictable temp name and follows symlinks
`server/box/hqlib.py:67-73` — `tmp = '%s.tmp%d' % (path, os.getpid())`; `open(tmp, 'wb')`; `os.replace(tmp, path)`

`open()` follows a pre-planted symlink at `path.tmp<pid>`, so the payload lands in the link target (e.g. `/etc/sudoers`) and the rename then installs the link as `path`; `os.replace` also clobbers a symlinked destination instead of writing through it. Targets are root-owned, so the attacker is an agent — which is the threat model here. `tempfile.mkstemp(dir=…)` fixes it.
Confidence: high.

### 7. `hq-home` trusts `Content-Length`
`server/box/hq-home.py:326` — `min(int(self.headers.get('Content-Length') or 0), 4096)`

Non-numeric raises out of `do_POST` before the 403 branch, so the client gets a dropped connection; a negative value survives the `min` and `rfile.read(-1)` blocks until the peer closes, pinning a thread. No `do_OPTIONS` at all, so preflighted cross-origin callers get 501. Loopback only: comfort, not exposure.
Confidence: high.

### 8. `sign-in-link.sh` builds JSON by substitution and puts `SESSION_SECRET` in argv
`scripts/sign-in-link.sh:10`, `:13`

`-d "{\"email\":\"$email\",…}"` breaks on an address containing `"`/`\`; `openssl … -hmac "$(val SESSION_SECRET)"` exposes the master secret in `ps` (also `install-on-computer.sh:107`). Low: anything local is root.
Confidence: high.

### 9. Extension checks `event.origin`, not `event.source`
`server/box/ext/newtab.js:3-4`

```js
window.addEventListener('message', (event) => {
  if (event.origin !== 'http://127.0.0.1:7391') return;
```
Origin is checked before any use of `event.data`, `title`/`background` are type- and regex-guarded (`:7`), no `eval`, no `innerHTML`, and `manifest.json` declares no `permissions`/`host_permissions` at all — a genuinely narrow extension. The gap is only that any second document at that origin also passes; `event.source === iframe.contentWindow` would be exact.
Confidence: high; impact low.

## INFORMATIONAL

- `hq-home.py:161-168` — an `Icon=` starting with `/` is served verbatim, so any readable file is returned (`Icon=/etc/shadow` → `image/png`); `:287` reads it whole, no size cap.
- `hq-home.py:259-262` — `?screen=N` overrides caller identification on every GET; any local process reads any screen's page (bot name, label). GET has no authorisation at all; only `/launch` is gated.
- `hq-home.py:41-81` — per request it reads all of `/proc/net/tcp*` and walks every process's `/proc/<pid>/fd`, and `_screens()` re-reads every `look.json`. Unauthenticated CPU amplification.
- `hq-screen.py:220-224` — `openssl genrsa -out key.pem` creates the extension signing key under the caller's umask, then `chmod 0600`; a brief 0644 window on the file that pins the extension ID.
- `hq-screen.py:271-295` — machine-wide Chrome policy written unconditionally (`DeveloperToolsAvailability: 1` lets any local DevTools client attach everywhere); `/etc/opt/chrome/policies/managed` is created even on Chromium-only boxes that never read it.
- `hqlib.py:786-793` — `cdp()` talks to unauthenticated `127.0.0.1:9200+n`; any local process can drive any bot's browser.
- `hq-screen.py:478-479` — `xsetroot -solid` takes an unvalidated `colors['wash']`; safe only because it is an argv element.
- `add-hq-to-hermes.py:38-48` — matches `^  hq:` at exactly two spaces, so a differently indented entry yields a duplicate YAML key (last wins, and the read-back check still passes); `:80-85` replaces a symlinked `config.yaml` with a regular file.
- `hqlib.py:161-163` — `display_number` accepts any prefix before the colon, so `foo:1` reads as display 1.

## ACCEPTED-RISK (documented intent)

- Agent commands are written to `/opt/hq/screens/N/term/run-*.sh` (0700, pruned at 24h) and stay on screen — `hqlib.py:601-613`. SECURITY.md "never show keys on screen".
- `.env` (and so `SESSION_SECRET`, `XAI_API_KEY`, `COMPOSIO_API_KEY`) is `chmod 600` (`install-on-computer.sh:69`) and passed by `--env-file`; readable by any agent. SECURITY.md line 13.
- Chrome runs `--no-sandbox` as root (`hqlib.py:893`) with `--password-store=basic` (cookies recoverable without a keyring).
- `/etc/supervisor/conf.d/hq-app.conf` is deliberately `644` and holds no secrets (`:95`); `umask 077` (`:20`) makes `/opt/hq`, `/opt/hq/data` and `/var/log/hq` 700.

## Checked and clean

Loopback bind (`hq-home.py:354`); `/launch` requires `X-HQ: 1` *and* `Sec-Fetch-Site: same-origin` *and* `Origin == HOME_URL` (`:334`), defeating CSRF and DNS rebinding; `shlex.quote` correct on the only interpolated path (`hqlib.py:619`, `:624`, `:632`); `apt-get` argv built from a fixed package list (`hq-screen.py:177-178`); `yaml.safe_load` (`add-hq-to-hermes.py:67`); all `python3 -c` payloads are constants.
