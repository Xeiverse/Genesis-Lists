# Self-hosting

This is the setup guide for running Genesis Lists yourself. You do not need the source code once a release image is published.

## What you are running

One container serves the website and the API. Lists live in a SQLite file on a Docker volume named `genesis-data`. Compose prefixes that with the project name (usually the folder name), so the volume is often `genesis-lists_genesis-data`. Renaming the project or the volume makes the app look empty; the old data is still in the previous volume (`docker volume ls`).

```mermaid
flowchart LR
  Proxy[Reverse_proxy]
  App[genesis-lists]
  Vol[(genesis-data)]
  Proxy --> App
  App --> Vol
```

## Requirements

- Docker Engine with Compose v2.
- About 256 MB of RAM and a few hundred MB of disk for a household install. The SQLite file grows with your lists.
- For a public URL: a domain and a reverse proxy that terminates HTTPS (example below).

## 1. Local try-out

From a clone of this repository:

```bash
docker compose up -d --build
```

Open http://localhost:3000 and create an account. Local Compose leaves `COOKIE_SECURE=false` (plain HTTP) and `ALLOW_REGISTRATION=true` (anyone who can open the URL can register). That is fine on your machine. Do not publish port 3000 to the internet with those defaults.

**In a network that you share with strangers**, start only the app: `docker compose up -d --build app`. Otherwise the service `announce` tells everyone there that Genesis Lists is here, and with the defaults anyone who can reach port 3000 can create an account and see the names and email addresses of the others.

Until a release image is on GHCR, `--build` is required. After `v0.7.0` is published, `docker compose pull` uses `ghcr.io/xeiverse/genesis-lists`.

## 2. Production

### Secret

```bash
openssl rand -base64 32
```

Put the value in an env file. Do not commit it. Copy [`deploy/env.production.example`](../deploy/env.production.example):

```bash
cp deploy/env.production.example .env
# edit .env and set SESSION_SECRET
```

`COOKIE_SECURE=true` refuses to start if `SESSION_SECRET` is missing, shorter than 32 characters, or a known placeholder (`change-me`, `secret`, and the strings in the example file).

### Registration

Anyone who can open the site can create an account when registration is open. That writes into your database.

| `ALLOW_REGISTRATION` | Behavior |
|----------------------|----------|
| unset, empty, or `bootstrap` | Open until the first account exists, then closed |
| `true` | Always open |
| `false` | Always closed, including before the first account |

Local Compose defaults this to `true`. A production env file should set `ALLOW_REGISTRATION=bootstrap` (or omit it only if you are not using the Compose default). After the first account, registration is already closed. To add another person: set `ALLOW_REGISTRATION=true`, `docker compose up -d`, let them register, set it back to `bootstrap` or `false`, and recreate the container.

The app logs a warning while registration is explicitly open.

### Start

```bash
docker compose --env-file .env up -d
```

From source (or before the image exists on GHCR):

```bash
docker compose --env-file .env up -d --build
```

Check:

```bash
curl -fsS http://127.0.0.1:3000/api/health
```

A healthy process returns `"status":"ok"`, a `version`, and `schemaVersion`. `503` means the process is up but SQLite could not be queried.

### HTTPS (Caddy)

Do not expose port 3000 publicly. Terminate TLS in front of the container and set `COOKIE_SECURE=true`. A starter Caddyfile is [`deploy/Caddyfile.example`](../deploy/Caddyfile.example).

Typical Compose addition (same Docker network as the app; do not publish `3000` in this case — remove the `ports` mapping or bind it to localhost):

```yaml
services:
  caddy:
    image: caddy:2
    ports:
      - "80:80"
      - "443:443"
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      - caddy-data:/data
    restart: unless-stopped

volumes:
  caddy-data:
```

**Login succeeds, then you are immediately logged out** almost always means the session cookie is marked `Secure` (`COOKIE_SECURE=true`) while the browser is on plain HTTP, or the reverse (`COOKIE_SECURE=false` is fine only for HTTP). Users must hit HTTPS, and the proxy must forward to `http://app:3000`.

If the instance is reachable from the public internet, rate-limit `POST /api/auth/login` and `POST /api/auth/register` at the proxy. The app does not ship a distributed rate limiter.

## Being found at home

[Genesis](https://github.com/Xeiverse/Genesis-v5) finds Genesis Lists at home by itself, if the service `announce` runs beside it. The Compose file of this repository has it. It needs version 0.7.0 or later. In a Compose file of your own, add it once:

```yaml
  announce:
    image: ghcr.io/xeiverse/genesis-lists:${GENESIS_LISTS_VERSION}
    command: ["node", "server/dist/announce.js"]
    network_mode: host
    environment:
      ANNOUNCE_PORT: 3000
    read_only: true
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
    healthcheck:
      disable: true
    restart: unless-stopped
```

- **The port must be open at home.** The app needs a `ports` entry such as `"3000:3000"`. `"127.0.0.1:3000:3000"` is only for this computer. If the first number is another one, `ANNOUNCE_PORT` is that number. Do not forward the port in your router.
- **If you open Genesis Lists with `https`, set `PUBLIC_BASE_URL`** to that address. Genesis then works with the lists at home, and opens the page to sign in at your address. That also works if a proxy with a sign-in of its own is in front of it.
- **A firewall** on this computer must let in UDP port 5353, and the port of the app, from your home network.
- **A copy of your database** on another computer, such as a restored backup to try an upgrade, is not announced while the original is: the log then says where the original is. Still leave `announce` out there (`docker compose up -d app`), because Genesis may take the copy for the original if that one is not running when the copy starts.
- **Docker Desktop** on Windows and macOS cannot announce anything to the home. Type the address in Genesis there.

See whether it works:

```bash
docker compose logs announce
```

It says `Announcing Genesis Lists at home: http://192.168.1.20:3000`, or why not.

## Environment variables

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `PORT` | No | `3000` | HTTP listen port inside the container |
| `SESSION_SECRET` | **Yes** when `COOKIE_SECURE=true` | Dev/local placeholder | Signs the session cookie. When `COOKIE_SECURE=true`, must be at least 32 characters and must not be a known placeholder. Local HTTP may use a placeholder and logs a warning. Changing this signs everyone out. |
| `DATABASE_PATH` | No | `/data/app.db` in Docker; `./data/dev.db` in local dev | SQLite file path |
| `NODE_ENV` | No | `production` (Compose) | Node environment |
| `COOKIE_SECURE` | No | Compose: `false` (local HTTP). App: `true` when `NODE_ENV=production` if unset | `true` behind HTTPS. `false` only for local HTTP |
| `ALLOW_REGISTRATION` | No | App: bootstrap. Compose default: `true` | `true`, `false`, or `bootstrap`. See above |
| `DIRECTORY_SHOW_EMAILS` | No | `true` | Whether `GET /api/users` returns each account's email address. Display names are not unique, so with this off two people sharing a name are indistinguishable in the share picker. Either way every account stays in the directory, because sharing needs it |
| `STATIC_DIR` | No | `/app/web` in the Docker image | Directory of the built SPA |
| `APP_VERSION` | No | Server package version | Reported by `/api/health`. Set from the image tag in Compose (`GENESIS_LISTS_VERSION`) |
| `GENESIS_LISTS_VERSION` | No | `0.7.0` | Compose-only. Image tag to pull, and the `APP_VERSION` passed into the container |
| `PUBLIC_BASE_URL` | When OIDC enabled (unless `OIDC_REDIRECT_URI` set) | — | Canonical public origin, e.g. `https://lists.example.com` (no trailing path). Used to build the OIDC redirect URI, and where Genesis opens the page to sign in. Set it whenever `COOKIE_SECURE=true` |
| `ANNOUNCE_PORT` | No | `3000` | Only for the service `announce`: the port of Genesis Lists on this computer |
| `OIDC_ENABLED` | No | `false` | Enable OpenID Connect login |
| `OIDC_ISSUER_URL` | When OIDC enabled | — | IdP issuer / discovery base (`.well-known/openid-configuration` optional) |
| `OIDC_CLIENT_ID` | When OIDC enabled | — | Confidential client id |
| `OIDC_CLIENT_SECRET` | When OIDC enabled | — | Client secret |
| `OIDC_SCOPE` | No | `openid profile email` | Space-delimited scopes |
| `OIDC_BUTTON_TEXT` | No | `Login with OAuth` | Login button label |
| `OIDC_AUTO_REGISTER` | No | `true` | Create a local user on first OIDC login when no email match exists |
| `OIDC_AUTO_LAUNCH` | No | `false` | Skip the login form and start OIDC immediately |
| `OIDC_EMAIL_CLAIM` | No | `email` | Claim matched against the local account email (merge / create). Must be a valid address. The `email_verified` flag is always read under that standard name, so pointing this at another claim means the flag may describe a different address |
| `OIDC_NAME_CLAIM` | No | `name` | Claim used as the display name when auto-registering; falls back to the email local part |
| `OIDC_REQUIRE_EMAIL_VERIFIED` | No | `true` | When `true`, refuse login if `email_verified` is present and not affirmative. Authentik local users often send `false`; set this to `false` only for an IdP you control |
| `OIDC_DISABLE_PASSWORD_LOGIN` | No | `false` | When `true` and OIDC is enabled, reject local password login/register |
| `OIDC_REDIRECT_URI` | No | derived | Full callback URL override; default `{PUBLIC_BASE_URL}/api/auth/oidc/callback` |

When `OIDC_ENABLED=true`, the process refuses to start if issuer, client id/secret, or redirect base URL are missing, or if OIDC discovery fails. Step-by-step Authentik setup: [guides/oauth-authentik.md](guides/oauth-authentik.md).

JSON request bodies larger than **16 KiB** are rejected (`400 VALIDATION_ERROR`).

## Data and upgrades

On startup the app applies numbered schema steps and records them in `schema_migrations`. Existing 0.1 databases are left intact. Later releases add a migration step instead of expecting you to edit the file. `GET /api/health` includes `schemaVersion` so you can confirm the upgrade ran.

### Upgrading to schema version 4 deletes non-email accounts

> **Back up `app.db` before this upgrade.** There is no automatic rollback and no downgrade path.
>
> **In practice this removes every local password account.** Usernames were restricted to `[a-zA-Z0-9_-]`, so no username created through the app can be a valid email address. Unless an account had an email stored on it by a previous OIDC login, it will be deleted along with its lists. Plan on recreating accounts and lists by hand.

Accounts are now identified by email address instead of username ([ADR 0006](adr/0006-email-login-identifier.md)). When the server first starts on this version it rewrites the `users` table:

- An account is kept if an email address can be recovered for it: its username when that is already a valid address (only possible in a hand-edited database, given the old username rules), otherwise an address a previous OIDC login stored on it. The password, lists, shares, and sessions are untouched.
- A kept account keeps its username as the display name, so people still recognise it in the share picker. Only when the username is itself an address does the display name become the part before the `@`, so that the address does not end up as the label.
- **Every other account is deleted**, along with the lists it owns, the items on those lists, its memberships of other people's lists, and its sessions. Those people must register again with an email address, and their lists must be recreated.
- If two accounts resolve to the same address, the older one is kept and the newer ones are deleted.

If losing that data is not acceptable, export what you need before upgrading, or add the addresses yourself first. Setting each user's `email` column to the address they should own is enough for the migration to keep them. The address must be a public-form address with a dotted domain (`alice@example.com`); `admin@localhost` and `admin@intranet` are not valid emails under the same rules as registration, so writing one of those in still deletes the account, with only a log line to explain it:

```bash
sqlite3 app.db "UPDATE users SET email = 'alice@example.com' WHERE username = 'alice';"
```
- The server logs a warning naming each removed account.

Check the log after the upgrade:

```bash
docker compose logs genesis-lists | grep "Schema v4"
```

Expect a line naming each removed account, for example:

```
Schema v4: removed 2 account(s) that could not be migrated to email login, with
their lists and shares: alice (no valid email address), bob (no valid email address)
```

If you need the old data, stop the container, restore your backup, and export what you need before retrying. To preview the damage first, list the accounts with no usable address:

```bash
sqlite3 app.db \
  "SELECT username FROM users
   WHERE username NOT LIKE '%_@_%.__%'
     AND (email IS NULL OR email NOT LIKE '%_@_%.__%');"
```

The image runs as user id **10001**. A volume created by an older root image can fail with `EACCES` on `/data`. One-time fix (project name prefix may differ; check `docker volume ls`):

```bash
docker compose stop
docker run --rm -v genesis-lists_genesis-data:/data alpine chown -R 10001:10001 /data
docker compose up -d
```

### Backup

The database uses WAL. Copying only `app.db` while the app is running can miss recent writes. Prefer a SQLite backup. The image includes the `sqlite3` CLI. The app user can write into `/data`.

```bash
docker compose exec app sqlite3 /data/app.db ".backup /data/genesis-lists-backup.db"
docker compose cp app:/data/genesis-lists-backup.db ./genesis-lists-backup.db
docker compose exec app rm -f /data/genesis-lists-backup.db
```

If `exec` is unavailable, stop the app and copy the database and its sidecars:

```bash
docker compose stop
docker run --rm -v genesis-lists_genesis-data:/data -v "$PWD":/backup alpine \
  sh -c "cp /data/app.db /data/app.db-wal /data/app.db-shm /backup/ 2>/dev/null || cp /data/app.db /backup/"
docker compose up -d
```

### Restore

Stop the app, replace the database, and remove stale WAL files so SQLite does not replay an old journal over the restored file.

```bash
docker compose stop
docker run --rm -v genesis-lists_genesis-data:/data -v "$PWD":/backup alpine \
  sh -c "cp /backup/genesis-lists-backup.db /data/app.db && rm -f /data/app.db-wal /data/app.db-shm && chown 10001:10001 /data/app.db"
docker compose up -d
```

### Upgrade

Image tags such as `0.7.0` are immutable. Pin `GENESIS_LISTS_VERSION` in `.env`. Do not follow `latest` for an install you need to roll back.

1. Back up (above).
2. Set `GENESIS_LISTS_VERSION` to the new tag (for example `0.7.0`).
3. Pull and recreate, keeping the same volume:

```bash
docker compose pull
docker compose up -d
curl -fsS http://127.0.0.1:3000/api/health
```

4. Confirm `version` and `schemaVersion` in the health response.

From source, use `docker compose up -d --build` instead of `pull`.

### Rollback

Set `GENESIS_LISTS_VERSION` back to the previous tag, `docker compose pull && docker compose up -d`. Do not roll back the image after a migration you have not tested; backup first so you can restore the file as well.

Versions before 0.7.0 have no `announce`. With the Compose file of this repository it then only says so in its log. In a Compose file of your own, take it out before you go back.

Changing `SESSION_SECRET` invalidates every signed cookie. Everyone must log in again. The database itself is unchanged.

## Troubleshooting

| Symptom | What to check |
|---------|----------------|
| Container exits immediately, log says `SESSION_SECRET is required` | `COOKIE_SECURE=true` with a missing, short, or placeholder secret. Generate a new one and recreate. |
| Login works, then you are logged out | `COOKIE_SECURE` does not match the URL scheme. HTTPS requires `true`. HTTP (localhost only) requires `false`. |
| Android login then **Authentication required**, or a Secure-cookie hint | `COOKIE_SECURE=true` on an `http://` LAN URL. The Android companion detects a `Secure` session cookie after password login and spells this out; set `COOKIE_SECURE=false` for HTTP-only Compose or use HTTPS. Recreate the container after changing env. |
| Android **OIDC sign-in failed** on `http://` | Possible cookie mismatch as above, but Custom Tabs cannot see the `Secure` flag. Also check redirect URI and email claims in the [Authentik guide](guides/oauth-authentik.md). On production, point the app at the HTTPS origin rather than turning `COOKIE_SECURE` off. |
| Empty lists after an update | Volume name changed (`docker volume ls`). Point Compose back at the volume that has `app.db`. |
| `EACCES` writing `/data` | Volume is still owned by root. `chown` to `10001:10001` as above. |
| Register link is missing; register page says registration is closed | Expected after the first account when mode is `bootstrap`. Set `ALLOW_REGISTRATION=true`, recreate, add the account, then close it again. Also hidden when `OIDC_DISABLE_PASSWORD_LOGIN=true`. |
| `/api/health` is `503` | Process is up but SQLite failed. Check the volume mount and file permissions. |
| Cannot pull `ghcr.io/xeiverse/genesis-lists` | The tag has not been published yet. Use `docker compose up -d --build` from a checkout of that version. |
| Genesis does not find it at home | `docker compose logs announce` says why. See [Being found at home](#being-found-at-home). |
| Genesis opens the page to sign in, and you are signed out again | `COOKIE_SECURE=true` and `PUBLIC_BASE_URL` is not set. Set it to your `https` address and recreate the container. |
| OIDC container exits on start | Missing `OIDC_*` / `PUBLIC_BASE_URL`, or discovery unreachable from the container. See [Authentik guide](guides/oauth-authentik.md). |
| OIDC returns to `/login?error=oidc` | Check redirect URI, that the IdP releases a valid `email` claim (and does not send a non-affirmative `email_verified`), and auto-register; inspect app logs. |
