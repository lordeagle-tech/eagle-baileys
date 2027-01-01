import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { buildAckStanza } from '../lib/Utils/stanza-ack.js';
import {
  getMediaKeys,
  toBuffer,
  getUrlFromDirectPath,
  DEF_MEDIA_HOST
} from '../lib/Utils/messages-media.js';

// --- buildAckStanza guards -------------------------------------------------
const ack = buildAckStanza({ tag: 'message', attrs: { id: 'ABC', from: '1@s.whatsapp.net' } }, null, '2@s.whatsapp.net');
assert.equal(ack.attrs.id, 'ABC');
assert.equal(ack.attrs.to, '1@s.whatsapp.net');
assert.equal(ack.attrs.from, '2@s.whatsapp.net');
assert.equal(ack.attrs.class, 'message');

// Error code is stringified
assert.equal(buildAckStanza({ tag: 'receipt', attrs: { id: 'X', from: 'y' } }, 500).attrs.error, '500');

// Missing id or from must throw, not emit a malformed stanza
assert.throws(() => buildAckStanza({ tag: 'message', attrs: { from: '1@s.whatsapp.net' } }), /without id\/from/);
assert.throws(() => buildAckStanza({ tag: 'message', attrs: { id: 'A' } }), /without id\/from/);
assert.throws(() => buildAckStanza({ tag: 'message' }), /without id\/from/);
assert.throws(() => buildAckStanza(null), /without id\/from/);

// Non-message tags omit the from attr when meId is absent
const receiptAck = buildAckStanza({ tag: 'receipt', attrs: { id: 'R', from: 'z' } });
assert.equal(receiptAck.attrs.from, undefined);

// --- toBuffer always releases the stream -----------------------------------
class TrackingStream extends Readable {
  constructor(chunks, failAfter) {
    super();
    this._chunks = chunks;
    this._failAfter = failAfter;
    this._i = 0;
  }

  _read() {
    if (this._i === this._failAfter) {
      this.destroy(new Error('boom'));
      return;
    }
    if (this._i >= this._chunks.length) {
      this.push(null);
      return;
    }
    this.push(this._chunks[this._i]);
    this._i += 1;
  }
}

const buf = await toBuffer(new TrackingStream([Buffer.from('ab'), Buffer.from('cd')], -1));
assert.equal(buf.toString(), 'abcd');

const leaky = new TrackingStream([Buffer.from('ab'), Buffer.from('cd')], 1);
await assert.rejects(() => toBuffer(leaky), /boom/);
assert.equal(leaky.destroyed, true, 'stream destroyed even when the read throws');

// --- getMediaKeys strips any data-URL prefix -------------------------------
const rawKey = Buffer.alloc(32, 7);
const fromRaw = await getMediaKeys(rawKey, 'image');
const fromTyped = await getMediaKeys(`data:image/jpeg;base64,${rawKey.toString('base64')}`, 'image');
const fromUntyped = await getMediaKeys(`data:;base64,${rawKey.toString('base64')}`, 'image');
assert.deepEqual([...fromTyped.iv], [...fromRaw.iv]);
assert.deepEqual([...fromTyped.cipherKey], [...fromRaw.cipherKey]);
assert.deepEqual([...fromUntyped.iv], [...fromRaw.iv]);

// Empty media key still rejects
await assert.rejects(() => getMediaKeys(null, 'image'), /empty media key/);

// --- getUrlFromDirectPath robustness --------------------------------------
assert.equal(getUrlFromDirectPath('/mms/a'), `https://${DEF_MEDIA_HOST}/mms/a`);
// Missing leading slash is inserted, not concatenated blindly
assert.equal(getUrlFromDirectPath('mms/a'), `https://${DEF_MEDIA_HOST}/mms/a`);

console.log('Media robustness tests passed.');
