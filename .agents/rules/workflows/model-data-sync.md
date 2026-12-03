---
description: "Workflow to refresh the models page catalog (providers.json) via the sync script"
---

# Model Data Sync (Updating the Models Page Catalog)

The models catalog displayed on the models page is loaded via the GraphQL query `providersCatalog(filtered: true)` provided by the backend catalog service (`internal/server/biz/catalog.go`), with static JSON snapshots used as embedded/bundled fallbacks:

- `frontend/src/features/models/data/providers.json` — frontend fallback catalog (models per developer, with cost/limit/release date).
- `internal/server/biz/catalogdata/providers.json` & `models.json` — backend embedded fallback catalog.
- `frontend/src/features/models/data/constants.ts` — `DEVELOPER_IDS` whitelist (visible developers in add-model dialog) and `CATALOG_SOURCE_DEVELOPER_IDS` (upstream source providers to merge into developers, e.g. `google-vertex`, `aihubmix`).
- `frontend/src/features/models/data/providers.ts` — `useDevelopersData()` queries the backend catalog and falls back to bundled `providers.json`.

To update both fallback catalogs with the latest upstream model info, run the sync script:

```bash
cd scripts/sync && HTTPS_PROXY=http://localhost:7890 node sync-model-developers.js
```

The script:
1. Fetches the latest data from the upstream catalog (`ThinkInAIXYZ/PublicProviderConf` `dev` branch `dist/all.json`).
2. Filters providers by `DEVELOPER_IDS` and `CATALOG_SOURCE_DEVELOPER_IDS` from `constants.ts`, applying developer merges and mappings (e.g., merging Vertex into Google, Jev models into TypeSafe). To add a new developer or source provider, register it in `constants.ts` first.
3. Merges curated models from `scripts/sync/models.json`. For models not in the upstream catalog, add them to `scripts/sync/models.json`.
4. Sorts models by release date, preserves stable key order, and rewrites both `frontend/src/features/models/data/providers.json` and `internal/server/biz/catalogdata/providers.json` (as well as copying `models.json` to backend fallback).

After syncing:
- Rebuild and deploy per the Code Verification Workflow (`make build`, then `bash restart.sh`).
