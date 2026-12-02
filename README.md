# OpenCode Models Dashboard

A local dashboard for OpenCode models. It displays model availability and pricing, context limits, usage from your local OpenCode database, and optional live probes for free models.

## Requirements

- Node.js 22 or later (`node:sqlite` is used)
- OpenCode running locally for live model and usage data

## Run

```powershell
npm start
```

Open <http://127.0.0.1:8787>. The dashboard refreshes automatically every 60 seconds. Use **Refresh** to reload immediately.

On Windows, `start.bat` starts the server in the background and `stop.bat` stops the process listening on port 8787.

## Features

- Model list with provider, pricing, context and output limits
- Historical token usage read from your local OpenCode database
- Optional minimal generation probes for active free models
- Search, provider filter, free-only filter, and sorting
- Falls back to the models.dev catalog cached in the local OpenCode database if the local API is unavailable

Live probes send a small prompt to each active free model and may consume free usage quota. The dashboard asks for confirmation before starting.

## Configuration

Optional environment variables:

- `PORT` — dashboard port (default `8787`)
- `HOST` — bind address (default `127.0.0.1`; keep this local unless you intend to expose the dashboard)
- `OPENCODE_API_URL` — OpenCode API URL (default `http://127.0.0.1:28894`)
- `OPENCODE_DB` — path to the OpenCode database

To customize included or retired models, copy `included.example.json` or `retired.example.json` to `included.json` or `retired.json` and edit the copy. These local configuration files are ignored by Git.

## Data and privacy

Usage history and probe results are read from or stored in local files and are not intentionally uploaded by this application. Do not publish generated snapshots, probe results, local configuration, or database files.

## Static snapshot

```powershell
npm run snapshot
```

This writes `public/data.json`. A snapshot can contain local usage information; keep it private and do not commit or publish it.

## License

MIT