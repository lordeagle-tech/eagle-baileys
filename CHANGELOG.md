# Changelog

## Unreleased

### Added
- `updateProfileStatus` now dual-writes the profile About: MEX `xwa2_update_text_status` first, then the legacy `xmlns="status"` IQ, so the About sticks on newer clients and phones alike. A gating-type MEX failure falls back to the legacy write alone; `''` clears both stores.
- Newsletter live updates: `subscribeNewsletterUpdates` / `subscribeChannelUpdates` subscriptions now surface pushed counter updates as `newsletter.live-update` events with parsed post records (`serverId`, `views`, `reactions`, decoded `message`). `parseNewsletterMessageRecord(s)` are exported for parsing fetch results the same way.
- Group status send: `sendGroupStatus(jid, content, options)` and the `sendMessage` `{ groupStatus: true }` option wrap posts in `groupStatusMessageV2`, set `contextInfo.isGroupStatus`, and add the `<meta is_group_status="true"/>` stanza node. Addons (reactions, deletes, …) stay unwrapped. `wrapGroupStatusMessage`, `hasGroupStatusWrapper`, and `isGroupStatusAddon` are exported.

## 5.0.1 (2026-12-16)

### Fixes / improvements
- Improved rich HTML fallback text with WhatsApp-native formatting, readable links, lists, and code.
- Remote media in HTML cards is removed from the rich payload and sent as native WhatsApp media when possible; failed or skipped downloads retain clickable URLs.
- Restricted remote HTML media downloads to public HTTP(S) hosts, supported media types, bounded file sizes, and limited redirects.
- Register rich-card rejection listeners before relay and watch both the original card and its edit replay, avoiding missed fast error ACKs.

## 5.0.0 (2026-12-14)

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
- Added auto status-view helpers (`markStatusesRead`, `markStatusRead`, `isViewableStatus`, `isOwnStatus`, `getPreferredStatusParticipant`, `resolveStatusParticipant`) and exposed them on the socket (`socket.markStatusesRead` / `socket.markStatusRead`).
- Status read receipts now resolve LID authors to their phone-number JID (WhatsApp rejects LID status receipts with smax-invalid 479).
- `readMessages(keys, forceRead)` now accepts an optional forced `read` receipt instead of downgrading to `read-self`.
- Respect caller-supplied `biz` nodes in `messages-send` instead of double-wrapping / re-adding business button nodes.
- Added `chatTheme.customImage` support for custom group wallpapers.
- Rich HTML (`sendHtml` / `sendRichHtml`) now defaults to the `GenAIaeacdsnwHtmlPrimitive` envelope with the bot metadata normal and WhatsApp Business clients expect (`deviceListMetadata`, `messageDisclaimerText`, `botResponseId`, `forwardedAiBotMessageInfo`, `botRenderingConfigMetadata`), instead of the internal `FOAHtmlPrimitiveDemoDONOTUSE` envelope. The legacy envelope remains available via `primitive: 'FOAHtmlPrimitiveDemoDONOTUSE'` (and `botRenderingConfigMetadata: false` to omit that field).
- Rich HTML payloads are ASCII-escaped before base64 encoding so emoji/Unicode cannot break client-side parsing.
- Quoted rich HTML cards now carry `stanzaId` / `participant` / `quotedMessage` in the rich context instead of an ignored `botForwardedMessage.contextInfo`.
- Added automatic plain-text fallback for rich HTML cards: if WhatsApp rejects the envelope (async error ACK) or the send throws, the library sends `fallbackText` (derived from the HTML via the new `htmlToPlainText` helper). Controlled by `fallbackText`, `fallbackToText`, `fallbackTimeoutMs`, and `onRichResponseError`.
- Made `updateBlockStatus` / `blockContact` / `unblockContact` tolerant of missing LID↔PN mappings (falls back to the PN JID instead of throwing), fixing block/unblock for number targets.

### Tooling / tests
- Added `scripts/syntax-check.js` and `npm run lint`.
- Wired lint into CI and `test:release`.
- Added community/group response-shape assertions to feature tests.
- Updated `BAILEYS_CAPABILITY_AUDIT.md` to reflect current project state.

### Notes
- WAProto schema (`WAProto.proto`) was not replaced from an unverified upstream source; only regeneration was performed.
- Risky major protocol/dependency upgrades (e.g. Baileys 7.x protocol alignment, `libsignal`/`protobufjs` majors) were intentionally deferred.
