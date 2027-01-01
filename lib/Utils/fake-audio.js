import { randomBytes } from 'node:crypto';
import { Boom } from '@hapi/boom';
import { proto } from '../../WAProto/compiler.js';

/** WhatsApp renders voice notes at 64 bars of waveform data. */
export const PTT_WAVEFORM_BARS = 64;
/** Default sample rate used to estimate duration when the bytes are opaque. */
const DEFAULT_SAMPLE_RATE = 48000;

/**
 * Build a synthetic waveform for a voice note.
 *
 * `profile` picks the overall envelope. A truly random waveform looks like
 * static in the UI, so the defaults are shaped to look like speech: quiet at
 * the edges with a couple of loud regions in the middle.
 *
 * Values are 0-100, matching what WhatsApp expects in `audioMessage.waveform`.
 */
export const generateFakeWaveform = (options = {}) => {
  const {
    bars = PTT_WAVEFORM_BARS,
    profile = 'speech',
    seed,
    min = 8,
    max = 100,
    random = Math.random
  } = options;
  if (!Number.isInteger(bars) || bars <= 0) {
    throw new Boom('waveform bars must be a positive integer', { statusCode: 400, data: { bars } });
  }
  const rand = typeof seed === 'number' ? mulberry32(seed) : random;
  const clamp = value => Math.max(0, Math.min(255, Math.round(value)));
  const envelope = index => {
    const t = index / Math.max(bars - 1, 1); // 0..1 across the note
    switch (profile) {
      case 'flat':
      case 'silent':
        return min;
      case 'random':
        return 1;
      case 'speech':
        // two syllable-like humps with a dip between them
        return 0.45 + 0.55 * Math.abs(Math.sin(t * Math.PI * 2.2));
      case 'music':
        return 0.65 + 0.35 * Math.sin(t * Math.PI * 6);
      case 'shout':
        return 0.85 + 0.15 * rand();
      case 'whisper':
        return 0.25 + 0.15 * rand();
      default:
        throw new Boom(`unknown waveform profile: ${profile}`, {
          statusCode: 400,
          data: { profile, allowed: ['speech', 'music', 'shout', 'whisper', 'flat', 'random'] }
        });
    }
  };
  const waveform = new Uint8Array(bars);
  for (let i = 0; i < bars; i += 1) {
    const noise = profile === 'flat' ? 0 : (rand() - 0.5) * 0.18;
    const shaped = envelope(i) * (1 + noise);
    const scaled = min + shaped * (max - min);
    waveform[i] = clamp(Math.min(scaled, max));
  }
  // Bar zero and the last bar are near-silent in real recordings. Scale
  // relative to the requested floor so a custom `min` stays inside [min, max].
  if (profile !== 'flat' && bars > 2) {
    const edge = clamp(Math.max(min, Math.round(min * 0.5)));
    waveform[0] = edge;
    waveform[bars - 1] = edge;
  }
  return waveform;
};

// Small deterministic PRNG so seeded waveforms reproduce exactly.
const mulberry32 = seed => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

/**
 * Estimate a duration for an audio payload without decoding it.
 * Prefers an explicit value, then the Ogg Opus page granule position.
 */
export const estimateAudioSeconds = (audio, options = {}) => {
  if (typeof options.seconds === 'number' && options.seconds > 0) {
    return options.seconds;
  }
  const buffer = Buffer.isBuffer(audio)
    ? audio
    : audio instanceof Uint8Array
      ? Buffer.from(audio)
      : undefined;
  if (!buffer) {
    return options.defaultSeconds ?? 1;
  }
  const opusSeconds = readOggOpusDuration(buffer);
  if (opusSeconds) {
    return opusSeconds;
  }
  return options.defaultSeconds ?? Math.max(buffer.length / (DEFAULT_SAMPLE_RATE * 2), 0.5);
};

/** Read the last Ogg page granule position and divide by the 48 kHz rate. */
const readOggOpusDuration = buffer => {
  if (buffer.length < 4 || buffer.toString('latin1', 0, 4) !== 'OggS') {
    return undefined;
  }
  let offset = 0;
  let lastGranule = 0;
  while (offset + 27 <= buffer.length) {
    if (buffer.toString('latin1', offset, offset + 4) !== 'OggS') {
      break;
    }
    const segmentCount = buffer[offset + 26];
    const segmentTableEnd = offset + 27 + segmentCount;
    if (segmentTableEnd > buffer.length) {
      break;
    }
    let bodySize = 0;
    for (let i = 0; i < segmentCount; i += 1) {
      bodySize += buffer[offset + 27 + i];
    }
    // The granule position is a 64-bit field at offset+6; a truncated page
    // (fewer than 14 bytes from here) would make readBigUInt64LE throw.
    if (offset + 14 <= buffer.length) {
      const granule = Number(buffer.readBigUInt64LE(offset + 6));
      if (Number.isFinite(granule) && granule > 0) {
        lastGranule = granule;
      }
    }
    const next = segmentTableEnd + bodySize;
    if (next <= offset) {
      break;
    }
    offset = next;
  }
  if (!lastGranule || !Number.isFinite(lastGranule)) {
    return undefined;
  }
  const seconds = lastGranule / DEFAULT_SAMPLE_RATE;
  return seconds > 0 ? Number(seconds.toFixed(2)) : undefined;
};

/**
 * Reshape arbitrary audio bytes into a payload WhatsApp accepts as a voice
 * note. Ogg/Opus is already valid and is returned untouched; anything else is
 * rejected so we never send a file the device cannot play.
 */
export const normalizePttAudio = (audio, options = {}) => {
  const {
    mimetype = 'audio/ogg; codecs=opus',
    allowPassthrough = true
  } = options;
  const buffer = Buffer.isBuffer(audio)
    ? audio
    : audio instanceof Uint8Array
      ? Buffer.from(audio)
      : undefined;
  if (!buffer) {
    throw new Boom('fake voice note requires a Buffer of audio bytes', {
      statusCode: 400,
      data: { received: typeof audio }
    });
  }
  if (!buffer.length) {
    throw new Boom('fake voice note audio buffer is empty', { statusCode: 400 });
  }
  const isOgg = buffer.toString('latin1', 0, 4) === 'OggS';
  const isOpus = buffer.toString('latin1', 28, 36) === 'OpusHead';
  if (!isOgg || !isOpus) {
    if (!allowPassthrough) {
      throw new Boom('fake voice note audio must be Ogg/Opus', {
        statusCode: 415,
        data: { magic: buffer.toString('latin1', 0, 4) }
      });
    }
    // Keep the bytes as-is but flag the mismatch so the caller can convert.
  }
  return {
    buffer,
    mimetype,
    isOggOpus: isOgg && isOpus
  };
};

/**
 * Build a complete audioMessage proto that looks like a freshly recorded
 * voice note. Unfilled media fields (url, directPath, mediaKey, hashes) are
 * left for prepareWAMessageMedia to populate during upload.
 */
export const buildFakePttMessage = (audio, options = {}) => {
  const { buffer, mimetype } = normalizePttAudio(audio, options);
  const waveformOption = options.waveform;
  const waveform = waveformOption === undefined || waveformOption === true
    ? generateFakeWaveform({
      profile: options.waveformProfile ?? 'speech',
      seed: options.waveformSeed,
      bars: options.waveformBars ?? PTT_WAVEFORM_BARS
    })
    : waveformOption === false
      ? undefined
      : waveformOption instanceof Uint8Array
        ? waveformOption
        : Array.isArray(waveformOption)
          ? Uint8Array.from(waveformOption)
          : undefined;
  if (waveformOption !== undefined && waveformOption !== false && !waveform) {
    throw new Boom('waveform must be a Uint8Array, number array, or boolean', {
      statusCode: 400,
      data: { type: typeof waveformOption }
    });
  }
  const seconds = estimateAudioSeconds(buffer, options);
  const payload = {
    ptt: true,
    mimetype,
    seconds,
    fileLength: buffer.length,
    ...(waveform ? { waveform } : {}),
    ...(options.audioMessageExtras ?? {})
  };
  if (options.foregroundColor) payload.foregroundColor = options.foregroundColor;
  if (options.backgroundColor) payload.backgroundColor = options.backgroundColor;
  if (typeof options.mediaKeyTimestamp === 'number') {
    payload.mediaKeyTimestamp = options.mediaKeyTimestamp;
  }
  return {
    audioMessage: proto.Message.AudioMessage.create(payload),
    audio: buffer,
    waveform,
    seconds
  };
};

/**
 * A quoted "now recording" bubble. The live-location-style recording flag is
 * only honoured while the key points at an unread message, so callers pass an
 * existing message key to quote.
 */
export const buildRecordingBubble = (options = {}) => {
  const {
    key,
    participant,
    remoteJid,
    mentionedJid = []
  } = options;
  if (!key || typeof key !== 'object') {
    throw new Boom('recording bubble requires the key of a real message to quote', {
      statusCode: 400
    });
  }
  return {
    contextInfo: {
      participant: participant ?? key.participant ?? key.remoteJid,
      stanzaId: key.id,
      ...(remoteJid ? { remoteJid } : {}),
      mentionedJid,
      quotedMessage: {
        audioMessage: proto.Message.AudioMessage.create({
          ptt: true,
          mimetype: 'audio/ogg; codecs=opus',
          seconds: 0,
          fileLength: 0,
          waveform: new Uint8Array(64)
        })
      }
    }
  };
};

/** Random bytes that look like a media key without any real key material. */
export const dummyMediaKey = () => new Uint8Array(randomBytes(32));
