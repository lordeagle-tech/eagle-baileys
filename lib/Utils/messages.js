import { Boom } from '@hapi/boom';
import { randomBytes, randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import 'stream';
import { proto } from '../../WAProto/compiler.js';
import { CALL_AUDIO_PREFIX, CALL_VIDEO_PREFIX, MEDIA_KEYS, URL_REGEX, WA_DEFAULT_EPHEMERAL } from '../Defaults/index.js';
import { WAMessageStatus, WAProto } from '../Types/index.js';
import { isJidGroup, isJidNewsletter, isJidStatusBroadcast, jidDecode, jidNormalizedUser, META_AI_BOT_JID } from '../WABinary/index.js';
import { aesEncryptGCM, hmacSign, sha256 } from './crypto.js';
import { generateMessageIDV2, getKeyAuthor, unixTimestampSeconds } from './generics.js';
import { downloadContentFromMessage, encryptedStream, generateThumbnail, getAudioDuration, getAudioWaveform, getRawMediaUploadData } from './messages-media.js';
import { hasGroupStatusWrapper, isGroupStatusAddon, wrapGroupStatusMessage } from './group-status.js';
import { htmlTrustedHosts, stripUnverifiableMedia } from './rich-html.js';
import { shouldIncludeReportingToken } from './reporting-utils.js';
import { buildStickerReaction, prepareStickerReactionSticker } from './sticker-reaction.js';
import { buildFakePttMessage } from './fake-audio.js';
import { prepareStickerPackMessage } from './sticker-pack.js';
const MIMETYPE_MAP = {
  image: 'image/jpeg',
  video: 'video/mp4',
  document: 'application/pdf',
  audio: 'audio/ogg; codecs=opus',
  sticker: 'image/webp',
  'product-catalog-image': 'image/jpeg'
};
const MessageTypeProto = {
  image: WAProto.Message.ImageMessage,
  video: WAProto.Message.VideoMessage,
  audio: WAProto.Message.AudioMessage,
  sticker: WAProto.Message.StickerMessage,
  document: WAProto.Message.DocumentMessage
};
export const extractUrlFromText = text => text.match(URL_REGEX)?.[0];
export const generateLinkPreviewIfRequired = async (text, getUrlInfo, logger) => {
  const url = extractUrlFromText(text);
  if (!!getUrlInfo && url) {
    try {
      const urlInfo = await getUrlInfo(url);
      return urlInfo;
    } catch (error) {
      logger?.warn({
        trace: error.stack
      }, 'url generation failed');
    }
  }
};
const assertColor = async color => {
  let assertedColor;
  if (typeof color === 'number') {
    assertedColor = color > 0 ? color : 0xffffffff + Number(color) + 1;
  } else {
    let hex = color.trim().replace('#', '');
    if (hex.length <= 6) {
      hex = 'FF' + hex.padStart(6, '0');
    }
    assertedColor = parseInt(hex, 16);
    return assertedColor;
  }
};
const toArgbColor = (value, fallback) => {
  if (typeof value === 'number') {
    return value >>> 0;
  }
  if (typeof value !== 'string') {
    return fallback;
  }
  const hex = value.trim().replace('#', '');
  if (/^[0-9a-f]{6}$/i.test(hex)) {
    return (0xff000000 | parseInt(hex, 16)) >>> 0;
  }
  if (/^[0-9a-f]{8}$/i.test(hex)) {
    return parseInt(hex, 16) >>> 0;
  }
  return fallback;
};
export const prepareWAMessageMedia = async (message, options) => {
  const logger = options.logger;
  let mediaType;
  for (const key of MEDIA_KEYS) {
    if (key in message) {
      mediaType = key;
    }
  }
  if (!mediaType) {
    throw new Boom('Invalid media type', {
      statusCode: 400
    });
  }
  const uploadData = {
    ...message,
    media: message[mediaType]
  };
  delete uploadData[mediaType];
  // Faked voice notes: accept `{ audio, fake, waveformProfile, seconds }`
  // instead of a raw upload. prebuilt carries the synthetic fields so they
  // survive into the proto alongside the uploaded media metadata.
  let prebuilt;
  if (mediaType === 'audio' && (uploadData.fake === true || uploadData.fakeAudio === true)) {
    const fake = buildFakePttMessage(uploadData.media ?? uploadData.audio, {
      seconds: uploadData.seconds,
      waveform: uploadData.waveform,
      waveformProfile: uploadData.waveformProfile ?? uploadData.fakeProfile,
      waveformSeed: uploadData.waveformSeed,
      waveformBars: uploadData.waveformBars,
      mimetype: uploadData.mimetype,
      foregroundColor: uploadData.foregroundColor,
      backgroundColor: uploadData.backgroundColor,
      audioMessageExtras: uploadData.audioMessageExtras
    });
    prebuilt = fake.audioMessage;
    uploadData.media = fake.audio;
    // ptt + waveform + seconds come from the prebuilt proto; keep the media
    // metadata (fileLength etc.) from the actual upload.
    uploadData.ptt = true;
    uploadData.seconds = fake.seconds;
    if (fake.waveform) uploadData.waveform = fake.waveform;
    delete uploadData.fake;
    delete uploadData.fakeAudio;
    delete uploadData.waveformProfile;
    delete uploadData.fakeProfile;
    delete uploadData.waveformSeed;
    delete uploadData.waveformBars;
    delete uploadData.audioMessageExtras;
  }
  const cacheableKey = typeof uploadData.media === 'object' && 'url' in uploadData.media && !!uploadData.media.url && !!options.mediaCache && mediaType + ':' + uploadData.media.url.toString();
  if (mediaType === 'document' && !uploadData.fileName) {
    uploadData.fileName = 'file';
  }
  if (!uploadData.mimetype) {
    uploadData.mimetype = MIMETYPE_MAP[mediaType];
  }
  if (cacheableKey) {
    const mediaBuff = await options.mediaCache.get(cacheableKey);
    if (mediaBuff) {
      logger?.debug({
        cacheableKey
      }, 'got media cache hit');
      const obj = proto.Message.decode(mediaBuff);
      const key = `${mediaType}Message`;
      Object.assign(obj[key], {
        ...uploadData,
        media: undefined
      });
      return obj;
    }
  }
  const isNewsletter = !!options.jid && isJidNewsletter(options.jid);
  if (isNewsletter) {
    logger?.info({
      key: cacheableKey
    }, 'Preparing raw media for newsletter');
    const {
      filePath,
      fileSha256,
      fileLength
    } = await getRawMediaUploadData(uploadData.media, options.mediaTypeOverride || mediaType, logger);
    const fileSha256B64 = fileSha256.toString('base64');
    const {
      mediaUrl,
      directPath
    } = await options.upload(filePath, {
      fileEncSha256B64: fileSha256B64,
      mediaType: mediaType,
      timeoutMs: options.mediaUploadTimeoutMs
    });
    await fs.unlink(filePath);
    const obj = WAProto.Message.fromObject({
      [`${mediaType}Message`]: MessageTypeProto[mediaType].fromObject({
        url: mediaUrl,
        directPath,
        fileSha256,
        fileLength,
        ...uploadData,
        media: undefined
      })
    });
    if (uploadData.ptv) {
      obj.ptvMessage = obj.videoMessage;
      delete obj.videoMessage;
    }
    if (obj.stickerMessage) {
      obj.stickerMessage.stickerSentTs = Date.now();
    }
    if (cacheableKey) {
      logger?.debug({
        cacheableKey
      }, 'set cache');
      await options.mediaCache.set(cacheableKey, WAProto.Message.encode(obj).finish());
    }
    return obj;
  }
  const requiresDurationComputation = mediaType === 'audio' && typeof uploadData.seconds === 'undefined';
  const requiresThumbnailComputation = (mediaType === 'image' || mediaType === 'video') && typeof uploadData['jpegThumbnail'] === 'undefined';
  const requiresWaveformProcessing = mediaType === 'audio' && uploadData.ptt === true && typeof uploadData.waveform === 'undefined';
  const requiresAudioBackground = options.backgroundColor && mediaType === 'audio' && uploadData.ptt === true;
  const requiresOriginalForSomeProcessing = requiresDurationComputation || requiresThumbnailComputation;
  const {
    mediaKey,
    encFilePath,
    originalFilePath,
    fileEncSha256,
    fileSha256,
    fileLength
  } = await encryptedStream(uploadData.media, options.mediaTypeOverride || mediaType, {
    logger,
    saveOriginalFileIfRequired: requiresOriginalForSomeProcessing,
    opts: options.options
  });
  const fileEncSha256B64 = fileEncSha256.toString('base64');
  const [{
    mediaUrl,
    directPath
  }] = await Promise.all([(async () => {
    const result = await options.upload(encFilePath, {
      fileEncSha256B64,
      mediaType,
      timeoutMs: options.mediaUploadTimeoutMs
    });
    logger?.debug({
      mediaType,
      cacheableKey
    }, 'uploaded media');
    return result;
  })(), (async () => {
    try {
      if (requiresThumbnailComputation) {
        const {
          thumbnail,
          originalImageDimensions
        } = await generateThumbnail(originalFilePath, mediaType, options);
        uploadData.jpegThumbnail = thumbnail;
        if (!uploadData.width && originalImageDimensions) {
          uploadData.width = originalImageDimensions.width;
          uploadData.height = originalImageDimensions.height;
          logger?.debug('set dimensions');
        }
        logger?.debug('generated thumbnail');
      }
      if (requiresDurationComputation) {
        uploadData.seconds = await getAudioDuration(originalFilePath);
        logger?.debug('computed audio duration');
      }
      if (requiresWaveformProcessing) {
        uploadData.waveform = await getAudioWaveform(originalFilePath, logger);
        logger?.debug('processed waveform');
      }
      if (requiresAudioBackground) {
        uploadData.backgroundArgb = await assertColor(options.backgroundColor);
        logger?.debug('computed backgroundColor audio status');
      }
    } catch (error) {
      logger?.warn({
        trace: error.stack
      }, 'failed to obtain extra info');
    }
  })()]).finally(async () => {
    try {
      await fs.unlink(encFilePath);
      if (originalFilePath) {
        await fs.unlink(originalFilePath);
      }
      logger?.debug('removed tmp files');
    } catch (error) {
      logger?.warn('failed to remove tmp file');
    }
  });
  const obj = WAProto.Message.fromObject({
    [`${mediaType}Message`]: MessageTypeProto[mediaType].fromObject({
      url: mediaUrl,
      directPath,
      mediaKey,
      fileEncSha256,
      fileSha256,
      fileLength,
      mediaKeyTimestamp: unixTimestampSeconds(),
      ...uploadData,
      ...(prebuilt ?? {}),
      media: undefined
    })
  });
  if (uploadData.ptv) {
    obj.ptvMessage = obj.videoMessage;
    delete obj.videoMessage;
  }
  if (cacheableKey) {
    logger?.debug({
      cacheableKey
    }, 'set cache');
    await options.mediaCache.set(cacheableKey, WAProto.Message.encode(obj).finish());
  }
  return obj;
};
// A "prepared" payload is a fully-formed protobuf media object, not raw bytes
// and not a partial stub. Both mediaKey and a fetchable path are required.
const isPreparedMedia = value => !!value && typeof value === 'object' &&
  !Buffer.isBuffer(value) && !(value instanceof Uint8Array) &&
  value.mediaKey !== undefined &&
  (typeof value.directPath === 'string' || typeof value.url === 'string');
const looksLikeUploadable = value =>
  Buffer.isBuffer(value) || value instanceof Uint8Array ||
  typeof value === 'string' || (typeof value === 'object' && value !== null && 'url' in value);
export const prepareAudioStickerMessage = async (content, options) => {
  const audioSticker = content?.audioSticker && typeof content.audioSticker === 'object' ? content.audioSticker : content;
  const stickerSource = audioSticker?.sticker || audioSticker?.stickerMessage;
  const audioSource = audioSticker?.audio || audioSticker?.audioMessage;
  if (!stickerSource) {
    throw new Boom('Audio stickers require a sticker image', { statusCode: 400 });
  }
  if (!audioSource) {
    throw new Boom('Audio stickers require audio', { statusCode: 400 });
  }
  // Already-uploaded stickers (directPath/url + mediaKey) are reused as-is.
  // Re-uploading them fails because a remote sticker is not a local path or
  // Buffer, which was the source of the "converting sticker with audio"
  // failures when callers passed through an existing stickerMessage.
  const stickerContent = isPreparedMedia(stickerSource)
    ? { stickerMessage: { ...stickerSource } }
    : await prepareWAMessageMedia({
      sticker: stickerSource,
      isAnimated: audioSticker.isAnimated,
      ...(audioSticker.contextInfo ? { contextInfo: audioSticker.contextInfo } : {})
    }, options);
  const stickerMessage = stickerContent.stickerMessage;
  if (!stickerMessage) {
    throw new Boom('Audio sticker preparation did not produce a stickerMessage', { statusCode: 422 });
  }
  if (!isPreparedMedia(audioSource) && !looksLikeUploadable(audioSource)) {
    throw new Boom('Audio sticker audio must be a Buffer, path, or a fully uploaded audioMessage', {
      statusCode: 400,
      data: { keys: audioSource && typeof audioSource === 'object' ? Object.keys(audioSource) : typeof audioSource }
    });
  }
  const preparedAudio = isPreparedMedia(audioSource)
    ? { audioMessage: { ...audioSource } }
    : await prepareWAMessageMedia({
      audio: audioSource,
      mimetype: audioSticker.mimetype || 'audio/ogg; codecs=opus',
      ptt: audioSticker.ptt ?? false,
      ...(audioSticker.seconds !== undefined ? { seconds: audioSticker.seconds } : {}),
      ...(audioSticker.waveform ? { waveform: audioSticker.waveform } : {})
    }, options);
  if (!preparedAudio?.audioMessage) {
    throw new Boom('Audio sticker preparation did not produce an audioMessage', { statusCode: 422 });
  }
  stickerMessage.audioMessage = preparedAudio.audioMessage;
  if (audioSticker.emojis !== undefined) {
    stickerMessage.emojis = audioSticker.emojis;
  }
  if (audioSticker.premium !== undefined) {
    stickerMessage.premium = audioSticker.premium;
  }
  return {
    stickerMessage,
    audioStickerMessage: { message: { stickerMessage } },
    messageContextInfo: {
      ...(options.messageContextInfo || {}),
      messageSecret: audioSticker.messageSecret || randomBytes(32)
    }
  };
};
export const prepareDisappearingMessageSettingContent = ephemeralExpiration => {
  ephemeralExpiration = ephemeralExpiration || 0;
  const content = {
    ephemeralMessage: {
      message: {
        protocolMessage: {
          type: WAProto.Message.ProtocolMessage.Type.EPHEMERAL_SETTING,
          ephemeralExpiration
        }
      }
    }
  };
  return WAProto.Message.fromObject(content);
};
export const generateForwardMessageContent = (message, forceForward) => {
  let content = message.message;
  if (!content) {
    throw new Boom('no content in message', {
      statusCode: 400
    });
  }
  content = normalizeMessageContent(content);
  content = proto.Message.decode(proto.Message.encode(content).finish());
  let key = Object.keys(content)[0];
  let score = content?.[key]?.contextInfo?.forwardingScore || 0;
  score += message.key.fromMe && !forceForward ? 0 : 1;
  if (key === 'conversation') {
    content.extendedTextMessage = {
      text: content[key]
    };
    delete content.conversation;
    key = 'extendedTextMessage';
  }
  const key_ = content?.[key];
  if (score > 0) {
    key_.contextInfo = {
      forwardingScore: score,
      isForwarded: true
    };
  } else {
    key_.contextInfo = {};
  }
  return content;
};
export const hasNonNullishProperty = (message, key) => {
  return typeof message === 'object' && message !== null && key in message && message[key] !== null && message[key] !== undefined;
};
const RAW_PROTO_KEYS = ['rawProto', 'rawMessage', 'raw'];
export const isRawProtoLike = value => {
  if (value instanceof Uint8Array) {
    return true;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  return Object.keys(value).some(key => value[key] !== null && value[key] !== undefined);
};
/**
 * Resolve a caller-supplied raw WAProto.Message (plain proto-shaped object or
 * encoded bytes) without re-encoding or applying normal content-type builders.
 * Used by generateWAMessageContent for `{ rawProto | rawMessage | raw }`.
 */
export const decodeRawProtoMessage = value => {
  if (value instanceof Uint8Array) {
    if (!value.length) {
      throw new Boom('rawProto bytes cannot be empty', {
        statusCode: 400
      });
    }
    let decoded;
    try {
      decoded = proto.Message.decode(value);
    } catch (error) {
      throw new Boom(`Invalid rawProto encoded message: ${error?.message || 'decode failed'}`, {
        statusCode: 400
      });
    }
    if (!decoded || !Object.keys(decoded).length) {
      throw new Boom('rawProto decoded to an empty WAProto.Message', {
        statusCode: 400
      });
    }
    return proto.Message.create(decoded);
  }
  if (!isRawProtoLike(value)) {
    throw new Boom('rawProto requires a non-empty WAProto.Message object or encoded bytes', {
      statusCode: 400
    });
  }
  return proto.Message.create(value);
};
const MARKDOWN_LINK = /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g;
/**
 * Build a rich-response text payload whose Markdown links
 * (`[Example](https://example.com)`) WhatsApp's AI renderer shows as
 * blue clickable text. ExtendedTextMessage has no inline-link entity, so
 * a normal text message can only auto-link a visible URL; this reuses
 * the bot-forwarded rich-response envelope the HTML card builder
 * (generateBotHtmlResponse) already sends, with Meta AI's real bot JID
 * as the forwarded-bot marker.
 *
 * Experimental: rendering from a normal number is client-gated. On
 * Android the label renders as blue clickable text; WhatsApp Web shows
 * the raw Markdown. Phone-test before relying on it.
 */
export const linkedTextToAIRichResponse = text => {
  if (typeof text !== 'string' || !text.trim()) {
    throw new Boom('linkedText must be a non-empty string', {
      statusCode: 400
    });
  }
  const links = [...text.matchAll(MARKDOWN_LINK)];
  if (!links.length) {
    throw new Boom('linkedText must contain a Markdown link like [Example](https://example.com)', {
      statusCode: 400
    });
  }
  for (const [, , url] of links) {
    // throws on a malformed URL instead of sending a dead link
    try {
      new URL(url);
    } catch {
      throw new Boom(`linkedText contains a malformed URL: ${url}`, {
        statusCode: 400
      });
    }
  }
  return {
    messageType: 1,
    submessages: [{
      messageType: 2,
      messageText: text
    }],
    contextInfo: {
      forwardingScore: 1,
      isForwarded: true,
      forwardedAiBotMessageInfo: {
        botJid: META_AI_BOT_JID
      },
      forwardOrigin: 4
    }
  };
};
function hasOptionalProperty(obj, key) {
  return typeof obj === 'object' && obj !== null && key in obj && obj[key] !== null;
}
const normalizeQuickReplyButtons = (buttons, maxDisplayTextLength = 20) => {
  if (!Array.isArray(buttons) || buttons.length < 1) {
    throw new Boom('buttons must contain at least one quick reply', {
      statusCode: 400
    });
  }
  const ids = new Set();
  return buttons.map((button, index) => {
    const id = button?.id ?? button?.buttonId;
    const displayText = button?.displayText ?? button?.buttonText?.displayText ?? button?.text;
    if (typeof id !== 'string' || !id.trim() || id.length > 256) {
      throw new Boom(`buttons[${index}].id must be a non-empty string no longer than 256 characters`, {
        statusCode: 400
      });
    }
    if (typeof displayText !== 'string' || !displayText.trim() || displayText.length > maxDisplayTextLength) {
      throw new Boom(`buttons[${index}].displayText must be a non-empty string no longer than ${maxDisplayTextLength} characters`, {
        statusCode: 400
      });
    }
    const normalizedId = id.trim();
    if (ids.has(normalizedId)) {
      throw new Boom(`duplicate button id: ${normalizedId}`, {
        statusCode: 400
      });
    }
    ids.add(normalizedId);
    return {
      id: normalizedId,
      displayText: displayText.trim()
    };
  });
};
const normalizeListRows = rows => {
  if (!Array.isArray(rows) || rows.length < 1) {
    throw new Boom('list sections require at least one row', {
      statusCode: 400
    });
  }
  if (rows.length > 10) {
    throw new Boom('list sections cannot contain more than 10 rows', {
      statusCode: 400
    });
  }
  const ids = new Set();
  return rows.map((row, index) => {
    const rowId = row?.id ?? row?.rowId;
    const title = row?.title ?? row?.displayText;
    if (typeof rowId !== 'string' || !rowId.trim() || rowId.length > 200) {
      throw new Boom(`list rows[${index}].id must be a non-empty string no longer than 200 characters`, {
        statusCode: 400
      });
    }
    if (typeof title !== 'string' || !title.trim() || title.length > 24) {
      throw new Boom(`list rows[${index}].title must be a non-empty string no longer than 24 characters`, {
        statusCode: 400
      });
    }
    const normalizedId = rowId.trim();
    if (ids.has(normalizedId)) {
      throw new Boom(`duplicate list row id: ${normalizedId}`, {
        statusCode: 400
      });
    }
    ids.add(normalizedId);
    const description = typeof row?.description === 'string' ? row.description.trim() : undefined;
    return {
      title: title.trim(),
      ...(description ? { description } : {}),
      rowId: normalizedId
    };
  });
};
const normalizeListMessage = list => {
  if (!list || typeof list !== 'object') {
    throw new Boom('list must be an object', {
      statusCode: 400
    });
  }
  const title = list.title ?? list.header;
  if (typeof title !== 'string' || !title.trim()) {
    throw new Boom('list.title must be a non-empty string', {
      statusCode: 400
    });
  }
  const sectionsInput = list.sections ?? (list.rows ? [{
    title: list.sectionTitle,
    rows: list.rows
  }] : undefined);
  if (!Array.isArray(sectionsInput) || sectionsInput.length < 1) {
    throw new Boom('list.sections must contain at least one section', {
      statusCode: 400
    });
  }
  if (sectionsInput.length > 10) {
    throw new Boom('list cannot contain more than 10 sections', {
      statusCode: 400
    });
  }
  const buttonText = list.buttonText ?? list.button ?? 'Menu';
  if (typeof buttonText !== 'string' || !buttonText.trim() || buttonText.length > 20) {
    throw new Boom('list.buttonText must be a non-empty string no longer than 20 characters', {
      statusCode: 400
    });
  }
  return {
    title: title.trim(),
    ...(list.description ? { description: String(list.description) } : {}),
    buttonText: buttonText.trim(),
    listType: proto.Message.ListMessage.ListType.SINGLE_SELECT,
    sections: sectionsInput.map(section => ({
      ...(section.title ? {
        title: String(section.title)
      } : {}),
      rows: normalizeListRows(section.rows)
    })),
    ...(list.footer ? {
      footerText: String(list.footer)
    } : {})
  };
};
/**
 * The `limited_time_offer` object on a raw `messageParamsJson`, when the
 * caller already set one. Malformed params are the caller's; they are
 * preserved untouched by buildNativeFlowMessage below.
 */
const parseLimitedTimeOffer = paramsJson => {
  try {
    const parsed = JSON.parse(paramsJson ?? '');
    if (parsed?.limited_time_offer && typeof parsed.limited_time_offer === 'object') {
      return parsed.limited_time_offer;
    }
  } catch {}
  return undefined;
};

const copyButtonCode = button => {
  try {
    const parsed = JSON.parse(button?.buttonParamsJson ?? '');
    const code = parsed?.coupon_code ?? parsed?.copy_code;
    return typeof code === 'string' && code ? code : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Builds the `nativeFlowMessage` for an interactive message, applying a
 * limited-time offer when the caller asked for one.
 *
 * An explicit offer — `limitedTimeOffer: { text, url?, copyCode?,
 * expirationTime? }`, or a raw `messageParamsJson` already carrying
 * `limited_time_offer` — is sent unwrapped: the offer params are preserved
 * (byte-for-byte for a raw string) and any `cta_copy` button duplicating
 * the offer's copy code is removed, since wrapping or double-specifying it
 * would bury the offer card the caller asked for. This mirrors
 * wolfsocket's double-spec offer unwrap. Honest caveat from wolfsocket's
 * live checks: no variant rendered an offer card on the receiving phone
 * from a consumer sender, so card display may be commerce-gated on the
 * sender; this shapes the payload correctly, it does not promise the card
 * renders. A plain `cta_copy` row without an explicit offer is left as-is.
 */
const buildNativeFlowMessage = (buttons, message) => {
  let messageParamsJson;
  let offer;
  if (message?.limitedTimeOffer != null) {
    const input = message.limitedTimeOffer;
    if (!input || typeof input !== 'object' || typeof input.text !== 'string' || !input.text.trim()) {
      throw new Boom('limitedTimeOffer.text must be a non-empty string', { statusCode: 400 });
    }
    const copyCode = input.copyCode ?? input.couponCode ?? input.code;
    const expirationTime = input.expirationTime ?? input.expiration;
    offer = {
      text: input.text.trim(),
      ...(typeof input.url === 'string' && input.url.trim() ? { url: input.url.trim() } : {}),
      ...(typeof copyCode === 'string' && copyCode.trim() ? { copy_code: copyCode.trim() } : {}),
      ...(expirationTime != null ? { expiration_time: expirationTime } : {})
    };
    messageParamsJson = JSON.stringify({ limited_time_offer: offer });
  } else if (message?.messageParamsJson != null) {
    messageParamsJson = typeof message.messageParamsJson === 'string'
      ? message.messageParamsJson
      : JSON.stringify(message.messageParamsJson);
    offer = parseLimitedTimeOffer(messageParamsJson);
    // an empty '{}' reads as custom params downstream, so omit it entirely
    if (messageParamsJson === '{}') {
      messageParamsJson = undefined;
    }
  }
  const offerCode = typeof offer?.copy_code === 'string' && offer.copy_code ? offer.copy_code : undefined;
  const remainingButtons = offerCode
    ? buttons.filter(button => button.name !== 'cta_copy' || copyButtonCode(button) !== offerCode)
    : buttons;
  return {
    buttons: remainingButtons,
    messageVersion: 1,
    ...(messageParamsJson ? { messageParamsJson } : {})
  };
};

/** iOS drops a native-flow message with more than 10 buttons. */
const MAX_NATIVE_FLOW_BUTTONS = 10;
const normalizeNativeFlowButtons = (buttons, { warnOnOverflow = false, logger } = {}) => {
  if (!Array.isArray(buttons) || buttons.length < 1) {
    throw new Boom('interactiveRows must contain at least one row', {
      statusCode: 400
    });
  }
  if (warnOnOverflow && buttons.length > MAX_NATIVE_FLOW_BUTTONS) {
    logger?.warn({
      count: buttons.length,
      max: MAX_NATIVE_FLOW_BUTTONS
    }, 'more native-flow buttons than iOS renders; extra buttons may be dropped by the client');
  }
  const names = {
    quick_reply: 'quick_reply',
    quickReply: 'quick_reply',
    url: 'cta_url',
    url_button: 'cta_url',
    cta: 'cta_url',
    cta_url: 'cta_url',
    call: 'cta_call',
    call_button: 'cta_call',
    cta_call: 'cta_call',
    copy: 'cta_copy',
    copy_button: 'cta_copy',
    cta_copy: 'cta_copy',
    catalog: 'cta_catalog',
    cta_catalog: 'cta_catalog',
    mpm: 'mpm',
    cta_mpm: 'mpm',
    flow: 'cta_flow',
    cta_flow: 'cta_flow',
    reminder: 'cta_reminder',
    cta_reminder: 'cta_reminder',
    cancel_reminder: 'cta_cancel_reminder',
    cta_cancel_reminder: 'cta_cancel_reminder',
    address: 'address_message',
    address_message: 'address_message',
    location: 'send_location',
    send_location: 'send_location',
    webview: 'open_webview',
    open_webview: 'open_webview',
    transaction_details: 'wa_payment_transaction_details',
    wa_payment_transaction_details: 'wa_payment_transaction_details',
    greeting_catalog: 'automated_greeting_message_view_catalog',
    automated_greeting_message_view_catalog: 'automated_greeting_message_view_catalog',
    galaxy: 'galaxy_message',
    galaxy_message: 'galaxy_message',
    select: 'single_select',
    single_select: 'single_select',
    review_and_pay: 'review_and_pay',
    payment_info: 'payment_info',
    call_permission_request: 'call_permission_request'
  };
  const rawNames = new Set([...Object.values(names), 'flow']);
  const textRequired = new Set([
    'quick_reply',
    'cta_url',
    'cta_call',
    'cta_copy',
    'cta_reminder',
    'cta_cancel_reminder',
    'address_message',
    'send_location'
  ]);
  const ids = new Set();
  return buttons.map((button, index) => {
    const legacyQuickReply = !button?.type && !button?.name && (
      (button?.buttonId && button?.buttonText?.displayText) ||
      button?.id != null || button?.text != null || button?.displayText != null
    );
    if (button?.name && button?.buttonParamsJson != null && !button?.type) {
      const name = String(button.name);
      if (!rawNames.has(name)) {
        throw new Boom(`interactiveRows[${index}].name is not a supported native flow type`, {
          statusCode: 400
        });
      }
      const buttonParamsJson = typeof button.buttonParamsJson === 'string' ? button.buttonParamsJson : JSON.stringify(button.buttonParamsJson);
      try {
        const parsed = JSON.parse(buttonParamsJson);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('expected a JSON object');
        }
      } catch (err) {
        throw new Boom(`interactiveRows[${index}].buttonParamsJson is invalid: ${err.message}`, {
          statusCode: 400
        });
      }
      return {
        name,
        buttonParamsJson
      };
    }
    const name = names[button?.type ?? button?.name ?? (legacyQuickReply ? 'quick_reply' : undefined)];
    if (!name) {
      throw new Boom(`interactiveRows[${index}].type must be a supported CTA type`, {
        statusCode: 400
      });
    }
    let displayText = button?.displayText ?? button?.buttonText?.displayText ?? button?.text ?? button?.title;
    if (name === 'quick_reply' && legacyQuickReply && (typeof displayText !== 'string' || !displayText.trim())) {
      displayText = `Button ${index + 1}`;
    }
    if (textRequired.has(name) && (typeof displayText !== 'string' || !displayText.trim() || displayText.length > 30)) {
      throw new Boom(`interactiveRows[${index}].displayText must be a non-empty string no longer than 30 characters`, {
        statusCode: 400
      });
    }
    const params = {};
    if (typeof displayText === 'string' && displayText.trim()) {
      params.display_text = displayText.trim();
    }
    if (name === 'quick_reply') {
      let id = button?.id ?? button?.buttonId;
      if (legacyQuickReply && (typeof id !== 'string' || !id.trim())) {
        id = `quick_${index + 1}`;
      }
      if (typeof id !== 'string' || !id.trim() || id.length > 256) {
        throw new Boom(`interactiveRows[${index}].id must be a non-empty string no longer than 256 characters`, {
          statusCode: 400
        });
      }
      if (ids.has(id.trim())) {
        throw new Boom(`duplicate interactive row id: ${id.trim()}`, {
          statusCode: 400
        });
      }
      ids.add(id.trim());
      params.id = id.trim();
    } else if (name === 'cta_url') {
      const url = button?.url ?? button?.displayUrl;
      if (typeof url !== 'string' || !url.trim()) {
        throw new Boom(`interactiveRows[${index}].url must be a non-empty string`, {
          statusCode: 400
        });
      }
      params.url = url.trim();
      if (typeof button?.merchantUrl === 'string' && button.merchantUrl.trim()) {
        params.merchant_url = button.merchantUrl.trim();
      }
    } else if (name === 'cta_call') {
      const phoneNumber = button?.phoneNumber ?? button?.phone;
      if (typeof phoneNumber !== 'string' || !phoneNumber.trim()) {
        throw new Boom(`interactiveRows[${index}].phoneNumber must be a non-empty string`, {
          statusCode: 400
        });
      }
      params.phone_number = phoneNumber.trim();
    } else if (name === 'cta_copy') {
      const couponCode = button?.couponCode ?? button?.code;
      if (typeof couponCode !== 'string' || !couponCode.trim()) {
        throw new Boom(`interactiveRows[${index}].couponCode must be a non-empty string`, {
          statusCode: 400
        });
      }
      params.coupon_code = couponCode.trim();
    } else if (name === 'cta_catalog') {
      const businessPhoneNumber = button?.businessPhoneNumber ?? button?.businessPhone;
      if (typeof businessPhoneNumber === 'string' && businessPhoneNumber.trim()) {
        params.business_phone_number = businessPhoneNumber.trim();
      }
      if (!params.display_text && !params.business_phone_number) {
        throw new Boom(`interactiveRows[${index}] requires displayText or businessPhoneNumber`, {
          statusCode: 400
        });
      }
    } else if (name === 'mpm') {
      const productId = button?.productId ?? button?.id;
      if (typeof productId !== 'string' || !productId.trim()) {
        throw new Boom(`interactiveRows[${index}].productId must be a non-empty string`, {
          statusCode: 400
        });
      }
      params.product_id = productId.trim();
      if (typeof button?.catalogId === 'string' && button.catalogId.trim()) {
        params.catalog_id = button.catalogId.trim();
      }
    } else if (name === 'cta_flow') {
      const flowId = button?.flowId ?? button?.flowCtaId;
      if (typeof flowId !== 'string' && typeof flowId !== 'number') {
        throw new Boom(`interactiveRows[${index}].flowId must be a string or number`, {
          statusCode: 400
        });
      }
      params.flow_id = String(flowId);
      if (button?.flowToken != null) {
        params.flow_token = String(button.flowToken);
      }
    } else if (name === 'open_webview') {
      const title = button?.title ?? button?.displayText;
      const link = button?.link ?? (button?.url ? { url: button.url } : undefined);
      const linkUrl = typeof link === 'string' ? link : link?.url;
      if (typeof title !== 'string' || !title.trim()) {
        throw new Boom(`interactiveRows[${index}].title must be a non-empty string`, {
          statusCode: 400
        });
      }
      if (typeof linkUrl !== 'string' || !linkUrl.trim()) {
        throw new Boom(`interactiveRows[${index}].link.url must be a non-empty string`, {
          statusCode: 400
        });
      }
      delete params.display_text;
      params.title = title.trim();
      params.link = {
        ...(link && typeof link === 'object' ? link : {}),
        url: linkUrl.trim()
      };
    } else if (name === 'single_select') {
      const title = button?.title ?? button?.displayText;
      if (typeof title !== 'string' || !title.trim()) {
        throw new Boom(`interactiveRows[${index}].title must be a non-empty string`, {
          statusCode: 400
        });
      }
      if (!Array.isArray(button?.sections) || button.sections.length < 1) {
        throw new Boom(`interactiveRows[${index}].sections must be a non-empty array`, {
          statusCode: 400
        });
      }
      delete params.display_text;
      params.title = title.trim();
      params.sections = button.sections;
    } else if (name === 'wa_payment_transaction_details') {
      const transactionId = button?.transactionId;
      if (typeof transactionId !== 'string' || !transactionId.trim()) {
        throw new Boom(`interactiveRows[${index}].transactionId must be a non-empty string`, {
          statusCode: 400
        });
      }
      params.transaction_id = transactionId.trim();
    } else if (name === 'automated_greeting_message_view_catalog') {
      const businessPhoneNumber = button?.businessPhoneNumber ?? button?.businessPhone;
      const catalogProductId = button?.catalogProductId;
      if (typeof businessPhoneNumber !== 'string' || !businessPhoneNumber.trim()) {
        throw new Boom(`interactiveRows[${index}].businessPhoneNumber must be a non-empty string`, {
          statusCode: 400
        });
      }
      if (typeof catalogProductId !== 'string' || !catalogProductId.trim()) {
        throw new Boom(`interactiveRows[${index}].catalogProductId must be a non-empty string`, {
          statusCode: 400
        });
      }
      delete params.display_text;
      params.business_phone_number = businessPhoneNumber.trim();
      params.catalog_product_id = catalogProductId.trim();
    } else if (name === 'galaxy_message') {
      const flowToken = button?.flowToken;
      const flowId = button?.flowId;
      if (flowToken == null || String(flowToken).length < 1) {
        throw new Boom(`interactiveRows[${index}].flowToken must be a non-empty string`, {
          statusCode: 400
        });
      }
      if (flowId == null || String(flowId).length < 1) {
        throw new Boom(`interactiveRows[${index}].flowId must be a non-empty string`, {
          statusCode: 400
        });
      }
      delete params.display_text;
      params.flow_token = String(flowToken);
      params.flow_id = String(flowId);
    } else if (name === 'review_and_pay' || name === 'payment_info' || name === 'call_permission_request') {
      if (button?.params && typeof button.params === 'object' && !Array.isArray(button.params)) {
        Object.assign(params, button.params);
      }
    }
    return {
      name,
      buttonParamsJson: JSON.stringify(params)
    };
  });
};
export const generateVCard = ({ name, displayName, number, phone, org, organization } = {}) => {
  const contactName = displayName || name || 'Contact';
  const rawNum = String(number || phone || '').replace(/[^\d]/g, '');
  const orgLine = org || organization ? `\nORG:${org || organization};` : '';
  return `BEGIN:VCARD\nVERSION:3.0\nN:;${contactName};;;;\nFN:${contactName}${orgLine}\nitem1.TEL;waid=${rawNum || 'unknown'}:${rawNum || 'unknown'}\nitem1.X-ABLabel:Ponsel\nEND:VCARD`;
};
export const normalizeContactItem = contact => {
  if (typeof contact === 'string') {
    const rawNumber = contact.includes('@') ? contact.split('@')[0] : contact;
    return {
      displayName: rawNumber,
      vcard: generateVCard({ name: rawNumber, number: rawNumber })
    };
  }
  if (!contact || typeof contact !== 'object') {
    throw new Boom('Invalid contact structure', { statusCode: 400 });
  }
  if (contact.vcard) {
    return {
      displayName: contact.displayName || contact.name || '',
      vcard: contact.vcard
    };
  }
  if (contact.number || contact.phone) {
    const name = contact.displayName || contact.name || String(contact.number || contact.phone);
    return {
      displayName: name,
      vcard: generateVCard({
        name,
        number: contact.number || contact.phone,
        org: contact.org || contact.organization
      })
    };
  }
  return contact;
};
export const createFakeContact = ({
  name = 'WhatsApp',
  displayName,
  number = '0',
  jid,
  vcard,
  key = {}
} = {}) => {
  const contactName = displayName || name || 'WhatsApp';
  const cleanNumber = jid ? jid.split('@')[0] : (number ? String(number).replace(/[^\d]/g, '') : 'unknown');
  const contactVcard = vcard || generateVCard({ name: contactName, number: cleanNumber });
  return {
    key: {
      fromMe: false,
      participant: '0@s.whatsapp.net',
      remoteJid: 'status@broadcast',
      id: generateMessageIDV2(),
      ...key
    },
    message: {
      contactMessage: {
        displayName: contactName,
        vcard: contactVcard
      }
    }
  };
};
const buildInteractiveHeader = async (message, options) => {
  if (message.image) {
    const mediaContent = await prepareWAMessageMedia({
      image: message.image,
      gifPlayback: message.gifPlayback,
      fileName: message.fileName,
      mimetype: message.mimetype
    }, options);
    return {
      hasMediaAttachment: true,
      imageMessage: mediaContent.imageMessage
    };
  }
  if (message.video) {
    const mediaContent = await prepareWAMessageMedia({
      video: message.video,
      gifPlayback: message.gifPlayback,
      fileName: message.fileName,
      mimetype: message.mimetype
    }, options);
    return {
      hasMediaAttachment: true,
      videoMessage: mediaContent.videoMessage
    };
  }
  if (message.document) {
    const mediaContent = await prepareWAMessageMedia({
      document: message.document,
      fileName: message.fileName,
      mimetype: message.mimetype
    }, options);
    return {
      hasMediaAttachment: true,
      documentMessage: mediaContent.documentMessage
    };
  }
  if (message.location) {
    return {
      hasMediaAttachment: true,
      locationMessage: WAProto.Message.LocationMessage.create(message.location)
    };
  }
  if (message.product) {
    const productContent = await prepareWAMessageMedia({
      image: message.product.productImage
    }, options);
    return {
      hasMediaAttachment: true,
      productMessage: WAProto.Message.ProductMessage.create({
        ...message.product,
        productImage: productContent.imageMessage
      })
    };
  }
  if (message.title) {
    return {
      title: String(message.title),
      hasMediaAttachment: false
    };
  }
  return undefined;
};
export const generateWAMessageContent = async (message, options) => {
  var _a, _b;
  // Raw bytes passed directly as the content are treated as an encoded WAProto.Message.
  if (message instanceof Uint8Array) {
    return decodeRawProtoMessage(message);
  }
  let m = {};
  if (message && typeof message === 'object' && 'message' in message && message.message) {
    message = message.message;
  }
  if (RAW_PROTO_KEYS.some(key => hasNonNullishProperty(message, key))) {
    const raw = RAW_PROTO_KEYS.map(key => message[key]).find(value => value !== null && value !== undefined);
    return decodeRawProtoMessage(raw);
  } else if (hasNonNullishProperty(message, 'buttons') || hasNonNullishProperty(message, 'replyButtons')) {
    const buttonInput = message.replyButtons ?? message.buttons;
    const bodyText = message.text ?? message.caption ?? '';
    if (typeof bodyText !== 'string' || !bodyText.trim()) {
      throw new Boom('button messages require non-empty text or caption', {
        statusCode: 400
      });
    }
    // Quick replies render as native buttons up to 3 items. Beyond that,
    // fall back to native-flow rows (which have no such cap) automatically so
    // callers can pass any number of buttons without switching message types.
    // `forceNativeFlow` pins the native-flow shape even for <=3 buttons, which
    // iOS renders more reliably than the legacy template buttons.
    const nativeFlow = buttonInput.length > 3 || message.forceNativeFlow === true;
    const buttons = nativeFlow ?
      normalizeNativeFlowButtons(buttonInput.map(button => ({
        type: button?.type ?? button?.name ??
          (button?.url ?? button?.displayUrl ? 'url' :
            button?.phoneNumber ?? button?.phone ? 'call' :
              button?.couponCode ?? button?.code ? 'copy' : 'quick_reply'),
        id: button?.id ?? button?.buttonId,
        displayText: button?.displayText ?? button?.buttonText?.displayText ?? button?.text,
        url: button?.url ?? button?.displayUrl,
        phoneNumber: button?.phoneNumber ?? button?.phone,
        couponCode: button?.couponCode ?? button?.code,
        productId: button?.productId,
        catalogId: button?.catalogId,
        flowId: button?.flowId ?? button?.flowCtaId,
        flowToken: button?.flowToken,
        merchantUrl: button?.merchantUrl,
        businessPhoneNumber: button?.businessPhoneNumber ?? button?.businessPhone,
        catalogProductId: button?.catalogProductId,
        transactionId: button?.transactionId,
        sections: button?.sections,
        link: button?.link,
        params: button?.params
      }))) :
      normalizeQuickReplyButtons(buttonInput);
    const header = await buildInteractiveHeader(message, options);
    m.interactiveMessage = WAProto.Message.InteractiveMessage.create({
      ...(header ? { header } : {}),
      body: {
        text: bodyText
      },
      ...(message.footer ? {
        footer: {
          text: String(message.footer)
        }
      } : {}),
      nativeFlowMessage: buildNativeFlowMessage(nativeFlow ? buttons : buttons.map(button => ({
        name: 'quick_reply',
        buttonParamsJson: JSON.stringify({
          display_text: button.displayText,
          id: button.id
        })
      })), message)
    });
  } else if (hasNonNullishProperty(message, 'interactiveRows') || hasNonNullishProperty(message, 'interactiveButtons')) {
    const bodyText = message.text ?? message.caption ?? '';
    if (typeof bodyText !== 'string' || !bodyText.trim()) {
      throw new Boom('interactive row messages require non-empty text or caption', {
        statusCode: 400
      });
    }
    const header = await buildInteractiveHeader(message, options);
    m.interactiveMessage = WAProto.Message.InteractiveMessage.create({
      ...(header ? { header } : {}),
      body: {
        text: bodyText
      },
      ...(message.footer ? {
        footer: {
          text: String(message.footer)
        }
      } : {}),
      nativeFlowMessage: buildNativeFlowMessage(
        normalizeNativeFlowButtons(message.interactiveRows ?? message.interactiveButtons, {
          warnOnOverflow: true,
          logger: options?.logger
        }),
        message
      )
    });
  } else if (hasNonNullishProperty(message, 'list')) {
    m.listMessage = WAProto.Message.ListMessage.create(normalizeListMessage(message.list));
  } else if (hasNonNullishProperty(message, 'linkedText')) {
    // Experimental blue-link text via the AI rich-response renderer;
    // see linkedTextToAIRichResponse. Caller contextInfo merges into the
    // rich envelope, where clients actually read it.
    const richResponse = linkedTextToAIRichResponse(message.linkedText);
    richResponse.contextInfo = {
      ...richResponse.contextInfo,
      ...message.contextInfo
    };
    m.botForwardedMessage = {
      message: {
        richResponseMessage: richResponse
      }
    };
  } else if (hasNonNullishProperty(message, 'text')) {
    const extContent = {
      text: message.text
    };
    let urlInfo = message.linkPreview;
    if (typeof urlInfo === 'undefined') {
      urlInfo = await generateLinkPreviewIfRequired(message.text, options.getUrlInfo, options.logger);
    }
    if (urlInfo) {
      extContent.matchedText = urlInfo['matched-text'];
      extContent.jpegThumbnail = urlInfo.jpegThumbnail;
      extContent.description = urlInfo.description;
      extContent.title = urlInfo.title;
      extContent.previewType = 0;
      const img = urlInfo.highQualityThumbnail;
      if (img) {
        extContent.thumbnailDirectPath = img.directPath;
        extContent.mediaKey = img.mediaKey;
        extContent.mediaKeyTimestamp = img.mediaKeyTimestamp;
        extContent.thumbnailWidth = img.width;
        extContent.thumbnailHeight = img.height;
        extContent.thumbnailSha256 = img.fileSha256;
        extContent.thumbnailEncSha256 = img.fileEncSha256;
      }
    }
    if (options.backgroundColor) {
      extContent.backgroundArgb = await assertColor(options.backgroundColor);
    }
    if (options.font) {
      extContent.font = options.font;
    }
    m.extendedTextMessage = extContent;
  } else if (hasNonNullishProperty(message, 'contactMessage')) {
    m.contactMessage = WAProto.Message.ContactMessage.create(normalizeContactItem(message.contactMessage));
  } else if (hasNonNullishProperty(message, 'contact')) {
    m.contactMessage = WAProto.Message.ContactMessage.create(normalizeContactItem(message.contact));
  } else if (hasNonNullishProperty(message, 'contacts')) {
    const rawContacts = Array.isArray(message.contacts)
      ? message.contacts
      : (Array.isArray(message.contacts?.contacts) ? message.contacts.contacts : [message.contacts]);
    const normalizedList = rawContacts.map(normalizeContactItem);
    const contactLen = normalizedList.length;
    if (!contactLen) {
      throw new Boom('require atleast 1 contact', {
        statusCode: 400
      });
    }
    if (contactLen === 1) {
      m.contactMessage = WAProto.Message.ContactMessage.create(normalizedList[0]);
    } else {
      const displayName = (typeof message.contacts === 'object' && !Array.isArray(message.contacts) && message.contacts.displayName)
        ? message.contacts.displayName
        : `${contactLen} Contacts`;
      m.contactsArrayMessage = WAProto.Message.ContactsArrayMessage.create({
        displayName,
        contacts: normalizedList
      });
    }
  } else if (hasNonNullishProperty(message, 'location')) {
    m.locationMessage = WAProto.Message.LocationMessage.create(message.location);
  } else if (hasNonNullishProperty(message, 'react')) {
    if (message.react.sticker) {
      const {
        sticker,
        animated,
        isAnimated,
        ...react
      } = message.react;
      const prepared = await prepareStickerReactionSticker(sticker, {
        ...options,
        animated: animated ?? isAnimated
      });
      m = buildStickerReaction(prepared, react.key);
    } else {
      if (!message.react.senderTimestampMs) {
        message.react.senderTimestampMs = Date.now();
      }
      m.reactionMessage = WAProto.Message.ReactionMessage.create(message.react);
    }
  } else if (hasNonNullishProperty(message, 'stickerReact')) {
    // A sticker reaction is a plain stickerMessage whose messageContextInfo
    // carries a STICKER_ANNOTATION (11) association pointing at the
    // reacted-to message; there is no dedicated protobuf slot for it.
    const {
      key,
      sticker,
      ...stickerOptions
    } = message.stickerReact;
    if (!key?.id) {
      throw new Boom('stickerReact needs the key of the message being reacted to', {
        statusCode: 400
      });
    }
    const prepared = await prepareStickerReactionSticker(sticker ?? stickerOptions, {
      ...options,
      ...stickerOptions
    });
    m = buildStickerReaction(prepared, key);
  } else if (hasNonNullishProperty(message, 'delete')) {
    m.protocolMessage = {
      key: message.delete,
      type: WAProto.Message.ProtocolMessage.Type.REVOKE
    };
  } else if (hasNonNullishProperty(message, 'forward')) {
    m = generateForwardMessageContent(message.forward, message.force);
  } else if (hasNonNullishProperty(message, 'disappearingMessagesInChat')) {
    const exp = typeof message.disappearingMessagesInChat === 'boolean' ? message.disappearingMessagesInChat ? WA_DEFAULT_EPHEMERAL : 0 : message.disappearingMessagesInChat;
    m = prepareDisappearingMessageSettingContent(exp);
  } else if (hasNonNullishProperty(message, 'botInvoke')) {
    m.botInvokeMessage = {
      message: message.botInvoke
    };
  } else if (hasNonNullishProperty(message, 'groupInvite')) {
    m.groupInviteMessage = {};
    m.groupInviteMessage.inviteCode = message.groupInvite.inviteCode;
    m.groupInviteMessage.inviteExpiration = message.groupInvite.inviteExpiration;
    m.groupInviteMessage.caption = message.groupInvite.caption ?? message.groupInvite.text;
    m.groupInviteMessage.groupJid = message.groupInvite.groupJid ?? message.groupInvite.jid;
    m.groupInviteMessage.groupName = message.groupInvite.groupName ?? message.groupInvite.subject;
    if (message.groupInvite.jpegThumbnail) {
      m.groupInviteMessage.jpegThumbnail = message.groupInvite.jpegThumbnail;
    } else if (options.getProfilePicUrl && m.groupInviteMessage.groupJid) {
      try {
        const pfpUrl = await options.getProfilePicUrl(m.groupInviteMessage.groupJid, 'preview');
        if (pfpUrl) {
          const resp = await fetch(pfpUrl, {
            method: 'GET',
            dispatcher: options?.options?.dispatcher
          });
          if (resp?.ok) {
            const buf = Buffer.from(await resp.arrayBuffer());
            m.groupInviteMessage.jpegThumbnail = buf;
          }
        }
      } catch (e) {
        // ignore profile pic fetch errors
      }
    }
  } else if (hasNonNullishProperty(message, 'pin')) {
    m.pinInChatMessage = {};
    m.messageContextInfo = {};
    m.pinInChatMessage.key = message.pin;
    m.pinInChatMessage.type = message.type;
    m.pinInChatMessage.senderTimestampMs = Date.now();
    m.messageContextInfo.messageAddOnDurationInSecs = message.type === 1 ? message.time || 86400 : 0;
  } else if (hasNonNullishProperty(message, 'buttonReply')) {
    switch (message.type) {
      case 'template':
        m.templateButtonReplyMessage = {
          selectedDisplayText: message.buttonReply.displayText,
          selectedId: message.buttonReply.id,
          selectedIndex: message.buttonReply.index
        };
        break;
      case 'plain':
        m.buttonsResponseMessage = {
          selectedButtonId: message.buttonReply.id,
          selectedDisplayText: message.buttonReply.displayText,
          type: proto.Message.ButtonsResponseMessage.Type.DISPLAY_TEXT
        };
        break;
    }
  } else if (hasOptionalProperty(message, 'ptv') && message.ptv) {
    const {
      videoMessage
    } = await prepareWAMessageMedia({
      video: message.video
    }, options);
    m.ptvMessage = videoMessage;
  } else if (hasNonNullishProperty(message, 'product')) {
    const {
      imageMessage
    } = await prepareWAMessageMedia({
      image: message.product.productImage
    }, options);
    m.productMessage = WAProto.Message.ProductMessage.create({
      ...message,
      product: {
        ...message.product,
        productImage: imageMessage
      }
    });
  } else if (hasNonNullishProperty(message, 'listReply')) {
    m.listResponseMessage = {
      ...message.listReply
    };
  } else if (hasNonNullishProperty(message, 'event')) {
    m.eventMessage = {};
    const startTime = Math.floor(message.event.startDate.getTime() / 1000);
    if (message.event.call && options.getCallLink) {
      const token = await options.getCallLink(message.event.call, {
        startTime
      });
      m.eventMessage.joinLink = (message.event.call === 'audio' ? CALL_AUDIO_PREFIX : CALL_VIDEO_PREFIX) + token;
    }
    m.messageContextInfo = {
      messageSecret: message.event.messageSecret || randomBytes(32)
    };
    m.eventMessage.name = message.event.name;
    m.eventMessage.description = message.event.description;
    m.eventMessage.startTime = startTime;
    m.eventMessage.endTime = message.event.endDate ? message.event.endDate.getTime() / 1000 : undefined;
    m.eventMessage.isCanceled = message.event.isCancelled ?? false;
    m.eventMessage.extraGuestsAllowed = message.event.extraGuestsAllowed;
    m.eventMessage.isScheduleCall = message.event.isScheduleCall ?? false;
    m.eventMessage.location = message.event.location;
  } else if (hasNonNullishProperty(message, 'poll')) {
    (_a = message.poll).selectableCount || (_a.selectableCount = 0);
    (_b = message.poll).toAnnouncementGroup || (_b.toAnnouncementGroup = false);
    if (!Array.isArray(message.poll.values)) {
      throw new Boom('Invalid poll values', {
        statusCode: 400
      });
    }
    if (message.poll.selectableCount < 0 || message.poll.selectableCount > message.poll.values.length) {
      throw new Boom(`poll.selectableCount in poll should be >= 0 and <= ${message.poll.values.length}`, {
        statusCode: 400
      });
    }
    m.messageContextInfo = {
      messageSecret: message.poll.messageSecret || randomBytes(32)
    };
    const pollCreationMessage = {
      name: message.poll.name,
      selectableOptionsCount: message.poll.selectableCount,
      options: message.poll.values.map(optionName => ({
        optionName
      }))
    };
    if (message.poll.pollType === 'QUIZ') {
      if (message.poll.selectableCount > 1) {
        throw new Boom('quiz polls only support a single selectable option', {
          statusCode: 400
        });
      }
      const correctAnswer = message.poll.correctAnswer;
      if (correctAnswer === undefined || correctAnswer === null) {
        throw new Boom('quiz polls require poll.correctAnswer', {
          statusCode: 400
        });
      }
      pollCreationMessage.pollType = proto.Message.PollType.QUIZ;
      pollCreationMessage.correctAnswer = {
        optionName: String(correctAnswer)
      };
    }
    if (message.poll.endTime !== undefined) {
      // The API takes unix seconds (as documented); the protobuf field is
      // unix milliseconds, so convert instead of passing the value raw --
      // a raw seconds value reads as 1970 and the poll renders already ended.
      if (message.poll.endTime > 4100000000) {
        throw new Boom('poll endTime must be unix seconds, not milliseconds', {
          statusCode: 400
        });
      }
      if (message.poll.endTime <= Date.now() / 1000) {
        throw new Boom('poll endTime must be in the future', {
          statusCode: 400
        });
      }
      pollCreationMessage.endTime = message.poll.endTime * 1000;
    }
    if (typeof message.poll.hideParticipantName === 'boolean') {
      pollCreationMessage.hideParticipantName = message.poll.hideParticipantName;
    }
    if (typeof message.poll.allowAddOption === 'boolean') {
      pollCreationMessage.allowAddOption = message.poll.allowAddOption;
    }
    if (message.poll.toAnnouncementGroup) {
      m.pollCreationMessageV2 = pollCreationMessage;
    } else {
      if (message.poll.selectableCount === 1) {
        m.pollCreationMessageV3 = pollCreationMessage;
      } else {
        m.pollCreationMessage = pollCreationMessage;
      }
    }
  } else if (hasNonNullishProperty(message, 'pollVote')) {
    const {
      pollCreationMessageKey,
      pollEncKey,
      selectedOptions,
      pollCreatorJid,
      voterJid
    } = message.pollVote;
    if (!pollCreationMessageKey?.id) {
      throw new Boom('pollVote.pollCreationMessageKey must have an id', {
        statusCode: 400
      });
    }
    if (!pollEncKey?.length) {
      throw new Boom('pollVote.pollEncKey is required', {
        statusCode: 400
      });
    }
    if (!Array.isArray(selectedOptions)) {
      throw new Boom('pollVote.selectedOptions must be an array', {
        statusCode: 400
      });
    }
    for (const [field, value] of [['pollCreatorJid', pollCreatorJid], ['voterJid', voterJid]]) {
      if (!value || jidNormalizedUser(value) !== value) {
        throw new Boom(`pollVote.${field} must be a JID without device, got ${value}`, {
          statusCode: 400
        });
      }
      const server = jidDecode(value)?.server;
      if (server !== 'lid' && server !== 's.whatsapp.net') {
        throw new Boom(`pollVote.${field} must be a LID or phone-number JID, got ${value}`, {
          statusCode: 400
        });
      }
    }
    if (jidDecode(pollCreatorJid)?.server !== jidDecode(voterJid)?.server) {
      throw new Boom(`pollVote.pollCreatorJid and pollVote.voterJid must use the same addressing mode, got ${pollCreatorJid} and ${voterJid}`, {
        statusCode: 400
      });
    }
    m.pollUpdateMessage = {
      pollCreationMessageKey,
      vote: encryptPollVote({
        selectedOptions: selectedOptions.map(option => sha256(Buffer.from(String(option))))
      }, {
        pollCreatorJid,
        pollMsgId: pollCreationMessageKey.id,
        pollEncKey,
        voterJid
      }),
      metadata: {},
      senderTimestampMs: Date.now()
    };
  } else if (hasNonNullishProperty(message, 'album')) {
    m.albumMessage = {
      expectedImageCount: message.album.expectedImageCount,
      expectedVideoCount: message.album.expectedVideoCount
    };
  } else if (hasNonNullishProperty(message, 'sharePhoneNumber')) {
    m.protocolMessage = {
      type: proto.Message.ProtocolMessage.Type.SHARE_PHONE_NUMBER
    };
  } else if (hasNonNullishProperty(message, 'requestPhoneNumber')) {
    m.requestPhoneNumberMessage = {};
  } else if (hasNonNullishProperty(message, 'limitSharing')) {
    m.protocolMessage = {
      type: proto.Message.ProtocolMessage.Type.LIMIT_SHARING,
      limitSharing: {
        sharingLimited: message.limitSharing === true,
        trigger: 1,
        limitSharingSettingTimestamp: Date.now(),
        initiatedByMe: true
      }
    };
  } else if (hasNonNullishProperty(message, 'chatTheme')) {
    const theme = message.chatTheme || {};
    const themeSetting = {};
    if (theme.settingTimestampMs != null) {
      themeSetting.settingTimestampMs = theme.settingTimestampMs;
    }
    if (theme.clearTheme) {
      themeSetting.clearTheme = true;
    }
    if (theme.colorSchemeId || theme.chatThemeId) {
      const colorSchemeId = theme.colorSchemeId ||
        (String(theme.chatThemeId).includes('@') ? theme.chatThemeId : `${theme.chatThemeId}@Tonal`);
      themeSetting.colorSchemeId = String(colorSchemeId);
    }
    if (theme.defaultWallpaper) {
      themeSetting.defaultWallpaper = proto.Message.ChatDefaultWallpaper.fromObject(
        typeof theme.defaultWallpaper === 'object' ? theme.defaultWallpaper : {}
      );
    }
    if (theme.solidColor) {
      const solidColor = typeof theme.solidColor === 'object' ? theme.solidColor : {};
      const solid = {
        backgroundLightArgb: toArgbColor(solidColor.colorLight || solidColor.color, 0xffffffff),
        backgroundDarkArgb: toArgbColor(solidColor.colorDark || solidColor.color, 0xff000000),
        isDoodleEnabled: solidColor.isDoodleEnabled ?? false
      };
      if (solidColor.doodleColorLight != null) {
        solid.doodleLightArgb = toArgbColor(solidColor.doodleColorLight);
      }
      if (solidColor.doodleColorDark != null) {
        solid.doodleDarkArgb = toArgbColor(solidColor.doodleColorDark);
      }
      themeSetting.solidColor = proto.Message.ChatSolidColorWallpaper.fromObject(solid);
    }
    if (theme.stockImage) {
      const stockImage = typeof theme.stockImage === 'object' ? theme.stockImage : {};
      themeSetting.stockImage = proto.Message.ChatStockImageWallpaper.fromObject({
        stockImageId: stockImage.stockImageId || stockImage.id,
        dimLevel: stockImage.dimLevel ?? (stockImage.opacity != null ? stockImage.opacity / 100 : 0)
      });
    }
    if (theme.animatedWallpaper) {
      const wallpaper = typeof theme.animatedWallpaper === 'object' ? theme.animatedWallpaper : {};
      themeSetting.animatedWallpaper = proto.Message.ChatAnimatedWallpaper.fromObject({
        animatedWallpaperId: wallpaper.id || wallpaper.animatedWallpaperId,
        dimLevel: wallpaper.dimLevel ?? (wallpaper.opacity != null ? wallpaper.opacity / 100 : 0)
      });
    }
    if (theme.customImage) {
      const customImage = theme.customImage.image !== undefined ? theme.customImage : { image: theme.customImage };
      const { imageMessage } = await prepareWAMessageMedia({
        image: customImage.image,
        mimetype: customImage.mimetype || 'image/jpeg'
      }, options);
      themeSetting.customImage = proto.Message.ChatCustomImageWallpaper.fromObject({
        directPath: imageMessage.directPath,
        mediaKey: imageMessage.mediaKey,
        fileEncSha256: imageMessage.fileEncSha256,
        fileSha256: imageMessage.fileSha256,
        dimLevel: customImage.dimLevel ?? (customImage.opacity != null ? customImage.opacity / 100 : 0)
      });
    }
    if (Object.keys(themeSetting).length) {
      m.protocolMessage = {
        type: proto.Message.ProtocolMessage.Type.CHAT_THEME_SETTING,
        chatThemeSetting: proto.Message.ChatThemeSetting.fromObject(themeSetting)
      };
    }
  } else if (hasNonNullishProperty(message, 'stickerPack')) {
    m.stickerPackMessage = await prepareStickerPackMessage(message.stickerPack, options);
  } else if (hasNonNullishProperty(message, 'audioSticker')) {
    m = await prepareAudioStickerMessage(message.audioSticker, options);
  } else if (hasNonNullishProperty(message, 'fakeAudio')) {
    // Convenience form: { fakeAudio: bytes, waveform?, seconds? }
    const fakeAudio = typeof message.fakeAudio === 'object' && !Buffer.isBuffer(message.fakeAudio) && !(message.fakeAudio instanceof Uint8Array)
      ? message.fakeAudio
      : message;
    m = await prepareWAMessageMedia({
      ...fakeAudio,
      audio: fakeAudio.audio ?? (Buffer.isBuffer(message.fakeAudio) || message.fakeAudio instanceof Uint8Array ? message.fakeAudio : undefined),
      fake: true
    }, options);
  } else {
    m = await prepareWAMessageMedia(message, options);
  }
  if (hasOptionalProperty(message, 'viewOnce') && !!message.viewOnce) {
    m = {
      viewOnceMessage: {
        message: m
      }
    };
  }
  if (hasOptionalProperty(message, 'mentions') && message.mentions?.length || hasOptionalProperty(message, 'mentionAll') && message.mentionAll) {
    const messageType = Object.keys(m)[0];
    const key = m[messageType];
    if (key && 'contextInfo' in key) {
      key.contextInfo = key.contextInfo || {};
      if (message.mentions?.length) {
        key.contextInfo.mentionedJid = message.mentions;
      }
      if (message.mentionAll) {
        key.contextInfo.nonJidMentions = 1;
      }
    } else if (key) {
      key.contextInfo = {
        mentionedJid: message.mentions,
        nonJidMentions: message.mentionAll ? 1 : 0
      };
    }
  }
  if (hasOptionalProperty(message, 'edit')) {
    m = {
      protocolMessage: {
        key: message.edit,
        editedMessage: m,
        timestampMs: Date.now(),
        type: WAProto.Message.ProtocolMessage.Type.MESSAGE_EDIT
      }
    };
  }
  const topLevelContext = message.contextInfo || {};
  if (message.isForwarded) topLevelContext.isForwarded = message.isForwarded;
  if (message.forwardingScore) topLevelContext.forwardingScore = message.forwardingScore;
  if (message.forwardedNewsletterMessageInfo) topLevelContext.forwardedNewsletterMessageInfo = message.forwardedNewsletterMessageInfo;
  if (message.externalAdReply) topLevelContext.externalAdReply = message.externalAdReply;

  if (Object.keys(topLevelContext).length > 0) {
    const messageType = Object.keys(m)[0];
    const key = m[messageType];
    if (key && typeof key === 'object') {
      key.contextInfo = {
        ...(key.contextInfo || {}),
        ...topLevelContext
      };
    }
  }
  if (hasOptionalProperty(message, 'albumParentKey') && !!message.albumParentKey) {
    m.messageContextInfo = {
      ...m.messageContextInfo,
      messageAssociation: {
        associationType: WAProto.MessageAssociation.AssociationType.MEDIA_ALBUM,
        parentMessageKey: message.albumParentKey
      }
    };
  }
  if (shouldIncludeReportingToken(m)) {
    m.messageContextInfo = m.messageContextInfo || {};
    if (!m.messageContextInfo.messageSecret) {
      m.messageContextInfo.messageSecret = randomBytes(32);
    }
  }
  return WAProto.Message.create(m);
};
export const BOT_HTML_RENDERING_CONFIG = {
  bloksVersioningId: '0903aa5f7f47de66789d5f4c86d3bd6e05e4bc3ff85e454a9f907d5ed7fef97c',
  pixelDensity: 2.75
};
const LEGACY_HTML_PRIMITIVE = 'FOAHtmlPrimitiveDemoDONOTUSE';
const DEFAULT_HTML_PRIMITIVE = 'GenAIaeacdsnwHtmlPrimitive';
// Neutral bot marker used by the published GenAI rich-message builders. The
// client only needs a bot JID to treat the payload as a forwarded bot card;
// callers can override it with `botJid` or omit it entirely with `botJid: false`.
const DEFAULT_BOT_JID = '0@bot';
const normalizeTrustedSources = value => Array.isArray(value) ? value.filter(source => typeof source === 'string' && source.trim()).map(source => source.trim()) : [];
const buildBotHtmlSection = (html, trustedSources, url, primitive = DEFAULT_HTML_PRIMITIVE) => {
  const isLegacy = primitive === LEGACY_HTML_PRIMITIVE;
  return {
    __typename: 'GenAIUnifiedResponseSection',
    view_model: {
      __typename: 'GenAISingleLayoutViewModel',
      primitive: {
        __typename: primitive,
        trusted_sources: normalizeTrustedSources(trustedSources),
        payload: String(html).trim(),
        ...(isLegacy || !url ? {} : {
          url
        })
      }
    }
  };
};
const buildRichBotHtmlSection = (html, trustedSources, url) => ({
  __typename: 'GenAIUnifiedResponseSection',
  view_model: {
    __typename: 'GenAISingleLayoutViewModel',
    primitive: {
      __typename: DEFAULT_HTML_PRIMITIVE,
      payload: String(html).trim(),
      url: url || '',
      trusted_sources: normalizeTrustedSources(trustedSources)
    }
  }
});
// WhatsApp parses `unifiedResponse.data` as ASCII. Escaping every non-ASCII
// code point (emoji, box-drawing characters, ...) keeps the base64 payload
// valid for clients that otherwise fail the parse and show a Download tile.
const encodeBotHtmlPayload = payload => Buffer.from(JSON.stringify(payload).replace(/[\u007f-\uffff]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`)).toString('base64');
/**
 * Convert an HTML card to readable plain text. Used as the fallback body when
 * a client cannot render (or rejects) the rich bot envelope.
 */
export const htmlToPlainText = (html, options = {}) => {
  const maxLength = Number.isFinite(options.maxLength) && options.maxLength > 0 ? Math.floor(options.maxLength) : 4000;
  let text = String(html ?? '');
  text = text.replace(/<(script|style|head)\b[\s\S]*?<\/\1>/gi, ' ');
  text = text.replace(/<br\s*\/?>/gi, '\n');
  text = text.replace(/<\/(p|div|li|tr|h[1-6]|blockquote|pre|section|article|header|footer)>/gi, '\n');
  text = text.replace(/<li[^>]*>/gi, '• ');
  text = text.replace(/<[^>]+>/g, '');
  text = text.replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#0*39;|&#x0*27;/gi, "'").replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code))).replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)));
  text = text.replace(/[ \t\f\v]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return text.length > maxLength ? `${text.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…` : text;
};
const buildRichBotHtmlScreen = ({
  html,
  tabs,
  title,
  tabHeader,
  trustedSources,
  url
}) => {
  const validTabs = (Array.isArray(tabs) ? tabs : []).filter(tab => String(tab?.html ?? tab?.payload ?? '').trim());
  const tabItems = validTabs.length ? validTabs : [{
    id: 'tab_0',
    tab_header: tabHeader,
    html
  }];
  const embeddedTabs = tabItems.map((tab, index) => {
    const tabHtml = String(tab?.html ?? tab?.payload ?? html ?? '').trim();
    return {
      id: tab?.id || `tab_${index}`,
      tab_header: tab?.tab_header || tab?.title || `HTML ${index + 1}`,
      sections: [buildRichBotHtmlSection(tabHtml, tab?.trustedSources || trustedSources, tab?.url || url)],
      step_entries: []
    };
  }).filter(tab => tab.sections[0].view_model.primitive.payload);
  return {
    title,
    embeddedScreen: {
      title,
      content: [{
        __typename: 'FOAIDNixelButtonSheets',
        tabs: embeddedTabs
      }]
    }
  };
};
export const generateBotHtmlResponse = (html, options = {}) => {
  const content = html && typeof html === 'object' && !Array.isArray(html) ? {
    ...options,
    ...html
  } : {
    ...options,
    html
  };
  // Remote media inside a bot card can never be verified by the client and
  // renders as "Can't verify the security of this media / Download". Strip it
  // by default; `stripUnverifiableMedia: false` restores the old behaviour.
  const removedMedia = [];
  const sanitizeHtml = value => {
    const source = typeof value === 'string' ? value : '';
    if (content.stripUnverifiableMedia === false) {
      return source.trim();
    }
    const { html: safeHtml, removed } = stripUnverifiableMedia(source);
    for (const url of removed) {
      if (!removedMedia.includes(url)) {
        removedMedia.push(url);
      }
    }
    return safeHtml.trim();
  };
  const htmlPayload = sanitizeHtml(content.html);
  const tabs = Array.isArray(content.tabs) ? content.tabs.map(tab => tab && typeof tab === 'object' ? {
    ...tab,
    html: sanitizeHtml(String(tab.html ?? tab.payload ?? ''))
  } : tab) : content.tabs;
  const hasTabs = Array.isArray(tabs) && tabs.some(tab => String(tab?.html ?? '').trim());
  if (!htmlPayload && !hasTabs) {
    throw new Boom('bot HTML responses require non-empty HTML content', {
      statusCode: 400
    });
  }
  const responseId = content.responseId || randomUUID();
  const explicitTrustedSources = normalizeTrustedSources(content.trustedSources);
  const trustedSources = content.autoTrustedSources === false ? explicitTrustedSources : [...new Set([...explicitTrustedSources, ...htmlTrustedHosts([htmlPayload, content.url, ...(Array.isArray(tabs) ? tabs.map(tab => tab?.html ?? '') : [])])])];
  const rich = hasTabs || content.rich === true || content.richHtml === true;
  const title = String(content.title || 'Preview');
  const primitive = content.primitive || DEFAULT_HTML_PRIMITIVE;
  let payload;
  let submessages = [];
  if (rich) {
    const {
      embeddedScreen
    } = buildRichBotHtmlScreen({
      html: htmlPayload,
      tabs,
      title,
      tabHeader: content.tabHeader,
      trustedSources,
      url: content.url
    });
    payload = {
      __typename: 'GenAIUnifiedResponse',
      response_id: responseId,
      sections: [{
        __typename: 'GenAIUnifiedResponseSection',
        view_model: {
          __typename: 'GenAISingleLayoutViewModel',
          primitive: {
            __typename: 'GenAIMarkdownTextUXPrimitive',
            text: `> ${title}`
          }
        }
      }],
      embedded_screens: [embeddedScreen]
    };
    submessages = [{
      messageType: 1,
      messageText: `> ${title}`
    }];
  } else {
    payload = {
      __typename: 'GenAIUnifiedResponse',
      response_id: responseId,
      sections: [buildBotHtmlSection(htmlPayload, trustedSources, content.url, primitive)]
    };
  }
  const existingContextInfo = content.messageContextInfo || {};
  const existingBotMetadata = existingContextInfo.botMetadata || {};
  const botMetadata = {
    pluginMetadata: {},
    ...existingBotMetadata,
    messageDisclaimerText: content.disclaimerText ?? existingBotMetadata.messageDisclaimerText ?? title,
    botResponseId: content.botResponseId ?? existingBotMetadata.botResponseId ?? responseId
  };
  // WhatsApp Business clients expect botRenderingConfigMetadata; normal clients
  // tolerate it. Include by default for both primitives, allow explicit override
  // or `false` to omit.
  const botRenderingConfigMetadata = content.botRenderingConfigMetadata === false ? undefined : (content.botRenderingConfigMetadata || existingBotMetadata.botRenderingConfigMetadata || BOT_HTML_RENDERING_CONFIG);
  if (botRenderingConfigMetadata) {
    botMetadata.botRenderingConfigMetadata = botRenderingConfigMetadata;
  }
  const richContextInfo = {
    forwardingScore: content.forwardingScore ?? 1,
    isForwarded: true,
    forwardOrigin: 4
  };
  const botJid = content.botJid === false ? undefined : content.botJid || DEFAULT_BOT_JID;
  if (botJid) {
    richContextInfo.forwardedAiBotMessageInfo = {
      botJid
    };
  }
  const quoted = content.quoted;
  if (quoted?.key) {
    if (quoted.key.id) richContextInfo.stanzaId = quoted.key.id;
    richContextInfo.participant = quoted.key.participant || quoted.participant || quoted.key.remoteJid;
    richContextInfo.quotedMessage = quoted.message;
  }
  Object.assign(richContextInfo, content.contextInfo ?? {});
  const response = {
    messageContextInfo: {
      deviceListMetadata: {},
      deviceListMetadataVersion: 2,
      ...existingContextInfo,
      botMetadata
    },
    botForwardedMessage: {
      message: {
        richResponseMessage: {
          submessages,
          messageType: 1,
          unifiedResponse: {
            data: encodeBotHtmlPayload(payload)
          },
          contextInfo: richContextInfo
        }
      }
    }
  };
  // Remote media dropped from the card. Non-enumerable so it never reaches the
  // protobuf encoder; callers can send these URLs as native media instead.
  Object.defineProperty(response, 'unverifiableMedia', {
    value: removedMedia,
    enumerable: false,
    configurable: true
  });
  return response;
};
const buildRichResponseContextInfo = (content, options = {}) => {
  const ctx = {
    forwardingScore: content.forwardingScore ?? 1,
    isForwarded: true,
    forwardOrigin: 4
  };
  const botJid = content.botJid ?? options.botJid;
  if (botJid !== false) {
    ctx.forwardedAiBotMessageInfo = {
      botJid: botJid || DEFAULT_BOT_JID
    };
  }
  const quoted = content.quoted ?? options.quoted;
  if (quoted?.key) {
    if (quoted.key.id) ctx.stanzaId = quoted.key.id;
    ctx.participant = quoted.key.participant || quoted.participant || quoted.key.remoteJid;
    ctx.quotedMessage = quoted.message;
  }
  return {
    ...ctx,
    ...(content.contextInfo ?? {}),
    ...(options.contextInfo ?? {})
  };
};
const buildRichResponseMessageContextInfo = (content, options = {}) => {
  const disclaimerText = content.disclaimerText ?? content.header?.disclaimerText;
  const botResponseId = content.botResponseId ?? options.botResponseId;
  const botMetadata = {
    ...(options.messageContextInfo?.botMetadata ?? {}),
    ...(content.messageContextInfo?.botMetadata ?? {}),
    ...(disclaimerText !== undefined ? { messageDisclaimerText: disclaimerText } : {}),
    ...(botResponseId !== undefined ? { botResponseId } : {})
  };
  const botRenderingConfigMetadata = content.botRenderingConfigMetadata === false
    ? undefined
    : (content.botRenderingConfigMetadata ?? options.botRenderingConfigMetadata ?? BOT_HTML_RENDERING_CONFIG);
  if (botRenderingConfigMetadata) {
    botMetadata.botRenderingConfigMetadata = botRenderingConfigMetadata;
  }
  if (!Object.keys(botMetadata).length) {
    return content.messageContextInfo ?? options.messageContextInfo;
  }
  return {
    deviceListMetadata: {},
    deviceListMetadataVersion: 2,
    ...(options.messageContextInfo ?? {}),
    ...(content.messageContextInfo ?? {}),
    botMetadata
  };
};
const assertRichResponseArray = (value, name) => {
  if (value !== undefined && !Array.isArray(value)) {
    throw new Boom(`sendRichMessage ${name} must be an array`, {
      statusCode: 400
    });
  }
};
const buildRichResponseSections = content => {
  const sections = [];
  const submessages = [];
  const header = content.header && typeof content.header === 'object' && !Array.isArray(content.header) ? content.header : {};
  const body = content.body && typeof content.body === 'object' && !Array.isArray(content.body) ? content.body : {};
  const footer = content.footer && typeof content.footer === 'object' && !Array.isArray(content.footer) ? content.footer : {};
  assertRichResponseArray(content.sections, 'sections');
  assertRichResponseArray(content.buttons ?? body.buttons, 'buttons');
  assertRichResponseArray(content.cards ?? body.cards, 'cards');
  assertRichResponseArray(footer.buttons, 'footer.buttons');
  if (content.text !== undefined && typeof content.text !== 'string') {
    throw new Boom('sendRichMessage text must be a string', {
      statusCode: 400
    });
  }
  if (Array.isArray(content.sections)) {
    sections.push(...content.sections);
  }
  if (header.title) {
    sections.push({
      __typename: 'GenAIUnifiedResponseSection',
      view_model: {
        __typename: 'GenAISingleLayoutViewModel',
        primitive: {
          __typename: 'FOATextPrimitive',
          text: `# ${header.title}`
        }
      }
    });
    submessages.push({
      messageType: 2,
      messageText: `# ${header.title}`
    });
  }
  if (header.image?.url) {
    const image = header.image;
    sections.push(image.inline ? {
      __typename: 'GenAIUnifiedResponseSection',
      view_model: {
        __typename: 'GenAISingleLayoutViewModel',
        primitive: {
          __typename: 'GenAIMarkdownTextUXPrimitive',
          text: '{{header}}.{{/header}}',
          inline_entities: [{
            __typename: 'GenAITextInlineEntity',
            key: 'header',
            metadata: {
              __typename: 'GenAILatexItem',
              latex_expression: '.',
              font_height: 24,
              padding: 4,
              latex_image: {
                __typename: 'GenAIMediaItem',
                mime_type: image.mime_type || 'image/png',
                url: image.url,
                url_fallback: image.url,
                width: image.width || 500,
                height: image.height || 500,
                expiration_timestamp_ms: Date.now() + 86400000
              }
            }
          }]
        }
      }
    } : {
      __typename: 'GenAIUnifiedResponseSection',
      view_model: {
        __typename: 'GenAISingleLayoutViewModel',
        primitive: {
          __typename: 'GenAIImagePrimitive',
          preview_image: {
            __typename: 'GenAIMediaItem',
            mime_type: image.mime_type || 'image/png',
            url: image.url
          },
          full_image: {
            __typename: 'GenAIMediaItem',
            mime_type: image.mime_type || 'image/png',
            url: image.url
          }
        }
      }
    });
  }
  if (content.text) {
    sections.push({
      __typename: 'GenAIUnifiedResponseSection',
      view_model: {
        __typename: 'GenAISingleLayoutViewModel',
        primitive: {
          __typename: 'GenAIMarkdownTextUXPrimitive',
          text: content.text
        }
      }
    });
    submessages.push({
      messageType: 2,
      messageText: content.text
    });
  }
  const buttons = content.buttons ?? body.buttons ?? [];
  const cards = content.cards ?? body.cards ?? [];
  const carousel = content.carousel ?? body.carousel ?? false;
  const row = content.row ?? body.row ?? false;
  const toast = content.toast ?? body.toast ?? '';
  const widgetCta = (label, toolCallId, cardToast = toast) => ({
    label: String(label),
    state: 'PENDING',
    kind: 'OTHER',
    tool_call_id: toolCallId,
    toast: {
      label: cardToast,
      __typename: 'GenAI3PExtWidgetToast'
    },
    __typename: 'GenAI3PExtWidgetCTA'
  });
  const widgetPrimitive = (title, ctas) => ({
    __typename: 'GenAI3PExtWidgetPrimitive',
    header: {
      __typename: 'GenAI3PExtWidgetStandardHeader',
      title: title || ''
    },
    body: {
      __typename: 'GenAI3PExtCalendarEventList',
      ctas,
      sections: []
    }
  });
  if ((carousel || row) && cards.length) {
    sections.push({
      __typename: 'GenAIUnifiedResponseSection',
      view_model: {
        primitives: cards.map((card, cardIndex) => widgetPrimitive(
          card?.title,
          (card?.buttons ?? []).map((label, buttonIndex) => widgetCta(label, `${cardIndex}${buttonIndex}`, card?.toast ?? toast))
        )),
        __typename: carousel ? 'GenAIHScrollLayoutViewModel' : 'GenAIActionRowLayoutViewModel'
      }
    });
  } else if (buttons.length) {
    sections.push({
      __typename: 'GenAIUnifiedResponseSection',
      view_model: {
        primitive: widgetPrimitive(body.title || content.title, buttons.map((label, index) => widgetCta(label, `${index}`))),
        __typename: 'GenAISingleLayoutViewModel'
      }
    });
  }
  if (footer.text || footer.url || footer.image?.url || (footer.buttons ?? []).length) {
    const image = footer.image && typeof footer.image === 'object' ? footer.image : {};
    const img = image.url ? [{
      __typename: 'GenAIMarkdownTextUXPrimitive',
      text: '{{header}}.{{/header}}',
      inline_entities: [{
        __typename: 'GenAITextInlineEntity',
        key: 'header',
        metadata: {
          __typename: 'GenAILatexItem',
          latex_expression: '.',
          font_height: 24,
          padding: -5,
          latex_image: {
            __typename: 'GenAIMediaItem',
            mime_type: image.mime_type || 'image/png',
            url: image.url,
            url_fallback: image.url,
            width: image.width || 100,
            height: image.height || 100,
            expiration_timestamp_ms: Date.now() + 86400000
          }
        }
      }]
    }] : [];
    const ctaButtons = (footer.buttons ?? []).map((button, index) => ({
      cta_text: typeof button === 'string' ? button : String(button?.label ?? button?.text ?? ''),
      cta_type: typeof button === 'object' && button?.url ? 'OPEN_URL' : 'OTHER',
      cta_url: typeof button === 'object' ? String(button?.url ?? '') : '',
      __typename: 'GenAIFooterActionPrimitive'
    }));
    const mainCta = footer.text || footer.url ? [{
      cta_text: footer.text || '',
      cta_type: 'OPEN_URL',
      cta_url: footer.url || '',
      __typename: 'GenAIFooterActionPrimitive'
    }] : [];
    sections.push({
      __typename: 'GenAIUnifiedResponseSection',
      view_model: {
        primitives: [...mainCta, ...ctaButtons, ...img],
        __typename: 'GenAIActionRowLayoutViewModel'
      }
    });
    if (footer.text) {
      submessages.push({
        messageType: 2,
        messageText: footer.text
      });
    }
  }
  return {
    sections,
    submessages
  };
};
/**
 * Build a `botForwardedMessage` carrying a GenAI `richResponseMessage`.
 * Accepts text, buttons, cards, header/footer, prebuilt `sections`, or a raw
 * `unifiedResponse`/`richResponseMessage` passed through unchanged.
 */
export const generateRichResponseContent = (content = {}, options = {}) => {
  if (!content || typeof content !== 'object' || Array.isArray(content)) {
    throw new Boom('sendRichMessage requires rich response content', {
      statusCode: 400
    });
  }
  if (content.header !== undefined && (typeof content.header !== 'object' || Array.isArray(content.header))) {
    throw new Boom('sendRichMessage header must be an object', {
      statusCode: 400
    });
  }
  if (content.html !== undefined && typeof content.html !== 'string') {
    throw new Boom('sendRichMessage html must be a string', {
      statusCode: 400
    });
  }
  if (content.tabs !== undefined && !Array.isArray(content.tabs)) {
    throw new Boom('sendRichMessage tabs must be an array', {
      statusCode: 400
    });
  }
  if (content.body !== undefined && (typeof content.body !== 'object' || Array.isArray(content.body))) {
    throw new Boom('sendRichMessage body must be an object', {
      statusCode: 400
    });
  }
  if (content.footer !== undefined && (typeof content.footer !== 'object' || Array.isArray(content.footer))) {
    throw new Boom('sendRichMessage footer must be an object', {
      statusCode: 400
    });
  }
  const contextInfo = buildRichResponseContextInfo(content, options);
  const messageContextInfo = buildRichResponseMessageContextInfo(content, options);
  const explicit = content.richResponseMessage ?? (content.unifiedResponse ? {
    unifiedResponse: content.unifiedResponse
  } : undefined);
  if (explicit) {
    return {
      ...(messageContextInfo ? { messageContextInfo } : {}),
      botForwardedMessage: {
        message: {
          richResponseMessage: {
            ...explicit,
            contextInfo: {
              ...contextInfo,
              ...(explicit.contextInfo ?? {})
            }
          }
        }
      }
    };
  }
  const {
    sections,
    submessages
  } = buildRichResponseSections(content);
  if (!sections.length && !submessages.length) {
    throw new Boom('sendRichMessage requires text, html, tabs, buttons, cards, sections, or unifiedResponse', {
      statusCode: 400
    });
  }
  const payload = {
    __typename: 'GenAIUnifiedResponse',
    response_id: content.responseId || randomUUID(),
    sections
  };
  return {
    ...(messageContextInfo ? { messageContextInfo } : {}),
    botForwardedMessage: {
      message: {
        richResponseMessage: {
          messageType: 1,
          submessages,
          unifiedResponse: {
            data: encodeBotHtmlPayload(payload)
          },
          contextInfo
        }
      }
    }
  };
};
export const generateWAMessageFromContent = (jid, message, options) => {
  if (!options.timestamp) {
    options.timestamp = new Date();
  }
  // an already wrapped post (e.g. a stored one being regenerated) is still a
  // post, not an addon; addons stay unwrapped and only carry the stanza meta
  const isGroupStatusPost = !!options.groupStatus && (hasGroupStatusWrapper(message) || !isGroupStatusAddon(message));
  if (options.groupStatus) {
    if (!isJidGroup(jid)) {
      throw new Boom('Group statuses can only be sent to a group', {
        statusCode: 400
      });
    }
    message = wrapGroupStatusMessage(message);
  }
  const innerMessage = message?.audioStickerMessage ? message : normalizeMessageContent(message);
  let key = getContentType(innerMessage);
  const timestamp = unixTimestampSeconds(options.timestamp);
  const {
    quoted,
    userJid
  } = options;
  if (quoted && key === 'conversation') {
    innerMessage.extendedTextMessage = {
      text: innerMessage.conversation
    };
    delete innerMessage.conversation;
    key = 'extendedTextMessage';
  }
  if (quoted && !isJidNewsletter(jid)) {
    const participant = quoted.key.fromMe ? userJid : quoted.participant || quoted.key.participant || quoted.key.remoteJid;
    let quotedMsg = normalizeMessageContent(quoted.message);
    const msgType = getContentType(quotedMsg);
    quotedMsg = proto.Message.create({
      [msgType]: quotedMsg[msgType]
    });
    const quotedContent = quotedMsg[msgType];
    if (typeof quotedContent === 'object' && quotedContent && 'contextInfo' in quotedContent) {
      delete quotedContent.contextInfo;
    }
    const contextInfo = (key && 'contextInfo' in innerMessage[key] && innerMessage[key]?.contextInfo) || {};
    contextInfo.participant = jidNormalizedUser(participant);
    // Omit stanzaId when the quoted key has no id (e.g. fake-quoted
    // contact cards, participant 0@s.whatsapp.net / status@broadcast).
    // Inventing a random stanza id for a nonexistent message makes
    // WhatsApp render the compact 'Status / Contact' quote instead of
    // the large contact card; upstream Baileys omits the field.
    if (quoted.key?.id) {
      contextInfo.stanzaId = quoted.key.id;
    }
    contextInfo.quotedMessage = quotedMsg;
    if (jid !== quoted.key.remoteJid) {
      contextInfo.remoteJid = quoted.key.remoteJid;
    }
    if (contextInfo && key && innerMessage[key]) {
      innerMessage[key].contextInfo = contextInfo;
    }
  }
  if (!!options?.ephemeralExpiration && key !== 'protocolMessage' && key !== 'ephemeralMessage' && !isJidNewsletter(jid)) {
    if (key && innerMessage[key]) {
      innerMessage[key].contextInfo = {
        ...(innerMessage[key].contextInfo || {}),
        expiration: options.ephemeralExpiration || WA_DEFAULT_EPHEMERAL
      };
    }
  }
  message = WAProto.Message.create(message);
  const messageJSON = {
    key: {
      remoteJid: jid,
      fromMe: true,
      id: options?.messageId || generateMessageIDV2()
    },
    message: message,
    messageTimestamp: timestamp,
    messageStubParameters: [],
    participant: isJidGroup(jid) || isJidStatusBroadcast(jid) ? userJid : undefined,
    status: WAMessageStatus.PENDING
  };
  const fullMessage = WAProto.WebMessageInfo.fromObject(messageJSON);
  if (isGroupStatusPost) {
    fullMessage.isGroupStatus = true;
  }
  return fullMessage;
};
export const generateWAMessage = async (jid, content, options) => {
  if (content && typeof content === 'object' && 'quoted' in content && !options.quoted) {
    options = { ...options, quoted: content.quoted };
  }
  options.logger = options?.logger?.child({
    msgId: options.messageId
  });
  return generateWAMessageFromContent(jid, await generateWAMessageContent(content, {
    ...options,
    jid
  }), options);
};
export const getContentType = content => {
  if (content) {
    const keys = Object.keys(content);
    const key = keys.find(k => (k === 'conversation' || k.includes('Message')) && k !== 'senderKeyDistributionMessage');
    return key;
  }
};
export const normalizeMessageContent = content => {
  if (!content) {
    return undefined;
  }
  // View-once and ephemeral wrappers can nest deeply (view-once inside an
  // ephemeral envelope, document-with-caption inside a view-once, etc.), so
  // unwrap until stable instead of stopping at a fixed depth.
  for (let i = 0; i < 25; i++) {
    const inner = getFutureProofMessage(content);
    if (!inner?.message) {
      break;
    }
    content = inner.message;
  }
  return content;
  function getFutureProofMessage(message) {
    return message?.ephemeralMessage || message?.viewOnceMessage || message?.documentWithCaptionMessage || message?.viewOnceMessageV2 || message?.viewOnceMessageV2Extension || message?.editedMessage || message?.associatedChildMessage || message?.groupStatusMessage || message?.groupStatusMessageV2 || message?.groupMentionMessage || message?.groupMentionMessageV2 || message?.groupInviteMessage || message?.groupInviteMessageV2 || message?.groupMessageV2 || message?.audioStickerMessage || message?.keepInChatMessage || message?.statusMentionMessage || message?.messageSecretMessage || message?.viewOnceMessageV3 || message?.pollCreationMessageV5;
  }
};
export const getButtonReplyInfo = message => {
  const content = normalizeMessageContent(message?.message || message);
  if (!content) {
    return undefined;
  }
  const makeReply = (id, displayText, type) => {
    if (typeof id !== 'string' || !id) {
      return undefined;
    }
    return {
      id,
      displayText: typeof displayText === 'string' ? displayText : '',
      type
    };
  };
  const legacy = content.buttonsResponseMessage;
  if (legacy) {
    return makeReply(legacy.selectedButtonId, legacy.selectedDisplayText, 'legacy');
  }
  const template = content.templateButtonReplyMessage;
  if (template) {
    return makeReply(template.selectedId, template.selectedDisplayText, 'template');
  }
  const interactive = content.interactiveResponseMessage;
  const nativeFlow = interactive?.nativeFlowResponseMessage;
  if (!nativeFlow?.paramsJson) {
    return undefined;
  }
  try {
    const params = JSON.parse(nativeFlow.paramsJson);
    if (!params || typeof params !== 'object' || Array.isArray(params)) {
      return undefined;
    }
    return makeReply(params.id ?? params.selected_id ?? params.button_id ?? params.row_id, params.display_text ?? params.title ?? params.text ?? interactive.body?.text, 'interactive');
  } catch {
    return undefined;
  }
};
export const getListReplyInfo = message => {
  const content = normalizeMessageContent(message?.message || message);
  if (!content) {
    return undefined;
  }
  const list = content.listResponseMessage;
  const selectedRowId = list?.singleSelectReply?.selectedRowId;
  if (typeof selectedRowId !== 'string' || !selectedRowId) {
    return undefined;
  }
  return {
    rowId: selectedRowId,
    title: typeof list.title === 'string' ? list.title : '',
    description: typeof list.description === 'string' ? list.description : ''
  };
};
export const getCtaReplyInfo = message => {
  const content = normalizeMessageContent(message?.message || message);
  const interactive = content?.interactiveResponseMessage;
  const nativeFlow = interactive?.nativeFlowResponseMessage;
  if (!nativeFlow?.paramsJson) {
    return undefined;
  }
  try {
    const params = JSON.parse(nativeFlow.paramsJson);
    if (!params || typeof params !== 'object' || Array.isArray(params)) {
      return undefined;
    }
    const displayText = params.display_text ?? params.displayText;
    return {
      type: typeof nativeFlow.name === 'string' ? nativeFlow.name : 'unknown',
      ...(typeof params.id === 'string' ? { id: params.id } : {}),
      ...(typeof displayText === 'string' ? { displayText } : {}),
      ...(typeof params.url === 'string' ? { url: params.url } : {}),
      ...(typeof params.phone_number === 'string' ? { phoneNumber: params.phone_number } : {}),
      ...(typeof params.coupon_code === 'string' ? { couponCode: params.coupon_code } : {}),
      ...(typeof params.product_id === 'string' ? { productId: params.product_id } : {}),
      ...(typeof params.flow_id === 'string' ? { flowId: params.flow_id } : {})
    };
  } catch {
    return undefined;
  }
};
export const extractMessageContent = content => {
  const extractFromTemplateMessage = msg => {
    if (msg.imageMessage) {
      return {
        imageMessage: msg.imageMessage
      };
    } else if (msg.documentMessage) {
      return {
        documentMessage: msg.documentMessage
      };
    } else if (msg.videoMessage) {
      return {
        videoMessage: msg.videoMessage
      };
    } else if (msg.locationMessage) {
      return {
        locationMessage: msg.locationMessage
      };
    } else {
      return {
        conversation: 'contentText' in msg ? msg.contentText : 'hydratedContentText' in msg ? msg.hydratedContentText : ''
      };
    }
  };
  content = normalizeMessageContent(content);
  if (content?.buttonsMessage) {
    return extractFromTemplateMessage(content.buttonsMessage);
  }
  if (content?.templateMessage?.hydratedFourRowTemplate) {
    return extractFromTemplateMessage(content?.templateMessage?.hydratedFourRowTemplate);
  }
  if (content?.templateMessage?.hydratedTemplate) {
    return extractFromTemplateMessage(content?.templateMessage?.hydratedTemplate);
  }
  if (content?.templateMessage?.fourRowTemplate) {
    return extractFromTemplateMessage(content?.templateMessage?.fourRowTemplate);
  }
  return content;
};
export const getDevice = id => /^3A.{18}$/.test(id) ? 'ios' : /^3E.{20}$/.test(id) ? 'web' : /^(.{21}|.{32})$/.test(id) ? 'android' : /^(3F|.{18}$)/.test(id) ? 'desktop' : 'unknown';
export const updateMessageWithReceipt = (msg, receipt) => {
  msg.userReceipt = msg.userReceipt || [];
  const recp = msg.userReceipt.find(m => m.userJid === receipt.userJid);
  if (recp) {
    Object.assign(recp, receipt);
  } else {
    msg.userReceipt.push(receipt);
  }
};
export const updateMessageWithReaction = (msg, reaction) => {
  const authorID = getKeyAuthor(reaction.key);
  const reactions = (msg.reactions || []).filter(r => getKeyAuthor(r.key) !== authorID);
  reaction.text = reaction.text || '';
  reactions.push(reaction);
  msg.reactions = reactions;
};
export function encryptPollVote({
  selectedOptions
}, {
  pollCreatorJid,
  pollMsgId,
  pollEncKey,
  voterJid
}) {
  const sign = Buffer.concat([
    Buffer.from(pollMsgId),
    Buffer.from(pollCreatorJid),
    Buffer.from(voterJid),
    Buffer.from('Poll Vote'),
    new Uint8Array([1])
  ]);
  const key0 = hmacSign(pollEncKey, new Uint8Array(32), 'sha256');
  const encKey = hmacSign(sign, key0, 'sha256');
  const aad = Buffer.from(`${pollMsgId}\u0000${voterJid}`);
  const encIv = randomBytes(12);
  const encPayload = aesEncryptGCM(proto.Message.PollVoteMessage.encode({
    selectedOptions
  }).finish(), encKey, encIv, aad);
  return {
    encPayload,
    encIv
  };
}
export const updateMessageWithPollUpdate = (msg, update) => {
  const authorID = getKeyAuthor(update.pollUpdateMessageKey);
  const reactions = (msg.pollUpdates || []).filter(r => getKeyAuthor(r.pollUpdateMessageKey) !== authorID);
  if (update.vote?.selectedOptions?.length) {
    reactions.push(update);
  }
  msg.pollUpdates = reactions;
};
export const updateMessageWithEventResponse = (msg, update) => {
  const authorID = getKeyAuthor(update.eventResponseMessageKey);
  const responses = (msg.eventResponses || []).filter(r => getKeyAuthor(r.eventResponseMessageKey) !== authorID);
  responses.push(update);
  msg.eventResponses = responses;
};
export function getAggregateVotesInPollMessage({
  message,
  pollUpdates
}, meId) {
  const opts = message?.pollCreationMessage?.options || message?.pollCreationMessageV2?.options || message?.pollCreationMessageV3?.options || [];
  const voteHashMap = opts.reduce((acc, opt) => {
    const hash = sha256(Buffer.from(opt.optionName || '')).toString();
    acc[hash] = {
      name: opt.optionName || '',
      voters: []
    };
    return acc;
  }, {});
  for (const update of pollUpdates || []) {
    const {
      vote
    } = update;
    if (!vote) {
      continue;
    }
    for (const option of vote.selectedOptions || []) {
      const hash = option.toString();
      let data = voteHashMap[hash];
      if (!data) {
        voteHashMap[hash] = {
          name: 'Unknown',
          voters: []
        };
        data = voteHashMap[hash];
      }
      voteHashMap[hash].voters.push(getKeyAuthor(update.pollUpdateMessageKey, meId));
    }
  }
  return Object.values(voteHashMap);
}
export function getAggregateResponsesInEventMessage({
  eventResponses
}, meId) {
  const responseTypes = ['GOING', 'NOT_GOING', 'MAYBE'];
  const responseMap = {};
  for (const type of responseTypes) {
    responseMap[type] = {
      response: type,
      responders: []
    };
  }
  for (const update of eventResponses || []) {
    const responseType = update.eventResponse || 'UNKNOWN';
    if (responseType !== 'UNKNOWN' && responseMap[responseType]) {
      responseMap[responseType].responders.push(getKeyAuthor(update.eventResponseMessageKey, meId));
    }
  }
  return Object.values(responseMap);
}
export const aggregateMessageKeysNotFromMe = keys => {
  const keyMap = {};
  for (const {
    remoteJid,
    id,
    participant,
    fromMe
  } of keys) {
    if (!fromMe) {
      const uqKey = `${remoteJid}:${participant || ''}`;
      if (!keyMap[uqKey]) {
        keyMap[uqKey] = {
          jid: remoteJid,
          participant: participant,
          messageIds: []
        };
      }
      keyMap[uqKey].messageIds.push(id);
    }
  }
  return Object.values(keyMap);
};
const REUPLOAD_REQUIRED_STATUS = [410, 404];
export const downloadMediaMessage = async (message, type, options, ctx) => {
  const result = await downloadMsg().catch(async error => {
    if (ctx && typeof error?.status === 'number' && REUPLOAD_REQUIRED_STATUS.includes(error.status)) {
      ctx.logger.info({
        key: message.key
      }, 'sending reupload media request...');
      message = await ctx.reuploadRequest(message);
      const result = await downloadMsg();
      return result;
    }
    throw error;
  });
  return result;
  async function downloadMsg() {
    const mContent = extractMessageContent(message.message);
    if (!mContent) {
      throw new Boom('No message present', {
        statusCode: 400,
        data: message
      });
    }
    const contentType = getContentType(mContent);
    let mediaType = contentType?.replace('Message', '');
    const media = mContent[contentType];
    const hasDirectPath = typeof media?.directPath === 'string' && media.directPath.length > 0;
    if (!media || typeof media !== 'object' || !('url' in media) && !('thumbnailDirectPath' in media) && !hasDirectPath) {
      throw new Boom(`"${contentType}" message is not a media message`, {
        data: { contentType, keys: media && typeof media === 'object' ? Object.keys(media) : null }
      });
    }
    let download;
    if (contentType === 'stickerPackMessage') {
      // the pack ZIP itself; without this the thumbnailDirectPath branch
      // below would download the preview instead of the pack
      download = media;
      mediaType = 'sticker-pack';
    } else if ('thumbnailDirectPath' in media && !('url' in media) && !hasDirectPath) {
      download = {
        directPath: media.thumbnailDirectPath,
        mediaKey: media.mediaKey
      };
      mediaType = 'thumbnail-link';
    } else {
      // Pass url and directPath through untouched; downloadContentFromMessage
      // normalises path-only payloads and derives the host itself.
      download = hasDirectPath
        ? { ...media, directPath: media.directPath }
        : media;
    }
    const stream = await downloadContentFromMessage(download, mediaType, options);
    if (type === 'buffer') {
      const bufferArray = [];
      for await (const chunk of stream) {
        bufferArray.push(chunk);
      }
      return Buffer.concat(bufferArray);
    }
    return stream;
  }
};
const VIEW_ONCE_WRAPPER_KEYS = ['viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension', 'viewOnceMessageV3'];
const VIEW_ONCE_NESTED_WRAPPERS = [...VIEW_ONCE_WRAPPER_KEYS, 'ephemeralMessage', 'documentWithCaptionMessage', 'editedMessage', 'associatedChildMessage', 'statusMentionMessage'];
export const containsViewOnceWrapper = content => {
  let current = content;
  for (let depth = 0; depth < 25 && current && typeof current === 'object'; depth++) {
    if (VIEW_ONCE_WRAPPER_KEYS.some(wrapper => current[wrapper]?.message)) {
      return true;
    }
    const nested = VIEW_ONCE_NESTED_WRAPPERS.find(wrapper => current[wrapper]?.message);
    if (!nested) {
      break;
    }
    current = current[nested].message;
  }
  return false;
};
export const getViewOnceLeafMediaType = content => {
  let current = content;
  for (let depth = 0; depth < 25 && current && typeof current === 'object'; depth++) {
    const nested = VIEW_ONCE_NESTED_WRAPPERS.find(wrapper => current[wrapper]?.message);
    if (!nested) {
      break;
    }
    current = current[nested].message;
  }
  const leaf = normalizeMessageContent(current);
  return leaf ? getContentType(leaf) : undefined;
};
export const downloadViewOnceMessage = async (message, type = 'buffer', options, ctx) => {
  const raw = message?.message;
  const isViewOnce = Boolean(message?.key?.isViewOnce || containsViewOnceWrapper(raw));
  if (!isViewOnce) {
    throw new Boom('message is not a view-once message', {
      statusCode: 400
    });
  }
  const mediaType = getViewOnceLeafMediaType(raw);
  if (!mediaType) {
    throw new Boom('view-once message has no downloadable media content', {
      statusCode: 400,
      data: raw
    });
  }
  if (mediaType === 'conversation' || mediaType === 'extendedTextMessage') {
    throw new Boom('text view-once messages have no media to download; read the text instead', {
      statusCode: 400,
      data: { mediaType }
    });
  }
  return downloadMediaMessage(message, type, {
    ...options,
    // Cloud-hosted view-once media sometimes arrives with no url and only a
    // directPath; make sure the downloader has something usable to fetch.
    ...(options?.host ? {} : {})
  }, ctx);
};
/**
 * True when a message is a sticker that carries its own audio track.
 * WhatsApp ships these as a stickerMessage with an embedded audioMessage (and
 * sometimes an outer audioStickerMessage wrapper).
 */
export const isAudioStickerMessage = message => {
  const content = normalizeMessageContent(message?.message ?? message);
  const sticker = content?.stickerMessage;
  if (!sticker) return false;
  return !!sticker.audioMessage || !!message?.message?.audioStickerMessage;
};

/**
 * Pull the sticker and audio pieces out of an audio-sticker message so both
 * can be downloaded or re-sent. Returns undefined for ordinary stickers.
 */
export const extractAudioSticker = message => {
  const content = normalizeMessageContent(message?.message ?? message);
  const sticker = content?.stickerMessage;
  if (!sticker?.audioMessage) {
    return undefined;
  }
  return {
    sticker,
    audio: sticker.audioMessage,
    isAnimated: sticker.isAnimated === true,
    emojis: sticker.emojis,
    premium: sticker.premium,
    messageContextInfo: content?.messageContextInfo
  };
};

export const assertMediaContent = content => {
  content = extractMessageContent(content);
  const mediaContent = content?.documentMessage || content?.imageMessage || content?.videoMessage || content?.audioMessage || content?.stickerMessage || content?.stickerPackMessage;
  if (!mediaContent) {
    throw new Boom('given message is not a media message', {
      statusCode: 400,
      data: content
    });
  }
  return mediaContent;
};
