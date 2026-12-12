# Packaging and installation

The Python backend is the product: **the PyPI wheel is the single source of truth, and `ihub.app` is a thin macOS shell with no Python runtime**. At launch the shell reuses or starts the `ihub` installed on the machine.

```text
make wheel ──▶ dist/ihub-<ver>-py3-none-any.whl   (ihub/ + ihub/web/dist + ihub/_data/capsules)
   │ uv tool install / pip install             ──▶  ~/.local/bin/ihub  ◀── launched by the shell
make app   ──▶ ihub.app   (Rust shell + frontend embedded at compile time, no Python)
```

Keeping the backend out of the bundle makes the app ~10 MB instead of ~40, lets plugins use the host's installed dependencies, and decouples backend upgrades from app reinstalls — PyPI and the installed build are the same code. The price: the machine needs a usable `ihub` (or `uv` + a source tree); `tauri/src/backend.rs` holds the lookup order and the error text.

## Artifacts

| Path | What |
| --- | --- |
| `pyproject.toml` | single package definition: `packages = ["ihub"]`, version source, `force-include` |
| `ihub/__init__.py` | `__version__` — the only version number |
| `ihub/web/dist`, `ihub/_data/capsules` | frontend + sample capsules placed at build time (`capsules/` is the gitignored build output) |
| `packaging/build-app-assets.sh` | Tauri `beforeBuildCommand`: frontend + capsules |
| `packaging/install-app.sh`, `packaging/verify-backend.sh` | one-command install / full backend API assertions |
| `tauri/target/release/bundle/macos/ihub.app` | build output |

Non-core plugins are not in this repo or the wheel: they come from `ihub-plugins/ihub-plugins` via `ihub plugin install` (see [`plugins.md`](plugins.md)).

## Building and publishing the wheel

```bash
make verify-versions   # Python / frontend / Tauri / Cargo versions must match
make wheel             # verify-versions + web + capsules + uv build --wheel
make publish           # uploads dist/*.whl only (needs UV_PUBLISH_TOKEN)
```

* **`web/dist` and `capsules/` must exist first**: a missing `force-include` source fails the build outright (`Forced include not found`). `make wheel` handles the order.
* Ship the **wheel**; the sdist also builds (with `include`/`artifacts`) but needs a Node toolchain on the release machine. Version lives only in `ihub/__init__.py` (`[tool.hatch.version]`); `web/package.json`, `tauri/Cargo.toml` and `tauri/tauri.conf.json` are bumped together and `make verify-versions` blocks mismatches.
* CI: `.github/workflows/ci.yml` (wheel + backend/plugin/i18n verification + `cargo test`), `release.yml` (publishing a GitHub Release → wheel built, self-checked, then uploaded to PyPI through Trusted Publishing — no token, see the next section).

## Publishing from GitHub (Trusted Publishing)

`.github/workflows/release.yml` uploads to PyPI without any stored token: GitHub mints a short-lived OIDC token that PyPI checks against the trusted publisher registered for this repository. The token never exists as a secret, so there is nothing to rotate or leak.

**One-time setup, on PyPI (only the project owner can do this)** — `https://pypi.org/manage/project/ihub/settings/publishing/` → *Add a new publisher*:

| Field | Value |
| --- | --- |
| Owner | `inkandcoin` |
| Repository | `ihub` |
| Workflow name | `release.yml` |
| Environment | `pypi` |

These four must match the workflow exactly, or PyPI rejects the token exchange (`invalid-publisher`). `environment: pypi` in the workflow is not decoration: the environment name is part of what PyPI verifies, and an environment with required reviewers also gates the upload behind a manual approval.

**Cutting a release:**

1. Bump the version in all five manifests (`make verify-versions` fails on a mismatch; single source is `ihub/__init__.py`).
2. Commit, push, wait for `ci` to go green — the release workflow does not re-run the acceptance suite.
3. GitHub → *Releases* → *Draft a new release* → tag `v0.1.0` (create it) → publish. Publishing the release is what triggers the upload; pushing a tag alone does nothing.

The workflow refuses to publish when the tag and `__version__` disagree, then runs these checks on the exact artifact it is about to upload: `twine check`, `web/dist` + bundled capsule present in the wheel, no relative links in the long description, and a real install-and-boot (`/api/health` and the workbench asset URL). A dry run is `Actions → release → Run workflow`, which builds and self-checks but skips the upload.

A PyPI version number can never be reused: a bad upload is fixed by yanking it and publishing the next patch version, not by re-uploading.

## Installing the backend

```bash
make install-backend   # uv cache clean inkandcoin-ihub && uv tool install . --force
uv tool install inkandcoin-ihub   # from PyPI (or: pip install inkandcoin-ihub)
ihub --version ; ihub gui --no-open
```

`uv tool install . --force` silently reuses the cached wheel when the version did not change — hence the `uv cache clean`. Browser mode uses same-origin relative paths (`--port` works); the desktop shell is pinned to `8790` (matching the CSP and `DEFAULT_PORT`).

## Building the `.app`

`make app` runs `tauri build --bundles app` — it needs the Tauri CLI on PATH (`cargo install tauri-cli --version "^2"`, or `npm i -g @tauri-apps/cli@2`; the repository does not vendor it, and CI installs the npm package); its `beforeBuildCommand` = `packaging/build-app-assets.sh`, which does `cd web && npm run build` and `./scripts/build-capsules.sh`. The frontend is embedded **at compile time**, so frontend changes require `make app`; the backend is not in the bundle, so nothing Python is built here.

Backend lookup order (`tauri/src/backend.rs`): port 8790 already serving → `IHUB_BACKEND_BIN` → installed `ihub` (PATH / `~/.local/bin` / Homebrew) → `uv run ihub` from a source tree.

## Installing into `/Applications`

```bash
make install                     # rebuild only if build inputs changed
make install ARGS="--force"      # ignore the fingerprint
make install ARGS="--no-build"   # install the existing .app
make install ARGS="--no-restart"
make open-app                    # launch the installed app with IHUB_* isolation vars stripped
```

`make open-app` exists because the shell inherits the environment of whoever launches it: a shell that still exports `IHUB_CONFIG_DIR` (from `make dev-plugin`, an acceptance run, or a probe) hands it to the app, and the installed backend then reads that throwaway config root. The symptom is quiet — `/api/tools` shows a handful of tools and the settings page points at `/var/folders/…`, never an error. `open-app` and `install-app.sh`'s restart path both strip `IHUB_CONFIG_DIR` / `IHUB_LANG` / `IHUB_SETTINGS_FILE` / `IHUB_PORT` before launching.

`packaging/install-app.sh` (never hand-roll `rm -rf` + `ditto`):

1. **Input fingerprint** over `web/`, `ihub/`, `packaging/`, `scripts/`, `capsule-src/`, `tauri/src`, `tauri/icons`, `pyproject.toml`, `Cargo.*`, `tauri.conf.json`, `Info.plist`; unchanged + last verification OK = no-op.
2. **Build** the `.app`; **install the backend** (`uv cache clean inkandcoin-ihub && uv tool install . --force`, after the build so the wheel carries this round's frontend and capsules).
3. **Quit** the running App (SIGTERM → SIGKILL after 5 s) and sweep an orphan backend still holding 8790; **archive → install** (old bundle to `~/Applications-Archive`, last 5 kept, new one via `ditto`).
4. **Verify**: `Contents/MacOS/ihub` exists; `codesign --verify --deep --strict` passes; the signature is a certificate (not ad-hoc `cdhash`); no `com.apple.quarantine`; `Resources/THIRD-PARTY.md` + `Resources/LICENSE` present; `LSUIElement` set; **no `Resources/backend`**.
5. **Record + restart**: `build/installed-app.json` (commit, fingerprint, shell sha, backend path/version, embedded JS name, archive, result), then `open`.

## Signing and "local network"

`bundle.macOS.signingIdentity = "ihub Local Dev"` (self-signed cert in the login keychain). An ad-hoc signature changes identity on every rebuild and invalidates the macOS local-network permission, so it must stay `certificate root`. `NSLocalNetworkUsageDescription` in `tauri/Info.plist` only declares eligibility — tick ihub under System Settings → Privacy → Local Network after installing; changing the bundle id or certificate restarts that grant. Shipping to others needs Developer ID + notarization (every embedded Mach-O re-signed; today only the shell).

## Publishing the macOS shell

`.github/workflows/release-app.yml` attaches the shell to every GitHub Release: `ihub_<version>_aarch64.dmg` plus its `.sha256`. The image is assembled with `hdiutil` from `tauri/target/release/bundle/macos/ihub.app` plus `Applications` (a symlink) and `README.txt` (from `packaging/dmg/README.txt`, `@VERSION@` substituted at build time — the image carries the two steps users skip: install the backend, and how to get past Gatekeeper). Tauri's own `--bundles dmg` is not used: its `bundle_dmg.sh` drives Finder through AppleScript for window layout, which fails outside an interactive session and cannot add files to the image.

It is a **separate workflow from the PyPI publish** on purpose — macOS runners queue for tens of minutes at a time (observed), and a stuck shell build must not delay or fail the package upload. Failures here are visible on the release but do not touch PyPI.

**The artifact is ad-hoc signed, not notarized**, so Gatekeeper blocks the first launch:

```
"ihub" is damaged and can't be opened. You should move it to the Trash.
```

That message is Gatekeeper's generic response to an un-notarized bundle, not a corrupt download — check the `.sha256` against the release before doing anything. To open it anyway: right-click the app → *Open* → *Open*, or `xattr -dr com.apple.quarantine /Applications/ihub.app` once. CI cannot do better than this: a distributed build needs an Apple **Developer ID Application** certificate from the paid program ($99/year), and without one there is nothing to notarize.

Why ad-hoc and not unsigned: on Apple Silicon every executable must carry at least an ad-hoc signature, so `signingIdentity: "-"` is the minimum that runs. The repository's `ihub Local Dev` identity is a self-signed certificate that exists only on the author's machine — CI overrides it with `--config '{"bundle":{"macOS":{"signingIdentity":"-"}}}'`.

**The dmg contains no Python.** The shell is thin: at launch it reuses a backend on 8790, or starts the `ihub` installed on the machine (`uv tool install inkandcoin-ihub`). Without a backend it shows the install hint from `tauri/src/backend.rs` rather than pretending to work. Say so in the release notes; a dmg on its own is not an installation.

Builds are **arm64 only** (`macos-15` runner, since GitHub retired the `macos-14` image on 2026-11-05). For Intel or a universal build, add the second target and let Tauri merge them:

```bash
rustup target add x86_64-apple-darwin
cd tauri && npx tauri build --target universal-apple-darwin --bundles dmg
```

Roughly doubles build time and produces `ihub_<version>_universal.dmg`.

### Making it Gatekeeper-clean (needs the paid Apple program)

1. Create a **Developer ID Application** certificate; export it as `.p12` and store it base64 in `APPLE_CERTIFICATE` with `APPLE_CERTIFICATE_PASSWORD`.
2. Add `APPLE_ID`, `APPLE_TEAM_ID` and an app-specific password in `APPLE_APP_SPECIFIC_PASSWORD`.
3. Drop the `signingIdentity: "-"` override: Tauri signs with the imported identity and notarizes automatically when those variables are present (it logs `skipping app notarization` today because they are not).
4. Add a hardened-runtime entitlement for the local backend connection (`com.apple.security.network.client`) — the shell talks to `127.0.0.1:8790`; without it the connection is denied on notarized builds.
5. Notarization takes minutes and is asynchronous: `xcrun notarytool submit --wait` then `xcrun stapler staple` on the dmg, otherwise the ticket only rides along on the first online launch.

Until then the honest position is: **source + wheel are the supported install; the dmg is a convenience with a documented Gatekeeper step.**

## Verification

| Command | Verifies |
| --- | --- |
| `make verify-backend` / `./packaging/verify-backend.sh <ihub>` | backend API: core tool inventory, cell producers, real data, `/api/settings`, `/api/capsules` (optionally against a given executable). |
| `make verify-app` | the installed `.app`: destination/signature/size/no embedded Python/cold start/real data/bridge/background-network/exit (builds a `uv run ihub` wrapper via `IHUB_BACKEND_BIN` so it tests this tree) |
| `./tauri/scripts/verify-backend-bridge.sh` | bridge logic with fake backends (launch/liveness/self-heal/bounded failure) |
| `./tauri/scripts/verify-settings-parity.sh`, `cd tauri && cargo test config::` | shared config keys / config unit tests |
| `cd web && npm run smoke` | real Chrome end to end |

## Troubleshooting

| Symptom | Check |
| --- | --- |
| App up, UI says "backend not ready" | `source=…` line in `~/.ihub/logs/desktop.log`, child output in `backend.log` |
| `source=installed` but stale version | `command -v ihub`, `ihub --version`; run `make install-backend` after code changes |
| Backend not found / port 8790 held | install `ihub` or set `IHUB_BACKEND_BIN`; `lsof -nP -iTCP:8790 -sTCP:LISTEN` (`make install` sweeps it) |
| Frontend changes invisible / `Forced include not found` | rebuild with `make app` (embedded at compile time); run `make web` and `make capsules` |
| Local-network permission lost | `codesign -dr - /Applications/ihub.app` must show `certificate root` |

Platforms: only macOS has a desktop shell; the backend itself is cross-platform (`pip install inkandcoin-ihub` then `ihub gui`), without Windows/Linux install or acceptance scripts yet.
