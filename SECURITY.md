# Security

## Reporting a vulnerability

Please **don't open a public issue**. Report it privately through this repository's **Security** tab → **Report a vulnerability**. We'll acknowledge it, keep you informed, and credit you when the fix ships if you'd like.

## Scope

In scope: this service (OAuth server, MCP endpoint, publishing core, starter-site endpoint and AI first draft) and its deployment manifests.

Especially interesting:
- Anything that lets one connection read or write outside its own site.
- Bypassing the preview gate, the file-type rules or the conflict check.
- Token theft or replay, redirect-URI or `iss` mix-ups, and consent or sign-in confusion.
- Prompt-injection paths that turn site content into actions.
- Starter sites: overwriting a site that holds more than the hosting placeholder (or changed since its starter release), getting markup, links or invented facts from the AI draft onto a page, getting more than one AI draft per service or past the monthly limit, or the provider key, facts or generated text reaching logs.

Out of scope: denial of service through volume alone, and reports that need a compromised client device.

## Design notes

The security model is described in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

Starter sites ("Starter sites" in the architecture doc):
- **Who can ask.** Only the client area, server to server: requests are signed with the shared request key, fresh (5 minutes) and single-use. The client area has checked that the signed-in client owns the service, as for the code exchange.
- **No overwrite.** The connector publishes only over untouched placeholder files or an unchanged starter release, as an ordinary release the client can undo.
- **Customer facts are data.** They go to the model in a delimited JSON block, are never instructions, and can only come back as slot text: plain text, sanitized, checked against the facts, then escaped by the renderer. Links and structured data come from the facts through our code. The renderer escapes all customer text, braces included, so template syntax in the facts stays plain text.
- **The AI key** is a Kubernetes secret created by hand from the password manager (docs/DEPLOY.md), optional: without it drafts are off. It is never in the repo, docs, logs or PR text, and only the connector holds it; the client area never sees it.
- **Spending** is bounded per draft (worst case checked before the call), per service (one draft, one staff draft), per month (alert at 80 %, stop at 100 %) and by a kill switch.
- **Stored data.** The facts and slot texts are kept in the connector's database (`starter_sites`, `starter_drafts`) to support template changes and facts edits; they are public on the site already, and are deleted when the service is terminated or changes owner. Logs carry ids, model, tokens, cost and outcome only.
