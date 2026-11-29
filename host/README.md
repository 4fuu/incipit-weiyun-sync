# Incipit host patch

`0001-incipit-weiyun-sync-host.patch` is the Incipit change this plugin needs. It adds the document-snapshot vault API, text options, service settings, per-service timeouts and the **Run now** action.

Apply it to an Incipit checkout based on `feat/plugins`:

```sh
git checkout feat/plugins
git checkout -b feat/plugin-enhancements
git am host/0001-incipit-weiyun-sync-host.patch
go tool fetch
go test ./internal/app/jsplugin ./internal/app/settings ./internal/ui/settings ./internal/ui/window
```

The patch is a normal Git patch, so `git apply` also works if you do not want the commit. See [PORT.md](../PORT.md) for what it adds and why.