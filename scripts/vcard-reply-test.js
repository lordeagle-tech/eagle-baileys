import assert from 'node:assert/strict';
import { proto } from '../WAProto/compiler.js';
import makeWASocket from '../lib/index.js';
import { fetchProfilePictureBuffer, sendVcardReply, vcardQuotedContextInfo } from '../lib/Utils/rich-reply.js';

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

// --- vcardQuotedContextInfo shape -------------------------------------------
const ctx = vcardQuotedContextInfo({ cardName: 'ZYNEX-MD', mentions: ['254700000001@s.whatsapp.net'] });
assert.deepEqual(ctx.mentionedJid, ['254700000001@s.whatsapp.net']);
assert.equal(ctx.participant, '0@s.whatsapp.net');
assert.equal(ctx.remoteJid, 'status@broadcast');
assert.equal(ctx.stanzaId, undefined, 'no invented stanzaId for the fake contact');
assert.equal(ctx.quotedMessage.contactMessage.sendEphemeral, true);
assert.match(ctx.quotedMessage.contactMessage.vcard, /waid=13135550002/);
assert.equal(ctx.quotedMessage.contactMessage.displayName, '🪸 ZYNEX-MD');

// participant/remoteJid can be omitted
const bare = vcardQuotedContextInfo({ cardName: 'X', participant: null, remoteJid: null });
assert.equal('participant' in bare, false);
assert.equal('remoteJid' in bare, false);

// --- fetchProfilePictureBuffer falls back preview -> image -------------------
const calls = [];
const fakeSock = {
  async profilePictureUrl(jid, type) {
    calls.push([jid, type]);
    if (type === 'preview') throw new Error('no preview');
    return 'https://cdn.example/pic.jpg';
  }
};
const originalFetch = globalThis.fetch;
let fetchedUrl;
globalThis.fetch = async url => {
  fetchedUrl = url;
  return { ok: true, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer };
};
const buf = await fetchProfilePictureBuffer(fakeSock, '254700000001@s.whatsapp.net');
assert.deepEqual([...buf], [1, 2, 3]);
assert.equal(fetchedUrl, 'https://cdn.example/pic.jpg');
assert.deepEqual(calls, [
  ['254700000001@s.whatsapp.net', 'preview'],
  ['254700000001@s.whatsapp.net', 'image']
]);

// Oversized images are rejected
globalThis.fetch = async () => ({ ok: true, arrayBuffer: async () => new Uint8Array(200 * 1024).buffer });
const tooBig = await fetchProfilePictureBuffer(fakeSock, '254700000001@s.whatsapp.net');
assert.equal(tooBig, undefined);

// No profilePictureUrl capability -> undefined, no throw
assert.equal(await fetchProfilePictureBuffer({}, '254700000001@s.whatsapp.net'), undefined);

// --- sendVcardReply resolves the sender's avatar ---------------------------
const relays = [];
const replySock = {
  user: { id: '1@s.whatsapp.net' },
  waUploadToServer: async () => ({ mediaUrl: 'https://mmg/x', directPath: '/mms/x' }),
  async profilePictureUrl() {
    return 'https://cdn.example/avatar.jpg';
  },
  async relayMessage(jid, message, opts) {
    relays.push({ jid, message, opts });
    return opts.messageId;
  }
};
globalThis.fetch = async () => ({ ok: true, arrayBuffer: async () => new Uint8Array([9, 9]).buffer });

const prepared = [];
const result = await sendVcardReply(replySock, '123@g.us', 'Hello from the bot', {
  cardName: 'ZYNEX-MD',
  senderJid: '254700000001@s.whatsapp.net',
  prepareWAMessageMedia: async content => {
    prepared.push(content);
    return { documentMessage: { url: 'https://mmg/x', directPath: '/mms/x', mediaKey: new Uint8Array(32) } };
  },
  generateWAMessageFromContent: (jid, message) => ({
    key: { id: 'GENERATED1', remoteJid: jid, fromMe: true }, message
  })
});

assert.ok(result.key.id, 'returns a message key');
assert.equal(relays.length, 1);
const sentDoc = relays[0].message.documentMessage;
assert.equal(sentDoc.caption, 'Hello from the bot');
assert.equal(sentDoc.fileLength, 99999999999999);
// The resolved avatar became the document thumbnail
assert.deepEqual([...sentDoc.jpegThumbnail], [9, 9]);
assert.equal(sentDoc.contextInfo.participant, '0@s.whatsapp.net');
assert.equal(sentDoc.contextInfo.remoteJid, 'status@broadcast');
assert.deepEqual(sentDoc.contextInfo.mentionedJid, ['254700000001@s.whatsapp.net']);
assert.equal(sentDoc.contextInfo.quotedMessage.contactMessage.displayName, '🪸 ZYNEX-MD');

// Default document body when none supplied
assert.equal(prepared[0].mimetype, 'image/png');
assert.equal(prepared[0].fileName, 'ZYNEX-MD');

// --- Explicit thumbnail wins over avatar resolution -----------------------
globalThis.fetch = async () => {
  throw new Error('avatar should not be fetched when a thumbnail is supplied');
};
const explicit = [];
await sendVcardReply(
  { ...replySock, async relayMessage(jid, message) { explicit.push(message); return 'id'; } },
  '123@g.us',
  'text',
  {
    senderJid: '254700000001@s.whatsapp.net',
    thumbnail: new Uint8Array([7]),
    prepareWAMessageMedia: async () => ({ documentMessage: { url: 'u', directPath: '/p', mediaKey: new Uint8Array(32) } }),
    generateWAMessageFromContent: (jid, message, opts) => ({ key: { id: opts.messageId, remoteJid: jid }, message })
  }
);
assert.deepEqual([...explicit[0].documentMessage.jpegThumbnail], [7]);

// --- resolveAvatar:false skips fetching -----------------------------------
const skippedFetch = [];
globalThis.fetch = async u => { skippedFetch.push(u); throw new Error('no fetch'); };
const noAvatar = [];
await sendVcardReply(
  { ...replySock, async relayMessage(jid, message) { noAvatar.push(message); return 'id'; } },
  '123@g.us',
  'text',
  {
    senderJid: '254700000001@s.whatsapp.net',
    resolveAvatar: false,
    prepareWAMessageMedia: async () => ({ documentMessage: { url: 'u', directPath: '/p', mediaKey: new Uint8Array(32) } }),
    generateWAMessageFromContent: (jid, message, opts) => ({ key: { id: opts.messageId, remoteJid: jid }, message })
  }
);
assert.equal(skippedFetch.length, 0);
assert.equal(noAvatar[0].documentMessage.jpegThumbnail, undefined);

// --- The built message survives protobuf encoding ------------------------
const encoded = proto.Message.encode(relays[0].message).finish();
assert.ok(encoded.length > 0);

globalThis.fetch = originalFetch;
await sock.end();
console.log('Vcard reply tests passed.');
