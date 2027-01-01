import assert from 'node:assert/strict';
import {
  containsViewOnceWrapper,
  getViewOnceLeafMediaType,
  normalizeMessageContent,
  downloadViewOnceMessage
} from '../lib/Utils/messages.js';

const key = { remoteJid: '123@g.us', id: 'VONCE1', fromMe: false, participant: '456@s.whatsapp.net' };
const media = { viewOnce: true, directPath: '/mms/image/xyz', mediaKey: Buffer.alloc(32), mimetype: 'image/jpeg' };

// 1. Simple viewOnceMessage wrapper
const simple = {
  key,
  message: { viewOnceMessage: { message: { imageMessage: { ...media } } } }
};
assert.equal(containsViewOnceWrapper(simple.message), true);
assert.equal(getViewOnceLeafMediaType(simple.message), 'imageMessage');

// 2. Nested viewOnceMessageV2 inside an ephemeral wrapper (current client shape)
const nested = {
  key,
  message: {
    ephemeralMessage: {
      message: {
        viewOnceMessageV2: {
          message: {
            imageMessage: { ...media, directPath: '/mms/image/deep' }
          }
        }
      }
    }
  }
};
assert.equal(containsViewOnceWrapper(nested.message), true);
assert.equal(getViewOnceLeafMediaType(nested.message), 'imageMessage');
const unwrapped = normalizeMessageContent(nested.message);
assert.equal(unwrapped.imageMessage.directPath, '/mms/image/deep');
assert.equal(unwrapped.imageMessage.viewOnce, true);

// 3. V2Extension with nested video
const v2ext = {
  key,
  message: {
    viewOnceMessageV2Extension: {
      message: { videoMessage: { ...media, viewOnce: true } }
    }
  }
};
assert.equal(containsViewOnceWrapper(v2ext.message), true);
assert.equal(getViewOnceLeafMediaType(v2ext.message), 'videoMessage');

// 4. Deeply nested document-with-caption inside viewOnce
const doc = {
  key,
  message: {
    viewOnceMessage: {
      message: {
        documentWithCaptionMessage: {
          message: { documentMessage: { ...media, viewOnce: true } }
        }
      }
    }
  }
};
assert.equal(getViewOnceLeafMediaType(doc.message), 'documentMessage');

// 5. Non view-once messages are rejected
const ordinary = { key, message: { imageMessage: { ...media } } };
assert.equal(containsViewOnceWrapper(ordinary.message), false);

await assert.rejects(
  () => downloadViewOnceMessage(ordinary, 'buffer', {}, { logger: console }),
  /not a view-once message/
);

// 6. View-once with no media leaf is rejected with a clear error
const emptyViewOnce = { key, message: { viewOnceMessage: { message: {} } } };
await assert.rejects(
  () => downloadViewOnceMessage(emptyViewOnce, 'buffer', {}, { logger: console }),
  /no downloadable media content/
);

// 7. downloadMediaMessage derives a url from directPath when url is missing,
// which is the current WhatsApp cloud-media shape that caused path failures.
const mediaMsg = {
  key,
  message: { viewOnceMessage: { message: { imageMessage: { ...media, url: undefined } } } }
};
let reachedDownloader = false;
const ctx = {
  logger: { info() {}, warn() {}, error() {}, debug() {}, trace() {} },
  reuploadRequest: async () => mediaMsg
};
try {
  await downloadViewOnceMessage(mediaMsg, 'buffer', { host: 'mmg.whatsapp.net' }, ctx);
  reachedDownloader = true;
} catch (err) {
  // Network failure is expected offline; reaching the guard-cleared stage is
  // what we assert. A guard failure would be a Boom with our exact messages.
  reachedDownloader = !/not a view-once message|no downloadable media content/.test(err?.message || '');
}
assert.ok(reachedDownloader, 'should pass view-once guards and reach the media downloader');

// 8. Text view-once (WhatsApp's newer text-as-view-once) -------------------
// A bare `conversation` has no viewOnce flag of its own; the wrapper carries it.
const textViewOnce = {
  key,
  message: { viewOnceMessageV2: { message: { conversation: 'secret text' } } }
};
assert.equal(containsViewOnceWrapper(textViewOnce.message), true);
assert.equal(getViewOnceLeafMediaType(textViewOnce.message), 'conversation');

const textUnwrapped = normalizeMessageContent(textViewOnce.message);
assert.equal(textUnwrapped.conversation, 'secret text');

// extendedTextMessage form
const extendedTextViewOnce = {
  key,
  message: {
    ephemeralMessage: {
      message: { viewOnceMessage: { message: { extendedTextMessage: { text: 'extended secret' } } } }
    }
  }
};
assert.equal(containsViewOnceWrapper(extendedTextViewOnce.message), true);
assert.equal(getViewOnceLeafMediaType(extendedTextViewOnce.message), 'extendedTextMessage');
assert.equal(normalizeMessageContent(extendedTextViewOnce.message).extendedTextMessage.text, 'extended secret');

// Text view-once must not be treated as downloadable media
await assert.rejects(
  () => downloadViewOnceMessage(textViewOnce, 'buffer', {}, { logger: console }),
  /text view-once messages have no media to download/
);
await assert.rejects(
  () => downloadViewOnceMessage(extendedTextViewOnce, 'buffer', {}, { logger: console }),
  /text view-once messages have no media to download/
);

// A plain (non-view-once) conversation is still not a view-once message
const plainText = { key, message: { conversation: 'just text' } };
assert.equal(containsViewOnceWrapper(plainText.message), false);

console.log('View-once compatibility tests passed.');
