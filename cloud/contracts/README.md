# Torus Cloud contract (v1)

Shared by the CLI (sender, `src/`) and Torus Cloud (receiver, `cloud/`). Change both sides together.

## Secrets and destinations come only from environment variables

| Variable | Used for |
|---|---|
| `TORUS_API_KEY` | License check and event upload to Torus Cloud (`Authorization: Bearer …`) |
| `TORUS_ENDPOINT` | Where the key is sent: the Torus Cloud base URL, e.g. `https://<host>/api`. **No default**: without it the CLI makes no license call and uploads nothing |
| `TORUS_WEBHOOK_SECRET` | Optional. When set, every webhook POST carries `X-Torus-Signature: sha256=<hex HMAC-SHA256 of the raw body>` |
| any name in `url_env` | Webhook URLs (Slack incoming webhook URLs are secrets) |

Why the endpoint is not in a committed file: a pull request can change committed files, and CI runs with the team's `TORUS_API_KEY`. A committed endpoint would let a pull request send that key to any host.

Rules for every URL (`TORUS_ENDPOINT` and webhook URLs):
- `https://` only, except `http://localhost` / `http://127.0.0.1` (tests and local development).
- No credentials (`user:pass@`), no query string, no fragment.
- Redirects are never followed.

## Non-secret settings: `.torus/cloud.json` (committed with the project)

```json
{
  "webhooks": [
    { "url_env": "TORUS_SLACK_WEBHOOK_URL", "format": "slack", "events": ["audit.completed"] },
    { "url_env": "TORUS_WEBHOOK_URL", "format": "json", "events": ["audit.completed", "check.completed"] }
  ]
}
```

- `url_env` names an environment variable. It must match `^TORUS_[A-Z0-9_]+$` and must not be `TORUS_API_KEY`, `TORUS_ENDPOINT` or `TORUS_WEBHOOK_SECRET`, so a committed file cannot point the CLI at unrelated secrets.
- A webhook whose `url_env` variable is unset is skipped.
- Any other key (including the old `endpoint`) is a configuration error.

## Endpoints (all JSON, all behind `Authorization: Bearer <TORUS_API_KEY>`)

The Next.js dashboard in `cloud/dashboard` serves these routes under `/api`, so its `TORUS_ENDPOINT` is `https://<host>/api`.

### `POST {TORUS_ENDPOINT}/v1/license/verify`
Request body: `{ "tool_version": "0.6.0" }`
Response 200: `{ "plan": "oss" | "team", "features": ["pack:pro-fintech-web3", "cloud:dashboard"], "expires_at": "2026-12-31T00:00:00Z" }`
401/403: key rejected → the CLI runs with OSS features only.

### `POST {TORUS_ENDPOINT}/v1/events`
Body: one event matching `torus-event.v1.schema.json`. Headers: `Idempotency-Key: <event_id>`, `User-Agent: torus-code/<version>`.
Responses: `202` stored, `200` duplicate `event_id` (already stored), `400` schema error, `401` bad key, `402` plan does not include the dashboard, `413` body over 2 MB.

## When the CLI sends events

| Command | Event | Condition |
|---|---|---|
| `torus audit` | `audit.completed` | a webhook, or `TORUS_ENDPOINT` + `TORUS_API_KEY`, is configured; skipped with `--no-report` |
| `torus check` | `check.completed` | only with `--report` (CI uses this) |

Hooks never send anything (they must stay fast and work offline). A run that could not finish checking (`errors` is not empty) is not sent.

## Failure behaviour (CLI side)

- Timeout 5 s per request.
- Torus Cloud and `json` webhooks: up to 3 attempts in total, with exponential backoff and jitter, on network errors, 5xx, 408 and 429 (safe because of `Idempotency-Key`).
- `slack` webhooks: Slack has no idempotency key, so a request that may have reached Slack is not sent again; only failures to connect are retried.
- 3xx and other 4xx: not retried.
- A failed send never changes the command's exit code; the CLI prints one notice line (to stderr with `--json`).
- License: no key or no `TORUS_ENDPOINT` → OSS. Server unreachable → last cached answer if it has not expired (cache in `.torus/cache/license.json`, stores only a sha256 of the key and the endpoint), else OSS.
- License gating in an open-source CLI is advisory. Paid value is enforced on the server (dashboard, pack downloads).
