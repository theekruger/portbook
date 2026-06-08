# portbook Cloud (planned) — managed hosting for the fleet server

> Status: **plan, not built.** The free, self-hostable fleet server already exists
> ([FLEET.md](FLEET.md)). Cloud is the *optional* managed version: we run it, secure it, back it up.
> All prices below are **indicative** and not final.

## The principle: sell operations, not features

portbook is and stays a complete, free, open-source tool — CLI, library, MCP server, every editor
integration, the local dashboard, **and the self-hostable fleet server**. None of it is feature-gated.

portbook Cloud charges for the one thing that genuinely costs money and is a chore to self-run:
**hosting**. Anyone can run the same server themselves for free; you pay us so you don't have to.
That's open-core the way Plausible / Cal.com / Sentry do it — and "I could self-host this" is exactly
what makes paying you trustworthy.

**The bar we hold every Cloud feature to:** it is either (a) hosting/operations, or (b) something that
makes the *free* tool better too. Nothing is removed from self-hosters to manufacture an upsell.

## Free vs Cloud

| | Free (self-host) | Cloud (~$5/mo) | Cloud + E2E | Team |
|---|:---:|:---:|:---:|:---:|
| CLI / library / MCP / editor integrations / local dashboard | ✅ | ✅ | ✅ | ✅ |
| Self-hosted fleet server (`portbook serve`) | ✅ unlimited | ✅ | ✅ | ✅ |
| Managed, always-on hosted server (zero setup) | — | ✅ | ✅ | ✅ |
| TLS + token auth + per-account isolation | self-managed | ✅ | ✅ | ✅ |
| Automatic encrypted backups + restore | — | ✅ | ✅ | ✅ |
| Hosted dashboard URL | self-host it | ✅ | ✅ (browser-decrypted) | ✅ |
| End-to-end encryption (we can't read your data) | — | — | ✅ | optional |
| Shared org registry, audit log, conflict alerts, SSO | — | — | — | ✅ |

## Tiers (indicative)

- **Self-host — $0.** The OSS tool + your own `portbook serve`. Unlimited machines, forever.
- **Cloud — ~$5/mo, 1 user.** Managed hosted server: zero setup, TLS, token auth, automatic backups,
  a hosted dashboard. Sync your machines from anywhere — no VM, no Tailscale, no upkeep.
- **Cloud + E2E — premium add-on.** Everything in Cloud, but the client encrypts the registry with a
  key only you hold; we store and sync **ciphertext**. We can't read your ports, hostnames, or project
  names — which is also *why we want it*: you can't leak what you can't read.
- **Team — ~$5–8/seat.** Shared org registry, team dashboard, audit log, conflict alerts, SSO.

## Why pay (the gap self-hosting leaves)

Self-hosting is free but needs a box, a private network, TLS, and upkeep. Cloud removes all of it:

```bash
export PORTBOOK_SERVER=https://cloud.portbook.dev
export PORTBOOK_TOKEN=pbk_…
portbook reserve --project web --count 1   # synced, backed up, secure — nothing to run
```

Convenient, simple, secure, backed up — the option that self-hosting doesn't conveniently give you.

## How it works (architecture)

Cloud is the **same** `portbook serve` core, made multi-tenant and hosted:

- **Auth.** Each account gets a token; the client sends `Authorization: Bearer $PORTBOOK_TOKEN`; the
  server scopes every registry to that account. *This same optional `PORTBOOK_TOKEN` auth is planned
  for the OSS server too, so self-hosters get a secured fleet server — Cloud work that improves the
  free tool, which is the bar above.*
- **Storage.** One registry per account, encrypted at rest; periodic snapshot backups + restore.
- **E2E (premium).** The client encrypts the registry blob with a user-held key (passphrase- or
  keyfile-derived) before it leaves the machine; the server only ever sees ciphertext. Honest
  trade-off: a server that can't read your data can't render a detailed *server-side* dashboard, so in
  E2E mode the dashboard decrypts **in your browser** with your key (or shows counts only). We'll state
  plainly what each mode can and can't do.
- **Billing.** Stripe; account = email + token. Cancel anytime → export your registry and keep
  self-hosting; no lock-in (it's the same open format and the same server you could run yourself).
- **Data minimization.** Store the least we can, clear retention, a real privacy policy. E2E for anyone
  who wants zero-trust.

## Honest caveats

- Running a SaaS — even a tiny one — means uptime, billing, abuse handling, a privacy policy, and being
  on call. The price covers servers easily; budget your **time**, not just infra.
- A port map is mildly sensitive — it reveals internal topology (hostnames, project names, what runs
  where). That's the argument for E2E and for storing as little as possible.
- Standalone, this is a niche tool with modest revenue. Its real strategic role is the **on-ramp to
  MyCnC** — the broader agent control plane — where the shared fleet view is one module.

## To ship Cloud (build checklist — none of this is built yet)

1. ~~Optional `PORTBOOK_TOKEN` bearer auth in `src/server.js` + `src/client.js`~~ — **done** (shipped to
   the OSS server; self-hosters get a token-protected fleet server today). Cloud extends it to
   per-account tokens.
2. Multi-tenant storage (a registry per account) + persistence + automatic backups/restore.
3. Hosting (a small VM or serverless function) + TLS + a domain.
4. Stripe billing + a minimal account / token-issuance flow.
5. E2E client crypto (encrypt/decrypt the registry blob) + a browser-side decrypting dashboard.
6. A privacy policy + terms of service.

The free, self-hosted path ([FLEET.md](FLEET.md)) works **today**; Cloud is purely additive on top.
