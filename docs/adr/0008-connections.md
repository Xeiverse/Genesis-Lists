# ADR 0008: Letting a program in (connections)

## Status

Accepted

## Context

[Genesis](https://github.com/Xeiverse/Genesis-v5), our voice assistant, works with lists. So far a person makes a personal access token in Settings and copies it to every device. Genesis wants to do that by signing in, with a key for each device, so that a stolen device can be shut out alone. Personal access tokens cannot make or delete tokens, on purpose, and they can also delete and share lists.

## Decision

- A program opens `/connect` in the browser. A signed-in person allows it. The program gets a code and exchanges it for a key, as in OAuth 2 with PKCE.
- That creates a **connection** with a key of its own. The key can make and delete further keys. Ending the connection ends them all.
- Its keys may only read and create lists and work with items. The allowed routes are listed in one place, and everything else is `403`.
- Programs are not registered. Instead, the browser may only be sent to `http://<private IPv4 address>/back`.
- Personal access tokens stay as they are.

## Alternatives

- **Letting personal access tokens make others** would give every existing script a power that nobody meant it to have.
- **One key for all devices** is less work here, but a stolen device means signing in again everywhere.
- **Signing in with email and password in the other program** shows it the password, and does not work with an identity provider.
- **Registering programs** adds a step for every household, and protects against nothing that the limited way back does not.

## Consequences

- Schema version 7 adds `connections`, `connection_keys` and `connection_codes`.
- A program on a public address cannot be let in this way.
- The way back has no encryption, because browsers do not trust certificates of a computer at home. PKCE makes the code useless to whoever reads it.
- Genesis finds out by `connections: true` in `GET /api/auth/config` whether a server is new enough.
