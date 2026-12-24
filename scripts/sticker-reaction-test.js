import assert from 'node:assert/strict';
import { proto } from '../WAProto/compiler.js';
import { buildStickerReaction, generateWAMessageContent, getContentType, isAnimatedWebp, isWebp, MAX_STICKER_REACTIONS, prepareStickerReactionSticker } from '../lib/index.js';
import { DEFAULT_CONNECTION_CONFIG } from '../lib/index.js';
import { makeMessagesSocket } from '../lib/Socket/messages-send.js';

const makeWebp = ({ animated = false } = {}) => {
  const chunk = (id, payload) => {
    const buf = Buffer.alloc(8 + payload.length + (payload.length % 2));
    buf.write(id, 0, 'latin1');
    buf.writeUInt32LE(payload.length, 4);
    payload.copy(buf, 8);
    return buf;
  };
  const vp8x = Buffer.alloc(10);
  if (animated) vp8x[0] = 0x02;
  const chunks = [chunk('VP8X', vp8x)];
  if (animated) chunks.push(chunk('ANIM', Buffer.alloc(6)));
  const body = Buffer.concat([Buffer.from('WEBP', 'latin1'), ...chunks]);
  const riff = Buffer.alloc(8);
  riff.write('RIFF', 0, 'latin1');
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
};

const staticWebp = makeWebp();
const animatedWebp = makeWebp({ animated: true });
assert.equal(isWebp(staticWebp), true);
assert.equal(isWebp(animatedWebp), true);
assert.equal(isWebp(Buffer.from('not a webp at all')), false);
assert.equal(isAnimatedWebp(staticWebp), false);
assert.equal(isAnimatedWebp(animatedWebp), true);
assert.equal(isAnimatedWebp(Buffer.from('GIF89a')), false);
assert.equal(MAX_STICKER_REACTIONS, 30);

const uploads = [];
const upload = async (filePath, opts) => {
  uploads.push(opts.mediaType);
  return { mediaUrl: 'https://example.invalid/sticker.webp', directPath: '/sticker.webp' };
};
const logger = {
  debug: () => {},
  warn: () => {},
  info: () => {},
  error: () => {},
  trace: () => {},
  child() { return this; }
};

const key = {
  remoteJid: '254700000000@g.us',
  fromMe: true,
  id: 'TARGET_MESSAGE_ID',
  participant: '254711111111@s.whatsapp.net'
};

const preparedStatic = await prepareStickerReactionSticker(staticWebp, { upload, logger });
assert.equal(preparedStatic.mimetype, 'image/webp');
assert.equal(preparedStatic.isAnimated, false);
assert.ok(preparedStatic.mediaKey?.length);
assert.equal(uploads.length, 1, 'first sticker must be uploaded');

const cachedStatic = await prepareStickerReactionSticker(staticWebp, { upload, logger });
assert.deepEqual(cachedStatic.mediaKey, preparedStatic.mediaKey, 'same buffer must reuse the uploaded sticker');
assert.equal(uploads.length, 1, 'cache hit must not upload again');

const overridden = await prepareStickerReactionSticker(staticWebp, { upload, logger, animated: true });
assert.equal(overridden.isAnimated, true);
assert.deepEqual(overridden.mediaKey, preparedStatic.mediaKey);

const preparedAnimated = await prepareStickerReactionSticker(animatedWebp, { upload, logger });
assert.equal(preparedAnimated.isAnimated, true, 'animated webp must stay animated');
assert.equal(uploads.length, 2);

const uploaded = await prepareStickerReactionSticker({ ...preparedAnimated }, { logger });
assert.equal(uploaded.isAnimated, true);
assert.equal(uploads.length, 2, 'already uploaded stickers must not be uploaded again');

const reaction = buildStickerReaction(preparedAnimated, key);
assert.equal(getContentType(reaction), 'stickerMessage');
assert.equal(reaction.messageContextInfo.messageAssociation.associationType, proto.MessageAssociation.AssociationType.STICKER_ANNOTATION);
assert.equal(reaction.messageContextInfo.messageAssociation.parentMessageKey.remoteJid, key.remoteJid);
assert.equal(reaction.messageContextInfo.messageAssociation.parentMessageKey.fromMe, true);
assert.equal(reaction.messageContextInfo.messageAssociation.parentMessageKey.id, key.id);
assert.equal(reaction.messageContextInfo.messageAssociation.parentMessageKey.participant, key.participant);
assert.equal(reaction.stickerMessage.isAnimated, true);

const encoded = proto.Message.encode(proto.Message.create(reaction)).finish();
const decoded = proto.Message.decode(encoded);
assert.equal(decoded.messageContextInfo.messageAssociation.associationType, 11);
assert.equal(decoded.messageContextInfo.messageAssociation.parentMessageKey.id, key.id);
assert.equal(decoded.stickerMessage.directPath, '/sticker.webp');

// sendMessage({ react: { key, sticker } }) builds the same sticker annotation
const generated = await generateWAMessageContent({ react: { key, sticker: animatedWebp } }, { upload, logger });
assert.equal(getContentType(generated), 'stickerMessage');
assert.equal(generated.messageContextInfo.messageAssociation.associationType, 11);
assert.equal(generated.messageContextInfo.messageAssociation.parentMessageKey.id, key.id);
assert.equal(generated.stickerMessage.isAnimated, true);

// emoji reactions remain unchanged
const emoji = await generateWAMessageContent({ react: { key, text: '🔥' } }, { upload, logger });
assert.equal(emoji.reactionMessage.text, '🔥');
assert.equal(emoji.reactionMessage.senderTimestampMs > 0, true);
assert.equal(emoji.messageContextInfo, undefined);

assert.throws(() => buildStickerReaction(preparedStatic, { id: 'X' }), /needs the key/);
assert.throws(() => buildStickerReaction({ mediaKey: Buffer.from('a') }, key), /needs an uploaded sticker/);
await assert.rejects(() => prepareStickerReactionSticker(null, { upload, logger }), /needs a sticker/);

const sock = makeMessagesSocket({
  ...DEFAULT_CONNECTION_CONFIG,
  auth: {
    creds: {
      noiseKey: { public: new Uint8Array(32), private: new Uint8Array(32) },
      pairingEphemeralKeyPair: { public: new Uint8Array(32), private: new Uint8Array(32) },
      signedIdentityKey: { public: new Uint8Array(32), private: new Uint8Array(32) },
      signedPreKey: { keyId: 1, keyPair: { public: new Uint8Array(32), private: new Uint8Array(32) } },
      registrationId: 1,
      advSecretKey: 'abc',
      nextPreKeyId: 1,
      firstUnuploadedPreKeyId: 1,
      accountSettings: { unarchiveChats: false }
    },
    keys: {
      get: async () => ({}),
      set: async () => ({}),
      transaction: async cb => cb()
    }
  },
  logger,
  versionReady: new Promise(() => {})
});
try {
  assert.equal(typeof sock.sendStickerReaction, 'function');
  await assert.rejects(() => sock.sendStickerReaction(undefined, staticWebp), /requires the key/);
  await assert.rejects(() => sock.sendStickerReaction(key, []), /needs at least one sticker/);
  await assert.rejects(() => sock.sendStickerReaction('254700000000@s.whatsapp.net', key, []), /needs at least one sticker/);
} finally {
  await sock.end();
}

console.log('Sticker reaction tests passed.');
