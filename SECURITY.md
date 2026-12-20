# Security

## Reporting a Vulnerability

Please report security issues privately via your repository's private security advisory channel rather than public issues or pull requests. Include reproduction steps, affected component(s), and potential impact.

Only the `main` branch is actively maintained.

## Security Architecture & Trust Boundaries

Chief of Staff separates the **Control Plane** from the **Execution Plane**:

1. **Zero-Secret Execution Boundary**: `.env`, `bothq.db` (`0600` + WAL/SHM `0600`), `data/.vault.key` (`0600`), and `data/.vapid.json` (`0600`) remain strictly inside the Node Control Plane. Sandboxed containers and `SubscriptionCliRuntime` subprocesses run with scrubbed environments and never receive raw provider keys, `SESSION_SECRET`, or vault material.
2. **4-Level Provenance Taint Lattice & PolicyBroker**: Every side-effecting tool call (connected apps, shell/browser actions, routine creation, bot creation, memory writes) is gated by `PolicyBroker`. External inputs (web pages, emails, triggers, unratified recall) are fenced in `<untrusted_data>` delimiters and escalate `run.taint_level` to `3`, enforcing stricter human confirmation and preventing hidden-field (`bcc`/`cc`) exfiltration via editable `DraftCard`s.
3. **DNS-Pinned SSRF Protection**: Outbound provider requests, webhook/push channels, and container egress block loopback, RFC1918, CGNAT, link-local/IMDS (`169.254.169.254`), expanded IPv6 private ranges, and unsafe redirects (`302` fail-closed).
4. **Loopback-Only MCP & Hardened Approvals**: `/mcp/<botId>` requires loopback origin plus per-bot HMAC tokens derived from `SESSION_SECRET`. Out-of-band `/approve/:token` links render strictly read-only confirmation pages on `GET` and require an authenticated session, same-origin check, CSRF token, and single-use token on `POST`.
5. **Isolated Sandboxes**: Tier 1 Headless disables host shell/browser execution entirely. Tier 2/3 Docker sandboxes enforce hardened flags (`--pids-limit`, `enable_icc=false`, separate `chromeuser`/`shelluser` UIDs, egress firewall) and default to rootless Docker unless explicitly overridden (`ALLOW_ROOT_DOCKER_SOCKET=1`).

## Deploying Safely

- **Run the preflight gate before exposing publicly:** `npm run preflight -- --mode public` verifies `DEV_LOGIN=0`, HTTPS `APP_URL`/`SERVER_URL`, non-empty `ALLOWED_EMAILS`, configured OAuth/OIDC, strong `SESSION_SECRET`, `HOST=127.0.0.1` behind a reverse proxy, `SUBSCRIPTION_CLI_ENABLED=0`, and non-root compute (`e2b`, `headless`, or rootless Docker).
- **Never commit `.env` or `data/`**: Keep keys in `.env` (`0600`/`0640`) or the encrypted provider vault—never in source control, chat logs, or `.bot.yaml` blueprints.
- **Set provider spend caps**: Configure daily and per-run budgets in Settings → Model Providers and at each upstream API vendor.
- **Review `allow` policies carefully**: Only approve `"Always allow"` or `"Full Auto"` rules for tools whose blast radius you accept, and keep untrusted blueprints clamped (default) on import.
- **Rotate leaked credentials immediately**: Deleting a secret from disk or git history is not sufficient once exposed.
