# API Overview

The machine-readable contract is [`openapi/openapi.yaml`](openapi/openapi.yaml). Implementations **must** conform to that file. This document is a human summary.

## Base path

All endpoints are under `/api`.

## Authentication

- **Session cookie:** HTTP-only session cookie (`genesis_session` unless configured otherwise). The cookie is **signed** with `SESSION_SECRET`, `SameSite=Lax`, and `Secure` when `COOKIE_SECURE=true` (or production default). The cookie value is a random session id stored in SQLite.
- **Register / login** set the cookie on success (when password login is enabled).
- **OIDC callback** sets the same cookie after a successful IdP login.
- **Logout** clears the cookie and deletes the server-side session (local only).
- **Personal access tokens (Bearer):** create via `POST /api/auth/tokens` while signed in (Settings UI or curl). The plaintext token (`gls_…`) is returned **once**. Send `Authorization: Bearer <token>` on list/item routes only (not account, directory, or token management). The server stores only a SHA-256 hash. Token management endpoints require a session cookie (a PAT cannot mint or revoke PATs). Changing your password revokes all of your PATs.
- **Keys of connected apps (Bearer):** `glc_…`, see [Connected apps](#connected-apps). They read and create lists and work with items. Any other route answers `403 FORBIDDEN`, and an unknown or ended key `401`.
- Protected routes require a valid session **or** (for list/item APIs) a valid Bearer token; otherwise `401` with error code `UNAUTHORIZED`.

## Error shape

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Human-readable summary"
  }
}
```

Common codes: `VALIDATION_ERROR`, `UNAUTHORIZED`, `FORBIDDEN`, `NOT_FOUND`, `CONFLICT`, `INTERNAL_ERROR`.

## Endpoints

### Auth

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/auth/config` | No | `{ app: "genesis-lists", instanceId, publicUrl?, connections: true, registrationOpen, passwordLoginEnabled, oidc: { enabled, buttonText, autoLaunch, mobileLogin } }` for the SPA, the Android app and programs. `connections` says that `/connect` exists. `instanceId` stays the same for as long as the database does. `publicUrl` is the origin of `PUBLIC_BASE_URL`, and is left out if that is not set. Default `buttonText` is `Login with OAuth`. `mobileLogin: true` means Android Custom Tabs ticket handoff is supported |
| GET | `/api/auth/registration` | No | `{ "open": true \| false }` — whether new password accounts can be created (also false when password login is disabled) |
| POST | `/api/auth/register` | No | Create account + session `{ "email", "password", "name"? }`. `403 FORBIDDEN` when registration is closed or password login is disabled; `409 CONFLICT` when the email is already registered |
| POST | `/api/auth/login` | No | Create session `{ "email", "password" }`. `403 FORBIDDEN` when password login is disabled |
| GET | `/api/auth/oidc/start` | No | Web: `302` to the IdP authorize URL. Android (`?client=android`): `200` HTML that navigates to the IdP so Custom Tabs persist `genesis_oidc_state`. `404` when OIDC is disabled |
| GET | `/api/auth/oidc/callback` | No | Exchange code; set session cookie; `302` to `/` (web). When start used `client=android`, `302` to `/api/auth/oidc/android-handoff?ticket=...` (no session cookie in the browser). Errors redirect to `/login?error=oidc` or the handoff with `?error=oidc` |
| GET | `/api/auth/oidc/android-handoff` | No | HTTPS bridge for Custom Tabs: HTML that navigates to `uk.co.xeiverse.genesislists://oauth-callback?...` (ticket or error). Does not set a session cookie |
| POST | `/api/auth/oidc/mobile-exchange` | No | Body `{ "ticket" }`. Consumes a one-time Android OIDC ticket, sets `genesis_session`, returns the user DTO. `401` if the ticket is missing/used/expired. `404` when OIDC is disabled |
| POST | `/api/auth/logout` | Yes | Destroy session |
| GET | `/api/auth/me` | Yes | Current user `{ id, email, name, authProviders }` |
| PATCH | `/api/auth/me` | Yes | Update display name `{ "name": "..." }`; returns the updated user. The email cannot be changed |
| POST | `/api/auth/change-password` | Yes (session) | Change password `{ "currentPassword", "newPassword" }`. Deletes other sessions and **revokes all API tokens and ends connected apps**; current session stays. `403` if the user has no password |
| GET | `/api/auth/tokens` | Yes (session) | List personal access tokens for the current user (metadata only; no secrets) |
| POST | `/api/auth/tokens` | Yes (session) | Create a PAT `{ "name": "..." }`. Response includes plaintext `token` **once** (`gls_…`) |
| DELETE | `/api/auth/tokens/{id}` | Yes (session) | Revoke a PAT. `404` if missing or not owned |

### Connected apps

How a program is let in ([ADR 0008](adr/0008-connections.md)):

1. It opens `/connect?name=Genesis&redirect_uri=http://192.168.1.10:8002/back&state=…&code_challenge=…&code_challenge_method=S256` in the person's browser. `state` has at most 512 characters.
2. The browser goes to `redirect_uri` with `state`, and with `code` or `error=access_denied`.
3. The program exchanges the code for the connection's key.

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| POST | `/api/auth/connections` | Yes (session, same origin) | What **Allow** does. `{ "name", "redirectUri", "codeChallenge" }` → `201 { "code" }` |
| GET | `/api/auth/connections` | Yes (session) | `{ connections: { id, name, createdAt, lastUsedAt, keys: { id, name }[] }[] }` |
| DELETE | `/api/auth/connections/{id}` | Yes (session) | End one with all its keys. `404` if missing or not owned |
| POST | `/api/connections/token` | No | `{ "code", "codeVerifier", "redirectUri" }` → `201 { "key" }`, once. `400` if the code is wrong, used or older than 5 minutes. A wrong try uses it up |
| GET | `/api/connection` | Connection's own key | `{ id, name, userId, userName, keys: { id, name }[] }`. `keys` are those that it made |
| POST | `/api/connection/keys` | Connection's own key | `{ "name" }` → `201 { id, name, key }`. The key is returned **once** |
| DELETE | `/api/connection/keys/{id}` | Connection's own key | Delete one that it made |
| DELETE | `/api/connection` | Connection's own key | End itself, with all its keys |

### Users

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/users` | Yes (session) | Directory of all users `{ id, name, email }[]` for the share picker (self-host). Display names are not unique, so the address is what tells people apart; `email` is omitted when the operator sets `DIRECTORY_SHOW_EMAILS=false`. Bearer PATs cannot access this endpoint |

### Lists

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/lists` | Yes (session or Bearer) | Lists owned by or shared with the current user (includes `previewItems` up to 8 unticked, `itemCount`, `checkedItemCount`, `isOwner`, `ownerName`) |
| POST | `/api/lists` | Yes (session or Bearer) | Create list `{ "name": "..." }` (`isOwner: true`) |
| PATCH | `/api/lists/{id}` | Yes (session or Bearer) | Rename `{ "name": "..." }` — owner or member |
| DELETE | `/api/lists/{id}` | Yes (session or Bearer) | Delete list + items — **owner only**; member → `403` |

### Members

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/lists/{id}/members` | Yes (session or Bearer) | Current members `{ userId, name }[]` — **owner only**; member → `403` |
| PUT | `/api/lists/{id}/members` | Yes (session or Bearer) | Replace member set `{ "userIds": ["..."] }` — **owner only**. Rejects owner id or unknown ids (`400`). Empty array clears all members |
| DELETE | `/api/lists/{id}/members/me` | Yes (session or Bearer) | Leave list — **member only**; owner → `400`; non-member / no access → `404` |

### Items

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/lists/{id}/items` | Yes (session or Bearer) | Items for a list (ordered by `position`) — owner or member |
| POST | `/api/lists/{id}/items` | Yes (session or Bearer) | Add item `{ "text": "..." }` — owner or member |
| PATCH | `/api/items/{id}` | Yes (session or Bearer) | Update `{ "text"?, "checked"?, "position"? }` — access via parent list |
| DELETE | `/api/items/{id}` | Yes (session or Bearer) | Delete item — access via parent list |
| DELETE | `/api/lists/{id}/items/checked` | Yes (session or Bearer) | Delete every ticked item on a list. `204` when accessible, including when nothing is ticked (idempotent). No body. `404` if the list is missing or not accessible |

### Health

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/health` | No | `{ "status": "ok", "version", "schemaVersion" }` after a successful database check. `503` `{ "status": "error", "version" }` if the database cannot be queried |

## Creating a token (curl)

While signed in (browser cookie jar or after login):

```bash
# Log in and save the session cookie
curl -c cookies.txt -X POST http://localhost:3000/api/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"email":"you@example.com","password":"your-password"}'

# Create a token (plaintext returned once)
curl -b cookies.txt -X POST http://localhost:3000/api/auth/tokens \
  -H 'Content-Type: application/json' \
  -d '{"name":"Genesis voice"}'
# → { "id": "...", "name": "Genesis voice", "token": "gls_...", "createdAt": "...", "lastUsedAt": null }

# Call list APIs with Bearer
curl -H "Authorization: Bearer gls_..." http://localhost:3000/api/lists
```

Or create/revoke tokens in **Settings → API tokens** in the web UI.

## Conventions

- IDs are UUID strings.
- Timestamps are ISO-8601 UTC strings.
- `checked` is a boolean in JSON (mapped to 0/1 in SQLite).
- Request bodies are JSON; `Content-Type: application/json`.
- `authProviders` is an array of `"local"` and/or `"oidc"` indicating how the account can authenticate.
- Accounts are identified by **email**, normalized to lower case. `name` is a non-unique display label and is the only user field other accounts can see.
- No access → `404`. Access without capability → `403`.
- Personal access tokens are stored as SHA-256 hashes; the plaintext prefix is `gls_`.
