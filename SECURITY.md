# Security Policy

## Architectural Security Guarantees

1. **Management writes require a management token**: Plugin install/remove/enable and `PUT /api/settings` require `X-IHub-Management-Token` (or `Authorization: Bearer`) backed by `state/management_token` (`0600` perms, view via `ihub auth token`). Automatic bootstrap (`/api/auth/bootstrap`) is loopback-only. Install/remove also require explicit `confirmed: true` and a UI confirmation dialog.
2. **Per-plugin transport authentication**: Each plugin subprocess gets a fresh random `X-IHub-Token` and listens on `0600` Unix sockets or loopback TCP.
3. **Origin, fetch-metadata & CSP isolation**:
   - Capsule HTML and plugin panel HTML are served with strict `Content-Security-Policy` (`connect-src 'self'`).
   - Host `/api/*` rejects cross-origin `Origin`s, non-`same-origin` `Sec-Fetch-Site` values, and plugin/capsule `Referer`s (`403 Forbidden`). Plugin HTML proxied under `/api/` is sandboxed (`nosniff` + `CSP: sandbox`).
4. **Conflict-safe atomic writes**: Capsule and wall writes use `If-Match` ETags (`412 Precondition Failed`) and atomic temp-file + `rename` (capsules keep a `.bak`).

## Reporting a Vulnerability

Do not open public issues for vulnerabilities. Report privately to the maintainers with reproduction steps and affected versions.
