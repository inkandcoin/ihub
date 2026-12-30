# Contributing to ihub

Thank you for your interest in contributing to `ihub`!

## Development Requirements

- Go 1.26+
- Node.js 22+ (for the embedded `web/` frontend)

## Workflow

1. Fork the repository and create a topic branch from `main`.
2. Keep changes focused and small; read `AGENTS.md` for architectural boundaries and security invariants.
3. Add or update unit tests (always using `t.TempDir()` for `IHUB_CONFIG_DIR`).
4. Verify locally before opening a pull request:
   ```bash
   make vet
   make test
   make build-server
   ```
5. Follow [Conventional Commits](https://www.conventionalcommits.org/) for commit messages (`feat(wall): ...`, `fix(plugin): ...`, `docs: ...`).

## Localization

`ihub` is bilingual (`en` and `zh-CN`). When adding user-visible strings, update both languages in `internal/i18n/i18n.go` (Go) and the relevant file under `web/src/i18n/catalogs/` (frontend).
