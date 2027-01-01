import { Boom } from '@hapi/boom';
import { DEFAULT_CONNECTION_CONFIG } from '../Defaults/index.js';
// Boom is used by the text view-once download guard.
import { makeEventBuffer } from '../Utils/event-buffer.js';
import { bindOnConnected, bindWaitForConnectionUpdate, fetchLatestWaWebVersion } from '../Utils/generics.js';
import { getContentType, normalizeMessageContent } from '../Utils/messages.js';
import { DisconnectReason } from '../Types/index.js';
import { makeCommunitiesSocket } from './communities.js';
const NON_RECONNECTABLE_CODES = new Set([DisconnectReason.loggedOut, DisconnectReason.forbidden, DisconnectReason.connectionReplaced, DisconnectReason.badSession, DisconnectReason.multideviceMismatch]);
const getDisconnectStatusCode = error => error?.output?.statusCode ?? error?.statusCode;
const defaultShouldReconnect = ({
  error
}) => !NON_RECONNECTABLE_CODES.has(getDisconnectStatusCode(error));
const VIEW_ONCE_WRAPPERS = ['viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension', 'viewOnceMessageV3'];
const MESSAGE_WRAPPERS = ['ephemeralMessage', 'documentWithCaptionMessage', 'editedMessage', 'associatedChildMessage', 'statusMentionMessage'];
// WhatsApp now ships text as view-once too, so conversations and extended
// text are valid view-once leaves alongside classic media.
const VIEW_ONCE_MEDIA_TYPES = ['imageMessage', 'videoMessage', 'audioMessage', 'documentMessage', 'stickerMessage', 'conversation', 'extendedTextMessage'];
// The media type is read from the innermost unwrapped payload. Current clients
// nest more wrappers than earlier versions, so the walk follows every known
// wrapper until the leaf instead of stopping at a fixed depth.
const getViewOnceMediaType = message => {
  let content = message;
  let sawViewOnce = false;
  for (let depth = 0; depth < 25 && content && typeof content === 'object'; depth++) {
    if (VIEW_ONCE_WRAPPERS.some(wrapper => content[wrapper]?.message)) {
      sawViewOnce = true;
    }
    const nestedWrapper = [...VIEW_ONCE_WRAPPERS, ...MESSAGE_WRAPPERS].find(wrapper => content[wrapper]?.message);
    if (nestedWrapper) {
      content = content[nestedWrapper].message;
      continue;
    }
    break;
  }
  const leaf = normalizeMessageContent(content);
  const contentType = leaf ? getContentType(leaf) : undefined;
  if (!contentType) {
    return undefined;
  }
  // `conversation` is a bare string, so it has no viewOnce flag of its own;
  // its view-once status comes entirely from the wrapper it arrived in.
  const isViewOnceLeaf = contentType === 'conversation'
    ? sawViewOnce
    : leaf?.[contentType]?.viewOnce === true;
  if (!sawViewOnce && !isViewOnceLeaf) {
    return undefined;
  }
  // report the underlying media kind (e.g. imageMessage) not the wrapper
  return contentType;
};

/** True for any view-once payload, including WhatsApp's newer text view-once. */
const isTextViewOnce = mediaType => mediaType === 'conversation' || mediaType === 'extendedTextMessage';

/** Extract the revealed text from a text view-once payload. */
const getViewOnceText = message => {
  const leaf = normalizeMessageContent(message);
  if (!leaf) return undefined;
  const type = getContentType(leaf);
  if (type === 'conversation') {
    return typeof leaf.conversation === 'string' ? leaf.conversation : undefined;
  }
  if (type === 'extendedTextMessage') {
    return leaf.extendedTextMessage?.text;
  }
  return undefined;
};
const bindOnViewOnceMessage = (ev, logger, downloadViewOnce) => handler => {
  if (typeof handler !== 'function') {
    throw new TypeError('onViewOnceMessage requires a callback');
  }
  const listener = ({ messages = [] } = {}) => {
    for (const message of messages) {
      if (message?.key?.fromMe) continue;
      const mediaType = getViewOnceMediaType(message?.message);
      if (!mediaType) continue;
      const textViewOnce = isTextViewOnce(mediaType);
      const metadata = {
        message,
        chatJid: message.key?.remoteJid,
        participant: message.key?.participant,
        messageId: message.key?.id,
        timestamp: message.messageTimestamp,
        mediaType,
        /** true when the view-once payload is text rather than media */
        isText: textViewOnce,
        /** the revealed text for text view-once, otherwise undefined */
        text: textViewOnce ? getViewOnceText(message?.message) : undefined,
        download: (type = 'buffer', options = {}) => {
          if (textViewOnce) {
            throw new Boom('Text view-once messages have no downloadable media; read the text field', {
              statusCode: 400
            });
          }
          if (typeof downloadViewOnce !== 'function') {
            throw new Error('View-once download is not available on this socket');
          }
          return downloadViewOnce(message, type, options);
        }
      };
      try {
        Promise.resolve(handler(metadata)).catch(err => {
          logger.error({
            err
          }, 'view-once callback failed');
        });
      } catch (err) {
        logger.error({
          err
        }, 'view-once callback failed');
      }
    }
  };
  ev.on('messages.upsert', listener);
  return () => ev.off('messages.upsert', listener);
};
// A pairing-code attempt lives on the connection that sent companion_hello:
// a blind reconnect recreates the socket but cannot resume the handshake (it
// never re-sends companion_hello), so it would only produce a half-open
// session. Leave those reconnects to the application, which can re-request a
// code once the new socket is up.
const isPairingPending = config => {
  const creds = config.auth?.creds;
  if (!creds?.pairingCode) {
    return false;
  }
  return !(creds.me?.id && (creds.registered || creds.account));
};
export const makeReconnectableSocket = config => {
  const logger = config.logger;
  const createSocket = config.socketFactory || makeCommunitiesSocket;
  const publicEv = makeEventBuffer(logger);
  let currentSocket;
  let reconnectTimer;
  let stopped = false;
  let suppressReconnect = false;
  let reconnectAttempts = 0;
  const getConnectionState = () => {
    if (stopped) {
      return 'close';
    }
    if (reconnectTimer) {
      return 'connecting';
    }
    return currentSocket?.connectionState ?? 'connecting';
  };
  const isConnected = () => getConnectionState() === 'open';
  const waitForConnection = async (timeoutMs = config.defaultQueryTimeoutMs) => {
    const state = getConnectionState();
    if (state === 'open') {
      return;
    }
    if (state === 'close') {
      throw new Boom('Connection Closed', {
        statusCode: DisconnectReason.connectionClosed
      });
    }
    await bindWaitForConnectionUpdate(publicEv)(
      update => update.connection === 'open',
      timeoutMs
    );
  };
  const attachSocket = socket => {
    currentSocket = socket;
    socket.ev.on('event', eventMap => {
      const connectionUpdate = eventMap['connection.update'];
      for (const [event, data] of Object.entries(eventMap)) {
        publicEv.emit(event, data);
      }
      if (connectionUpdate?.connection === 'open') {
        reconnectAttempts = 0;
      } else if (connectionUpdate?.connection === 'close') {
        scheduleReconnect(connectionUpdate.lastDisconnect?.error);
      }
    });
  };
  const scheduleReconnect = error => {
    if (stopped || suppressReconnect || !config.autoReconnect || reconnectTimer || isPairingPending(config) || !(config.shouldReconnect ?? defaultShouldReconnect)({
      error,
      attempt: reconnectAttempts + 1
    })) {
      return;
    }
    const attempt = reconnectAttempts + 1;
    if (Number.isFinite(config.maxReconnectAttempts) && attempt > config.maxReconnectAttempts) {
      logger.warn({
        attempt,
        error
      }, 'maximum automatic reconnect attempts reached');
      publicEv.emit('connection.update', {
        connection: 'close',
        lastDisconnect: {
          error,
          date: new Date()
        },
        reconnectFailed: true,
        reconnectAttempts: reconnectAttempts
      });
      return;
    }
    reconnectAttempts = attempt;
    const delay = Math.min(config.reconnectMaxDelayMs, config.reconnectInitialDelayMs * 2 ** (attempt - 1));
    logger.info({
      attempt,
      delay
    }, 'scheduling automatic reconnect');
    publicEv.emit('connection.update', {
      connection: 'connecting',
      isReconnecting: true,
      reconnectAttempt: attempt,
      reconnectDelayMs: delay
    });
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      if (stopped) {
        return;
      }
      try {
        attachSocket(createSocket(config));
      } catch (reconnectError) {
        logger.error({
          error: reconnectError,
          attempt
        }, 'failed to create replacement socket');
        scheduleReconnect(reconnectError);
      }
    }, delay);
  };
  const reconnect = async () => {
    if (stopped) {
      throw new Error('Socket has been ended');
    }
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    }
    reconnectAttempts = 0;
    const previousSocket = currentSocket;
    suppressReconnect = true;
    try {
      if (previousSocket && previousSocket.connectionState !== 'close') {
        await previousSocket.end();
      }
    } finally {
      suppressReconnect = false;
    }
    attachSocket(createSocket(config));
    return proxy;
  };
  attachSocket(createSocket(config));
  const proxy = new Proxy({}, {
    get(target, property) {
      if (property === 'ev') {
        return publicEv;
      }
      if (property === 'end') {
        return async error => {
          stopped = true;
          if (reconnectTimer) {
            clearTimeout(reconnectTimer);
            reconnectTimer = undefined;
          }
          const result = await currentSocket?.end(error);
          return result;
        };
      }
      if (property === 'reconnect') {
        return reconnect;
      }
      if (property === 'connectionState') {
        return getConnectionState();
      }
      if (property === 'isConnected') {
        return isConnected();
      }
      if (property === 'waitForConnection') {
        return waitForConnection;
      }
      if (property === 'onConnected') {
        return bindOnConnected(publicEv, isConnected);
      }
      if (property === 'waitForConnectionUpdate') {
        return bindWaitForConnectionUpdate(publicEv);
      }
      if (property === 'onViewOnceMessage') {
        return bindOnViewOnceMessage(publicEv, logger, (...args) => currentSocket?.downloadViewOnce?.(...args));
      }
      if (property === 'getConnectionHealth') {
        return () => ({
          ...(currentSocket?.getConnectionHealth?.() ?? {}),
          state: getConnectionState(),
          isReconnecting: Boolean(reconnectTimer)
        });
      }
      if (Object.prototype.hasOwnProperty.call(target, property)) {
        return target[property];
      }
      const value = currentSocket?.[property];
      return typeof value === 'function' ? value.bind(currentSocket) : value;
    },
    set(target, property, value) {
      target[property] = value;
      return true;
    },
    defineProperty(target, property, descriptor) {
      Object.defineProperty(target, property, descriptor);
      return true;
    },
    deleteProperty(target, property) {
      delete target[property];
      return true;
    }
  });
  return proxy;
};
const makeWASocket = config => {
  config = config || {};
  const newConfig = {
    ...DEFAULT_CONNECTION_CONFIG,
    ...config
  };
  if (config.version === undefined && newConfig.autoUpdateWaWebVersion) {
    newConfig.versionReady = fetchLatestWaWebVersion(newConfig.waWebVersionFetchOptions).then(latest => {
      if (latest.isLatest) {
        newConfig.version = latest.version;
        newConfig.logger.info({
          version: latest.version
        }, 'using latest WhatsApp Web version');
      } else {
        newConfig.version = DEFAULT_CONNECTION_CONFIG.version;
        newConfig.logger.warn({
          error: latest.error,
          fallbackVersion: newConfig.version
        }, 'could not fetch latest WhatsApp Web version; using bundled version');
      }
    });
  }
  if (newConfig.autoReconnect) {
    return makeReconnectableSocket(newConfig);
  }
  const socket = makeCommunitiesSocket(newConfig);
  socket.onViewOnceMessage = bindOnViewOnceMessage(socket.ev, newConfig.logger, (...args) => socket.downloadViewOnce?.(...args));
  return socket;
};
export const makeWASocketWithLatestVersion = async (config = {}, fetchOptions = {}) => {
  if (config.version) {
    return makeWASocket(config);
  }
  const latest = await fetchLatestWaWebVersion(fetchOptions);
  const version = latest.isLatest ? latest.version : DEFAULT_CONNECTION_CONFIG.version;
  const logger = config.logger || DEFAULT_CONNECTION_CONFIG.logger;
  if (latest.isLatest) {
    logger.info({
      version
    }, 'using latest WhatsApp Web version');
  } else {
    logger.warn({
      error: latest.error,
      fallbackVersion: version
    }, 'could not fetch latest WhatsApp Web version; using bundled version');
  }
  return makeWASocket({
    ...config,
    version
  });
};
export default makeWASocket;
