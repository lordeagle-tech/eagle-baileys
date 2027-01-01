import assert from 'node:assert/strict';
import { proto } from '../WAProto/compiler.js';
import makeWASocket from '../lib/index.js';
import {
  extractAudioSticker,
  isAudioStickerMessage,
  prepareAudioStickerMessage
} from '../lib/Utils/messages.js';

const logger = (() => {
  const l = { level: 'silent', info() {}, warn() {}, error() {}, debug() {}, trace() {}, fatal() {} };
  l.child = () => l;
  return l;
})();

const sock = makeWASocket({
  auth: {
    creds: { me: { id: '1@s.whatsapp.net' }, registered: true },
    keys: { get: async () => ({}), set: async () => ({}) }
  },
  logger,
  autoReconnect: false,
  versionReady: new Promise(() => {})
});

const uploadedSticker = {
  url: 'https://mmg/sticker', directPath: '/mms/sticker', mediaKey: new Uint8Array(32),
  fileSha256: new Uint8Array(32), fileEncSha256: new Uint8Array(32), fileLength: 1234, mimetype: 'image/webp'
};
const uploadedAudio = {
  url: 'https://mmg/audio', directPath: '/mms/audio', mediaKey: new Uint8Array(32),
  fileSha256: new Uint8Array(32), fileEncSha256: new Uint8Array(32), fileLength: 5678, mimetype: 'audio/ogg; codecs=opus'
};

// --- receive side -----------------------------------------------------------
const incoming = {
  key: { remoteJid: '123@g.us', id: 'AS1', fromMe: false },
  message: { stickerMessage: { ...uploadedSticker, isAnimated: false, emojis: ['😀'], audioMessage: uploadedAudio } }
};
assert.equal(isAudioStickerMessage(incoming), true);

const parts = extractAudioSticker(incoming);
assert.ok(parts, 'extracts parts');
assert.equal(parts.sticker.directPath, '/mms/sticker');
assert.equal(parts.audio.directPath, '/mms/audio');
assert.equal(parts.isAnimated, false);
assert.deepEqual(parts.emojis, ['😀']);

// Wrapped audio-sticker
const wrapped = {
  key: { remoteJid: '123@g.us', id: 'AS2', fromMe: false },
  message: { ephemeralMessage: { message: { stickerMessage: { ...uploadedSticker, audioMessage: uploadedAudio } } } }
};
assert.equal(isAudioStickerMessage(wrapped), true);
assert.ok(extractAudioSticker(wrapped));

// Plain sticker is not an audio sticker
const plainSticker = {
  key: { remoteJid: '123@g.us', id: 'S1', fromMe: false },
  message: { stickerMessage: { ...uploadedSticker } }
};
assert.equal(isAudioStickerMessage(plainSticker), false);
assert.equal(extractAudioSticker(plainSticker), undefined);

// --- send side: already-uploaded sticker is NOT re-uploaded ---------------
let uploadCalls = 0;
const options = {
  upload: async () => {
    uploadCalls += 1;
    return { mediaUrl: 'https://mmg/uploaded', directPath: '/mms/uploaded' };
  }
};

const sent = await prepareAudioStickerMessage({
  sticker: { ...uploadedSticker },
  audio: { ...uploadedAudio }
}, options);

assert.equal(uploadCalls, 0, 'pre-uploaded sticker and audio are reused, not re-uploaded');
assert.equal(sent.audioStickerMessage.message.stickerMessage.directPath, '/mms/sticker');
assert.equal(sent.audioStickerMessage.message.stickerMessage.audioMessage.directPath, '/mms/audio');
assert.ok(sent.messageContextInfo.messageSecret, 'message secret generated');

// Reusing an incoming stickerMessage object works too (common bot pattern)
uploadCalls = 0;
const reused = await prepareAudioStickerMessage({
  stickerMessage: { ...uploadedSticker },
  audioMessage: { ...uploadedAudio },
  emojis: ['🔥']
}, options);
assert.equal(uploadCalls, 0);
assert.deepEqual(reused.audioStickerMessage.message.stickerMessage.emojis, ['🔥']);

// --- send side: buffers still get uploaded --------------------------------
uploadCalls = 0;
let uploadedMimetypes = [];
const bufferOptions = {
  upload: async (path, meta) => {
    uploadCalls += 1;
    uploadedMimetypes.push(meta.mediaType);
    return { mediaUrl: `https://mmg/${meta.mediaType}`, directPath: `/mms/${meta.mediaType}` };
  }
};
const webp = Buffer.concat([
  Buffer.from('RIFF', 'latin1'), Buffer.from([18, 0, 0, 0]), Buffer.from('WEBPVP8X', 'latin1'), Buffer.alloc(10)
]);
const fromBuffers = await prepareAudioStickerMessage({
  sticker: webp,
  audio: Buffer.from('fake-ogg-audio')
}, bufferOptions);
assert.equal(uploadCalls, 2, 'sticker and audio both uploaded');
assert.ok(uploadedMimetypes.includes('sticker'));
assert.ok(uploadedMimetypes.includes('audio'));
assert.ok(fromBuffers.stickerMessage.audioMessage, 'audio attached to sticker');

// --- validation ------------------------------------------------------------
await assert.rejects(
  () => prepareAudioStickerMessage({ audio: uploadedAudio }, options),
  /require a sticker image/
);
await assert.rejects(
  () => prepareAudioStickerMessage({ sticker: uploadedSticker }, options),
  /require audio/
);
// A partial audio stub (path but no mediaKey) is rejected up front rather
// than being fed into the uploader and crashing there.
await assert.rejects(
  () => prepareAudioStickerMessage({ sticker: uploadedSticker, audio: { directPath: '/x' } }, options),
  /must be a Buffer, path, or a fully uploaded audioMessage/
);

// --- encoding survives protobuf -------------------------------------------
const enc = proto.Message.encode({ audioStickerMessage: { message: { stickerMessage: sent.audioStickerMessage.message.stickerMessage } } }).finish();
assert.ok(enc.length > 0);

await sock.end();
console.log('Audio sticker tests passed.');
