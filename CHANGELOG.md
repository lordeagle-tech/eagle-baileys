# Changelog

## 5.3.0 (2027-01-01)

### Added
- Group features: `sendGroupPoll`, per-member tagging that mentions every participant individually (`sendGroupMentionAll` / `tagAllGroupMembers`), bot admin badge detection (`getGroupAdminStatus`, `getBotGroupAdminStatus`, `isBotGroupAdmin`, `requireBotGroupAdmin`), and group themes (`setGroupTheme` / `clearGroupTheme`).
- Audio stickers: prepare a sticker carrying its own audio track, with receive-side helpers `isAudioStickerMessage` and `extractAudioSticker`. Already-uploaded sticker and audio parts are reused instead of re-uploaded.
- Fake voice notes (PTT): `sendFakeVoiceNote`, `buildFakeVoiceNote`, and `generateFakeWaveform` produce audio that renders as a voice-note bubble with a synthesised waveform. Profiles: `speech`, `music`, `shout`, `whisper`, `flat`, `random`. Also available as `sendMessage(jid, { fakeAudio })` or `{ audio, fake: true }`. `sendRecordingBubble` quotes a "recording audio" bubble.
- vCard replies: `sendVcardReply` sends a document-with-caption reply quoting a fake vCard contact, resolving the command sender's avatar automatically (preview, then full image). `sendContactCard` is the HTML variant; `fetchProfilePictureBuffer` is exported for manual use.
- HTML to WhatsApp text: `htmlToWhatsAppText` converts a fragment into real WhatsApp formatting, with `stripUnverifiableMedia`, `extractRemoteMedia`, `extractRemoteMediaFiles`, and `htmlTrustedHosts` alongside it.
- `forceNativeFlow` message content option pins the native-flow button shape even for three or fewer buttons.
- `scripts/ios-buttons-test.js`, `scripts/media-robustness-test.js`, `scripts/rich-html-test.js`, `scripts/fake-audio-test.js`, `scripts/audio-sticker-audio-test.js`, `scripts/vcard-reply-test.js`, `scripts/calls-test.js`, `scripts/group-admin-test.js`, `scripts/group-poll-test.js`, `scripts/view-once-test.js`, and `scripts/media-path-test.js` added to `npm run smoke`.

### Fixed
- Interactive messages (buttons, lists, native flow) were invisible on iOS: the `viewOnceMessage` wrapper swept `messageContextInfo` inside itself, burying `messageSecret` where iOS does not read it. It now stays at the protobuf root. A root-level secret is also seeded when a caller supplies their own `biz` node.
- Text view-once: WhatsApp now ships plain text as view-once. These arrive as `conversation` or `extendedTextMessage` inside a view-once wrapper and are reported with `isText` and `text` instead of being skipped. `download()` on one throws a clear `Boom(400)`.
- View-once wrapper walking follows nesting up to 25 levels and recognises `viewOnceMessageV3`, `statusMentionMessage`, `keepInChatMessage`, `messageSecretMessage`, and `pollCreationMessageV5`.
- Media path handling normalises `directPath` shapes (missing leading slash, embedded host, absolute URLs) instead of naively concatenating host and path.
- Media robustness: temp files are unlinked after the handle closes (fixes orphaned files on Windows), ffmpeg is invoked through `execFile` so paths containing spaces work, `getHttpStream` honours `timeout` via `AbortSignal`, upload retries rebuild the host list after a media-conn refresh, and `getMediaKeys` strips any data-URL prefix.
- `process-message` no longer throws on absent or malformed stub parameters, and unknown stub types are logged rather than silently dropped.
- `decode-wa-message` merges the outer `messageContextInfo` instead of only filling it, preserving the real `messageSecret` on self-addressed sends. Mapping lookups moved inside the decrypt `try` so a repository failure degrades to a `CIPHERTEXT` stub and is retried.
- `fake-audio` no longer throws on truncated Ogg pages, and custom waveform ranges stay within `[min, max]`.
- `link-preview` handles pages without image metadata and non-`Error` rejections.
- `stanza-ack` throws on a stanza missing `id`/`from`; the caller logs and skips instead of sending a malformed ack.
- `chats` isolates the app-state-sync and `processMessage` branches so one failing no longer aborts the other.

## 5.2.0 (2027-01-01)

### Added
- Added GraphQL, MEX, privacy, and interop socket APIs, plus account and payments passkey workflows. Passkey signing remains the responsibility of an external WebAuthn authenticator.
- Added raw proto and rich-response sending helpers, and extended USync business, picture, text-status, sidelist, and feature protocols.
- Added peer-recipient addressing support for LID/PN delivery and refreshed the bundled WAProto schema to WhatsApp Web `2.3000.1058448691`.

### Fixed
- Improved MEX/GraphQL error reporting and added coverage for recipient addressing, protocol parsing, and message feature handling.

## 5.0.3 (2026-12-24)

### Updates
- Adds sticker reactions and sticker-pack sending, Meta AI group helpers, experimental linked text, limited-time offers, and group status sending.
- Fixes timed poll end times and profile About updates; adds parsed newsletter live-update events.

## Unreleased

### Added
- Sticker reactions: `socket.sendStickerReaction(jid, key, sticker)` and the `stickerReact` message content, sent as a `stickerMessage` with a `STICKER_ANNOTATION` (11) message association plus the `sticker_annotation` stanza meta node required for clients to render it.
- Meta AI group helpers: `addMetaAIToGroup` / `removeMetaAIFromGroup` / `isMetaAIInGroup`, plus the exported `META_AI_BOT_JID` (`867051314767696@bot`) participant identity Meta AI joins groups with. The group-info IQ omits that participant from `groupMetadata().participants` (the server-reported `size` still counts it), so `isMetaAIInGroup` checks for the hidden participant; `addMetaAIToGroup` maps the raw server status to `added` (`'200'`) / `alreadyMember` (`'409'`).
- Experimental `linkedText` message content (`sendMessage(jid, { linkedText: 'Visit [Example](https://example.com)' })`): Markdown links ride the bot-forwarded AI rich-response envelope so Android renders the label as blue clickable text. WhatsApp Web shows the raw Markdown — client-gated, phone-test before relying on it. Builder exported as `linkedTextToAIRichResponse`.

- Sticker packs: `socket.sendStickerPack(jid, pack)` and the `stickerPack` message content send a `stickerPackMessage` (1–60 stickers plus cover/tray icon). `name` and `publisher` are required; stickers must be WebP at most 1 MB each (other formats convert only when the optional `sharp` peer is installed, otherwise they are rejected before upload), with WA Web's limits enforced (60 stickers, 180 emojis total, no channels, no duplicate stickers). The pack ZIP uploads under the new `sticker-pack` media type, a sharp-rendered 2x2 preview under `thumbnail-sticker-pack` encrypted with the pack's media key, and `downloadMediaMessage` returns the pack ZIP instead of its thumbnail. Ported from wolfsocket's sticker-pack implementation.
- Limited-time offer unwrap for interactive rows: `limitedTimeOffer: { text, url?, copyCode?, expirationTime? }` (or a raw `messageParamsJson` carrying `limited_time_offer`) is sent unwrapped, preserving explicit params and dropping any `cta_copy` row that duplicates the offer's copy code. Card rendering may still be commerce-gated on the sender, as wolfsocket's live checks found no card rendering from a consumer account.

### Fixed
- Timed poll `endTime` is now converted from the documented unix seconds to the protobuf's unix milliseconds (previously passed raw, so timed polls rendered as already ended). Millisecond or past values are rejected with a 400.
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
