# Changelog

## 4.0.3 (2026-12-11)

### Updates
- Refreshed pinned WhatsApp Web client revision to `[2, 3000, 1058544755]` (live `client_revision` from `web.whatsapp.com/sw.js`).
- Regenerated WAProto artifacts from the bundled `WAProto.proto` (`npm run prepare`).

### Dependency updates (safe)
- Bumped `@hapi/boom` to `^10.0.1`.
- Kept `p-queue` on `^9.0.0` (v10 requires Node >=22, while this package supports Node >=20).
- Bumped `uuid` to `^14.0.0`.
- Bumped `whatsapp-rust-bridge` to `0.5.5`.

### Fixes / hardening
- Hardened community/group response parsing to accept `group` or `community` nodes and return a classified error on unexpected response shapes.
- Expanded `lib/index.d.ts` with `reconnect`/`end`/`ws` on `WASocket` and common JID/content/helper declarations.

### Tooling / tests
- Added `scripts/syntax-check.js` and `npm run lint`.
- Wired lint into CI and `test:release`.
- Added community/group response-shape assertions to feature tests.
- Updated `BAILEYS_CAPABILITY_AUDIT.md` to reflect current project state.

### Notes
- WAProto schema (`WAProto.proto`) was not replaced from an unverified upstream source; only regeneration was performed.
- Risky major protocol/dependency upgrades (e.g. Baileys 7.x protocol alignment, `libsignal`/`protobufjs` majors) were intentionally deferred.
