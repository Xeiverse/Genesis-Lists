# Connected Apps Acceptance Checklist

Maps to `REQ-CONN-*` in [01-requirements.md](../01-requirements.md). Automated items run in CI (`pnpm test`).

- [ ] **REQ-CONN-01** Allow, don't allow, and signing in first with a password — *codes: API test*
- [ ] **REQ-CONN-01** Signing in first with an identity provider comes back to the question
- [ ] **REQ-CONN-02** The page names the account and the computer; it cannot be framed — *headers: API test*
- [x] **REQ-CONN-03** Only `http://<private IPv4 address>/back` is accepted — *unit test*
- [x] **REQ-CONN-04** Keys work with lists only, and only the connection's own key makes others — *API test*
- [ ] **REQ-CONN-05** Ending it in Settings, by the program and by a password change — *API test; Settings by hand*
- [ ] **REQ-CONN-06** Another computer at home hears it, and no longer hears it once it stops — *what is announced: unit test*
- [ ] **REQ-CONN-07** A program that found it at home signs in at the public address — *the answer: API test*
