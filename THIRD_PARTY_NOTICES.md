# Third-party notices

UMCM itself is licensed under AGPL-3.0 (see `LICENSE` and `NOTICE`).
This file lists third-party software that UMCM depends on or interoperates
with. **No third-party source code is bundled in this repository.**

## Runtime (production) dependencies

None. The Core (`package.json`: `"dependencies": {}`) and the DSH Go
adapter (`adapter/dsh-go/package.json`: `"dependencies": {}`) run on
Node.js built-in modules only (including the built-in `node:sqlite`).
Verified by import scan of `src/`, `tests/`, `adapter/`, and `scripts/`:
the only non-relative, non-`node:` module references are the host package
below (resolved from the host at runtime, lazy mode only) and a legacy
bare `path` import in one eval script (Node built-in).

## Development dependencies (build/test only, not shipped at runtime)

From `package-lock.json` (lockfileVersion 3); versions are the exact
locked versions.

| Package | Locked version | License | Role |
| --- | --- | --- | --- |
| typescript | 5.9.3 | Apache-2.0 | TypeScript compiler (`tsc` build) |
| @types/node | 24.10.1 | MIT | Node.js type definitions |
| undici-types | 7.16.0 | MIT | Transitive type definitions of @types/node |

These are installed by `npm ci` / `npm install` into `node_modules/`
(git-ignored) and are not redistributed as part of the UMCM source tree.
Their license texts ship inside their respective npm packages.

## Host dependencies (external, not bundled, not UMCM code)

The adapter in `adapter/dsh-go/` is a plugin for the external DSH Go
host. The host, its plugin runtime (Cordis), and its packages — in
particular `@deepseek-ai/dsh-tools` (and its `/pipeline` export, resolved
from the host's own dependency tree only when the experimental lazy
exposure mode is explicitly enabled) and `@deepseek-ai/dsh-agent-preset`
(used only as a resolution anchor in example configuration) — are
third-party software owned by their respective authors, are **not**
included in this repository, and are not covered by UMCM's AGPL-3.0
grant. Example configuration records host versions dshGo 1.7.0 /
dsh 0.2.2-rc.1 / cordis 4.1.0 as the versions the adapter was developed
against; see the adapter README for the supported host contract.

## Platform / system components

- Node.js >= 24 (Core; adapter >= 22) — runtime, not bundled.
- SQLite via Node's built-in `node:sqlite` — not bundled.
- Python 3 — only for the optional SQL fixture checks in `fixtures/`.
- Termux / Termux:Boot (Android deployment scripts) — external apps,
  not bundled.

## Bundled assets

No third-party fonts, images, datasets, or other assets are bundled.
Test and evaluation fixtures in `tests/`, `fixtures/`, and
`scripts/eval/` are synthetic data created for this project.
