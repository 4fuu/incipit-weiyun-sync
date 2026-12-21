# Incipit Weiyun Sync

Sync an [Incipit](https://github.com/4fuu/incipit) notebook with Tencent Weiyun through the Weiyun MCP API. It is a port of [obsidian-weiyun-sync](https://github.com/4fuu/obsidian-weiyun-sync) to Incipit's plugin host.

The plugin keeps Incipit's documents as opaque snapshots: every sheet travels as its stored document rows, so headings, marks, tables, figures, formulas and unknown fields survive a round trip. It does not flatten sheets to Markdown.

## Status

This is an early port. It targets Incipit's `feat/plugins` branch, where the sync host API is merged: opaque document snapshots, text options, service settings, per-service timeouts, a **Run now** action, short plugin notifications and a per-plugin run log. See [PORT.md](PORT.md) for the contract and the differences from the Obsidian plugin.

## What it does

- Three-way sync per sheet: base commit, local snapshot, and the merged remote heads.
- Immutable commits and one head per device, so two devices never race on a single latest pointer.
- Small documents are packed together; large documents go as direct objects. Packs are uncompressed in this port because Incipit's JavaScript runtime has no `CompressionStream`.
- Every sheet has a stable sync id stored in the plugin's private data, so renaming a sheet does not create a new remote file.
- A first sync on another device adopts remote files by content hash or title, so copying a notebook does not duplicate it.
- Conflicts keep both versions: the remote version becomes a second sheet named `Title (weiyun conflict remote <time>)`.
- Each run sends a short result to Incipit's plugin notification and writes a detailed summary to the plugin run log. The optional status sheet records the last run, conflicts and errors in the notebook; it is off by default and excluded from sync.
- Rate limiting and retries follow the original plugin's Weiyun policies.

## Install

The plugin is a folder with `plugin.json`, `index.js`, `locales/` and this README.

1. Build the installable folder: `npm install && npm run bundle`. It writes `dist/plugin/` and `dist/plugin.zip`.
2. In Incipit, open **Settings → Plugins → Load from folder**, choose `dist/plugin/`, and load it.
3. Approve the notebook and network capabilities.
4. Open the plugin's panel, enter the Weiyun MCP token, and choose the remote folder.
5. Press **Run now** for the first sync.
6. Open **Run log** in the plugin panel for per-file details, conflicts and errors.

The manifest asks for:

- `www.weiyun.com` and `+.weiyun.com` for the MCP endpoint and Weiyun downloads.
- `+.myqcloud.com` and `+.qcloud.com` for Tencent Cloud download URLs.
- `storage` to read and write notebook sheets.

## Settings

| Setting | Meaning |
| --- | --- |
| MCP token | The raw Weiyun MCP token, sent only to the configured endpoint. |
| MCP endpoint | Defaults to `https://www.weiyun.com/api/v3/mcpserver`. |
| Remote folder | The Weiyun folder holding this notebook. Defaults to `Incipit`. |
| Interval | How often to check Weiyun while Incipit is open. |
| Automatic sync | Runs on the interval and when the window appears. |
| Keep syncing while hidden | Runs a coarse background sync while the window is hidden. |
| Keep both versions | On a conflict, keeps the remote version as a second sheet. |
| Write a status sheet | Keeps `Weiyun Sync Status` up to date. Off by default; an existing sheet is left in place when disabled. |

## Sync model

Each device writes only `heads/<device>.json`. A sync reads every head, merges their trees, compares them with the last synced tree, and writes a commit with only the changed paths. The commit graph, pack format and conflict rules are ported from the Obsidian plugin.

A sheet's remote path is `notes/<sync-id>.json`; its content is a JSON envelope with the sheet's title and its Incipit document rows. The path is stable across renames because it uses the sync id, not the title.

## Build and test

```sh
npm install
npm run typecheck
npm test
npm run build
```

`npm test` runs the sync engine against a fake Weiyun MCP server and a fake Incipit host, including first sync, two-device edits, conflicts, deletion, notifications and failure logs. The tests run with [Bun](https://bun.sh) (`bun test`); `npm test` calls it.

## Security

- The token is stored in Incipit's plugin settings, in plain text, as the original Obsidian plugin stored it in its plugin data. It is never written to the status sheet or logs.
- The plugin can read and write every sheet in the notebook. That is the `storage` capability, shown at install time.
- Only the hosts in the manifest are reachable from the plugin's service runtime.

## License

MIT + NO CLAUDE License (MITNC-1.0), see [LICENSE](LICENSE). The sync engine is derived from [obsidian-weiyun-sync](https://github.com/4fuu/obsidian-weiyun-sync), also MIT.