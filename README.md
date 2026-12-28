<p align="center">
  <a href="https://crservers.com/ai-connect">
    <img src="docs/assets/crservers-logo.svg" alt="CR Servers" width="280">
  </a>
</p>

<h1 align="center">CR Servers · AI Connect</h1>

<p align="center">
  <strong>Su sitio web, manejado por su asistente de IA.</strong><br>
  Your website, managed by your AI assistant.
</p>

<p align="center">
  <a href="https://github.com/edenia/crservers-connector/actions/workflows/ci.yml"><img src="https://github.com/edenia/crservers-connector/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="https://github.com/edenia/crservers-connector/tags"><img src="https://img.shields.io/github/v/tag/edenia/crservers-connector?sort=semver&label=version" alt="Latest version"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT license"></a>
</p>

<p align="center">
  <a href="#español">Español</a> ·
  <a href="#english">English</a> ·
  <a href="docs/README.md">Documentation</a> ·
  <a href="https://crservers.com/support/hosting/ai-connect">Support guides</a> ·
  <a href="https://crservers.com/es/soporte/hospedaje/ai-connect-chatgpt-claude">Guía en español</a>
</p>

---

Pídale a ChatGPT o Claude que actualice su sitio en [CR Servers](https://crservers.com/es/ai-connect). Usted revisa una vista previa, confirma, y si algo no le gusta, lo deshace con una frase.

Ask ChatGPT or Claude to update your site on [CR Servers](https://crservers.com/ai-connect). You review a preview, confirm, and undo with one sentence if you change your mind.

> **Disponible** para todos los clientes con hospedaje compartido activo, incluido en su plan. · **Available** to every client with active shared hosting, included in the plan.

---

## Español

### ¿Para quién es?

Para dueños de negocios y profesionales con hospedaje en CR Servers que ya usan un asistente de IA y quieren mantener su sitio al día sin depender de un desarrollador, sin copiar y pegar código y sin compartir contraseñas.

### Cómo funciona

1. **Conecte su asistente.** En Claude o ChatGPT agregue CR Servers AI Connect.
2. **Autorice en su área de clientes.** Inicia sesión en el área de clientes de CR Servers, como siempre, y elige qué sitio puede tocar el asistente. Su contraseña nunca pasa por el asistente.
3. **Pida el cambio.** Por ejemplo: *"Cambie el precio del lote de 1000 m² a $45.000 y agregue estas fotos."* El asistente prepara un borrador; su sitio no cambia todavía.
4. **Revise y confirme.** El asistente le muestra qué va a cambiar y espera su confirmación antes de publicar.
5. **Deshaga si hace falta.** *"Deshaga el último cambio"* y el sitio vuelve a como estaba.

### Lo que su asistente puede y no puede hacer

| Puede | No puede |
|---|---|
| Leer y editar los archivos de los sitios que usted eligió | Ver ni cambiar su correo, DNS, bases de datos o facturación |
| Publicar páginas, estilos, imágenes, videos y documentos | Subir código de servidor (PHP), archivos ocultos ni configuración del servidor |
| Deshacer cualquiera de sus últimas publicaciones | Tocar los sitios que usted no eligió |
| Mostrarle el historial de cambios | Publicar sin una vista previa del cambio exacto |

Usted puede quitarle el acceso al asistente cuando quiera.

### Asistentes compatibles

- **ChatGPT**: [CR Servers AI Connect en los plugins de ChatGPT](https://chatgpt.com/plugins/plugin_asdk_app_6ad01a3cf5c881918f920a67bdfc7664).
- **Claude**: [CR Servers AI Connect en el directorio de conectores de Claude](https://claude.ai/directory/crservers-ai-connect).

Guía paso a paso: [Conectar ChatGPT o Claude](https://crservers.com/es/soporte/hospedaje/ai-connect-chatgpt-claude). Más sobre el servicio: [crservers.com/es/ai-connect](https://crservers.com/es/ai-connect).

### ¿Preguntas?

Escríbanos desde [crservers.com](https://crservers.com). Le atiende nuestro equipo en Costa Rica, en español.

---

## English

**CR Servers AI Connect** lets a hosting client's own AI assistant (Claude, ChatGPT) publish and maintain their website safely. It's a remote [MCP](https://modelcontextprotocol.io) server with its own OAuth 2.1 authorization server. Sign-in happens in the CR Servers client area, so no password ever reaches the AI.

> **Status: generally available** to every CR Servers shared hosting client. Listed as a [ChatGPT plugin](https://chatgpt.com/plugins/plugin_asdk_app_6ad01a3cf5c881918f920a67bdfc7664) and in [Claude's connector directory](https://claude.ai/directory/crservers-ai-connect).

> **Starter sites for Presencia Digital: built, not live.** The client area's wizard will publish a one-page starter site through this service, with one AI-written first draft per service, or prepare it as a preview the client can change by message before publishing ([docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#starter-sites)).

### How it works

```
AI assistant ──MCP──▶ connector ──FTPS──▶ the client's web root (deploy user jailed to it)
     │                  │
     └── OAuth 2.1 ─────┴──▶ CR Servers client area (sign-in, consent, site picker)
```

- **Only the sites the client picked.** The token is bound to the sites (domains) the client ticked when connecting, and to this server's MCP URL. A subdomain's folder can't be changed through its parent site.
- **Drafts first.** Changes are staged; nothing is live until `publish`.
- **Preview gate.** `publish` only accepts a draft that was previewed in its current form, even if the AI host is set to "always allow".
- **Conflict check.** Publishing is refused if the live file changed since the draft was based on it.
- **Undo.** Before each publish, the previous version of every touched file is saved; the last 5 releases can be reverted, and a revert can itself be undone.
- **Safe publishing.** Uploads go to temporary names first, then are renamed into place; a failure halfway is rolled back automatically.
- **Static by default.** HTML, CSS, JS, images, video, fonts and PDF. Server-side code, `.htaccess` and hidden files are refused.
- **Site guide.** `.htcrservers-guide.md` in the web root (never served) holds the site's conventions; every assistant gets it from `get_site_info` and `start_changeset`, and can update it through a draft when the owner asks it to remember a rule.

More detail: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

### For clients

You don't need this repository to use AI Connect. Start from the service page or the guides:

- [AI Connect](https://crservers.com/ai-connect): what it is and who it is for.
- [Connect ChatGPT or Claude](https://crservers.com/support/hosting/ai-connect-chatgpt-claude): step by step.
- [Manage AI Connect in the client area](https://crservers.com/support/hosting/ai-connect-manage): connections, removing access, approvals.
- It works with any [CR Servers web hosting](https://crservers.com/web-hosting) plan.

### Tools

| Tool | What it does |
|---|---|
| `list_sites`, `get_site_info`, `get_usage_limits` | The connected site, its permission and limits |
| `list_files`, `read_file`, `search_files` | Browse, read (paged for large files) and search exact text across the files of the live site or a draft |
| `start_changeset`, `write_files`, `edit_file`, `delete_files`, `discard_changeset` | Work in a draft |
| `copy_files`, `replace_in_files` | Copy files inside a draft without resending them (a new page from an existing one), and replace exact text in many files at once |
| `add_attachments`, `get_upload_link`, `import_from_url` | Bring photos and other media into a draft: attached in the chat (ChatGPT), sent by the assistant or uploaded by the owner through a private one-hour link (Claude and others), or from a public link |
| `preview_changeset` | What will change, plus the conflict check (required before publishing) |
| `publish`, `list_releases`, `revert_release` | Go live, see history, undo |
| `get_activity_log` | Who changed what, and when |
| `contact_support` | Sends the user's message to CR Servers support (a bug, a problem, a question or an idea, about AI Connect or anything else in their account) as a ticket in their account, after they confirm the text |

Every tool declares its MCP annotations (`readOnlyHint`, `destructiveHint`, `openWorldHint`, `idempotentHint`), so AI hosts ask the user before anything goes live.

### Standards

OAuth 2.1 with PKCE (S256), Protected Resource Metadata (RFC 9728), Authorization Server Metadata (RFC 8414), resource indicators (RFC 8707), `iss` in authorization responses (RFC 9207), Dynamic Client Registration and Client ID Metadata Documents, and rotating refresh tokens with reuse detection.

### Development

Requirements: Node 22, pnpm 10, Docker (for Postgres).

```bash
pnpm install
docker run -d --name crs-connector-pg -e POSTGRES_PASSWORD=devonly -e POSTGRES_DB=connector -p 127.0.0.1:54329:5432 postgres:17-alpine
cp .env.example .env   # fill in the keys
pnpm test              # unit, FTP integration and end-to-end tests
pnpm dev
```

The end-to-end tests sign in through the real OAuth flow (with a stubbed client area) and drive the tools with the official MCP client.

### Documentation

| Doc | What it covers |
|---|---|
| [Architecture](docs/ARCHITECTURE.md) | Sign-in, sites and connections, tokens, tools, publishing, limits, data retention and the security model |
| [Deploying](docs/DEPLOY.md) | The container image, Kubernetes manifests, environments, configuration, releases, backups |
| [Security policy](SECURITY.md) | How to report a vulnerability, and what is in scope |
| [Docs index](docs/README.md) | Everything else, including the directory listings for ChatGPT and Claude |

### Contributing

Issues and pull requests are welcome. This repository is public: leave client names, client domains, account details and secrets out of code, tests, commits, pull requests and issues (use `example.com` and `.example` domains). Run `pnpm test` before opening a pull request.

### Security

Please report vulnerabilities privately through this repository's **Security** tab → **Report a vulnerability**. See [SECURITY.md](SECURITY.md).

### License

[MIT](LICENSE). Built and operated by CR Servers, a brand of Sistemas Edenia Internacional S.A., Costa Rica. The CR Servers name and logo are trademarks of their owner and are not covered by that license.
