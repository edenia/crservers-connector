# Instructions for AI assistants

This repository is **public**.

- **Never name a client.** No client name, client domain, hosting account or client site in code, tests, fixtures, docs, commit messages, branch names, pull request text or issues. Use `example.com` and `.example` domains, and "a client site". Before every commit and before opening a pull request, search the diff and the message for the client you have been working with.
- **No secrets.** No keys, passwords or tokens in files, commits or pull request text. Environment-specific values live in the deployment environment.
- **No internal details.** Infrastructure addresses, internal plans, vendor notes and pricing decisions belong in the private docs, not here.
- **Docs ship with the change.** Follow the checklist in `.github/pull_request_template.md`; the README is in Spanish and English.
- **Do not publish a release tag or deploy** unless asked for that specific action. A `vX.Y.Z` tag deploys to production.
- Run `pnpm test` before opening a pull request.
