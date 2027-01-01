import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Boom } from '@hapi/boom';
import { proto } from '../../WAProto/compiler.js';

/** WhatsApp shows at most this many sticker reactions on one message */
export const MAX_STICKER_REACTIONS = 30;
/** an uploaded sticker is reused for 6 hours, so repeated reactions do not upload again */
const UPLOAD_TTL_MS = 6 * 60 * 60 * 1000;
const uploads = new WeakMap();

const isRiffWebp = data => data.length >= 16 &&
  Buffer.from(data.subarray(0, 4)).toString('latin1') === 'RIFF' &&
  Buffer.from(data.subarray(8, 12)).toString('latin1') === 'WEBP';

/** true when `data` is a webp file */
export const isWebp = data => !!data && data.length >= 16 && isRiffWebp(data);

/** true when `data` is a webp file that moves (animation flag or ANIM / ANMF chunk) */
export const isAnimatedWebp = data => {
  if (!isWebp(data)) return false;
  const view = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  let offset = 12;
  while (offset + 8 <= view.length) {
    const id = view.toString('latin1', offset, offset + 4);
    const size = view.readUInt32LE(offset + 4);
    if (id === 'ANIM' || id === 'ANMF') return true;
    if (id === 'VP8X' && offset + 8 < view.length && (view[offset + 8] & 0x02) !== 0) return true;
    offset += 8 + size + (size % 2);
  }
  return false;
};

const sniffMedia = data => {
  if (isWebp(data)) return 'webp';
  const head = data.toString('latin1', 0, 6);
  if (head === 'GIF87a' || head === 'GIF89a') return 'gif';
  if (data[0] === 0xff && data[1] === 0xd8) return 'image';
  if (data.toString('latin1', 1, 4) === 'PNG') return 'image';
  return 'video';
};

const runFfmpeg = (binary, args) => new Promise((resolve, reject) => {
  const child = spawn(binary, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', chunk => {
    stderr = (stderr + chunk).slice(-600);
  });
  child.on('error', () => reject(new Boom('ffmpeg is needed to turn a video or GIF into an animated sticker', { statusCode: 501 })));
  child.on('close', code => code === 0
    ? resolve()
    : reject(new Boom(`ffmpeg could not convert the sticker: ${stderr.trim()}`, { statusCode: 422 })));
});

/**
 * Turn a photo, GIF or short video into a sticker webp.
 * WebP stays as it is; photos need the optional `sharp` package,
 * GIFs and videos need `ffmpeg` on the host.
 */
export const makeStickerWebp = async (data, options = {}) => {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  if (isWebp(buf)) return { data: buf, isAnimated: isAnimatedWebp(buf) };
  const kind = sniffMedia(buf);
  const size = options.size ?? 512;
  if (kind === 'image') {
    let sharp;
    try {
      sharp = (await import('sharp')).default;
    } catch {
      throw new Boom('install sharp to turn a photo into a sticker webp', { statusCode: 501 });
    }
    const webp = await sharp(buf)
      .resize(size, size, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 90 })
      .toBuffer();
    return { data: webp, isAnimated: false };
  }
  const maxSeconds = options.maxSeconds ?? 6;
  const fps = options.fps ?? 12;
  const ffmpeg = options.ffmpegPath || 'ffmpeg';
  const dir = await mkdtemp(join(tmpdir(), 'eagle-sticker-'));
  const input = join(dir, `in.${kind === 'gif' ? 'gif' : 'mp4'}`);
  const output = join(dir, 'out.webp');
  try {
    await writeFile(input, buf);
    await runFfmpeg(ffmpeg, [
      '-y', '-i', input, '-t', String(maxSeconds),
      '-vf', `fps=${fps},scale=${size}:${size}:force_original_aspect_ratio=decrease`,
      '-loop', '0', '-c:v', 'libwebp', '-quality', '80', '-lossless', '0', output
    ]);
    const webp = await readFile(output);
    return { data: webp, isAnimated: isAnimatedWebp(webp) };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

const isUploadedSticker = value => !!value && typeof value === 'object' &&
  !!value.mediaKey && !!(value.url || value.directPath);

/**
 * Prepare a sticker for a sticker reaction: uploads raw media once (and caches it
 * by object identity) and detects animated WebP unless `animated` is given.
 */
export const prepareStickerReactionSticker = async (sticker, options = {}) => {
  if (!sticker || typeof sticker !== 'object') {
    throw new Boom('sticker reaction needs a sticker', { statusCode: 400 });
  }
  const animatedOverride = options.animated ?? options.isAnimated;
  const stickerMetadata = {
    ...(options.isAvatar !== undefined ? { isAvatar: options.isAvatar } : {}),
    ...(options.isAiSticker !== undefined ? { isAiSticker: options.isAiSticker } : {}),
    ...(options.isLottie !== undefined ? { isLottie: options.isLottie } : {}),
    ...(options.accessibilityLabel !== undefined ? { accessibilityLabel: options.accessibilityLabel } : {}),
    ...(options.width !== undefined ? { width: options.width } : {}),
    ...(options.height !== undefined ? { height: options.height } : {})
  };
  if (isUploadedSticker(sticker)) {
    return {
      ...sticker,
      ...stickerMetadata,
      isAnimated: animatedOverride ?? !!sticker.isAnimated,
      stickerSentTs: Date.now()
    };
  }
  const upload = options.upload;
  if (typeof upload !== 'function') {
    throw new Boom('upload function is required to prepare a sticker reaction', { statusCode: 400 });
  }
  const cached = uploads.get(sticker);
  if (cached && cached.upload === upload && Date.now() - cached.at < UPLOAD_TTL_MS) {
    return animatedOverride === undefined
      ? cached.sticker
      : { ...cached.sticker, isAnimated: !!animatedOverride };
  }
  let media = sticker;
  let animated = animatedOverride;
  if (Buffer.isBuffer(sticker) || sticker instanceof Uint8Array) {
    const buf = Buffer.isBuffer(sticker) ? sticker : Buffer.from(sticker);
    if (!isWebp(buf) && options.convert !== false) {
      const made = await makeStickerWebp(buf, typeof options.convert === 'object' ? options.convert : {});
      media = made.data;
      animated ??= made.isAnimated;
    } else {
      animated ??= isAnimatedWebp(buf);
    }
  }
  if (Buffer.isBuffer(media) || media instanceof Uint8Array) {
    if (!isWebp(media)) {
      throw new Boom('sticker reaction requires a valid WebP sticker after conversion', { statusCode: 422 });
    }
  } else if (typeof media !== 'object' || media === null) {
    throw new Boom('sticker reaction media must be a WebP buffer or uploadable media object', { statusCode: 400 });
  }
  const { prepareWAMessageMedia } = await import('./messages.js');
  const { stickerMessage } = await prepareWAMessageMedia(
    {
      sticker: media,
      mimetype: 'image/webp',
      ...stickerMetadata,
      ...(animated !== undefined ? { isAnimated: !!animated } : {})
    },
    options
  );
  const prepared = {
    ...stickerMessage,
    isAnimated: !!animated,
    stickerSentTs: Date.now()
  };
  uploads.set(sticker, { at: Date.now(), upload, sticker: prepared });
  return prepared;
};

/** Wrap an uploaded sticker so that it is attached to `key` as a sticker reaction */
export const buildStickerReaction = (sticker, key) => {
  if (!key?.remoteJid || !key.id) {
    throw new Boom('sticker reaction needs the key of the message to react to', { statusCode: 400 });
  }
  if (!isUploadedSticker(sticker)) {
    throw new Boom('sticker reaction needs an uploaded sticker', { statusCode: 400 });
  }
  return {
    stickerMessage: {
      ...sticker,
      isAnimated: !!sticker.isAnimated,
      stickerSentTs: Date.now()
    },
    messageContextInfo: {
      messageAssociation: {
        associationType: proto.MessageAssociation.AssociationType.STICKER_ANNOTATION,
        parentMessageKey: {
          remoteJid: key.remoteJid,
          fromMe: !!key.fromMe,
          id: key.id,
          ...(key.participant ? { participant: key.participant } : {})
        }
      }
    }
  };
};
