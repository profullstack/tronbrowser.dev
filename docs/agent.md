# tron agent

The engine is `packages/tron-agent` (npm: `@profullstack/tron-agent`, no dependencies). `tron agent ...` runs the copy staged at `<launcher>/agent/`; c0mpute's remote-browser MCP tools import the npm package.

One process per session (`daemon.ts`) holds the browser connection on an owner-only unix socket at `<data>/automation/agent.sock`. Commands are defined once in `commands.ts`/`local.ts`; the CLI parser, help and MCP tools come from that table. Refs are accessibility-tree nodes, numbered per tab and never reused after a navigation.

Changed in the release that added it: `tron snapshot --json` now prints `{success, data}`, and `tron trace` files are version 2 (one JSON file). `tron extract`, `tron headless` and `tron run` still use the older runtime.

Every command: https://tronbrowser.dev/agent.md
