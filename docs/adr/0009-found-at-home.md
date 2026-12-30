# ADR 0009: Being found at home

## Status

Accepted

## Context

[Genesis](https://github.com/Xeiverse/Genesis-v5) lists every Home Assistant that it hears at home, and one tap is enough to connect it. Genesis Lists says nothing on the network, so a person has to type its address. Many do not know it, because they open Genesis Lists with a domain, and that often leads through a proxy with a sign-in of its own, where a program cannot go.

Genesis Lists usually runs in a container on a network of Docker's own. An announcement from there never reaches the home.

## Decision

- A second program in the same image, `announce`, says where Genesis Lists is, with mDNS as `_genesis-lists._tcp.local.`. In Compose it is a service of its own on the network of the host. It has no data and no secrets.
- It asks Genesis Lists at each address of the computer at home, and announces only those where it answers. So it never announces a port that is closed to others, or something else that listens there.
- The announcement holds the port and the id of the installation. The id is a random number in the database (schema version 8). With it a program recognises the same Genesis Lists at another address.
- A copy of the database has the same id. So before `announce` announces one, it asks at home whether another computer already does, and whether that one really answers. Then it stays silent until it is restarted, even if the original goes away: otherwise a program would follow to the copy, and new items would go there.
- `GET /api/auth/config` says the id too, and `publicUrl` if `PUBLIC_BASE_URL` is set. A program at home talks to the home address, and opens `/connect` in the browser at the public one. With `COOKIE_SECURE=true` nobody can sign in at a home address without encryption.

## Alternatives

- **The whole app on the network of the host** needs no second container. But a proxy that reaches the app by its name in Docker would not find it any more, and the app would have more access than it needs.
- **A file for Avahi on the host** needs another program there, and rights that a container does not have.
- **The program at home tries every address of the network.** That looks like an attack to some routers, and takes long.
- **The public address in the announcement** would tell everyone on the network. In the answer it is only told to who asks Genesis Lists itself, and it cannot be out of date.

## Consequences

- Anyone on the network can hear that there is a Genesis Lists, and anyone can announce a false one. A program must treat an announcement as a hint, and the person sees the address before signing in.
- Docker Desktop on Windows and macOS cannot announce to the home. There the address is typed.
- Who has a Compose file of their own must add the service once.
- Two copies that start at the same moment do not notice each other. The guide says to leave `announce` out of a copy.
- `multicast-dns` is a new dependency. Only the second program loads it.
- Schema version 8 adds `instance`.
