# Lordeagle Baileys

> A Baileys-compatible WebSocket library designed for automations.

Lordeagle Baileys is an independently maintained fork for developers building WhatsApp Web automations with Node.js. It keeps the familiar Baileys public API while providing a separate package identity and repository for Lord Eagle’s changes.

## Install

### Option A: From NPM Registry
```sh
npm install @lordeagle21/baileys
```

### Option B: Directly from GitHub
```sh
npm install github:lordeagle-tech/eagle-baileys
```

## Basic Bot Usage

```js
import makeWASocket, { useSqliteAuthState } from '@lordeagle21/baileys'

const { state, saveCreds, close } = await useSqliteAuthState('auth.db')

const socket = makeWASocket({
  auth: state,
  // Omit pairingCode to generate a fresh secure code per request
})

socket.ev.on('creds.update', saveCreds)

socket.ev.on('messages.upsert', async ({ messages }) => {
  const m = messages[0]
  if (!m.message || m.key.fromMe) return

  const jid = m.key.remoteJid
  console.log('Received message from:', jid)
})
```

By default, the socket factory fetches WhatsApp Web's current client revision
before opening the connection. The socket object is returned immediately, but
the WebSocket connection waits for the lookup. If fetching fails, it logs a
warning and falls back to the bundled revision. Set `autoUpdateWaWebVersion:
false` to disable this behavior; an explicitly supplied `version` always wins:

```js
const socket = makeWASocket({ auth: state })
```

`useSqliteAuthState` uses Node's built-in `node:sqlite` module and requires Node 22.5 or newer. On Node 20, use `useMultiFileAuthState` instead:

```js
import { useMultiFileAuthState } from '@lordeagle21/baileys'

const { state, saveCreds } = await useMultiFileAuthState('auth_info')
```

For applications that message contact lists, `filterOptInRecipients` selects only contacts with explicit opt-in and can require one or more exact tags. Consent collection and message delivery remain the application's responsibility:

```js
import { filterOptInRecipients } from '@lordeagle21/baileys'

const recipients = filterOptInRecipients(contacts, ['product-updates'])
for (const { jid } of recipients) {
  await socket.sendMessage(jid, { text: 'Your opted-in update' })
}
```

### Connection Helpers

`connectionState` / `isConnected` expose the current state, and `waitForConnection()` resolves once the bot is online instead of wiring up a listener yourself:

```js
console.log(socket.connectionState) // 'connecting' | 'open' | 'close'
console.log(socket.isConnected)     // boolean

await socket.waitForConnection()          // waits for connection: 'open'
await socket.waitForConnection(30_000)    // optional timeout in ms

// Run a callback on every open (including reconnects); returns an unsubscribe fn
const off = socket.onConnected(() => console.log('bot is online'))
// off()
```

These helpers stay bound to the stable socket facade, so `onConnected` keeps firing after an automatic reconnect and calls to `waitForConnection` / `isConnected` reflect the replacement socket rather than a closed one. `getConnectionHealth()` also reports the live wrapper state, an `isReconnecting` flag, and keepalive health (`lastReceivedAt`, `lastKeepAliveSent`, `lastKeepAliveResponse`, `keepAliveFailures`). Stale sockets are closed when no frames arrive for `keepAliveIntervalMs + 5000`, matching upstream Baileys; individual ping failures are reported rather than silently swallowed, and `ping()` throws on a timed-out reply. Properties you assign to the socket (for example a custom `downloadMediaMessage`) are preserved on that facade and take precedence over the inner socket.

## Fake voice notes (PTT)

Send audio that WhatsApp renders as a voice note bubble — mic icon, play
button, waveform — rather than a generic audio file. The waveform is
synthesised and shaped like speech by default.

```js
await sock.sendFakeVoiceNote(jid, oggOpusBuffer, {
  waveformProfile: 'speech',
  seconds: 3
})
```

Waveform profiles: `speech`, `music`, `shout`, `whisper`, `flat`, `random`.
Pass `waveformSeed` for a reproducible shape.

You can also use plain `sendMessage`:

```js
// Convenience key
await sock.sendMessage(jid, { fakeAudio: oggBuffer, waveformProfile: 'music' })

// Nested form with its own options
await sock.sendMessage(jid, {
  fakeAudio: { audio: oggBuffer, seconds: 5, backgroundColor: '#111111' }
})

// Or fake-flag the audio directly
await sock.sendMessage(jid, { audio: oggBuffer, fake: true })
```

Build without sending:

```js
import { buildFakePttMessage, generateFakeWaveform } from '@lordeagle21/baileys'

const { audioMessage, waveform, seconds } = buildFakePttMessage(oggBuffer, {
  waveformProfile: 'speech'
})
```

Quote a message with a "recording audio" bubble:

```js
await sock.sendRecordingBubble(jid, m.key)
```

Notes: the payload must be Ogg/Opus for the device to play it. Non-Ogg audio is
passed through so you can convert it yourself first. Duration is read from the
Ogg granule position when you don't supply `seconds`.

## Audio stickers

A sticker that carries its own audio track. Prepare one for sending:

```js
await sock.sendMessage(jid, {
  audioSticker: {
    sticker: webpBuffer,          // Buffer / path
    audio: oggBuffer,             // Buffer / path
    isAnimated: false,
    emojis: ['🔥']
  }
})
```

Already-uploaded pieces (a `stickerMessage` or `audioMessage` with `mediaKey`
and a `directPath`) are reused as-is instead of being re-uploaded. That was the
failure path when a bot passed an existing sticker through to add audio.

Receiving:

```js
import { isAudioStickerMessage, extractAudioSticker } from '@lordeagle21/baileys'

if (isAudioStickerMessage(m)) {
  const { sticker, audio, isAnimated } = extractAudioSticker(m)
  // sticker.audioMessage also holds the embedded track
}
```

`prepareAudioStickerMessage` now rejects partial audio stubs up front with a
`Boom(400)` instead of crashing inside the uploader.

## vCard / contact-card replies

Send a document-with-caption reply that quotes a fake vCard contact (the
"Meta AI verified card" look). The image on the card resolves to the person who
issued the command, not a static sender image:

```js
await sock.sendVcardReply(
  jid,
  'Here is your result',
  { senderJid: m.sender, cardName: 'ZYNEX-MD' }
)
```

The avatar is fetched through `profilePictureUrl(jid, 'preview')` and falls
back to `'image'` when the preview is unavailable. If the account has no
picture, or the fetch fails, the card is sent without a thumbnail rather than
throwing.

Override it when needed:

```js
// Use a specific JID's avatar
await sock.sendVcardReply(jid, 'text', { senderJid, avatarJid: otherJid })

// Supply a pre-made JPEG (skips the fetch)
await sock.sendVcardReply(jid, 'text', { senderJid, thumbnail: jpegBuffer })

// Skip avatar resolution entirely
await sock.sendVcardReply(jid, 'text', { senderJid, resolveAvatar: false })
```

Low-level helpers are exported too:

```js
import { fetchProfilePictureBuffer, sendVcardReply } from '@lordeagle21/baileys'

const jpeg = await fetchProfilePictureBuffer(sock, m.sender)
```

An HTML variant is available as `sock.sendContactCard(jid, text, { senderJid })`.

## View-once messages

Unopened view-once media is downloadable while WhatsApp still permits it. The
listener gets the full message plus a `download()` helper already wired to the
socket (including re-upload retries for expired media URLs):

```js
const off = sock.onViewOnceMessage(async ({ message, mediaType, download, chatJid, messageId }) => {
  const buffer = await download('buffer')   // 'buffer' | 'stream'
  console.log(chatJid, messageId, mediaType, buffer.length)
})
// off()
```

You can also download directly:

```js
const buffer = await sock.downloadViewOnce(message)
```

**Text view-once.** WhatsApp also ships plain text as view-once now. Those
arrive as a `conversation` or `extendedTextMessage` inside a view-once wrapper,
and have no media to download. The listener flags them and gives you the text:

```js
sock.onViewOnceMessage(({ isText, text, mediaType }) => {
  if (isText) console.log('revealed text:', text)
})
```

Calling `download()` on a text view-once throws a clear `Boom` rather than
attempting a media fetch.

Supported wrappers include `viewOnceMessage`, `viewOnceMessageV2`,
`viewOnceMessageV2Extension`, and nested `ephemeralMessage` /
`documentWithCaptionMessage` envelopes. If the media has only a `directPath`
and no `url` (common with cloud-hosted media), the path is derived
automatically. Downloading does not mark the message as opened; once WhatsApp
has consumed it, the media is no longer retrievable.

### Media path handling

Downloads build the CDN URL from `directPath` and normalise the shapes seen in
the wild:

- `/mms/image/...` — they as-is
- `mms/image/...` (missing leading slash) — slash added
- `mmg.whatsapp.net/mms/...` (host baked into the path) — host stripped
- full `https://...` URLs — used directly

This prevents the broken `https://mmg.whatsapp.netmms/...` URL that caused
failure to the view-once and other media downloads.

## Group themes

Admins can apply or clear a shared WhatsApp group theme. The bot account must be a group admin:

```js
await sock.setGroupTheme(groupJid, 'sunset', {
  colorSchemeId: 'sunset@Tonal'
})

await sock.clearGroupTheme(groupJid)
```

Theme IDs and color-scheme IDs are supplied by WhatsApp clients and may vary by version. This sends a shared `CHAT_THEME_SETTING` message; it does not change only the bot's local appearance.

## Experimental Calls

`VoipClient` provides experimental outbound and incoming WhatsApp voice/video call handling using the connected socket. The simpler socket facade also exposes `startCall`, `initVoip`, `acceptCall`, `rejectCall`, `endCall`, and `endAllCalls`. This uses private WhatsApp Web internals and requires FFmpeg on `PATH` for media streaming.

```js
import { VoipClient } from '@lordeagle21/baileys'

const voip = new VoipClient({ pthreadPoolSize: 4 })
await voip.initWithSocket(socket)

const call = await voip.call('254712345678', {
  isVideo: true,
  videoSource: 'clip.mp4',
  videoWidth: 640,
  videoHeight: 480,
  videoFps: 15,
  audioSource: 'silence',
  durationMs: 120_000
})

call.on('connected', () => console.log('call connected'))
call.on('videoStarted', () => console.log('video streaming'))
call.on('ended', reason => console.log('call ended:', reason))

voip.disconnect()
```

## Buttons, lists, and iOS visibility

Interactive messages (buttons, lists, native-flow rows) are wrapped in
`viewOnceMessage`. The payload only renders on iOS when a `messageSecret` is
present at the **root** of `proto.Message` — next to `viewOnceMessage`, not
inside it. Baileys keeps it there for you, so:

```js
await sock.sendMessage(jid, {
  text: 'Approve the request?',
  buttons: [
    { id: 'yes', displayText: 'Approve' },
    { id: 'no', displayText: 'Reject' }
  ]
})
```

If you build the message yourself and pass your own `biz` node, a root-level
`messageContextInfo.messageSecret` is still filled in automatically when you
leave it out.

### More than three buttons

Quick replies render as native buttons up to three items. Beyond that, the
message automatically becomes a `nativeFlowMessage` with each entry kept as a
`quick_reply` row — same API, no type switch:

```js
await sock.sendMessage(jid, {
  text: 'Pick a command',
  buttons: [
    { id: 'status', displayText: 'Status' },
    { id: 'help', displayText: 'Help' },
    { id: 'admin', displayText: 'Admin' },
    { id: 'about', displayText: 'About' }
  ]
})
```

Set `forceNativeFlow: true` on the content to use the native-flow shape even
for three or fewer buttons — iOS renders that more reliably than the legacy
template buttons:

```js
await sock.sendMessage(jid, {
  text: 'Confirm',
  forceNativeFlow: true,
  buttons: [{ id: 'ok', displayText: 'OK' }]
})
```

iOS drops a native-flow message with more than ten buttons. Baileys keeps all
of them and logs a warning so you can spot the case.

## Sticker Reactions

React to a message with a sticker instead of an emoji. The sticker is sent as a `stickerMessage` carrying a `STICKER_ANNOTATION` association to the parent message, with the `sticker_annotation` stanza meta node WhatsApp needs to render it as a reaction:

```js
await socket.sendStickerReaction(jid, message.key, webpBuffer)
// `webpBuffer` must be a valid WebP; install `sharp` for image conversion or
// provide `ffmpeg` on PATH for GIF/video conversion.
// or via sendMessage:
await socket.sendMessage(jid, {
  stickerReact: { key: message.key, sticker: webpBuffer, isAnimated: true }
})
```

## Sound Stickers

`audioSticker` sends a WebP sticker with an embedded Opus/Ogg audio clip. WhatsApp plays the nested audio when the recipient taps the sticker's audio icon.

```js
await socket.sendMessage(jid, {
  audioSticker: {
    sticker: webpBuffer,
    audio: opusOggBuffer,
    isAnimated: true,
    seconds: 5
  }
})
```

Incoming sound stickers normalize to `message.stickerMessage` with `message.stickerMessage.audioMessage`. Use `downloadMediaMessage({ key, message: { audioMessage: stickerMessage.audioMessage } })` to fetch the clip.

## Sticker Packs

`sendStickerPack` (or a `stickerPack` message content) sends a whole pack — up to 60 stickers plus a cover/tray icon — as a `stickerPackMessage` recipients can open and save. `name` and `publisher` are both required. Stickers must be WebP (at most 1 MB each; other image formats are converted only when the optional `sharp` peer is installed, otherwise they are rejected before upload). The cover must be a PNG unless `sharp` or `jimp` is installed. Sticker packs cannot be sent to channels.

```js
const { message, stickerPackId } = await socket.sendStickerPack(jid, {
  name: 'Cats',
  publisher: 'Me',
  cover: { url: './cover.png' },
  stickers: [
    { data: { url: './cat-1.webp' }, emojis: ['cat'] },
    { data: webpBuffer, accessibilityLabel: 'a cat' }
  ]
})

// equivalent content form
await socket.sendMessage(jid, {
  stickerPack: { name: 'Cats', publisher: 'Me', cover: coverPng, stickers: [{ data: webpBuffer }] }
})
```

`downloadMediaMessage` on a received pack returns the pack ZIP. When `sharp` is installed, a 2x2 preview thumbnail is rendered and uploaded with the pack, encrypted under the pack's own media key like WhatsApp Web does.

## Chat Themes / Group Wallpaper

`chatTheme` sends the WhatsApp chat-theme protocol message used to set a group wallpaper. Theme IDs and wallpaper IDs depend on the WhatsApp client version, so unsupported IDs or older clients may ignore the message.

```js
await socket.sendMessage(jid, {
  chatTheme: {
    chatThemeId: 'Royal-Blue',
    animatedWallpaper: {
      id: 'wallpaper-1',
      dimLevel: 0.25
    }
  }
})
```

```js
await socket.sendMessage(jid, {
  chatTheme: {
    solidColor: {
      colorLight: '#FFFFFFFF',
      colorDark: '#FF101010',
      doodleColorLight: '#FFCCE8FF',
      isDoodleEnabled: true
    }
  }
})
```

Use `clearTheme: true` to remove the chat theme.

## Bot Features

### 1. Contact & Fake Contact Quote (`fkon`)

Send contact cards directly or reply quoting a fake status broadcast contact:

```js
// Send a contact card
await socket.sendContact(jid, '254700000000', 'chiethaa')

// Or reply using a fake contact quote (fkon)
const fkon = socket.createFakeContact({
  name: 'chiethaa',
  number: '254700000000',
})

await socket.sendMessage(jid, { text: 'Hello from bot!' }, { quoted: fkon })

// Shorthand method
await socket.sendFakeContact(jid, 'Hello from bot!', {
  name: 'chiethaa',
  number: '254700000000',
})
```

### 2. Quick-Reply Buttons

Send interactive quick-reply buttons with text or media headers. Up to 3 buttons render as native quick replies; pass more than 3 and the library automatically falls back to native-flow rows, so you can keep using `buttons` regardless of count:

```js
import { getButtonReplyInfo } from '@lordeagle21/baileys'

// 1-3 buttons: native quick replies
await socket.sendMessage(jid, {
  text: 'Choose an option below:',
  title: 'Automation',
  footer: 'Lordeagle Baileys',
  buttons: [
    { id: 'btn_yes', displayText: 'Yes' },
    { id: 'btn_no', displayText: 'No' },
  ],
})

// More than 3 buttons: same API, sent as native-flow rows
await socket.sendMessage(jid, {
  text: 'Pick a department:',
  buttons: [
    { id: 'sales', displayText: 'Sales' },
    { id: 'support', displayText: 'Support' },
    { id: 'billing', displayText: 'Billing' },
    { id: 'other', displayText: 'Other' },
  ],
})

// Listen for button replies (works for both shapes)
socket.ev.on('messages.upsert', ({ messages }) => {
  const reply = getButtonReplyInfo(messages[0])
  if (reply) {
    console.log(`Button tapped: ${reply.id} (${reply.displayText})`)
  }
})
```

### 3. Interactive CTA Rows

CTA rows accept any number of rows and each row can be a different action type — quick reply, URL, call, copy coupon, product, or flow:

```js
import { getCtaReplyInfo } from '@lordeagle21/baileys'

await socket.sendInteractiveRows(jid, {
  text: 'Track your order',
  title: 'Delivery',
  footer: 'Lordeagle Baileys',
  interactiveRows: [
    { type: 'quick_reply', id: 'track', displayText: 'Track order' },
    { type: 'url', displayText: 'Open site', url: 'https://example.com/track' },
    { type: 'call', displayText: 'Call us', phoneNumber: '+254700000000' },
    { type: 'copy', displayText: 'Copy code', couponCode: 'EAGLE10' },
  ],
})

// Parse the tapped row
socket.ev.on('messages.upsert', ({ messages }) => {
  const cta = getCtaReplyInfo(messages[0])
  if (cta) {
    console.log(`Row tapped: ${cta.type} / ${cta.id ?? cta.url ?? cta.phoneNumber ?? ''}`)
  }
})
```

A limited-time offer card can be attached with `limitedTimeOffer`. The offer is sent unwrapped in `messageParamsJson`, and a `cta_copy` row duplicating the offer's code is dropped so the message is not double-specified (a raw `messageParamsJson` already carrying `limited_time_offer` is preserved as-is, with the same duplicate removal). Note that live checks from a consumer (non-business) sender saw no offer card render on the receiving phone, so card display may be commerce-gated on the sender — the payload is shaped correctly, but do not rely on the card appearing for consumer accounts.

```js
await socket.sendInteractiveRows(jid, {
  text: 'Sale ends soon',
  limitedTimeOffer: { text: '10% off', url: 'https://example.com/sale', copyCode: 'EAGLE10' },
  interactiveRows: [{ type: 'quick_reply', id: 'shop', displayText: 'Shop' }]
})
```

Product headers work here too, exactly like quick-reply buttons:

```js
await socket.sendInteractiveRows(jid, {
  text: 'Buy now',
  product: { productId: 'p-1', title: 'Eagle Tee', productImage: './tee.jpg' },
  interactiveRows: [{ type: 'quick_reply', id: 'buy', displayText: 'Buy' }],
})
```

### 4. Native List Messages

Send a WhatsApp single-select list with sections and rows (max 10 sections, max 10 rows each):

```js
import { getListReplyInfo } from '@lordeagle21/baileys'

await socket.sendList(jid, {
  title: 'Main Menu',
  description: 'Choose a department',
  buttonText: 'Open',
  footer: 'Support',
  sections: [
    {
      title: 'Sales',
      rows: [
        { id: 'new_order', title: 'New order', description: 'Start an order' },
        { id: 'track_order', title: 'Track order' },
      ],
    },
    { title: 'Support', rows: [{ id: 'help', title: 'Talk to a human' }] },
  ],
})

// Or use a flat list without sections
await socket.sendList(jid, { title: 'Flat Menu', rows: [{ id: 'one', title: 'One' }] })

// Parse the selected row
socket.ev.on('messages.upsert', ({ messages }) => {
  const list = getListReplyInfo(messages[0])
  if (list) {
    console.log(`Selected row: ${list.rowId}`)
  }
})
```

### 5. Reactions, Edits & Polls

```js
// React to any message
await socket.sendReaction(jid, message.key, '👍')

// Remove a reaction (send an empty string)
await socket.removeReaction(jid, message.key)

// Sticker reactions (one or more stickers / photos attached to a message)
await socket.sendStickerReaction(message.key, stickerBuffer)
await socket.sendStickerReaction(message.key, [stickerA, stickerB], { count: 16, delayMs: 300 })
// The jid-first signature also works, and already-uploaded stickerMessage objects are accepted
await socket.sendStickerReaction(jid, message.key, { stickerMessage }, { count: 1 })

// Edit a previously sent text message
await socket.editMessage(jid, message.key, { text: 'Corrected text' })

// Create a poll
await socket.sendMessage(jid, {
  poll: {
    name: 'Lunch?',
    values: ['Pizza', 'Sushi', 'Salad'],
  },
})

// Quiz poll with a correct answer
await socket.sendMessage(jid, {
  poll: {
    name: '2 + 2?',
    values: ['3', '4'],
    selectableCount: 1,
    pollType: 'QUIZ',
    correctAnswer: '4',
  },
})
```

Timed polls pass `endTime` (unix seconds; converted to the protobuf's milliseconds internally), and `allowAddOption` / `hideParticipantName` are supported. Cast a vote with the poll's `messageContextInfo.messageSecret` and the deviceless creator/voter JIDs in the chat's addressing mode (LIDs first in LID chats):

```js
const pollMessage = await socket.sendMessage(jid, {
  poll: { name: 'Lunch?', values: ['Pizza', 'Sushi'], selectableCount: 1 },
})

await socket.sendPollVote(jid, {
  pollCreationMessageKey: pollMessage.key,
  pollEncKey: pollMessage.message.messageContextInfo.messageSecret,
  selectedOptions: ['Pizza'], // [] withdraws the vote
  pollCreatorJid: socket.user.lid,          // or socket.user.id for a PN chat
  voterJid: '111111111111111@lid',
})
```

`encryptPollVote` / `decryptPollVote` are exported for custom flows. Incoming votes are decrypted with the LID/PN fallback matrix, so votes in LID-addressed groups aggregate correctly.

`sendStickerReaction` returns the IDs of the sent reaction messages and caps `count` at `MAX_STICKER_REACTIONS` (30). Static and animated WebP buffers are uploaded as-is (animated WebP stays animated); photos need the optional `sharp` package and GIFs/short videos need `ffmpeg` on the host to be converted into stickers first, or pass `convert: false` to disable conversion. You can also use `socket.sendMessage(jid, { react: { key: message.key, sticker: stickerBuffer } })` for a single sticker reaction. `buildStickerReaction`, `prepareStickerReactionSticker`, `isWebp`, `isAnimatedWebp`, and `makeStickerWebp` are exported for custom flows.

### 6. Status & Newsletter

```js
// Post a status update visible to the given contacts
await socket.sendStatus({ text: 'Bot is online!' }, [
  '254700000000',
  '254700000001',
])

// Send to a WhatsApp channel (newsletter)
await socket.sendNewsletterMessage('120363322464215140@newsletter', {
  text: 'New release!',
})

// Limit a status post to the Close Friends audience
await socket.sendStatus({ text: 'Behind the scenes' }, recipients, {
  audience: 'close_friends',
})
```

Inbound channel view counts are emitted as `newsletter.view`:

```js
socket.ev.on('newsletter.view', update => {
  console.log(update.server_id, update.count)
})
```

Subscribe to live view/reaction counter updates for a channel with `subscribeNewsletterUpdates` (alias `subscribeChannelUpdates`). Updates are pushed as `newsletter.live-update` events until the returned duration lapses — subscribe again to keep them coming:

```js
const subscription = await socket.subscribeNewsletterUpdates(channelJid)
console.log(subscription?.duration)

socket.ev.on('newsletter.live-update', ({ id, messages }) => {
  for (const post of messages) {
    console.log(id, post.serverId, post.views, post.reactions)
  }
})
```

Each record carries `serverId` (the id `newsletterReactMessage` expects), `views`, reaction tallies, and the decoded `message` when the post plaintext is present. `parseNewsletterMessageRecords(node)` is exported to parse the same record shape out of a `newsletterFetchMessages` result.

Update your profile About with `updateProfileStatus`. It dual-writes the MEX text-status store newer clients read and the legacy status IQ phones display, so the About sticks on both; pass `''` to clear it:

```js
await socket.updateProfileStatus('Listening to music')
await socket.updateProfileStatus('')
```

Post to a group's status with `sendGroupStatus`, or pass `{ groupStatus: true }` to `sendMessage`. Posts are wrapped in `groupStatusMessageV2` and carry the `is_group_status` stanza meta; reactions and other addons sent with the option stay unwrapped, as WhatsApp sends them:

```js
await socket.sendGroupStatus('120363000000000000@g.us', { text: 'Hello, group!' })
await socket.sendMessage(groupJid, { image: { url: 'https://example.com/pic.jpg' }, caption: 'pic' }, { groupStatus: true })
```

### Auto status view

Mark incoming status updates as viewed without reimplementing the receipt quirks. The helpers skip your own status and non-viewable entries (protocol/reaction/poll-update), resolve LID authors to their phone-number JID, and send a forced `read` receipt so the sender sees the view even when read receipts are disabled:

```js
import { markStatusesRead } from '@lordeagle21/baileys'

socket.ev.on('messages.upsert', async ({ messages, type }) => {
  if (type !== 'notify') return
  const { count } = await markStatusesRead(socket, messages)
  if (count) console.log(`Viewed ${count} status update(s)`)
})
```

`socket.markStatusesRead(messages, options)` and `socket.markStatusRead(message, options)` are also available directly on the socket. Options: `type` (`'read'` default or `'read-self'`), `batchSize`, `delayMs`, `includeOwn`, and `onError(error, key)`.

### Groups & Channels

Use the existing group operations or the shorter aliases for common administration flows:

```js
await socket.sendGroupMessage('120363000000000000@g.us', 'Hello, group!')

const inviteLink = await socket.groupGetInviteLink('120363000000000000@g.us')
await socket.groupSetEphemeral('120363000000000000@g.us', 7 * 24 * 60 * 60)
await socket.groupSetMemberAddMode('120363000000000000@g.us', 'all_member_add')
await socket.groupSetJoinApproval('120363000000000000@g.us', 'request_required')

await socket.groupParticipantsAdd(groupJid, ['254700000001@s.whatsapp.net'])
await socket.groupParticipantsPromote(groupJid, ['254700000001@s.whatsapp.net'])
await socket.groupParticipantsDemote(groupJid, ['254700000001@s.whatsapp.net'])
```

Channel/newsletter operations also expose `channel*` aliases:

```js
await socket.sendChannelMessage(channelJid, { text: 'Channel update' })
await socket.channelUpdateName(channelJid, 'Eagle Updates')
await socket.channelUpdateDescription(channelJid, 'Release announcements')
await socket.channelFollow(channelJid)
await socket.channelMute(channelJid)
await socket.channelFetchMessages(channelJid, 20)
```

For an account where Meta AI is available, `sendMetaAIMessage` routes a prompt through the normal WhatsApp message flow. Pass the `@bot` JID from the Meta AI chat already present in your account; the helper does not discover or verify the contact:

```js
await socket.sendMetaAIMessage(metaAiJid, 'Summarize this text')
```

Meta AI can also join a group as a participant, the same way the phone's group-info "Add Meta AI" does. It joins under its bot identity (`META_AI_BOT_JID`, `867051314767696@bot`) — not its phone-number JID. The linked account generally needs to be a group admin, and availability is account/region gated by WhatsApp; a refusal comes back as a non-`'200'` status rather than a throw:

```js
const { status, added, alreadyMember } = await socket.addMetaAIToGroup(groupJid)
// status '200' = added, '409' = already a member, anything else = refused

const { removed } = await socket.removeMetaAIFromGroup(groupJid)
const present = await socket.isMetaAIInGroup(groupJid)
```

Note the group-info IQ omits the `@bot` participant from its participant list, so Meta AI never shows up in `groupMetadata().participants` even when it is in the group (the server-reported `size` still counts it). `isMetaAIInGroup` accounts for that hidden participant; for certainty, `addMetaAIToGroup()`'s `alreadyMember` (`'409'`) is the server's own answer.

Numeric channel and group IDs can be normalized explicitly:

```js
import { normalizeGroupJid, normalizeNewsletterJid } from '@lordeagle21/baileys'

const groupJid = normalizeGroupJid('120363000000000000')
const channelJid = normalizeNewsletterJid('120363322464215140')
```

### 7. Bot HTML Responses

The library can send bot-style HTML as a forwarded rich response. Rendering depends on the receiving WhatsApp client. Some clients show a Download tile even when the server accepts the message.

```js
await socket.sendHtml(jid, `
  <h1>Welcome</h1>
  <p>Your bot is online.</p>
  <a href="https://example.com">Open dashboard</a>
`)

// Or use the alias with a clearer bot-specific name
await socket.sendBotHtml(jid, '<strong>Live</strong> updates are enabled.')
```

Cards are sent with the `GenAIaeacdsnwHtmlPrimitive` primitive and the metadata normal/Business clients use to recognise a forwarded bot card (`deviceListMetadata`, `messageDisclaimerText`, `botResponseId`, `forwardedAiBotMessageInfo`, `botRenderingConfigMetadata`). The `unifiedResponse` JSON is ASCII-escaped before base64 encoding, so emoji and other Unicode inside the card cannot break the client-side parse. After sending the rich envelope, the library replays it as a type-14 edit so compatible clients render it immediately instead of showing a Download prompt. Disable the replay with `{ renderRichResponse: false }`.

Remote media referenced by `<img>`, `<video>`, or similar elements is downloaded (up to three files, 26 MB each) and sent as ordinary WhatsApp media messages; it is not embedded in the HTML card. Downloads are limited to public HTTP(S) hosts and supported media types. Set `{ resolveMedia: false }` to skip fetching; unresolved media URLs are sent as normal links. Set `{ stripUnverifiableMedia: false }` only to retain the original remote embeds.

Use `textOnly: true` for regular chats where the content should display directly. This converts HTML formatting and links to WhatsApp text, sends supported media separately, and skips the rich response and its edit replay.

```js
await socket.sendHtml(jid, '<h1>Backup done</h1><p>3 files uploaded.</p>', { textOnly: true })
```

If the WhatsApp server reports an error ACK for a rich card, the library can send a plain-text fallback. An accepted ACK does not indicate that the receiving client rendered the card:

```js
await socket.sendHtml(jid, '<h1>Backup done</h1><p>3 files uploaded.</p>', {
  fallbackText: 'Backup done — 3 files uploaded.', // optional override
  fallbackToText: true,                          // default: true
  fallbackTimeoutMs: 8000,                       // how long to wait for the ACK
  onRichResponseError: (code, key) => console.warn('card rejected', code)
})
```

Set `fallbackToText: false` to disable the fallback, or `fallbackText: false` to opt out for a single call. The bot JID used for the forwarded-bot marker defaults to the neutral `0@bot`; override it with `botJid: '867051314767696@bot'` or omit the marker with `botJid: false`.

Pass an object to supply trusted sources or multiple interactive tabs:

```js
await socket.sendHtml(jid, {
  html: '<h1>Dashboard</h1>',
  trustedSources: ['https://example.com']
})

await socket.sendRichHtml(jid, {
  title: 'Status',
  trustedSources: ['https://example.com'],
  tabs: [
    { id: 'summary', tab_header: 'Summary', html: '<p>All systems operational.</p>' },
    { id: 'metrics', tab_header: 'Metrics', html: '<p>Uptime: 99.9%</p>', url: 'https://example.com/metrics' }
  ]
})
```

`sendRichHtmlMessage` is an alias for `sendRichHtml`. Use `htmlToPlainText(html)` if you want to build the fallback yourself, and pass `primitive: 'FOAHtmlPrimitiveDemoDONOTUSE'` only if you explicitly need the legacy internal envelope.

#### Experimental: blue linked text (`linkedText`)

A normal text message can only auto-link a visible URL — `extendedTextMessage` has no inline-link entity. `linkedText` sends text with Markdown links through the same bot-forwarded AI rich-response envelope as the HTML cards, so the label renders as blue clickable text:

```js
await socket.sendMessage(jid, {
  linkedText: 'Visit [Example](https://example.com) for more info'
})
```

This is experimental and client-gated: Android renders the blue link, WhatsApp Web shows the raw Markdown (`[Example](https://example.com)`). Phone-test on your target clients before relying on it. The payload builder is also exported as `linkedTextToAIRichResponse(text)`; it requires at least one `[label](https://...)` Markdown link and rejects malformed URLs instead of sending a dead link.

### 8. Linked Devices

When `requestPairingCode()` generates a code, WhatsApp normally shows a "link a device" notification on the owner's phone. That notification is produced by WhatsApp's servers — a client library can only *request* it, via the `should_show_push_notification` flag on the `companion_hello` (pair-code) stage. It is requested by default:

```js
const socket = makeWASocket({
  auth: state,
  showPairingPushNotification: true, // default; set false to request no notification
})
```

The flag is deliberately **not** repeated on `companion_finish`. That stage is sent with exactly `jid` and `stage` — the same minimal payload upstream Baileys sends — so nothing outside the known-good schema can make the server drop the finish reply after the code has already been accepted on the phone.

Two things to keep in mind:

- The alert only fires for a **genuinely new** device. Reusing an existing auth folder means the server sees a reconnect of a known session, so no alert — test with a fresh folder to see it once.
- If the server-side alert is unreliable in your setup, you can have the bot send its own. The library reports every device change:

```js
// Fires when a device is paired to the account
socket.ev.on('devices.link', ([{ devices }]) => {
  console.log('New device linked:', devices)
  // e.g. notify the owner: await socket.sendMessage(ownerJid, { text: 'New device linked!' })
})

// Fires when a device is unlinked
socket.ev.on('devices.unlink', ([{ devices }]) => {
  console.log('Device unlinked:', devices)
})

// Any device list change
socket.ev.on('devices.update', ([{ tag, devices }]) => {
  console.log(`Device list ${tag}:`, devices)
})

// Or poll the current linked device list on demand
const devices = await socket.getLinkedDevices()
console.log(devices.map(d => d.id))
```

### 8. Pairing Code

Connect without scanning a QR code using an 8-character pairing code:

```js
const socket = makeWASocket({
  auth: state,
})

const code = await socket.requestPairingCode('254700000000')
console.log(`Pairing code: ${code}`)
```

`requestPairingCode` can be called immediately after `makeWASocket` — even before the WebSocket is open. It waits for the connection, then sends the pairing handshake once the server is ready, so bots no longer need a manual delay or `waitForSocketOpen`.

The code comes from the per-call argument or `pairingCode` in the socket config, in that order. If neither is provided, `requestPairingCode` generates a fresh secure 8-character code for that request. Passing a custom code remains supported:

```js
const code = await socket.requestPairingCode('254700000000', 'ABCDEFGH')
```

Pairing codes must be exactly 8 characters drawn from `123456789ABCDEFGHJKLMNPQRSTVWXYZ` (Crockford base32 — no `0`, `I`, `O` or `U`). The key is derived with PBKDF2 over the exact string, so a character the phone reinterprets produces a different key on each side and the link silently never completes; `normalizePairingCode` rejects anything outside that set rather than letting it fail later.

Phone numbers may also be passed in international format with a leading `+` or separators. Pairing codes are stored and returned in their raw 8-character form; formatted values such as `ABCD-EFGH` are normalized before use, so keep the raw code for retries and add a separator only when displaying it. Do not use a permanent shared pairing code in production.

### Albums and newer WhatsApp identifiers

Send a native WhatsApp media album by passing at least two image or video items. The library sends the album parent first and associates each media message with it using WhatsApp's `MEDIA_ALBUM` message association:

```js
const result = await socket.sendAlbum(jid, [
  { image: firstImageBuffer, caption: 'First photo' },
  { image: secondImageBuffer },
  { video: shortVideoBuffer, mimetype: 'video/mp4' },
])
console.log(result.album.key.id, result.messages.length)
```

Username lookup and LID/phone-number mapping are supported. WhatsApp's newer Business-Scoped User IDs (BSUIDs) and Group Message History are not yet exposed as complete linked-device APIs by upstream Baileys, so this fork does not guess a wire format for them. They should be added only after the corresponding Web protocol flow is verified.

### Audio and video calls

The socket supports creating WhatsApp audio or video call links and receiving call signaling updates:

```js
const audioLink = await socket.createCallLink('audio')
const videoLink = await socket.createCallLink('video')

socket.ev.on('call', ([call]) => {
  console.log(call.status, call.isVideo ? 'video' : 'audio', call.id)
})
```

This library does not terminate live call media. Audio/video transport requires a WebRTC implementation with ICE, DTLS, SRTP, device capture, codecs, and WhatsApp's current call signaling flow. The current upstream Baileys project exposes call-link and signaling support but does not provide that media engine, so adding a fake `startCall()` method would not produce a working call.

### Production message storage

For production deployments, configure `getMessage` with durable message storage. WhatsApp may request a message again after the in-memory retry cache has expired or after the process restarts; without the original message, Baileys cannot re-encrypt and resend it. The built-in in-memory store is useful for development, while a database-backed store should be used for long-running bots.

```js
const socket = makeWASocket({
  auth: state,
  getMessage: async key => messageStore.get(key.remoteJid, key.id),
})
```

Multi-file auth writes use per-file locks and atomic temporary-file replacement, so an interrupted write does not leave the active credential file partially written. For multi-process deployments, prefer the SQLite or another transactional auth store.

### 9. JID Normalization & Aliases

Normalize phone numbers and set local aliases:

```js
const socket = makeWASocket({
  auth: state,
  jidAliases: {
    support: '+254 700 000 001',
  },
})

await socket.sendMessage('support', { text: 'Hello support!' })
await socket.sendMessage('+254 700 000 002', { text: 'Hello!' })
```

## HTML → WhatsApp text

WhatsApp has no HTML renderer, so `sendHtml` alone leaves remote clients with
raw tags. Use `htmlToWhatsAppText` to convert a fragment into real WhatsApp
formatting (`*bold*`, `_italic_`, `~strike~`, `` `code` ``, fenced blocks,
`> ` quotes, numbered/bulleted lists):

```js
import { htmlToWhatsAppText } from '@lordeagle21/baileys'

const text = htmlToWhatsAppText(
  '<h2>Status</h2><ul><li>OK</li><li>Latency: <b>12 ms</b></li></ul>'
)
await sock.sendMessage(jid, { text })
// *Status*
// • OK
// • Latency: *12 ms*
```

What it handles:

| Input | Output |
|---|---|
| `<b><b>x</b></b>` | `*x*` (nested identical markers are collapsed) |
| `<ol start="5"><li>five</li>` | `5. five` |
| `<ol><li>a<ul><li>b</li></ul></li><li>c</li></ol>` | `1. a` / `• b` / `2. c` |
| `<a href="url"><img src="img"></a>` | `img (url)` |
| `<details><summary>Q</summary>A</details>` | `Q` / `A` |
| `<dl><dt>T</dt><dd>D</dd></dl>` | `T` / `• D` |
| `total * of 5` | stray marker escaped so it can't swallow the message |
| `<pre><code>…</code></pre>` | fenced ```` ``` ```` block |
| `snake_case` | left alone (no accidental italics) |

Options:

```js
htmlToWhatsAppText(html, { maxLength: 2000 })   // truncate with ellipsis
htmlToWhatsAppText(html, { keepMedia: 'drop' }) // remove media URLs entirely
```

`stripUnverifiableMedia(html)` removes remote `<img>`/`<video>` references
that would otherwise show "Can't verify the security of this media", keeping
only inline `data:` URIs. `extractRemoteMedia(html)` returns the removed URLs
so you can send them as native media instead; `htmlTrustedHosts(html, extra)`
builds the `trusted_sources` list and now accepts bare hostnames in `extra`.

## Contacts, blocklist, pins, and view-once media

```js
// Single-number existence check
const { jid, exists } = await socket.checkNumber('+254 700 000 000')

// Block / unblock with automatic LID <-> PN resolution
await socket.blockContact(jid)
await socket.unblockContact(jid)
console.log(await socket.fetchBlocklist())

// Pin / unpin a chat (app-state)
await socket.pinChat(jid, true)
await socket.pinChat(jid, false)

// Archive, mute, mark read, clear, or delete a chat
await socket.archiveChat(jid)
await socket.unarchiveChat(jid)
await socket.muteChat(jid, Math.floor(Date.now() / 1000) + 8 * 60 * 60)
await socket.unmuteChat(jid)
await socket.markChatRead(jid)
await socket.markChatUnread(jid)
await socket.clearChat(jid)
await socket.deleteChat(jid)

// Set the app theme or a per-chat theme/wallpaper
await socket.setAppTheme('dark') // 'system' | 'light' | 'dark'
await socket.setChatTheme(jid, 'chat-theme-id', 'color-scheme-id')
await socket.clearChatTheme(jid)
await socket.setChatWallpaper(jid, 1, { doodle: true })
await socket.clearChatWallpaper(jid)

// Observe incoming view-once messages without exposing their media payload.
const stopWatchingViewOnce = socket.onViewOnceMessage(metadata => {
  console.log(metadata.chatJid, metadata.mediaType, metadata.messageId)
})

// Pin a message in a chat
await socket.sendMessage(jid, {
  pin: message.key,
  type: 1,       // 1 = pin for 24h, 2 = 72h, 3 = keep
  time: 86400,
})

// Download a view-once image/video/audio/sticker/document while its
// mediaKey/directPath are still available in the received message.
const buffer = await socket.downloadViewOnce(viewOnceMessage)
```

Server-side recovery of a view-once item after the media was consumed or expired is not implemented: it needs a verified re-request flow, not a guessed stanza. Persist messages/media if you need them later.

## GraphQL, Privacy, Interop & USync protocols

`makeWASocket` now includes the MEX / GraphQL, privacy, interop, and extended USync layers (also available via `makeGraphQLSocket`, `makePrivacySocket`, `makeInteropSocket`, `makePasskeySocket`):

```js
// MEX GraphQL over w:mex IQs, plus WWW / Facebook / Wamo HTTPS GraphQL
const settings = await socket.executeWMexQuery(variables, queryId, 'xwa2_fetch_wa_users')
await socket.executeWamoGraphQL(docId, variables, null)
socket.setWamoAuth({ accessToken: '...' }, 'wamo.whatsapp.net')

// Privacy: legacy app-state helpers plus MEX-backed variants
console.log(await socket.getPrivacy())
await socket.setPrivacy({ readreceipts: 'none', profilepic: 'contacts' })
await socket.getPrivacySettings(jid)
await socket.setPrivacySetting('LAST_SEEN', 'CONTACTS')

// Interop (third-party integrators)
console.log(await socket.fetchIntegrators())
await socket.optInIntegrators([/* integrator ids */])

// Extended USync protocols
import { USyncQuery, USyncBusinessProtocol, USyncPictureProtocol, USyncTextStatusProtocol, USyncSidelistProtocol, USyncFeatureProtocol } from '@lordeagle21/baileys'
const result = await new USyncQuery()
  .withBusinessProtocol()
  .withPictureProtocol('image')
  .withTextStatusProtocol()
  .withSidelistProtocol()
  .withFeatureProtocol(['encrypt_v2'])
  .withUser(jid)
  .query(sock)
```

## Raw proto, `sendRichMessage` & passkeys

```js
// Send an already-built proto.Message (object or encoded bytes) as-is
await socket.sendRawProto(jid, proto.Message.encode({ conversation: 'hi' }).finish())
await socket.sendMessage(jid, { rawProto: { conversation: 'hi' } })

// Rich messages: HTML/tabs or GenAI rich response content
await socket.sendRichMessage(jid, '<b>Hello</b>')
await socket.sendRichMessage(jid, { text: 'Pick one', buttons: [{ id: 'yes', text: 'Yes' }] })

// Passkeys (challenge → external WebAuthn authenticator → submit)
const { step, challenge } = await socket.registerPasskey({ flow: 'account' })
const status = await socket.getPasskeyStatus({ flow: 'payments' })
const payment = await socket.payWithPasskey({ /* payment payload */ })
```

`registerPasskey` and `payWithPasskey` never fabricate WebAuthn signatures — they return the server challenge and submit assertions supplied by the caller. `relayMessage` accepts both `protected` and `isProtected` as aliases for secret-message delivery.

## Protocol-gated features

Reporting-token helpers (`getMessageReportingToken`, `shouldIncludeReportingToken`) are included, but a full `reportSpam` action is not: no verified IQ shape was available in this fork's captures. Channel scheduled posts, channel poll votes, channel view receipts, Close Friends list management, and sticker save app-state patches are also intentionally omitted rather than guessed. If you have a packet capture from a real client for any of these, they can be added without inventing wire formats.

## Development checks

```sh
npm run lint
npm test
npm run smoke
npm run test:release
```

## License

MIT License. Copyright (c) Lord Eagle.
