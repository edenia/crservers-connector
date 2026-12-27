# CR Servers AI Connect: ChatGPT app package

The files CR Servers submits to the ChatGPT plugin directory for [AI Connect](https://crservers.com/ai-connect).

| File | What it is |
|---|---|
| `plugin.json` | The listing: name, descriptions, links and the test cases reviewers run |
| `mcp.json` | Where the connector lives (`https://connect.crservers.com`) |
| `skills/` | The "get started" skill shown to users |
| `assets/` | The app icon |
| `build-zip.sh` | Builds the ZIP to upload |

## Build the package

```bash
./build-zip.sh
```

This writes `crservers-ai-connect.zip` with `plugin.json`, `mcp.json`, `skills/` and `assets/`. This README is not included.

The submission checklist and the notes for reviewers are kept in CR Servers' internal docs, not in this repository.
