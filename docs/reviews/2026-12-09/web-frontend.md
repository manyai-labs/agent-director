# Bot HQ — client-side audit of `web/`

Scope: the files in the brief, plus the three other `window.open` call sites and `server/src/vnc.ts` where the client contract needed confirming. Method: full read of every sink-bearing file, a `grep` sweep for `innerHTML|dangerouslySetInnerHTML|insertAdjacentHTML|srcDoc|eval|new Function` (one hit, V1), verification of the actual `react-markdown@10.1.0` sanitizer in its published source, and `npm audit`. Backend session/CSRF posture taken as given.

Threat model per the brief: assistant text and everything the bots read (mail, web, connected apps) is hostile; the model's markdown is the primary injection vehicle.

## Medium

### M1. OAuth popup keeps `window.opener`; the popup is third-party and its final URL is unvalidated (reverse tabnabbing)

`web/src/lib/api.ts:66`
`connectPopup = window.open(url, 'bothq-connect', \`width=${w},...\`);`

Same pattern at `web/src/components/modals/ConnectAppsModal.tsx:34`, `web/src/components/cards/Cards.tsx:123`, `web/src/components/DetailsPanel.tsx:62` (`window.open(redirectUrl, '_blank')` on the popup-blocked path). No `noopener`, and `popup.opener` is never nulled.

Impact: the document in that window — a Composio page, the provider's consent page, or anything either redirects to — can run `window.opener.location = '<clone>'` and navigate the whole authenticated app to a phishing page (or read `window.opener.location` to fingerprint it). For a UI whose "trust" signal is a green "You're driving" chin and an approval card, a look-alike tab is a credible way to harvest an "Allow"/"Always allow" click for a tool action. Confidence: high on the defect; the exploit needs the popup-side page to be attacker-influenced (compromised vendor page, malicious connector, open redirect at the end of the flow).

Note on the fix: `noopener` is not a one-word change — `window.open(..., 'noopener')` returns `null`, and both `popup.location.href = redirectUrl` and `e.source === connectPopup` need the handle. Requiring `e.origin === location.origin` (the callback page is same-origin, per the comment) is what makes dropping it safe.

### M2. `ws` memory-exhaustion advisory is reachable through the browser-facing screen socket

`server/package.json:26` (`"ws": "^8.22.2"`, locked at 8.22.2); GHSA-37g9-w4hg-h9qr (high), affected `8.0.0 - 8.22.2`. The relay is `new WebSocketServer({ noServer: true })` at `server/src/vnc.ts:121`, upgraded from the main HTTP server on `/api/bots/:id/screen`; every viewer connection is a server-side `ws` socket, so "unbounded automatic pong" applies per connection and a user can open one per bot. Real but gated on being signed in. `npm audit --omit=dev -w web` reports **0** — the web runtime deps (react, react-dom, react-markdown, remark-gfm, zustand, @novnc/novnc, lucide-react) are clean; this and the dev-only `esbuild`/`tsx` moderate are server-side. Confidence: high.

## Low

### L1. Connected-popup message accepts *any* origin; the origin test is an OR

`web/src/lib/api.ts:73`
`return e.origin === window.location.origin || (connectPopup !== null && e.source === connectPopup);`

The origin comparison itself is exact, not `startsWith` — good. The weakness is the second arm: once *any* popup has been opened, any document in it passes regardless of origin, and there is no check that a connect is actually in flight. `connectPopup` is a module global that is set once and never cleared on close. `e.data` is only tested for `type === 'bothq-connected'`; nothing in it is trusted. Impact is therefore bounded to a forced `/bots/:id/rows` refetch and a `connectionsVersion` bump — cheap noise, not state corruption. Confidence: high.

### L2. `redirectUrl` is assigned to `location` with no scheme check

`web/src/components/modals/ConnectAppsModal.tsx:34` (and Cards.tsx:123, DetailsPanel.tsx:62, api.ts:66)
`if (popup) popup.location.href = redirectUrl;`

The value comes from `POST /api/apps/:slug/connect` and is never validated client-side. If it were ever `javascript:…`, the assignment executes in the popup, which inherited the app's origin from `about:blank`, and the script has `window.opener` — i.e. same-origin script execution against the app. Today the server builds it from Composio's own API, so this is a "trust boundary sits entirely on the server" observation rather than a live bug. Confidence: high on the code, medium on exploitability. (The equivalent sink in `LibraryTab.tsx:35`, `a.href = url`, is lower risk: `download` is set and `/files/raw` answers `application/octet-stream` + `attachment` + `nosniff`, so bot-authored `.html` can't be served inline as app-origin HTML.)

### L3. `mode=control` is a client-chosen query flag with no arbitration; "watch" is UX, not a boundary

`web/src/components/ComputerViewer.tsx:100`
`const url = \`${proto}://${location.host}/api/bots/${bot.id}/screen?mode=${mode}\`;`

`bot.id` and `mode` are interpolated unencoded (both are safe today: UUID and a union type, but a `&` in an id would silently drop the mode). `rfb.viewOnly = mode === 'watch'` (`:102`) is cosmetic — the real filter is server-side (`server/src/vnc.ts:161`, `mode === 'watch' ? filter.feed(...)`). Escalation is trivial: click "Take control", or edit the URL and reconnect. That is the intent, but nothing arbitrates, so two people (or two tabs) can hold control at once and fight over the same keyboard. Confidence: high.

### L4. No `script-src` policy anywhere; the app relies on having no HTML sinks

`web/index.html:3` — head has charset/viewport/icon only; no CSP meta. The server injects only `frame-ancestors 'none'` (`server/src/index.ts:39-42`), so clickjacking is covered but script injection is not. Given V1 there is nothing to mitigate today, which is why this is Low — it costs nothing now and everything the first time someone adds `rehype-raw`. Confidence: high.

## Verified clean (checked, not assumed)

- **V1. No HTML sinks.** `grep` for `dangerouslySetInnerHTML|innerHTML|insertAdjacentHTML|srcDoc|outerHTML` across `web/src` returns exactly one hit: `el.innerHTML = ''` (`ComputerViewer.tsx:117`), which writes no content. No iframe, no `srcdoc`, no `eval`, no `new Function`.
- **V2. Markdown cannot render raw HTML.** `Markdown.tsx:16` passes only `remarkGfm`; there is no `rehype-raw`, so `<img onerror=…>` in bot text is inert.
- **V3. Markdown links/images are scheme-checked.** No `urlTransform` override, so react-markdown 10.1.0's `defaultUrlTransform` runs on every `href`/`src` and returns `''` unless `safeProtocol = /^(https?|ircs?|mailto|xmpp)$/i` or the URL is relative (`node_modules` source, `lib/index.js:124,421-444`). `javascript:` and `data:` links are neutralised; `a` is rendered with `target="_blank" rel="noreferrer noopener"` applied *after* the prop spread (`Markdown.tsx:6`) so markdown can't drop them.
- **V4. Citation hrefs are explicitly gated** on `/^https?:\/\//i` (`Transcript.tsx:68`); the visible label is `new URL(c.url).hostname`, and `title` is React-escaped.
- **V5. Every other bot-controlled sink is a text node or an escaped attribute** — tool labels/summaries/args (`Transcript.tsx:122-132`, args in a `<pre>`), draft/approval/question text (`Cards.tsx`), voice captions and task text (`VoiceCallBar.tsx:94,116,123`), `title=` tooltips. `img src` sinks (`screenshot`, `logo`) can't execute: no `<img>`-hosted SVG with script, no iframe.
- **V6. No bot text reaches a style value.** `botVars` maps the raw colour string through `BOT_COLORS` and falls back to black (`lib/colors.ts:27-37`); screen aspect ratio is a number gated by `Number.isFinite` (`lib/computer.ts:22`).
- **V7. Nothing secret in web storage.** Only UI state: `bothq.selectedBot|detailsOpen|sidebarCollapsed|theme|hideSuggested` (`lib/storage.ts:3,7`, `store.ts:46-48`, `configStore.ts:28`). No token, no email of record. The session cookie is httpOnly, so XSS would ride the session rather than steal it — which is why V1 matters more than usual.
- **V8. The dev fixture cannot ship enabled.** `store.ts:110` requires `import.meta.env.DEV && ?fixtures`, so it is dead-code-eliminated from a production build; and dev sign-in is server-gated (`DEV_LOGIN=0` default, localhost-only) with the UI only rendering the form when `/auth/me` says so (`SignIn.tsx:34`).
- **V9. `ws://` vs `wss://` is derived from `location.protocol` only** (`ComputerViewer.tsx:99`), never from a parameter or server field. Correct in both directions; plaintext only if the deployment itself is plaintext, which then also breaks mic capture.
- **V10. Nothing secret inlined by Vite.** No `define`, no `envPrefix`; `/api` is proxied at runtime (`vite.config.ts:16`), and the web imports only `@shared/types` (type-only) and `@shared/avatar-shapes` (pure data) — never `@shared/env`. Dev server binds `localhost` by default; `allowedHosts` is unset, so a `--host`/tunnel deployment loses Vite's Host check (dev-only).

## Dependency triage

`npm audit --omit=dev -w web` → **0 vulnerabilities**. Full audit → 3 (2 moderate, 1 high), all server-side: `esbuild` GHSA-67mh-4wv8-2f99 (moderate; dev server cross-origin read, arrives via `tsx`, not in any shipped bundle) and `ws` (M2, the only one reachable at runtime). Counts overstate this: 3 entries are 2 root causes, one of them a duplicate path to the same `esbuild`.

Out of scope: the relay's Origin gate, the RFB handshake, and library path handling (server-side, parent pass).
