import assert from 'node:assert/strict';
import { proto } from '../WAProto/compiler.js';
import makeWASocket from '../lib/index.js';
import {
  buildFakePttMessage,
  buildRecordingBubble,
  dummyMediaKey,
  estimateAudioSeconds,
  generateFakeWaveform,
  normalizePttAudio,
  PTT_WAVEFORM_BARS
} from '../lib/Utils/fake-audio.js';
import { generateWAMessageContent } from '../lib/Utils/messages.js';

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

// Minimal but structurally valid Ogg/Opus header so we exercise the real path.
const makeOggOpus = (pages = 1) => {
  const parts = [];
  for (let i = 0; i < pages; i += 1) {
    const header = Buffer.alloc(27);
    header.write('OggS', 0, 'latin1');
    header[4] = 0; // version
    header[5] = 0; // header type
    header.writeBigUInt64LE?.(BigInt((i + 1) * 48000), 6);
    header.writeUInt32LE(1, 14);
    header.writeUInt32LE(0, 18);
    header[26] = 1; // one segment
    const body = i === 0
      ? Buffer.concat([Buffer.from('OpusHead', 'latin1'), Buffer.alloc(11)])
      : Buffer.from([0xfc, 0x00, 0x00]);
    const segTable = Buffer.from([body.length]);
    parts.push(header, segTable, body);
  }
  return Buffer.concat(parts);
};

const ogg = makeOggOpus(3);

// --- waveform -------------------------------------------------------------
const wf = generateFakeWaveform();
assert.equal(wf.length, PTT_WAVEFORM_BARS);
assert.ok(wf instanceof Uint8Array);
assert.ok([...wf].every(v => v >= 0 && v <= 255), 'values fit in a byte');

// Speech profile should not be flat
const unique = new Set([...wf]);
assert.ok(unique.size > 5, 'speech waveform has variation');

// Seeded output is reproducible
const a = generateFakeWaveform({ seed: 42 });
const b = generateFakeWaveform({ seed: 42 });
assert.deepEqual([...a], [...b]);
const c = generateFakeWaveform({ seed: 43 });
assert.notDeepEqual([...a], [...c]);

// Explicit profiles
// First/last bar are intentionally near-silent, so compare the interior.
const interior = w => [...w].slice(1, -1);
assert.ok(interior(generateFakeWaveform({ profile: 'shout' })).every(v => v >= 60));
assert.ok(interior(generateFakeWaveform({ profile: 'whisper' })).every(v => v <= 60));
const flat = generateFakeWaveform({ profile: 'flat', min: 5, max: 5 });
assert.ok(flat.every(v => v === 5));

// Custom bar count
assert.equal(generateFakeWaveform({ bars: 32 }).length, 32);
await assert.rejects(async () => generateFakeWaveform({ bars: 0 }), /positive integer/);
await assert.rejects(async () => generateFakeWaveform({ profile: 'nope' }), /unknown waveform profile/);

// --- duration -------------------------------------------------------------
assert.equal(estimateAudioSeconds(ogg), 3); // 3 pages -> granule 3*48000
assert.equal(estimateAudioSeconds(ogg, { seconds: 7 }), 7);
assert.ok(estimateAudioSeconds(Buffer.from('randomaudio')) >= 0.5);

// --- normalisation --------------------------------------------------------
const norm = normalizePttAudio(ogg);
assert.equal(norm.isOggOpus, true);
assert.equal(norm.mimetype, 'audio/ogg; codecs=opus');
await assert.rejects(async () => normalizePttAudio(null), /requires a Buffer/);
await assert.rejects(async () => normalizePttAudio(Buffer.alloc(0)), /empty/);
const notOgg = normalizePttAudio(Buffer.from('mp3data'));
assert.equal(notOgg.isOggOpus, false);
await assert.rejects(
  async () => normalizePttAudio(Buffer.from('mp3data'), { allowPassthrough: false }),
  /must be Ogg\/Opus/
);

// --- proto builder --------------------------------------------------------
const built = buildFakePttMessage(ogg, { waveformProfile: 'speech', seed: 7 });
assert.equal(built.audioMessage.ptt, true);
assert.equal(built.audioMessage.seconds, 3);
assert.equal(built.audioMessage.mimetype, 'audio/ogg; codecs=opus');
assert.equal(built.audioMessage.fileLength, ogg.length);
assert.equal(built.audioMessage.waveform.length, PTT_WAVEFORM_BARS);
assert.deepEqual([...built.waveform], [...built.audioMessage.waveform]);

// Wavform can be disabled
const noWave = buildFakePttMessage(ogg, { waveform: false });
assert.equal(noWave.audioMessage.waveform?.length ?? 0, 0);

// Explicit waveform array
const custom = buildFakePttMessage(ogg, { waveform: [1, 2, 3] });
assert.deepEqual([...custom.audioMessage.waveform], [1, 2, 3]);

// Colours pass through
const coloured = buildFakePttMessage(ogg, { foregroundColor: '#ffffff', backgroundColor: '#000000' });
assert.equal(coloured.audioMessage.foregroundColor, '#ffffff');
assert.equal(coloured.audioMessage.backgroundColor, '#000000');

// Encoding round-trip
const enc = proto.Message.encode({ audioMessage: built.audioMessage }).finish();
assert.ok(enc.length > 0);
const dec = proto.Message.decode(enc);
assert.equal(dec.audioMessage.ptt, true);
assert.equal(dec.audioMessage.seconds, 3);

// --- recording bubble -----------------------------------------------------
const bubble = buildRecordingBubble({ key: { remoteJid: '123@g.us', id: 'M1', participant: '456@s.whatsapp.net' } });
assert.equal(bubble.contextInfo.stanzaId, 'M1');
assert.equal(bubble.contextInfo.participant, '456@s.whatsapp.net');
assert.equal(bubble.contextInfo.quotedMessage.audioMessage.ptt, true);
assert.throws(() => buildRecordingBubble({}), /requires the key/);

// --- dummy key ------------------------------------------------------------
const k = dummyMediaKey();
assert.equal(k.length, 32);

// --- through generateWAMessageContent ({ fakeAudio }) ---------------------
let uploadedTypes = [];
const content = await generateWAMessageContent(
  { fakeAudio: ogg, waveformProfile: 'music', seconds: 4 },
  {
    upload: async (path, meta) => {
      uploadedTypes.push(meta.mediaType);
      return { mediaUrl: 'https://mmg/ptt', directPath: '/mms/ptt' };
    }
  }
);
assert.deepEqual(uploadedTypes, ['audio']);
assert.equal(content.audioMessage.ptt, true);
assert.equal(content.audioMessage.seconds, 4);
assert.equal(content.audioMessage.waveform.length, PTT_WAVEFORM_BARS);
assert.equal(content.audioMessage.directPath, '/mms/ptt');
assert.ok(content.audioMessage.mediaKey, 'uploaded media key preserved');

// Nested object form
let nestedUploads = [];
const nested = await generateWAMessageContent(
  { fakeAudio: { audio: ogg, seconds: 2 } },
  { upload: async (p, m) => { nestedUploads.push(m.mediaType); return { mediaUrl: 'u', directPath: '/d' }; } }
);
assert.deepEqual(nestedUploads, ['audio']);
assert.equal(nested.audioMessage.seconds, 2);

// --- audio + fake flag on the audio key directly -------------------------
let flagUploads = 0;
const flagged = await generateWAMessageContent(
  { audio: ogg, fake: true, waveformProfile: 'shout' },
  { upload: async () => { flagUploads += 1; return { mediaUrl: 'u', directPath: '/d' }; } }
);
assert.equal(flagUploads, 1);
assert.equal(flagged.audioMessage.ptt, true);
assert.ok(interior(flagged.audioMessage.waveform).every(v => v >= 60));

await sock.end();
console.log('Fake voice note tests passed.');

// --- truncated Ogg pages must never throw ---------------------------------
for (let n = 0; n <= 40; n += 1) {
  const buf = Buffer.alloc(n);
  if (n >= 4) buf.write('OggS', 0, 'latin1');
  assert.doesNotThrow(() => estimateAudioSeconds(buf), `truncated page length ${n}`);
}

// A page header promising a segment table that runs past the buffer is skipped
const lying = Buffer.alloc(30);
lying.write('OggS', 0, 'latin1');
lying[26] = 255; // claims 255 segments, buffer only has 3 bytes left
assert.doesNotThrow(() => estimateAudioSeconds(lying));

// Custom min/max keeps edge bars inside the requested range
const ranged = generateFakeWaveform({ min: 200, max: 250 });
assert.ok([...ranged].every(v => v >= 200 && v <= 250), 'all bars within [min,max]');

console.log('Fake voice note truncation/range tests passed.');
