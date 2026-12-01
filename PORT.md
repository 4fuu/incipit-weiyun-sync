# Port notes

This repository ports [obsidian-weiyun-sync](https://github.com/4fuu/obsidian-weiyun-sync) to Incipit's JavaScript plugin host. It is not a line-for-line translation: Incipit stores rich documents in SQLite, not Markdown files, so the storage boundary changed.

## Why a host API was needed

The `feat/plugins` branch gives a service `storage.snapshot()`: each sheet's title, plain text, update time, and node handles. That is enough for an editor policy, but not for a faithful sync:

- Plain text loses headings, marks, tables, figures, formulas, and unknown attributes.
- A service can return edits for an existing sheet, but cannot create or delete sheets.
- A plugin has no place to enter a token: plugin options were bool, enum, int and list only.
- A service had no access to its own option values.
- A long sync needs a longer budget than the fixed 30-second service call.

The port therefore adds a small, generic host contract rather than special-casing Weiyun.

## Host contract

### Document snapshots

A sheet's document is the editor store's own row format:

```json
{
  "version": 1,
  "root": 1,
  "seed": 123,
  "rows": [
    { "ID": 1, "Parent": 0, "Slot": 0, "Ord": "", "Kind": 1, "Attrs": "", "Text": "", "Runs": "" }
  ]
}
```

`rows` is `internal/editor/store.Row` as JSON; byte fields travel as base64. The host reads and writes it through `store.Rows`, `store.Load`, and the engine's `Agent` intent. Unknown fields are preserved because the store's own codec preserves them.

### `storage` globals for services

| Global | Returns |
| --- | --- |
| `storage.sheets()` | `[{id, title, createdMs, updatedMs}]` for every live sheet. |
| `storage.read(id)` | The sheet's document snapshot. |
| `storage.write(id, document)` | Replaces the sheet's whole document. |
| `storage.create(document)` | Creates a sheet in the Inbox and returns its `{id, title, createdMs, updatedMs}`. |
| `storage.delete(id)` | Moves the sheet to the trash, deletes it for good, and drops its page. |
| `storage.createText(title, text)` | Creates a sheet from Markdown text. |
| `storage.writeText(id, text)` | Replaces a sheet's content with Markdown text. |

`createText` and `writeText` use `internal/app/markdown`, so the status sheet is readable and editable like any other sheet. They are not used for sync payloads.

### Settings and services

- Plugin options gain `kind: "text"`, persisted with the other option values and edited by a text field with a Save button.
- A service runtime receives a `settings` global: the plugin policy's effective option values, by option id. The person's value wins; otherwise the declared default.
- `host.service({handler, everyMs, whileHidden, label, timeoutMs})` gains `label` (a panel action) and `timeoutMs` (one call's budget). A service with a label gets a **Run now** button in the plugin panel.
- `ServiceRuntime.Call` honors a caller's context deadline instead of always capping at 30 seconds.

### Notifications and run logs

Every service runtime also receives a `host` global:

| Call | Effect |
| --- | --- |
| `host.notify(message)` | Shows a short app-wide notification, prefixed with the plugin name. The host truncates it to 48 characters and allows one message per plugin every three seconds. |
| `host.log(message)` | Appends a timestamped entry to the plugin's run log, shown in its panel and exportable as a text file. The host keeps 200 entries and caps each at 4096 bytes. |

Both are available without a storage grant. The port uses `host.notify` for the compact run result and `host.log` for counts plus per-file conflict and error details. A manual run also shows its own inline status, so a plugin notification is not replaced by a generic success toast.

### Why this is generic

None of the additions name Weiyun. They describe what any sync plugin needs: a stable sheet list, opaque document snapshots, sheet creation and deletion, private settings, and a manual run. A future native sync engine can reuse the same document boundary.

## Differences from the Obsidian plugin

| Obsidian | This port |
| --- | --- |
| Vault files and folders | Notebook sheets; paths are `notes/<sync-id>.json` |
| Markdown bytes | Incipit document rows, opaque to the plugin |
| `.obsidian/plugins/.../cache.bin` | Plugin private data store (`data.get/set`) |
| Settings tab with text fields | Incipit plugin options; text options added to the host |
| Ribbon, status bar, conflict center view | Plugin panel **Run now**, short notification and run log; conflicts become second sheets; optional status sheet, off by default |
| `requestUrl` | `fetch` in the service runtime |
| `CompressionStream("deflate")` | Packs are uncompressed; Incipit's runtime has no compression stream |
| File events and debounce | Interval service and `visibility` export |
| Obsidian trash modes | Incipit's trash then permanent delete |
| `conflictStrategy` choices | `keep-both` by default; `local-wins` when the option is off |
| Device id in sync state | Same, generated on first run |
| Per-file SHA-1 | Per-sheet envelope SHA-1 |

## Limits

- The service runtime has a 32 MiB memory limit and a 32 MiB data-store quota. Very large notebooks or sync histories may exceed them.
- The status sheet is excluded by title. A user sheet with the same title is also excluded.
- A first sync on a new device matches remote files by content hash first, then title. Two different sheets with the same content and no prior state may adopt the same remote file; the second is then created as a new remote file on the next sync.
- Conflict copies are local; they upload on the next sync, not in the same run.
- Packs are uncompressed. Text documents are small enough that the original plugin's deflate threshold rarely mattered, but remote traffic is larger than the Obsidian plugin's.

## Incipit host API

The host API is merged into Incipit's `feat/plugins` branch (the original work is commit `c849c970`, merged as `b9b360cd`; notifications and run logs were added in `7bebc8c5`):

- `internal/editor/policy`: `OptionText`.
- `internal/app/jsplugin`: text option in the bridge; `ServiceDecl.Label` and `TimeoutMS`; context-deadline-aware service calls.
- `internal/app/settings`: text option persistence and validation; plugin service list.
- `internal/ui/settings`: text option field with Save; plugin panel **Services** section and **Run now**; run-log viewer and export.
- `internal/ui/window/vault.go`: the document snapshot and sheet operations above.
- `internal/ui/window/services.go`: installs the vault, settings, `host.notify` and `host.log` globals; per-service timeout; manual service run.
- `internal/ui/window/plugin_log.go`: bounded per-plugin run logs.
- `locales`: `Save`, `Services`, `Run now`, `Run log`, `View log`, plugin notification text.