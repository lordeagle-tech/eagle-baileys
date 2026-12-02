import { Boom } from '@hapi/boom';
import { randomBytes } from 'crypto';
import { URL } from 'url';
import { promisify } from 'util';
import { proto } from '../../WAProto/compiler.js';
import { DEF_CALLBACK_PREFIX, DEF_TAG_PREFIX, INITIAL_PREKEY_COUNT, MIN_PREKEY_COUNT, NOISE_WA_HEADER, PROCESSABLE_HISTORY_TYPES, TimeMs, UPLOAD_TIMEOUT } from '../Defaults/index.js';
import { DisconnectReason, XWAPaths } from '../Types/index.js';
import { addTransactionCapability, aesEncryptCTR, bindOnConnected, bindWaitForConnectionUpdate, buildPairingQRData, bytesToCrockford, configureSuccessfulPairing, Curve, derivePairingCodeKey, generateLoginNode, generateMdTagPrefix, generateRegistrationNode, getCodeFromWSError, getCompanionPlatformId, getErrorCodeFromStreamError, getNextPreKeysNode, makeEventBuffer, makeNoiseHandler, promiseTimeout, resolvePairingCode, shouldShowPairingPushNotification, signedKeyPair, xmppSignedPreKey } from '../Utils/index.js';
import { assertNodeErrorFree, binaryNodeToString, createJidResolver, encodeBinaryNode, getAllBinaryNodeChildren, getBinaryNodeChild, getBinaryNodeChildren, isLidUser, jidDecode, jidEncode, normalizePhoneNumber, S_WHATSAPP_NET } from '../WABinary/index.js';
import { BinaryInfo } from '../WAM/BinaryInfo.js';
import { USyncQuery, USyncUser } from '../WAUSync/index.js';
import { WebSocketClient } from './Client/index.js';
import { executeWMexQuery } from './mex.js';
export const makeSocket = config => {
  const {
    waWebSocketUrl,
    connectTimeoutMs,
    logger,
    keepAliveIntervalMs,
    browser,
    auth: authState,
    printQRInTerminal,
    defaultQueryTimeoutMs,
    transactionOpts,
    qrTimeout,
    makeSignalRepository
  } = config;
  const jidResolver = createJidResolver(config.jidAliases);
  const publicWAMBuffer = new BinaryInfo();
  let serverTimeOffsetMs = 0;
  const uqTagId = generateMdTagPrefix();
  const generateMessageTag = () => `${uqTagId}${epoch++}`;
  if (printQRInTerminal) {
    logger.warn({}, '⚠️ The printQRInTerminal option has been deprecated. You will no longer receive QR codes in the terminal automatically. Please listen to the connection.update event yourself and handle the QR your way. You can remove this message by removing this opttion. This message will be removed in a future version.');
  }
  const syncDisabled = PROCESSABLE_HISTORY_TYPES.map(syncType => config.shouldSyncHistoryMessage({
    syncType
  })).filter(x => x === false).length === PROCESSABLE_HISTORY_TYPES.length;
  if (syncDisabled) {
    logger.warn('⚠️ DANGER: DISABLING ALL SYNC BY shouldSyncHistoryMsg PREVENTS BAILEYS FROM ACCESSING INITIAL LID MAPPINGS, LEADING TO INSTABILIY AND SESSION ERRORS');
  }
  const url = typeof waWebSocketUrl === 'string' ? new URL(waWebSocketUrl) : waWebSocketUrl;
  if (config.mobile || url.protocol === 'tcp:') {
    throw new Boom('Mobile API is not supported anymore', {
      statusCode: DisconnectReason.loggedOut
    });
  }
  if (url.protocol === 'wss' && authState?.creds?.routingInfo) {
    url.searchParams.append('ED', authState.creds.routingInfo.toString('base64url'));
  }
  const ephemeralKeyPair = Curve.generateKeyPair();
  const noise = makeNoiseHandler({
    keyPair: ephemeralKeyPair,
    NOISE_HEADER: NOISE_WA_HEADER,
    logger,
    routingInfo: authState?.creds?.routingInfo
  });
  const ws = new WebSocketClient(url, config);
  const connectWhenReady = () => {
    if (!closed) {
      ws.connect();
    }
  };
  if (config.versionReady) {
    config.versionReady.then(
      connectWhenReady,
      error => {
        logger.warn({
          error
        }, 'failed to resolve WhatsApp Web version; connecting with configured version');
        connectWhenReady();
      }
    );
  } else {
    ws.connect();
  }
  const sendPromise = promisify(ws.send);
  const sendRawMessage = async data => {
    if (!ws.isOpen) {
      throw new Boom('Connection Closed', {
        statusCode: DisconnectReason.connectionClosed
      });
    }
    const bytes = noise.encodeFrame(data);
    await promiseTimeout(connectTimeoutMs, async (resolve, reject) => {
      try {
        await sendPromise.call(ws, bytes);
        resolve();
      } catch (error) {
        reject(error);
      }
    });
  };
  const sendNode = frame => {
    if (logger.level === 'trace') {
      logger.trace({
        xml: binaryNodeToString(frame),
        msg: 'xml send'
      });
    }
    const buff = encodeBinaryNode(frame);
    return sendRawMessage(buff);
  };
  const waitForMessage = async (msgId, timeoutMs = defaultQueryTimeoutMs) => {
    let onRecv;
    let onErr;
    try {
      const result = await promiseTimeout(timeoutMs, (resolve, reject) => {
        onRecv = data => {
          resolve(data);
        };
        onErr = err => {
          reject(err || new Boom('Connection Closed', {
            statusCode: DisconnectReason.connectionClosed
          }));
        };
        ws.on(`TAG:${msgId}`, onRecv);
        ws.on('close', onErr);
        ws.on('error', onErr);
        return () => reject(new Boom('Query Cancelled'));
      });
      return result;
    } catch (error) {
      if (error instanceof Boom && error.output?.statusCode === DisconnectReason.timedOut) {
        logger?.warn?.({
          msgId
        }, 'timed out waiting for message');
        return undefined;
      }
      throw error;
    } finally {
      if (onRecv) ws.off(`TAG:${msgId}`, onRecv);
      if (onErr) {
        ws.off('close', onErr);
        ws.off('error', onErr);
      }
    }
  };
  const query = async (node, timeoutMs) => {
    if (!node.attrs.id) {
      node.attrs.id = generateMessageTag();
    }
    const msgId = node.attrs.id;
    const result = await promiseTimeout(timeoutMs, async (resolve, reject) => {
      const result = waitForMessage(msgId, timeoutMs).catch(reject);
      sendNode(node).then(async () => resolve(await result)).catch(reject);
    });
    if (result && 'tag' in result) {
      assertNodeErrorFree(result);
    }
    return result;
  };
  const digestKeyBundle = async () => {
    const res = await query({
      tag: 'iq',
      attrs: {
        to: S_WHATSAPP_NET,
        type: 'get',
        xmlns: 'encrypt'
      },
      content: [{
        tag: 'digest',
        attrs: {}
      }]
    });
    const digestNode = getBinaryNodeChild(res, 'digest');
    if (!digestNode) {
      await uploadPreKeys();
      throw new Error('encrypt/get digest returned no digest node');
    }
  };
  const rotateSignedPreKey = async () => {
    const newId = (creds.signedPreKey.keyId || 0) + 1;
    const skey = await signedKeyPair(creds.signedIdentityKey, newId);
    await query({
      tag: 'iq',
      attrs: {
        to: S_WHATSAPP_NET,
        type: 'set',
        xmlns: 'encrypt'
      },
      content: [{
        tag: 'rotate',
        attrs: {},
        content: [xmppSignedPreKey(skey)]
      }]
    });
    ev.emit('creds.update', {
      signedPreKey: skey
    });
  };
  const executeUSyncQuery = async usyncQuery => {
    if (usyncQuery.protocols.length === 0) {
      throw new Boom('USyncQuery must have at least one protocol');
    }
    const validUsers = usyncQuery.users;
    const userNodes = validUsers.map(user => {
      return {
        tag: 'user',
        attrs: {
          jid: !user.phone ? user.id : undefined
        },
        content: usyncQuery.protocols.map(a => a.getUserElement(user)).filter(a => a !== null)
      };
    });
    const listNode = {
      tag: 'list',
      attrs: {},
      content: userNodes
    };
    const queryNode = {
      tag: 'query',
      attrs: {},
      content: usyncQuery.protocols.map(a => a.getQueryElement())
    };
    const iq = {
      tag: 'iq',
      attrs: {
        to: S_WHATSAPP_NET,
        type: 'get',
        xmlns: 'usync'
      },
      content: [{
        tag: 'usync',
        attrs: {
          context: usyncQuery.context,
          mode: usyncQuery.mode,
          sid: generateMessageTag(),
          last: 'true',
          index: '0'
        },
        content: [queryNode, listNode]
      }]
    };
    const result = await query(iq);
    return usyncQuery.parseUSyncQueryResult(result);
  };
  const onWhatsApp = async (...phoneNumber) => {
    let usyncQuery = new USyncQuery();
    let contactEnabled = false;
    for (const jid of phoneNumber) {
      if (isLidUser(jid)) {
        logger?.warn('LIDs are not supported with onWhatsApp');
        continue;
      } else {
        if (!contactEnabled) {
          contactEnabled = true;
          usyncQuery = usyncQuery.withContactProtocol();
        }
        const phone = `+${jid.replace('+', '').split('@')[0]?.split(':')[0]}`;
        usyncQuery.withUser(new USyncUser().withPhone(phone));
      }
    }
    if (usyncQuery.users.length === 0) {
      return [];
    }
    const results = await executeUSyncQuery(usyncQuery);
    if (results) {
      return results.list.filter(a => !!a.contact).map(({
        contact,
        id
      }) => ({
        jid: id,
        exists: contact
      }));
    }
  };
  const pnFromLIDUSync = async jids => {
    const usyncQuery = new USyncQuery().withLIDProtocol().withContext('background');
    for (const jid of jids) {
      if (isLidUser(jid)) {
        logger?.warn('LID user found in LID fetch call');
        continue;
      } else {
        usyncQuery.withUser(new USyncUser().withId(jid));
      }
    }
    if (usyncQuery.users.length === 0) {
      return [];
    }
    const results = await executeUSyncQuery(usyncQuery);
    if (results) {
      return results.list.filter(a => !!a.lid).map(({
        lid,
        id
      }) => ({
        pn: id,
        lid: lid
      }));
    }
    return [];
  };
  const ev = makeEventBuffer(logger);
  const {
    creds
  } = authState;
  const keys = addTransactionCapability(authState.keys, logger, transactionOpts);
  const signalRepository = makeSignalRepository({
    creds,
    keys
  }, logger, pnFromLIDUSync);
  let lastDateRecv;
  let connectedAt;
  let lastKeepAliveSent;
  let lastKeepAliveResponse;
  let keepAliveFailures = 0;
  let lastDisconnect;
  let epoch = 1;
  let keepAliveReq;
  let keepAliveInFlight = false;
  let qrTimer;
  let pairingCodeRequested = false;
  let pairDeviceReceived = false;
  let pairingHandshakeSent = false;
  let pendingPairingJid;
  let closed = false;
  let connectionState = 'connecting';
  const socketEndHandlers = [];
  const clearPendingPairingState = () => {
    const hadPendingPairing = Boolean(authState.creds.pairingCode || authState.creds.pairingJid);
    delete authState.creds.pairingCode;
    delete authState.creds.pairingJid;
    pendingPairingJid = undefined;
    pairingCodeRequested = false;
    pairingHandshakeSent = false;
    if (hadPendingPairing) {
      ev.emit('creds.update', authState.creds);
    }
  };
  const onUnexpectedError = (err, msg) => {
    logger.error({
      err
    }, `unexpected error in '${msg}'`);
  };
  const awaitNextMessage = async sendMsg => {
    if (!ws.isOpen) {
      throw new Boom('Connection Closed', {
        statusCode: DisconnectReason.connectionClosed
      });
    }
    let onOpen;
    let onClose;
    const result = promiseTimeout(connectTimeoutMs, (resolve, reject) => {
      onOpen = resolve;
      onClose = mapWebSocketError(reject);
      ws.on('frame', onOpen);
      ws.on('close', onClose);
      ws.on('error', onClose);
    }).finally(() => {
      ws.off('frame', onOpen);
      ws.off('close', onClose);
      ws.off('error', onClose);
    });
    if (sendMsg) {
      sendRawMessage(sendMsg).catch(onClose);
    }
    return result;
  };
  const validateConnection = async () => {
    let helloMsg = {
      clientHello: {
        ephemeral: ephemeralKeyPair.public
      }
    };
    helloMsg = proto.HandshakeMessage.fromObject(helloMsg);
    logger.info({
      browser,
      helloMsg
    }, 'connected to WA');
    const init = proto.HandshakeMessage.encode(helloMsg).finish();
    const result = await awaitNextMessage(init);
    const handshake = proto.HandshakeMessage.decode(result);
    logger.trace({
      handshake
    }, 'handshake recv from WA');
    const keyEnc = noise.processHandshake(handshake, creds.noiseKey);
    let node;
    // creds.me alone does not mean the device is linked: requestPairingCode
    // used to write it before pairing finished, which made every reconnect
    // mid-pairing send a login for an account this device is not authorised
    // for. Only pair-success (creds.account) or the link-code stage
    // (creds.registered) confirm an actually linked session.
    const isLinked = Boolean(creds.me?.id && (creds.registered || creds.account));
    if (!isLinked) {
      node = generateRegistrationNode(creds, config);
      logger.info({
        node
      }, 'not logged in, attempting registration...');
    } else {
      node = generateLoginNode(creds.me.id, config);
      logger.info({
        node
      }, 'logging in...');
    }
    const payloadEnc = noise.encrypt(proto.ClientPayload.encode(node).finish());
    await sendRawMessage(proto.HandshakeMessage.encode({
      clientFinish: {
        static: keyEnc,
        payload: payloadEnc
      }
    }).finish());
    await noise.finishInit();
    startKeepAliveRequest();
  };
  const getAvailablePreKeysOnServer = async () => {
    const result = await query({
      tag: 'iq',
      attrs: {
        id: generateMessageTag(),
        xmlns: 'encrypt',
        type: 'get',
        to: S_WHATSAPP_NET
      },
      content: [{
        tag: 'count',
        attrs: {}
      }]
    });
    const countChild = getBinaryNodeChild(result, 'count');
    return +countChild.attrs.value;
  };
  let uploadPreKeysPromise = null;
  const uploadPreKeys = async (count = MIN_PREKEY_COUNT) => {
    if (uploadPreKeysPromise) {
      logger.debug('Pre-key upload already in progress, waiting for completion');
      await uploadPreKeysPromise;
      return;
    }
    const uploadLogic = async retryCount => {
      logger.info({
        count,
        retryCount
      }, 'uploading pre-keys');
      const node = await keys.transaction(async () => {
        logger.debug({
          requestedCount: count
        }, 'generating pre-keys with requested count');
        const {
          update,
          node
        } = await getNextPreKeysNode({
          creds,
          keys
        }, count);
        ev.emit('creds.update', update);
        return node;
      }, creds?.me?.id || 'upload-pre-keys');
      try {
        await query(node);
        logger.info({
          count
        }, 'uploaded pre-keys successfully');
      } catch (uploadError) {
        logger.error({
          uploadError: uploadError.toString(),
          count
        }, 'Failed to upload pre-keys to server');
        if (retryCount < 3) {
          const backoffDelay = Math.min(1000 * Math.pow(2, retryCount), 10000);
          logger.info(`Retrying pre-key upload in ${backoffDelay}ms`);
          await new Promise(resolve => setTimeout(resolve, backoffDelay));
          return uploadLogic(retryCount + 1);
        }
        throw uploadError;
      }
    };
    uploadPreKeysPromise = Promise.race([uploadLogic(0), new Promise((_, reject) => setTimeout(() => reject(new Boom('Pre-key upload timeout', {
      statusCode: 408
    })), UPLOAD_TIMEOUT))]);
    try {
      await uploadPreKeysPromise;
    } finally {
      uploadPreKeysPromise = null;
    }
  };
  const verifyCurrentPreKeyExists = async () => {
    const currentPreKeyId = creds.nextPreKeyId - 1;
    if (currentPreKeyId <= 0) {
      return {
        exists: false,
        currentPreKeyId: 0
      };
    }
    const preKeys = await keys.get('pre-key', [currentPreKeyId.toString()]);
    const exists = !!preKeys[currentPreKeyId.toString()];
    return {
      exists,
      currentPreKeyId
    };
  };
  const uploadPreKeysToServerIfRequired = async () => {
    try {
      let count = 0;
      const preKeyCount = await getAvailablePreKeysOnServer();
      if (preKeyCount === 0) count = INITIAL_PREKEY_COUNT;else count = MIN_PREKEY_COUNT;
      const {
        exists: currentPreKeyExists,
        currentPreKeyId
      } = await verifyCurrentPreKeyExists();
      logger.info(`${preKeyCount} pre-keys found on server`);
      logger.info(`Current prekey ID: ${currentPreKeyId}, exists in storage: ${currentPreKeyExists}`);
      const lowServerCount = preKeyCount <= count;
      const missingCurrentPreKey = !currentPreKeyExists && currentPreKeyId > 0;
      const shouldUpload = lowServerCount || missingCurrentPreKey;
      if (shouldUpload) {
        const reasons = [];
        if (lowServerCount) reasons.push(`server count low (${preKeyCount})`);
        if (missingCurrentPreKey) reasons.push(`current prekey ${currentPreKeyId} missing from storage`);
        logger.info(`Uploading PreKeys due to: ${reasons.join(', ')}`);
        await uploadPreKeys(count);
      } else {
        logger.info(`PreKey validation passed - Server: ${preKeyCount}, Current prekey ${currentPreKeyId} exists`);
      }
    } catch (error) {
      logger.error({
        error
      }, 'Failed to check/upload pre-keys during initialization');
    }
  };
  const onMessageReceived = async data => {
    await noise.decodeFrame(data, frame => {
      lastDateRecv = new Date();
      let anyTriggered = false;
      anyTriggered = ws.emit('frame', frame);
      if (!(frame instanceof Uint8Array)) {
        const msgId = frame.attrs.id;
        if (logger.level === 'trace') {
          logger.trace({
            xml: binaryNodeToString(frame),
            msg: 'recv xml'
          });
        }
        anyTriggered = ws.emit(`${DEF_TAG_PREFIX}${msgId}`, frame) || anyTriggered;
        const l0 = frame.tag;
        const l1 = frame.attrs || {};
        const l2 = Array.isArray(frame.content) ? frame.content[0]?.tag : '';
        for (const key of Object.keys(l1)) {
          anyTriggered = ws.emit(`${DEF_CALLBACK_PREFIX}${l0},${key}:${l1[key]},${l2}`, frame) || anyTriggered;
          anyTriggered = ws.emit(`${DEF_CALLBACK_PREFIX}${l0},${key}:${l1[key]}`, frame) || anyTriggered;
          anyTriggered = ws.emit(`${DEF_CALLBACK_PREFIX}${l0},${key}`, frame) || anyTriggered;
        }
        anyTriggered = ws.emit(`${DEF_CALLBACK_PREFIX}${l0},,${l2}`, frame) || anyTriggered;
        anyTriggered = ws.emit(`${DEF_CALLBACK_PREFIX}${l0}`, frame) || anyTriggered;
        if (!anyTriggered && logger.level === 'debug') {
          logger.debug({
            unhandled: true,
            msgId,
            fromMe: false,
            frame
          }, 'communication recv');
        }
      }
    });
  };
  const end = async error => {
    if (closed) {
      logger.trace({
        trace: error?.stack
      }, 'connection already closed');
      return;
    }
    closed = true;
    connectionState = 'close';
    lastDisconnect = {
      at: new Date(),
      error
    };
    logger.info({
      trace: error?.stack,
      connectionHealth: getConnectionHealth()
    }, error ? 'connection errored' : 'connection closed');
    clearInterval(keepAliveReq);
    clearTimeout(qrTimer);
    ws.removeAllListeners('close');
    ws.removeAllListeners('open');
    ws.removeAllListeners('message');
    signalRepository.close?.();
    if (!ws.isClosed && !ws.isClosing) {
      try {
        await ws.close();
      } catch {}
    }
    for (const handler of socketEndHandlers) {
      try {
        await handler(error);
      } catch (err) {
        logger.error({
          err
        }, 'error in socket end handler');
      }
    }
    // Do not persist an expired or failed pairing secret. A close can leave
    // pairingCode + me.id without the registered/account proof of a completed
    // link, which would otherwise suppress every future reconnect.
    // Successful pairing clears the same fields in the pair-success handler.
    if (authState.creds.pairingCode || authState.creds.pairingJid) {
      clearPendingPairingState();
    }
    ev.emit('connection.update', {
      connection: 'close',
      lastDisconnect: {
        error,
        date: new Date()
      }
    });
    ev.removeAllListeners('connection.update');
    ev.destroy();
  };
  const waitForSocketOpen = async () => {
    if (ws.isOpen) {
      return;
    }
    if (ws.isClosed || ws.isClosing) {
      throw new Boom('Connection Closed', {
        statusCode: DisconnectReason.connectionClosed
      });
    }
    let onOpen;
    let onClose;
    await new Promise((resolve, reject) => {
      onOpen = () => resolve(undefined);
      onClose = mapWebSocketError(reject);
      ws.on('open', onOpen);
      ws.on('close', onClose);
      ws.on('error', onClose);
    }).finally(() => {
      ws.off('open', onOpen);
      ws.off('close', onClose);
      ws.off('error', onClose);
    });
  };
  // Resolves once WhatsApp reports connection: 'open'. Callers no longer have
  // to wire up their own connection.update listener just to wait for the bot
  // to come online; a close before that rejects with the disconnect error.
  const waitForConnection = async (timeoutMs = defaultQueryTimeoutMs) => {
    if (connectionState === 'open') {
      return;
    }
    if (connectionState === 'close') {
      throw new Boom('Connection Closed', {
        statusCode: DisconnectReason.connectionClosed
      });
    }
    await bindWaitForConnectionUpdate(ev)(update => update.connection === 'open', timeoutMs);
  };
  const startKeepAliveRequest = () => keepAliveReq = setInterval(() => {
    if (!lastDateRecv) {
      lastDateRecv = new Date();
    }
    const diff = Date.now() - lastDateRecv.getTime();
    if (diff > keepAliveIntervalMs + 5000) {
      void end(new Boom('Connection was lost', {
        statusCode: DisconnectReason.connectionLost
      }));
    } else if (ws.isOpen && !keepAliveInFlight) {
      keepAliveInFlight = true;
      lastKeepAliveSent = new Date();
      query({
        tag: 'iq',
        attrs: {
          id: generateMessageTag(),
          to: S_WHATSAPP_NET,
          type: 'get',
          xmlns: 'w:p'
        },
        content: [{
          tag: 'ping',
          attrs: {}
        }]
      }).then(result => {
        if (result) {
          lastKeepAliveResponse = new Date();
        } else {
          keepAliveFailures += 1;
        }
      }).catch(err => {
        keepAliveFailures += 1;
        logger.error({
          err,
          connectionHealth: getConnectionHealth()
        }, 'error in sending keep alive');
      }).finally(() => {
        keepAliveInFlight = false;
      });
    } else if (!ws.isOpen) {
      logger.warn('keep alive called when WS not open');
    }
  }, keepAliveIntervalMs);
  const sendPassiveIq = tag => query({
    tag: 'iq',
    attrs: {
      to: S_WHATSAPP_NET,
      xmlns: 'passive',
      type: 'set'
    },
    content: [{
      tag,
      attrs: {}
    }]
  });
  const logout = async msg => {
    const jid = authState.creds.me?.id ?? authState.creds.pairingJid;
    if (jid) {
      await sendNode({
        tag: 'iq',
        attrs: {
          to: S_WHATSAPP_NET,
          type: 'set',
          id: generateMessageTag(),
          xmlns: 'md'
        },
        content: [{
          tag: 'remove-companion-device',
          attrs: {
            jid,
            reason: 'user_initiated'
          }
        }]
      });
    }
    void end(new Boom(msg || 'Intentional Logout', {
      statusCode: DisconnectReason.loggedOut
    }));
  };
  const sendPairingHandshake = async () => {
    if (pairingHandshakeSent || !pendingPairingJid) {
      return;
    }
    pairingHandshakeSent = true;
    await sendNode({
      tag: 'iq',
      attrs: {
        to: S_WHATSAPP_NET,
        type: 'set',
        id: generateMessageTag(),
        xmlns: 'md'
      },
      content: [{
        tag: 'link_code_companion_reg',
        attrs: {
          jid: pendingPairingJid,
          stage: 'companion_hello',
          should_show_push_notification: shouldShowPairingPushNotification(config) ? 'true' : 'false'
        },
        content: [{
          tag: 'link_code_pairing_wrapped_companion_ephemeral_pub',
          attrs: {},
          content: await generatePairingKey()
        }, {
          tag: 'companion_server_auth_key_pub',
          attrs: {},
          content: authState.creds.noiseKey.public
        }, {
          tag: 'companion_platform_id',
          attrs: {},
          content: getCompanionPlatformId(browser)
        }, {
          tag: 'companion_platform_display',
          attrs: {},
          content: `${browser[1]} (${browser[0]})`
        }, {
          tag: 'link_code_pairing_nonce',
          attrs: {},
          content: '0'
        }]
      }]
    });
  };
  const requestPairingCode = async (phoneNumber, customPairingCode) => {
    const normalizedPhoneNumber = normalizePhoneNumber(phoneNumber);
    const pairingCode = resolvePairingCode(config, customPairingCode);
    authState.creds.pairingCode = pairingCode;
    // Keep the target jid in its own field instead of creds.me.
    // validateConnection() picks registration vs login from creds.me, so
    // writing it here made every reconnect during pairing send a login for an
    // account this device is not authorised for, which WhatsApp rejects — the
    // code then gets accepted on the phone but the link never completes.
    authState.creds.pairingJid = jidEncode(normalizedPhoneNumber, 's.whatsapp.net');
    ev.emit('creds.update', authState.creds);
    // Stop the QR ref cycle: it ends the socket with "QR refs attempts ended"
    // once the refs run out, killing a pairing-code attempt that is still
    // waiting for the user to type the code in.
    pairingCodeRequested = true;
    pendingPairingJid = authState.creds.pairingJid;
    clearTimeout(qrTimer);
    qrTimer = undefined;
    // Bots commonly call this immediately after makeWASocket(), before the
    // WebSocket is open and the Noise handshake has completed. Sending the IQ
    // then threw "Connection Closed" or raced the unencrypted hello. Wait for
    // the socket to open first, then send companion_hello immediately. This is
    // the request that makes WhatsApp send the link-device notification; it
    // must not be gated on the later <pair-device> response.
    await waitForSocketOpen();
    await sendPairingHandshake();
    return authState.creds.pairingCode;
  };
  async function generatePairingKey() {
    const salt = randomBytes(32);
    const randomIv = randomBytes(16);
    const key = await derivePairingCodeKey(authState.creds.pairingCode, salt);
    const ciphered = aesEncryptCTR(authState.creds.pairingEphemeralKeyPair.public, key, randomIv);
    return Buffer.concat([salt, randomIv, ciphered]);
  }
  const sendWAMBuffer = wamBuffer => {
    return query({
      tag: 'iq',
      attrs: {
        to: S_WHATSAPP_NET,
        id: generateMessageTag(),
        xmlns: 'w:stats'
      },
      content: [{
        tag: 'add',
        attrs: {
          t: Math.round(Date.now() / 1000) + ''
        },
        content: wamBuffer
      }]
    });
  };
  ws.on('message', onMessageReceived);
  ws.on('open', async () => {
    try {
      await validateConnection();
    } catch (err) {
      logger.error({
        err
      }, 'error in validating connection');
      void end(err);
    }
  });
  ws.on('error', mapWebSocketError(end));
  ws.on('close', () => void end(new Boom('Connection Terminated', {
    statusCode: DisconnectReason.connectionClosed
  })));
  ws.on('CB:xmlstreamend', () => void end(new Boom('Connection Terminated by Server', {
    statusCode: DisconnectReason.connectionClosed
  })));
  ws.on('CB:iq,type:set,pair-device', async stanza => {
    const iq = {
      tag: 'iq',
      attrs: {
        to: S_WHATSAPP_NET,
        type: 'result',
        id: stanza.attrs.id
      }
    };
    await sendNode(iq);
    pairDeviceReceived = true;
    if (pairingCodeRequested) {
      // Pairing by code sends companion_hello immediately from
      // requestPairingCode(). Do not start the QR refresh cycle, which ends
      // the socket once the refs run out.
      return;
    }
    const pairDeviceNode = getBinaryNodeChild(stanza, 'pair-device');
    const refNodes = getBinaryNodeChildren(pairDeviceNode, 'ref');
    const noiseKeyB64 = Buffer.from(creds.noiseKey.public).toString('base64');
    const identityKeyB64 = Buffer.from(creds.signedIdentityKey.public).toString('base64');
    const advB64 = creds.advSecretKey;
    let qrMs = qrTimeout || 60000;
    const genPairQR = () => {
      if (!ws.isOpen) {
        return;
      }
      const refNode = refNodes.shift();
      if (!refNode) {
        void end(new Boom('QR refs attempts ended', {
          statusCode: DisconnectReason.timedOut
        }));
        return;
      }
      const ref = refNode.content.toString('utf-8');
      const qr = buildPairingQRData(ref, noiseKeyB64, identityKeyB64, advB64, browser);
      ev.emit('connection.update', {
        qr
      });
      qrTimer = setTimeout(genPairQR, qrMs);
      qrMs = qrTimeout || 20000;
    };
    genPairQR();
  });
  ws.on('CB:iq,,pair-success', async stanza => {
    logger.debug('pair success recv');
    try {
      updateServerTimeOffset(stanza);
      const {
        reply,
        creds: updatedCreds
      } = configureSuccessfulPairing(stanza, creds);
      delete updatedCreds.pairingCode;
      delete updatedCreds.pairingJid;
      pendingPairingJid = undefined;
      pairingCodeRequested = false;
      pairingHandshakeSent = false;
      logger.info({
        me: updatedCreds.me,
        platform: updatedCreds.platform
      }, 'pairing configured successfully, expect to restart the connection...');
      ev.emit('creds.update', updatedCreds);
      ev.emit('connection.update', {
        isNewLogin: true,
        qr: undefined
      });
      await sendNode(reply);
      void sendUnifiedSession();
    } catch (error) {
      logger.info({
        trace: error.stack
      }, 'error in pairing');
      void end(error);
    }
  });
  ws.on('CB:success', async node => {
    try {
      updateServerTimeOffset(node);
      await uploadPreKeysToServerIfRequired();
      await sendPassiveIq('active');
      try {
        await digestKeyBundle();
      } catch (e) {
        logger.warn({
          e
        }, 'failed to run digest after login');
      }
    } catch (err) {
      logger.warn({
        err
      }, 'failed to send initial passive iq');
    }
    logger.info('opened connection to WA');
    clearTimeout(qrTimer);
    ev.emit('creds.update', {
      me: {
        ...authState.creds.me,
        lid: node.attrs.lid
      }
    });
    connectionState = 'open';
    connectedAt = new Date();
    keepAliveFailures = 0;
    ev.emit('connection.update', {
      connection: 'open'
    });
    void sendUnifiedSession();
    if (node.attrs.lid && authState.creds.me?.id) {
      const myLID = node.attrs.lid;
      process.nextTick(async () => {
        try {
          const myPN = authState.creds.me.id;
          await signalRepository.lidMapping.storeLIDPNMappings([{
            lid: myLID,
            pn: myPN
          }]);
          const {
            user,
            device
          } = jidDecode(myPN);
          await authState.keys.set({
            'device-list': {
              [user]: [device?.toString() || '0']
            }
          });
          await signalRepository.migrateSession(myPN, myLID);
          logger.info({
            myPN,
            myLID
          }, 'Own LID session created successfully');
        } catch (error) {
          logger.error({
            error,
            lid: myLID
          }, 'Failed to create own LID session');
        }
      });
    }
  });
  ws.on('CB:stream:error', node => {
    const [reasonNode] = getAllBinaryNodeChildren(node);
    logger.error({
      reasonNode,
      fullErrorNode: node
    }, 'stream errored out');
    const {
      reason,
      statusCode
    } = getErrorCodeFromStreamError(node);
    void end(new Boom(`Stream Errored (${reason})`, {
      statusCode,
      data: reasonNode || node
    }));
  });
  ws.on('CB:failure', node => {
    const reason = +(node.attrs.reason || 500);
    void end(new Boom('Connection Failure', {
      statusCode: reason,
      data: node.attrs
    }));
  });
  ws.on('CB:ib,,downgrade_webclient', () => {
    void end(new Boom('Multi-device beta not joined', {
      statusCode: DisconnectReason.multideviceMismatch
    }));
  });
  ws.on('CB:ib,,offline_preview', async node => {
    logger.info('offline preview received', JSON.stringify(node));
    await sendNode({
      tag: 'ib',
      attrs: {},
      content: [{
        tag: 'offline_batch',
        attrs: {
          count: '100'
        }
      }]
    });
  });
  ws.on('CB:ib,,edge_routing', node => {
    const edgeRoutingNode = getBinaryNodeChild(node, 'edge_routing');
    const routingInfo = getBinaryNodeChild(edgeRoutingNode, 'routing_info');
    if (routingInfo?.content) {
      authState.creds.routingInfo = Buffer.from(routingInfo?.content);
      ev.emit('creds.update', authState.creds);
    }
  });
  let didStartBuffer = false;
  process.nextTick(() => {
    if (creds.me?.id) {
      ev.buffer();
      didStartBuffer = true;
    }
    ev.emit('connection.update', {
      connection: 'connecting',
      receivedPendingNotifications: false,
      qr: undefined
    });
  });
  ws.on('CB:ib,,offline', node => {
    const child = getBinaryNodeChild(node, 'offline');
    const offlineNotifs = +(child?.attrs.count || 0);
    logger.info(`handled ${offlineNotifs} offline messages/notifications`);
    if (didStartBuffer) {
      ev.flush();
      logger.trace('flushed events for initial buffer');
    }
    ev.emit('connection.update', {
      receivedPendingNotifications: true
    });
  });
  ev.on('creds.update', update => {
    const name = update.me?.name;
    if (creds.me?.name !== name) {
      logger.debug({
        name
      }, 'updated pushName');
      sendNode({
        tag: 'presence',
        attrs: {
          name: name
        }
      }).catch(err => {
        logger.warn({
          trace: err.stack
        }, 'error in sending presence update on name change');
      });
    }
    Object.assign(creds, update);
  });
  const updateServerTimeOffset = ({
    attrs
  }) => {
    const tValue = attrs?.t;
    if (!tValue) {
      return;
    }
    const parsed = Number(tValue);
    if (Number.isNaN(parsed) || parsed <= 0) {
      return;
    }
    const localMs = Date.now();
    serverTimeOffsetMs = parsed * 1000 - localMs;
    logger.debug({
      offset: serverTimeOffsetMs
    }, 'calculated server time offset');
  };
  const getUnifiedSessionId = () => {
    const offsetMs = 3 * TimeMs.Day;
    const now = Date.now() + serverTimeOffsetMs;
    const id = (now + offsetMs) % TimeMs.Week;
    return id.toString();
  };
  const sendUnifiedSession = async () => {
    if (!ws.isOpen) {
      return;
    }
    const node = {
      tag: 'ib',
      attrs: {},
      content: [{
        tag: 'unified_session',
        attrs: {
          id: getUnifiedSessionId()
        }
      }]
    };
    try {
      await sendNode(node);
    } catch (error) {
      logger.debug({
        error
      }, 'failed to send unified_session telemetry');
    }
  };
  const registerSocketEndHandler = handler => {
    socketEndHandlers.push(handler);
  };
  const getConnectionHealth = () => ({
    state: connectionState,
    connectedAt,
    uptimeMs: connectedAt && connectionState === 'open' ? Date.now() - connectedAt.getTime() : 0,
    lastReceivedAt: lastDateRecv,
    lastKeepAliveSent,
    lastKeepAliveResponse,
    keepAliveFailures,
    lastDisconnect,
    reconnectable: Boolean(lastDisconnect?.error)
  });
  return {
    type: 'md',
    ws,
    ev,
    authState: {
      creds,
      keys
    },
    signalRepository,
    get user() {
      return authState.creds.me;
    },
    generateMessageTag,
    query,
    waitForMessage,
    waitForSocketOpen,
    sendRawMessage,
    sendNode,
    logout,
    end,
    registerSocketEndHandler,
    onUnexpectedError,
    uploadPreKeys,
    uploadPreKeysToServerIfRequired,
    digestKeyBundle,
    rotateSignedPreKey,
    requestPairingCode,
    startPairing: requestPairingCode,
    resolveJid: jidResolver.resolve,
    setJidAlias: jidResolver.setAlias,
    removeJidAlias: jidResolver.removeAlias,
    getJidAliases: jidResolver.getAliases,
    updateServerTimeOffset,
    sendUnifiedSession,
    getLinkedDevices: async () => {
      const meJid = authState.creds.me?.id || authState.creds.me?.lid;
      if (!meJid) {
        throw new Boom('Cannot list linked devices before the socket is paired', {
          statusCode: 400
        });
      }
      const usyncQuery = new USyncQuery().withDeviceProtocol().withUser(new USyncUser().withId(meJid));
      const result = await executeUSyncQuery(usyncQuery);
      return result?.list?.[0]?.deviceList ?? [];
    },
    wamBuffer: publicWAMBuffer,
    waitForConnection,
    onConnected: bindOnConnected(ev, () => connectionState === 'open'),
    waitForConnectionUpdate: bindWaitForConnectionUpdate(ev),
    sendWAMBuffer,
    executeUSyncQuery,
    onWhatsApp,
    checkNumber: async phoneNumber => {
      const [result] = await onWhatsApp(phoneNumber);
      if (result) {
        return result;
      }
      return {
        jid: jidEncode(normalizePhoneNumber(phoneNumber), 's.whatsapp.net'),
        exists: false
      };
    },
    get connectionState() {
      return connectionState;
    },
    get isConnected() {
      return connectionState === 'open';
    },
    getConnectionHealth,
    ping: async timeoutMs => {
      if (!ws.isOpen) {
        throw new Boom('Connection Closed', {
          statusCode: DisconnectReason.connectionClosed
        });
      }
      const result = await query({
        tag: 'iq',
        attrs: {
          to: S_WHATSAPP_NET,
          type: 'get',
          xmlns: 'w:p'
        },
        content: [{
          tag: 'ping',
          attrs: {}
        }]
      }, timeoutMs || defaultQueryTimeoutMs);
      if (!result) {
        throw new Boom('Keepalive ping timed out', {
          statusCode: DisconnectReason.timedOut
        });
      }
      return true;
    }
  };
};
function mapWebSocketError(handler) {
  return error => {
    handler(new Boom(`WebSocket Error (${error?.message})`, {
      statusCode: getCodeFromWSError(error),
      data: error
    }));
  };
}
