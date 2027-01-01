import NodeCache from '@cacheable/node-cache';
import { Boom } from '@hapi/boom';
import { proto } from '../../WAProto/compiler.js';
import { DEFAULT_CACHE_TTLS, WA_DEFAULT_EPHEMERAL } from '../Defaults/index.js';
import { aggregateMessageKeysNotFromMe, assertMediaContent, assertMeId, bindWaitForEvent, buildStickerReaction, createFakeContact, decodeRawProtoMessage, decryptMediaRetryData, DEF_MEDIA_HOST, downloadRemoteHtmlMedia, downloadViewOnceMessage, encodeNewsletterMessage, encodeSignedDeviceIdentity, encodeWAMessage, encryptMediaRetryRequest, extractDeviceJids, extractRemoteMediaFiles, generateBotHtmlResponse, generateMessageIDV2, generateParticipantHashV2, generateRichResponseContent, generateWAMessage, generateWAMessageFromContent, getStatusCodeForMediaRetry, getUrlFromDirectPath, getWAUploadToServer, hasGroupStatusWrapper, htmlToWhatsAppText, markStatusRead, markStatusesRead, MAX_STICKER_REACTIONS, MessageRetryManager, normalizeMessageContent, parseAndInjectE2ESessions, prepareStickerReactionSticker, unixTimestampSeconds } from '../Utils/index.js';
import { getUrlInfo } from '../Utils/link-preview.js';
import { makeKeyedMutex, makeMutex } from '../Utils/make-mutex.js';
import { buildPeerRecipientAttrs } from '../Utils/peer-recipient-utils.js';
import { getMessageReportingToken, shouldIncludeReportingToken } from '../Utils/reporting-utils.js';
import { buildMergedTcTokenIndexWrite, isTcTokenExpired, resolveIssuanceJid, resolveTcTokenJid, shouldSendNewTcToken, storeTcTokensFromIqResult } from '../Utils/tc-token-utils.js';
import { areJidsSameUser, getBinaryNodeChild, getBinaryNodeChildren, isHostedLidUser, isHostedPnUser, isJidBot, isJidBroadcast, isJidGroup, isJidMetaAI, isJidNewsletter, isJidStatusBroadcast, isLidUser, isPnUser, jidDecode, jidEncode, jidNormalizedUser, PSA_WID, S_WHATSAPP_NET } from '../WABinary/index.js';
import { USyncQuery, USyncUser } from '../WAUSync/index.js';
import { makeNewsletterSocket } from './newsletter.js';
import util from 'node:util';
import { createHmac, randomBytes } from 'node:crypto';
import { createPasskeyMethods } from './passkey.js';
import { fetchProfilePictureBuffer, sendContactCardReply, sendVcardReply } from '../Utils/rich-reply.js';
import { buildFakePttMessage, buildRecordingBubble, generateFakeWaveform } from '../Utils/fake-audio.js';
export const makeMessagesSocket = config => {
  const {
    logger,
    linkPreviewImageThumbnailWidth,
    generateHighQualityLinkPreview,
    options: httpRequestOptions,
    patchMessageBeforeSending,
    cachedGroupMetadata,
    enableRecentMessageCache,
    maxMsgRetryCount
  } = config;
  const sock = makeNewsletterSocket(config);
  const {
    ev,
    authState,
    messageMutex,
    signalRepository,
    upsertMessage,
    query,
    fetchPrivacySettings,
    sendNode,
    groupMetadata,
    groupToggleEphemeral,
    registerSocketEndHandler,
    resolveJid
  } = sock;
  const getLIDForPN = signalRepository.lidMapping.getLIDForPN.bind(signalRepository.lidMapping);
  const inFlightTcTokenIssuance = new Set();
  const userDevicesCache = config.userDevicesCache || new NodeCache({
    stdTTL: DEFAULT_CACHE_TTLS.USER_DEVICES,
    useClones: false
  });
  const devicesMutex = makeMutex();
  const messageRetryManager = enableRecentMessageCache ? new MessageRetryManager(logger, maxMsgRetryCount) : null;
  const encryptionMutex = makeKeyedMutex();
  let mediaConn;
  let mediaHost = DEF_MEDIA_HOST;
  const refreshMediaConn = async (forceGet = false) => {
    const media = await mediaConn;
    if (!media || forceGet || new Date().getTime() - media.fetchDate.getTime() > media.ttl * 1000) {
      mediaConn = (async () => {
        const result = await query({
          tag: 'iq',
          attrs: {
            type: 'set',
            xmlns: 'w:m',
            to: S_WHATSAPP_NET
          },
          content: [{
            tag: 'media_conn',
            attrs: {}
          }]
        });
        const mediaConnNode = getBinaryNodeChild(result, 'media_conn');
        const node = {
          hosts: getBinaryNodeChildren(mediaConnNode, 'host').map(({
            attrs
          }) => ({
            hostname: attrs.hostname,
            maxContentLengthBytes: +attrs.maxContentLengthBytes
          })),
          auth: mediaConnNode.attrs.auth,
          ttl: +mediaConnNode.attrs.ttl,
          fetchDate: new Date()
        };
        logger.debug('fetched media conn');
        if (node.hosts[0]) {
          mediaHost = node.hosts[0].hostname;
        }
        return node;
      })();
    }
    return mediaConn;
  };
  const sendReceipt = async (jid, participant, messageIds, type) => {
    if (!messageIds || messageIds.length === 0) {
      throw new Boom('missing ids in receipt');
    }
    // WhatsApp rejects status receipts addressed with a LID (smax-invalid 479).
    // Prefer the phone-number identity when one can be resolved.
    if (isJidStatusBroadcast(jid) && participant && isLidUser(participant)) {
      try {
        const pn = await signalRepository.lidMapping.getPNForLID(participant);
        if (pn && !isLidUser(pn)) {
          participant = pn;
        }
      } catch {
        logger.debug({ participant }, 'could not resolve LID status participant to PN');
      }
    }
    const node = {
      tag: 'receipt',
      attrs: {
        id: messageIds[0]
      }
    };
    const isReadReceipt = type === 'read' || type === 'read-self';
    if (isReadReceipt) {
      node.attrs.t = unixTimestampSeconds().toString();
    }
    if (type === 'sender' && (isPnUser(jid) || isLidUser(jid))) {
      node.attrs.recipient = jid;
      node.attrs.to = participant;
    } else {
      node.attrs.to = jid;
      if (participant) {
        node.attrs.participant = participant;
      }
    }
    if (type) {
      node.attrs.type = type;
    }
    const remainingMessageIds = messageIds.slice(1);
    if (remainingMessageIds.length) {
      node.content = [{
        tag: 'list',
        attrs: {},
        content: remainingMessageIds.map(id => ({
          tag: 'item',
          attrs: {
            id
          }
        }))
      }];
    }
    logger.debug({
      attrs: node.attrs,
      messageIds
    }, 'sending receipt for messages');
    await sendNode(node);
  };
  const sendReceipts = async (keys, type) => {
    const recps = aggregateMessageKeysNotFromMe(keys);
    for (const {
      jid,
      participant,
      messageIds
    } of recps) {
      await sendReceipt(jid, participant, messageIds, type);
    }
  };
  const readMessages = async (keys, forceRead = false) => {
    const readType = forceRead ? 'read' : (await fetchPrivacySettings()).readreceipts === 'all' ? 'read' : 'read-self';
    await sendReceipts(keys, readType);
  };
  const getUSyncDevices = async (jids, useCache, ignoreZeroDevices) => {
    const deviceResults = [];
    if (!useCache) {
      logger.debug('not using cache for devices');
    }
    const toFetch = [];
    const jidsWithUser = jids.map(jid => {
      const decoded = jidDecode(jid);
      const user = decoded?.user;
      const device = decoded?.device;
      const isExplicitDevice = typeof device === 'number' && device >= 0;
      if (isExplicitDevice && user) {
        deviceResults.push({
          user,
          device,
          jid
        });
        return null;
      }
      jid = jidNormalizedUser(jid);
      return {
        jid,
        user
      };
    }).filter(jid => jid !== null);
    let mgetDevices;
    if (useCache && userDevicesCache.mget) {
      const usersToFetch = jidsWithUser.map(j => j?.user).filter(Boolean);
      mgetDevices = await userDevicesCache.mget(usersToFetch);
    }
    for (const {
      jid,
      user
    } of jidsWithUser) {
      if (useCache) {
        const devices = mgetDevices?.[user] || (userDevicesCache.mget ? undefined : await userDevicesCache.get(user));
        if (devices) {
          const devicesWithJid = devices.map(d => ({
            ...d,
            jid: jidEncode(d.user, d.server, d.device)
          }));
          deviceResults.push(...devicesWithJid);
          logger.trace({
            user
          }, 'using cache for devices');
        } else {
          toFetch.push(jid);
        }
      } else {
        toFetch.push(jid);
      }
    }
    if (!toFetch.length) {
      return deviceResults;
    }
    const requestedLidUsers = new Set();
    for (const jid of toFetch) {
      if (isLidUser(jid) || isHostedLidUser(jid)) {
        const user = jidDecode(jid)?.user;
        if (user) requestedLidUsers.add(user);
      }
    }
    const query = new USyncQuery().withContext('message').withDeviceProtocol().withLIDProtocol();
    for (const jid of toFetch) {
      query.withUser(new USyncUser().withId(jid));
    }
    const result = await sock.executeUSyncQuery(query);
    if (result) {
      const lidResults = result.list.filter(a => !!a.lid);
      if (lidResults.length > 0) {
        logger.trace('Storing LID maps from device call');
        await signalRepository.lidMapping.storeLIDPNMappings(lidResults.map(a => ({
          lid: a.lid,
          pn: a.id
        })));
        try {
          const lids = lidResults.map(a => a.lid);
          if (lids.length) {
            await assertSessions(lids, true);
          }
        } catch (e) {
          logger.warn({
            e,
            count: lidResults.length
          }, 'failed to assert sessions for newly mapped LIDs');
        }
      }
      const extracted = extractDeviceJids(result?.list, authState.creds.me.id, authState.creds.me.lid, ignoreZeroDevices);
      const deviceMap = {};
      for (const item of extracted) {
        deviceMap[item.user] = deviceMap[item.user] || [];
        deviceMap[item.user]?.push(item);
      }
      for (const [user, userDevices] of Object.entries(deviceMap)) {
        const isLidUser = requestedLidUsers.has(user);
        for (const item of userDevices) {
          const finalJid = isLidUser ? jidEncode(user, item.server, item.device) : jidEncode(item.user, item.server, item.device);
          deviceResults.push({
            ...item,
            jid: finalJid
          });
          logger.debug({
            user: item.user,
            device: item.device,
            finalJid,
            usedLid: isLidUser
          }, 'Processed device with LID priority');
        }
      }
      await devicesMutex.mutex(async () => {
        if (userDevicesCache.mset) {
          await userDevicesCache.mset(Object.entries(deviceMap).map(([key, value]) => ({
            key,
            value
          })));
        } else {
          for (const key in deviceMap) {
            if (deviceMap[key]) await userDevicesCache.set(key, deviceMap[key]);
          }
        }
      });
      const userDeviceUpdates = {};
      for (const [userId, devices] of Object.entries(deviceMap)) {
        if (devices && devices.length > 0) {
          userDeviceUpdates[userId] = devices.map(d => d.device?.toString() || '0');
        }
      }
      if (Object.keys(userDeviceUpdates).length > 0) {
        try {
          await authState.keys.set({
            'device-list': userDeviceUpdates
          });
          logger.debug({
            userCount: Object.keys(userDeviceUpdates).length
          }, 'stored user device lists for bulk migration');
        } catch (error) {
          logger.warn({
            error
          }, 'failed to store user device lists');
        }
      }
    }
    return deviceResults;
  };
  const updateMemberLabel = (jid, memberLabel) => {
    return relayMessage(jid, {
      protocolMessage: {
        type: proto.Message.ProtocolMessage.Type.GROUP_MEMBER_LABEL_CHANGE,
        memberLabel: {
          label: memberLabel?.slice(0, 30),
          labelTimestamp: unixTimestampSeconds()
        }
      }
    }, {
      additionalNodes: [{
        tag: 'meta',
        attrs: {
          tag_reason: 'user_update',
          appdata: 'member_tag'
        },
        content: undefined
      }]
    });
  };
  const assertSessions = async (jids, force) => {
    let didFetchNewSession = false;
    const uniqueJids = [...new Set(jids)];
    const jidsRequiringFetch = [];
    logger.debug({
      jids
    }, 'assertSessions call with jids');
    for (const jid of uniqueJids) {
      if (!force) {
        const sessionValidation = await signalRepository.validateSession(jid);
        if (sessionValidation.exists) {
          continue;
        }
      }
      jidsRequiringFetch.push(jid);
    }
    if (jidsRequiringFetch.length) {
      const wireJids = [...jidsRequiringFetch.filter(jid => !!isLidUser(jid) || !!isHostedLidUser(jid)), ...((await signalRepository.lidMapping.getLIDsForPNs(jidsRequiringFetch.filter(jid => !!isPnUser(jid) || !!isHostedPnUser(jid)))) || []).map(a => a.lid)];
      logger.debug({
        jidsRequiringFetch,
        wireJids
      }, 'fetching sessions');
      const result = await query({
        tag: 'iq',
        attrs: {
          xmlns: 'encrypt',
          type: 'get',
          to: S_WHATSAPP_NET
        },
        content: [{
          tag: 'key',
          attrs: {},
          content: wireJids.map(jid => {
            const attrs = {
              jid
            };
            if (force) attrs.reason = 'identity';
            return {
              tag: 'user',
              attrs
            };
          })
        }]
      });
      await parseAndInjectE2ESessions(result, signalRepository);
      didFetchNewSession = true;
    }
    return didFetchNewSession;
  };
  const sendPeerDataOperationMessage = async pdoMessage => {
    if (!authState.creds.me?.id) {
      throw new Boom('Not authenticated');
    }
    const protocolMessage = {
      protocolMessage: {
        peerDataOperationRequestMessage: pdoMessage,
        type: proto.Message.ProtocolMessage.Type.PEER_DATA_OPERATION_REQUEST_MESSAGE
      }
    };
    const meJid = jidNormalizedUser(authState.creds.me.id);
    const msgId = await relayMessage(meJid, protocolMessage, {
      additionalAttributes: {
        category: 'peer',
        push_priority: 'high_force'
      },
      additionalNodes: [{
        tag: 'meta',
        attrs: {
          appdata: 'default'
        }
      }]
    });
    return msgId;
  };
  const createParticipantNodes = async (recipientJids, message, extraAttrs, dsmMessage) => {
    if (!recipientJids.length) {
      return {
        nodes: [],
        shouldIncludeDeviceIdentity: false
      };
    }
    const patched = await patchMessageBeforeSending(message, recipientJids);
    const patchedMessages = Array.isArray(patched) ? patched : recipientJids.map(jid => ({
      recipientJid: jid,
      message: patched
    }));
    let shouldIncludeDeviceIdentity = false;
    const meId = authState.creds.me.id;
    const meLid = authState.creds.me?.lid;
    const meLidUser = meLid ? jidDecode(meLid)?.user : null;
    const encryptionPromises = patchedMessages.map(async ({
      recipientJid: jid,
      message: patchedMessage
    }) => {
      try {
        if (!jid) return null;
        let msgToEncrypt = patchedMessage;
        if (dsmMessage) {
          const {
            user: targetUser
          } = jidDecode(jid);
          const {
            user: ownPnUser
          } = jidDecode(meId);
          const ownLidUser = meLidUser;
          const isOwnUser = targetUser === ownPnUser || ownLidUser && targetUser === ownLidUser;
          const isExactSenderDevice = jid === meId || meLid && jid === meLid;
          if (isOwnUser && !isExactSenderDevice) {
            msgToEncrypt = dsmMessage;
            logger.debug({
              jid,
              targetUser
            }, 'Using DSM for own device');
          }
        }
        const bytes = encodeWAMessage(msgToEncrypt);
        const mutexKey = jid;
        const node = await encryptionMutex.mutex(mutexKey, async () => {
          const {
            type,
            ciphertext
          } = await signalRepository.encryptMessage({
            jid,
            data: bytes
          });
          if (type === 'pkmsg') {
            shouldIncludeDeviceIdentity = true;
          }
          return {
            tag: 'to',
            attrs: {
              jid
            },
            content: [{
              tag: 'enc',
              attrs: {
                v: '2',
                type,
                ...(extraAttrs || {})
              },
              content: ciphertext
            }]
          };
        });
        return node;
      } catch (err) {
        logger.error({
          jid,
          err
        }, 'Failed to encrypt for recipient');
        return null;
      }
    });
    const nodes = (await Promise.all(encryptionPromises)).filter(node => node !== null);
    if (recipientJids.length > 0 && nodes.length === 0) {
      throw new Boom('All encryptions failed', {
        statusCode: 500
      });
    }
    return {
      nodes,
      shouldIncludeDeviceIdentity
    };
  };
  const relayMessage = async (jid, message, {
    messageId: msgId,
    participant,
    participants: retryParticipants,
    isSecret,
    protected: protectedSend,
    isProtected: isProtectedSend,
    me: meOnly,
    additionalAttributes,
    additionalNodes,
    useUserDevicesCache,
    useCachedGroupMetadata,
    statusJidList,
    groupStatus,
    cstoken = true
  }) => {
    if (typeof participant === 'string') {
      participant = { jid: participant };
    }
    const meId = assertMeId(authState.creds);
    const meLid = authState.creds.me?.lid;
    const isRetryResend = Boolean(retryParticipants?.jid && retryParticipants?.count != null);
    const isRecipientOnly = Boolean(participant?.jid);
    let shouldIncludeDeviceIdentity = isRetryResend;
    const statusJid = 'status@broadcast';
    const {
      user,
      server
    } = jidDecode(jid);
    const isGroup = server === 'g.us';
    const isStatus = jid === statusJid;
    const isLid = server === 'lid';
    const isNewsletter = server === 'newsletter';
    const isGroupOrStatus = isGroup || isStatus;
    const finalJid = jid;
    msgId = msgId || generateMessageIDV2(meId);
    useUserDevicesCache = useUserDevicesCache !== false;
    useCachedGroupMetadata = useCachedGroupMetadata !== false && !isStatus;
    const participants = [];
    const destinationJid = !isStatus ? finalJid : statusJid;
    const binaryNodeContent = [];
    const devices = [];
    let reportingMessage;
    const suppliedBizNode = Array.isArray(additionalNodes) && additionalNodes.some(node => node?.tag === 'biz');
    const requiresViewOnce = !suppliedBizNode && !!(message.buttonsMessage || message.templateMessage || message.listMessage || message.interactiveMessage);
    if (requiresViewOnce) {
      // messageContextInfo belongs to the *root* of proto.Message. It must stay
      // a sibling of viewOnceMessage, not be swept inside it: iOS reads
      // messageSecret from the root and will not render an interactive
      // (button/list) payload that arrives without it. This was why some
      // commands showed on Android/Web but were invisible on iOS.
      const { messageContextInfo, ...viewOnceInner } = message;
      const wrapped = {
        viewOnceMessage: {
          message: viewOnceInner
        }
      };
      message = {
        ...wrapped,
        ...(messageContextInfo ? { messageContextInfo } : {})
      };
    } else if (message && (message.interactiveMessage || message.buttonsMessage || message.listMessage || message.templateMessage)) {
      // A caller supplying their own biz node skips the wrapper, but the
      // interactive payload still needs a root-level messageSecret or iOS
      // drops it. Only fill it when absent so a caller-specified secret wins.
      if (!message.messageContextInfo?.messageSecret) {
        message.messageContextInfo = {
          ...(message.messageContextInfo || {}),
          messageSecret: randomBytes(32)
        };
      }
    }
    const applyForwarded = m => {
      const rich = m?.botForwardedMessage?.message?.richResponseMessage || m?.richResponseMessage;
      if (!rich) {
        return m;
      }
      rich.contextInfo = {
        ...rich.contextInfo,
        isForwarded: true,
        forwardOrigin: 4
      };
      return m.botForwardedMessage ? m : {
        botForwardedMessage: {
          message: m
        }
      };
    };
    if (message?.deviceSentMessage?.message) {
      message.deviceSentMessage.message = applyForwarded(message.deviceSentMessage.message);
    } else {
      message = applyForwarded(message);
    }
    const meMsg = {
      deviceSentMessage: {
        destinationJid,
        message
      },
      messageContextInfo: message.messageContextInfo
    };
    const extraAttrs = {};
    if (isRetryResend) {
      if (!isGroup && !isStatus) {
        additionalAttributes = {
          ...additionalAttributes,
          device_fanout: 'false'
        };
      }
      const {
        user,
        device
      } = jidDecode(retryParticipants.jid);
      devices.push({
        user,
        device,
        jid: retryParticipants.jid
      });
    }
    const isProtectedMessage = Boolean(protectedSend || isProtectedSend);
    if ((isRecipientOnly || isSecret || isProtectedMessage || meOnly) && !isGroup && !isStatus) {
      additionalAttributes = {
        ...additionalAttributes,
        device_fanout: 'false'
      };
    }
    await authState.keys.transaction(async () => {
      const mediaType = getMediaType(message);
      if (mediaType) {
        extraAttrs['mediatype'] = mediaType;
      }
      if (isNewsletter) {
        const patched = patchMessageBeforeSending ? await patchMessageBeforeSending(message, []) : message;
        const bytes = encodeNewsletterMessage(patched);
        binaryNodeContent.push({
          tag: 'plaintext',
          attrs: {},
          content: bytes
        });
        const stanza = {
          tag: 'message',
          attrs: {
            to: jid,
            id: msgId,
            type: getMessageType(message),
            ...(additionalAttributes || {})
          },
          content: binaryNodeContent
        };
        logger.debug({
          msgId
        }, `sending newsletter message to ${jid}`);
        await sendNode(stanza);
        return;
      }
      const isPollVote = !!normalizeMessageContent(message)?.pollUpdateMessage;
      if (normalizeMessageContent(message)?.pinInChatMessage || normalizeMessageContent(message)?.reactionMessage || isPollVote) {
        extraAttrs['decrypt-fail'] = 'hide';
      }
      // Sticker reactions only render when the stanza carries the
      // sticker_annotation meta node; without it the sticker is delivered
      // as a plain message and never attaches to its parent.
      const isStickerAnnotation = message?.messageContextInfo?.messageAssociation?.associationType === proto.MessageAssociation.AssociationType.STICKER_ANNOTATION;
      if (isStickerAnnotation && !additionalNodes?.some(node => node.tag === 'meta' && node.attrs?.message_association_type === 'sticker_annotation')) {
        additionalNodes = [...(additionalNodes || []), {
          tag: 'meta',
          attrs: {
            message_association_type: 'sticker_annotation'
          }
        }];
      }
      if (isPollVote && !additionalNodes?.some(node => node.tag === 'meta' && node.attrs?.polltype === 'vote')) {
        additionalNodes = [...(additionalNodes || []), {
          tag: 'meta',
          attrs: {
            polltype: 'vote',
            content_type: 'add_on'
          }
        }];
      }
      if (isGroupOrStatus && !isRetryResend) {
        const [groupData, senderKeyMap] = await Promise.all([(async () => {
          let groupData = useCachedGroupMetadata && cachedGroupMetadata ? await cachedGroupMetadata(jid) : undefined;
          if (groupData && Array.isArray(groupData?.participants)) {
            logger.trace({
              jid,
              participants: groupData.participants.length
            }, 'using cached group metadata');
          } else if (!isStatus) {
            groupData = await groupMetadata(jid);
          }
          return groupData;
        })(), (async () => {
          if (!retryParticipants && !isStatus) {
            const result = await authState.keys.get('sender-key-memory', [jid]);
            return result[jid] || {};
          }
          return {};
        })()]);
        const participantsList = groupData ? groupData.participants.map(p => p.id) : [];
        if (groupData?.ephemeralDuration && groupData.ephemeralDuration > 0) {
          additionalAttributes = {
            ...additionalAttributes,
            expiration: groupData.ephemeralDuration.toString()
          };
        }
        if (isStatus && statusJidList) {
          participantsList.push(...statusJidList);
        }
        const additionalDevices = await getUSyncDevices(participantsList, !!useUserDevicesCache, false);
        devices.push(...additionalDevices);
        if (isGroup) {
          additionalAttributes = {
            ...additionalAttributes,
            addressing_mode: groupData?.addressingMode || 'lid'
          };
        }
        const patched = await patchMessageBeforeSending(message);
        if (Array.isArray(patched)) {
          throw new Boom('Per-jid patching is not supported in groups');
        }
        const bytes = encodeWAMessage(patched);
        reportingMessage = patched;
        const groupAddressingMode = additionalAttributes?.['addressing_mode'] || groupData?.addressingMode || 'lid';
        const groupSenderIdentity = groupAddressingMode === 'lid' && meLid ? meLid : meId;
        const {
          ciphertext,
          senderKeyDistributionMessage
        } = await signalRepository.encryptGroupMessage({
          group: destinationJid,
          data: bytes,
          meId: groupSenderIdentity
        });
        const senderKeyRecipients = [];
        for (const device of devices) {
          const deviceJid = device.jid;
          const hasKey = !!senderKeyMap[deviceJid];
          if ((!hasKey || !!retryParticipants) && !isHostedLidUser(deviceJid) && !isHostedPnUser(deviceJid) && device.device !== 99) {
            senderKeyRecipients.push(deviceJid);
            senderKeyMap[deviceJid] = true;
          }
        }
        if (senderKeyRecipients.length) {
          logger.debug({
            senderKeyJids: senderKeyRecipients
          }, 'sending new sender key');
          const senderKeyMsg = {
            senderKeyDistributionMessage: {
              axolotlSenderKeyDistributionMessage: senderKeyDistributionMessage,
              groupId: destinationJid
            }
          };
          const senderKeySessionTargets = senderKeyRecipients;
          await assertSessions(senderKeySessionTargets);
          const result = await createParticipantNodes(senderKeyRecipients, senderKeyMsg, extraAttrs);
          shouldIncludeDeviceIdentity = shouldIncludeDeviceIdentity || result.shouldIncludeDeviceIdentity;
          participants.push(...result.nodes);
        }
        binaryNodeContent.push({
          tag: 'enc',
          attrs: {
            v: '2',
            type: 'skmsg',
            ...extraAttrs
          },
          content: ciphertext
        });
        await authState.keys.set({
          'sender-key-memory': {
            [jid]: senderKeyMap
          }
        });
      } else {
        let ownId = meId;
        if (isLid && meLid) {
          ownId = meLid;
          logger.debug({
            to: jid,
            ownId
          }, 'Using LID identity for @lid conversation');
        } else {
          logger.debug({
            to: jid,
            ownId
          }, 'Using PN identity for @s.whatsapp.net conversation');
        }
        const {
          user: ownUser
        } = jidDecode(ownId);
        if (!isRetryResend) {
          const patchedForReporting = await patchMessageBeforeSending(message, [jid]);
          reportingMessage = Array.isArray(patchedForReporting) ? patchedForReporting.find(item => item.recipientJid === jid) || patchedForReporting[0] : patchedForReporting;
        }
        if (!isRetryResend) {
          const targetUserServer = isLid ? 'lid' : 's.whatsapp.net';
          devices.push({
            user,
            device: 0,
            jid: jidEncode(user, targetUserServer, 0)
          });
          if (user !== ownUser) {
            const ownUserServer = isLid ? 'lid' : 's.whatsapp.net';
            const ownUserForAddressing = isLid && meLid ? jidDecode(meLid).user : jidDecode(meId).user;
            devices.push({
              user: ownUserForAddressing,
              device: 0,
              jid: jidEncode(ownUserForAddressing, ownUserServer, 0)
            });
          }
          if (additionalAttributes?.['category'] !== 'peer') {
            devices.length = 0;
            const senderIdentity = isLid && meLid ? jidEncode(jidDecode(meLid)?.user, 'lid', undefined) : jidEncode(jidDecode(meId)?.user, 's.whatsapp.net', undefined);
            const sessionDevices = await getUSyncDevices([senderIdentity, jid], true, false);
            devices.push(...sessionDevices);
            logger.debug({
              deviceCount: devices.length,
              devices: devices.map(d => `${d.user}:${d.device}@${jidDecode(d.jid)?.server}`)
            }, 'Device enumeration complete with unified addressing');
          }
        }
        const allRecipients = [];
        const meRecipients = [];
        const otherRecipients = [];
        const {
          user: mePnUser
        } = jidDecode(meId);
        const {
          user: meLidUser
        } = meLid ? jidDecode(meLid) : {
          user: null
        };
        for (const {
          user,
          jid
        } of devices) {
          const isExactSenderDevice = jid === meId || meLid && jid === meLid;
          if (isExactSenderDevice) continue;
          const isMe = user === mePnUser || user === meLidUser;
          const hasDevice = jid.includes(':');
          if (isRecipientOnly && isMe) continue;
          if (isSecret && !(!isMe && !hasDevice)) continue;
          if (isProtectedMessage && !isMe && hasDevice) continue;
          if (meOnly && !isMe) continue;
          if (isMe) meRecipients.push(jid);else otherRecipients.push(jid);
          allRecipients.push(jid);
        }
        await assertSessions(allRecipients);
        const [{
          nodes: meNodes,
          shouldIncludeDeviceIdentity: s1
        }, {
          nodes: otherNodes,
          shouldIncludeDeviceIdentity: s2
        }] = await Promise.all([createParticipantNodes(meRecipients, meMsg || message, extraAttrs), createParticipantNodes(otherRecipients, message, extraAttrs, meMsg)]);
        participants.push(...meNodes);
        participants.push(...otherNodes);
        if (meRecipients.length > 0 || otherRecipients.length > 0) {
          extraAttrs['phash'] = generateParticipantHashV2([...meRecipients, ...otherRecipients]);
        }
        shouldIncludeDeviceIdentity = shouldIncludeDeviceIdentity || s1 || s2;
      }
      if (isRetryResend) {
        const isParticipantLid = isLidUser(retryParticipants.jid);
        const isMe = areJidsSameUser(retryParticipants.jid, isParticipantLid ? meLid : meId);
        let messageToSend = message;
        if (isGroupOrStatus) {
          let groupSenderIdentity;
          if (meLid && (await signalRepository.hasSenderKey({
            group: destinationJid,
            meId: meLid
          }))) {
            groupSenderIdentity = meLid;
          } else if (await signalRepository.hasSenderKey({
            group: destinationJid,
            meId
          })) {
            groupSenderIdentity = meId;
          }
          if (groupSenderIdentity) {
            try {
              const skdm = await signalRepository.getSenderKeyDistributionMessage({
                group: destinationJid,
                meId: groupSenderIdentity
              });
              messageToSend = {
                ...message,
                senderKeyDistributionMessage: {
                  groupId: destinationJid,
                  axolotlSenderKeyDistributionMessage: skdm
                }
              };
            } catch (err) {
              logger.warn({
                err,
                jid: destinationJid
              }, 'failed to build SKDM for retry, sending without it');
            }
          }
        }
        const encodedMessageToSend = isMe ? encodeWAMessage({
          deviceSentMessage: {
            destinationJid,
            message: messageToSend
          }
        }) : encodeWAMessage(messageToSend);
        const {
          type,
          ciphertext: encryptedContent
        } = await signalRepository.encryptMessage({
          data: encodedMessageToSend,
          jid: retryParticipants.jid
        });
        binaryNodeContent.push({
          tag: 'enc',
          attrs: {
            v: '2',
            type,
            ...(extraAttrs.mediatype ? {
              mediatype: extraAttrs.mediatype
            } : {}),
            ...(extraAttrs['decrypt-fail'] ? {
              'decrypt-fail': extraAttrs['decrypt-fail']
            } : {}),
            count: retryParticipants.count.toString()
          },
          content: encryptedContent
        });
      }
      if (participants.length) {
        if (additionalAttributes?.['category'] === 'peer') {
          const peerNode = participants[0]?.content?.[0];
          if (peerNode) {
            binaryNodeContent.push(peerNode);
          }
        } else {
          binaryNodeContent.push({
            tag: 'participants',
            attrs: {},
            content: participants
          });
        }
      }
      // 1:1 PV delivery fix: carry the peer's stored LID/PN (and username when known)
      // on outgoing stanzas so WhatsApp routes the message to the right addressing mode.
      const shouldAttachPeerRecipientAttrs = !isGroupOrStatus && !isNewsletter && !isRetryResend && !isJidBroadcast(destinationJid) && (isLidUser(destinationJid) || isPnUser(jidNormalizedUser(destinationJid)));
      const peerRecipientAttrs = shouldAttachPeerRecipientAttrs ? await buildPeerRecipientAttrs({
        destinationJid,
        meId,
        meLid,
        lidMapping: signalRepository.lidMapping,
        getKnownUsername: sock.getKnownUsername,
        usernameContactDisplay: sock.serverProps?.usernameContactDisplay,
        additionalAttributes
      }) : {};
      const stanza = {
        tag: 'message',
        attrs: {
          id: msgId,
          to: destinationJid,
          type: getMessageType(message),
          ...peerRecipientAttrs,
          ...(additionalAttributes || {})
        },
        content: binaryNodeContent
      };
      if (isRetryResend) {
        if (isJidGroup(destinationJid)) {
          stanza.attrs.to = destinationJid;
          stanza.attrs.participant = retryParticipants.jid;
        } else if (areJidsSameUser(retryParticipants.jid, meId)) {
          stanza.attrs.to = retryParticipants.jid;
          stanza.attrs.recipient = destinationJid;
        } else {
          stanza.attrs.to = retryParticipants.jid;
        }
      } else {
        stanza.attrs.to = destinationJid;
      }
      if (shouldIncludeDeviceIdentity) {
        ;
        stanza.content.push({
          tag: 'device-identity',
          attrs: {},
          content: encodeSignedDeviceIdentity(authState.creds.account, true)
        });
        logger.debug({
          jid
        }, 'adding device identity');
      }
      if (!isNewsletter && !isRetryResend && reportingMessage?.messageContextInfo?.messageSecret && shouldIncludeReportingToken(reportingMessage)) {
        try {
          const encoded = encodeWAMessage(reportingMessage);
          const reportingKey = {
            id: msgId,
            fromMe: true,
            remoteJid: destinationJid,
            participant: retryParticipants?.jid
          };
          const reportingNode = await getMessageReportingToken(encoded, reportingMessage, reportingKey);
          if (reportingNode) {
            ;
            stanza.content.push(reportingNode);
            logger.trace({
              jid
            }, 'added reporting token to message');
          }
        } catch (error) {
          logger.warn({
            jid,
            trace: error?.stack
          }, 'failed to attach reporting token');
        }
      }
      const isPeerMessage = additionalAttributes?.['category'] === 'peer';
      const is1on1Send = !isGroup && !isRetryResend && !isStatus && !isNewsletter && !isPeerMessage;
      const tcTokenJid = is1on1Send ? await resolveTcTokenJid(destinationJid, getLIDForPN) : destinationJid;
      const contactTcTokenData = is1on1Send ? await authState.keys.get('tctoken', [tcTokenJid]) : {};
      const existingTokenEntry = contactTcTokenData[tcTokenJid];
      let tcTokenBuffer = existingTokenEntry?.token;
      if (tcTokenBuffer?.length && isTcTokenExpired(existingTokenEntry?.timestamp)) {
        logger.debug({
          jid: destinationJid,
          timestamp: existingTokenEntry?.timestamp
        }, 'tctoken expired, clearing');
        tcTokenBuffer = undefined;
        const cleared = existingTokenEntry?.senderTimestamp !== undefined ? {
          token: Buffer.alloc(0),
          senderTimestamp: existingTokenEntry.senderTimestamp
        } : null;
        try {
          await authState.keys.set({
            tctoken: {
              [tcTokenJid]: cleared
            }
          });
        } catch (err) {
          logger.debug({
            jid: destinationJid,
            err: err?.message
          }, 'failed to persist tctoken expiry cleanup');
        }
      }
      if (tcTokenBuffer?.length && sock.serverProps.privacyTokenOn1to1) {
        ;
        stanza.content.push({
          tag: 'tctoken',
          attrs: {},
          content: tcTokenBuffer
        });
      }
      if (cstoken && is1on1Send && !tcTokenBuffer?.length) {
        try {
          const lidJid = await resolveTcTokenJid(destinationJid, getLIDForPN);
          if (isLidUser(lidJid)) {
            const saltRes = await authState.keys.get('nct-salt', ['default']);
            const nctSalt = saltRes?.default;
            if (nctSalt?.length) {
              const cs = createHmac('sha256', Buffer.from(nctSalt)).update(Buffer.from(lidJid, 'utf8')).digest();
              stanza.content.push({
                tag: 'cstoken',
                attrs: {},
                content: cs
              });
              logger.debug({
                jid: destinationJid,
                lid: lidJid
              }, 'attached cstoken (nct fallback)');
            } else {
              logger.debug({
                jid: destinationJid
              }, 'cstoken requested but no nct salt stored yet');
            }
          } else {
            logger.debug({
              jid: destinationJid
            }, 'cstoken requested but recipient has no LID');
          }
        } catch (err) {
          logger.debug({
            jid: destinationJid,
            err: err?.message
          }, 'cstoken attach failed');
        }
      }
      if (additionalNodes && additionalNodes.length > 0) {
        ;
        stanza.content.push(...additionalNodes);
      }
      // Group status posts and their addons carry <meta is_group_status>.
      // The wrapper alone also marks a post, so a retry resending the stored
      // wrapped message keeps the flag without the send option.
      if (isGroup && (groupStatus || hasGroupStatusWrapper(message))) {
        const meta = stanza.content.find(node => node.tag === 'meta');
        if (meta) {
          meta.attrs = {
            ...(meta.attrs || {}),
            is_group_status: 'true'
          };
        } else {
          stanza.content.push({
            tag: 'meta',
            attrs: {
              is_group_status: 'true'
            }
          });
        }
      }
      const normalizedMessage = normalizeMessageContent(message);
      const buttonType = getButtonType(normalizedMessage);
      if (!suppliedBizNode && buttonType) {
        stanza.content.push(getButtonArgs(normalizedMessage));
        logger.debug({
          jid,
          buttonType
        }, 'adding business node');
      }
      logger.debug({
        msgId
      }, `sending message to ${participants.length} devices`);
      await sendNode(stanza);
      const isProtocolMsg = !!normalizeMessageContent(message)?.protocolMessage;
      const isBotOrPSA = destinationJid === PSA_WID || isJidBot(destinationJid) || isJidMetaAI(destinationJid);
      if (is1on1Send && !isProtocolMsg && !isBotOrPSA && shouldSendNewTcToken(existingTokenEntry?.senderTimestamp) && !inFlightTcTokenIssuance.has(tcTokenJid)) {
        inFlightTcTokenIssuance.add(tcTokenJid);
        const issueTimestamp = unixTimestampSeconds();
        const getPNForLID = signalRepository.lidMapping.getPNForLID.bind(signalRepository.lidMapping);
        resolveIssuanceJid(destinationJid, sock.serverProps.lidTrustedTokenIssueToLid, getLIDForPN, getPNForLID).then(issueJid => issuePrivacyTokens([issueJid], issueTimestamp)).then(async result => {
          await storeTcTokensFromIqResult({
            result,
            fallbackJid: tcTokenJid,
            keys: authState.keys,
            getLIDForPN
          });
          const currentData = await authState.keys.get('tctoken', [tcTokenJid]);
          const currentEntry = currentData[tcTokenJid];
          const indexWrite = await buildMergedTcTokenIndexWrite(authState.keys, [tcTokenJid]);
          await authState.keys.set({
            tctoken: {
              [tcTokenJid]: {
                token: Buffer.alloc(0),
                ...currentEntry,
                senderTimestamp: issueTimestamp
              },
              ...indexWrite
            }
          });
        }).catch(err => {
          logger.debug({
            jid: destinationJid,
            err: err?.message
          }, 'fire-and-forget tctoken issuance failed');
        }).finally(() => {
          inFlightTcTokenIssuance.delete(tcTokenJid);
        });
      }
      if (messageRetryManager && !retryParticipants) {
        messageRetryManager.addRecentMessage(destinationJid, msgId, message);
      }
    }, meId);
    return msgId;
  };
  const getMessageType = message => {
    const normalizedMessage = normalizeMessageContent(message);
    if (!normalizedMessage) return 'text';
    if (normalizedMessage.reactionMessage || normalizedMessage.encReactionMessage) {
      return 'reaction';
    }
    if (normalizedMessage.pollCreationMessage || normalizedMessage.pollCreationMessageV2 || normalizedMessage.pollCreationMessageV3 || normalizedMessage.pollUpdateMessage) {
      return 'poll';
    }
    if (normalizedMessage.eventMessage) {
      return 'event';
    }
    if (normalizedMessage.listMessage) {
      return 'text';
    }
    if (getMediaType(normalizedMessage) !== '') {
      return 'media';
    }
    return 'text';
  };
  const getMediaType = message => {
    // a group status post wraps the real content; the enc mediatype is the inner one
    const groupStatusInner = message.groupStatusMessageV2?.message || message.groupStatusMessage?.message;
    if (groupStatusInner) {
      return getMediaType(groupStatusInner);
    }
    if (message.imageMessage) {
      return 'image';
    } else if (message.videoMessage) {
      return message.videoMessage.gifPlayback ? 'gif' : 'video';
    } else if (message.audioMessage) {
      return message.audioMessage.ptt ? 'ptt' : 'audio';
    } else if (message.contactMessage) {
      return 'vcard';
    } else if (message.documentMessage) {
      return 'document';
    } else if (message.contactsArrayMessage) {
      return 'contact_array';
    } else if (message.liveLocationMessage) {
      return 'livelocation';
    } else if (message.stickerMessage) {
      return 'sticker';
    } else if (message.stickerPackMessage) {
      return 'sticker_pack';
    } else if (message.listMessage) {
      return 'list';
    } else if (message.listResponseMessage) {
      return 'list_response';
    } else if (message.buttonsResponseMessage) {
      return 'buttons_response';
    } else if (message.orderMessage) {
      return 'order';
    } else if (message.productMessage) {
      return 'product';
    } else if (message.interactiveResponseMessage) {
      return 'native_flow_response';
    } else if (message.groupInviteMessage) {
      return 'url';
    }
    return '';
  };
  const getButtonType = message => {
    if (message?.listMessage) {
      return 'list';
    }
    if (message?.buttonsMessage) {
      return 'buttons';
    }
    if (message?.interactiveMessage?.nativeFlowMessage) {
      return 'native_flow';
    }
    return undefined;
  };
  const getButtonArgs = message => {
    const nativeFlow = message?.interactiveMessage?.nativeFlowMessage;
    const buttonName = nativeFlow?.buttons?.[0]?.name;
    if (nativeFlow && (buttonName === 'review_and_pay' || buttonName === 'payment_info')) {
      return {
        tag: 'biz',
        attrs: {
          native_flow_name: buttonName === 'review_and_pay' ? 'order_details' : buttonName
        }
      };
    }
    const specialNativeFlowButtons = ['mpm', 'cta_catalog', 'send_location', 'call_permission_request', 'wa_payment_transaction_details', 'automated_greeting_message_view_catalog'];
    if (nativeFlow && specialNativeFlowButtons.includes(buttonName)) {
      return {
        tag: 'biz',
        attrs: {},
        content: [{
          tag: 'interactive',
          attrs: {
            type: 'native_flow',
            v: '1'
          },
          content: [{
            tag: 'native_flow',
            attrs: {
              v: '2',
              name: buttonName
            }
          }]
        }]
      };
    }
    if (nativeFlow || message?.buttonsMessage) {
      return {
        tag: 'biz',
        attrs: {},
        content: [{
          tag: 'interactive',
          attrs: {
            type: 'native_flow',
            v: '1'
          },
          content: [{
            tag: 'native_flow',
            attrs: {
              v: '9',
              name: 'mixed'
            }
          }]
        }]
      };
    }
    if (message?.listMessage) {
      return {
        tag: 'biz',
        attrs: {},
        content: [{
          tag: 'list',
          attrs: {
            v: '2',
            type: 'product_list'
          }
        }]
      };
    }
    return {
      tag: 'biz',
      attrs: {}
    };
  };
  const issuePrivacyTokens = async (jids, timestamp) => {
    const t = (timestamp ?? unixTimestampSeconds()).toString();
    const result = await query({
      tag: 'iq',
      attrs: {
        to: S_WHATSAPP_NET,
        type: 'set',
        xmlns: 'privacy'
      },
      content: [{
        tag: 'tokens',
        attrs: {},
        content: jids.map(jid => ({
          tag: 'token',
          attrs: {
            jid: jidNormalizedUser(jid),
            t,
            type: 'trusted_contact'
          }
        }))
      }]
    });
    return result;
  };
  const waUploadToServer = getWAUploadToServer(config, refreshMediaConn);
  const waitForMsgMediaUpdate = bindWaitForEvent(ev, 'messages.media-update');
  registerSocketEndHandler(() => {
    if (!config.userDevicesCache && userDevicesCache.close) {
      userDevicesCache.close();
    }
    mediaConn = undefined;
    if (messageRetryManager) {
      messageRetryManager.clear();
    }
  });
  const relayRichMessage = async (jid, fullMsg, options = {}, onRenderId) => {
    const relayOptions = {
      ...options,
      messageId: fullMsg.key.id,
      useCachedGroupMetadata: options.useCachedGroupMetadata,
      statusJidList: options.statusJidList,
      ...options.relayOptions
    };
    const renderIds = [fullMsg.key.id];
    onRenderId?.(fullMsg.key.id);
    await relayMessage(jid, fullMsg.message, relayOptions);
    const richEnvelope = fullMsg.message?.botForwardedMessage?.message?.richResponseMessage;
    if (options.renderRichResponse !== false && richEnvelope) {
      const editContent = proto.Message.fromObject({
        botForwardedMessage: {
          message: {
            protocolMessage: {
              key: {
                remoteJid: jid,
                fromMe: true,
                id: fullMsg.key.id
              },
              type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
              editedMessage: fullMsg.message
            }
          }
        }
      });
      const editMessage = generateWAMessageFromContent(jid, editContent, {
        logger,
        userJid: authState.creds.me?.id,
        messageId: generateMessageIDV2(authState.creds.me?.id || jid)
      });
      renderIds.push(editMessage.key.id);
      onRenderId?.(editMessage.key.id);
      await relayMessage(jid, editMessage.message, {
        ...relayOptions,
        messageId: editMessage.key.id
      });
    }
    Object.defineProperty(fullMsg, 'richResponseRenderIds', {
      value: renderIds,
      enumerable: false,
      configurable: true
    });
    return fullMsg;
  };
  /**
   * Watch the ACKs for a rich HTML envelope. WhatsApp delivers server-side
   * rejections (405, unsupported payload, ...) as a `messages.update` with
   * status ERROR *after* relayMessage resolves, so the send path cannot see
   * them with try/catch.
   */
  const watchRichResponseRender = (ids, onReject, options = {}) => {
    const idSet = ids instanceof Set ? ids : new Set((ids || []).filter(Boolean));
    if (!idSet.size || typeof ev?.on !== 'function') {
      return () => {};
    }
    const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 8000;
    let finished = false;
    const finish = () => {
      if (finished) {
        return;
      }
      finished = true;
      clearTimeout(timer);
      try {
        ev.off('messages.update', handler);
      } catch {
        // listener already removed
      }
    };
    const handler = updates => {
      for (const update of updates || []) {
        if (!idSet.has(update?.key?.id)) {
          continue;
        }
        if (update?.update?.status === 0) {
          const code = Array.isArray(update.update.messageStubParameters) ? update.update.messageStubParameters[0] : undefined;
          finish();
          try {
            onReject?.(code, update.key, update.update);
          } catch (error) {
            logger?.debug?.({
              error
            }, 'rich response rejection handler threw');
          }
          return;
        }
      }
    };
    const timer = setTimeout(finish, timeoutMs);
    ev.on('messages.update', handler);
    return finish;
  };
  const resolveHtmlFallbackText = (html, content) => {
    if (content?.fallbackText === false) {
      return '';
    }
    if (typeof content?.fallbackText === 'string') {
      return content.fallbackText.trim();
    }
    if (typeof html === 'string') {
      return htmlToWhatsAppText(html);
    }
    if (typeof content?.html === 'string') {
      return htmlToWhatsAppText(content.html);
    }
    const firstTab = Array.isArray(content?.tabs) ? content.tabs[0] : undefined;
    return htmlToWhatsAppText(firstTab?.html ?? firstTab?.payload ?? '');
  };
  const sendHtmlFallback = async (send, target, fallbackText, options = {}) => {
    if (!fallbackText || options.fallbackToText === false) {
      return undefined;
    }
    logger?.warn?.({
      jid: target,
      code: options.code
    }, 'rich HTML response was rejected; sending plain-text fallback');
    try {
      return await send(target, {
        text: fallbackText
      }, {
        quoted: options.quoted
      });
    } catch (error) {
      logger?.debug?.({
        jid: target,
        error: error?.message
      }, 'rich HTML text fallback failed');
      return undefined;
    }
  };
  const sendHtmlWithFallback = async (target, html, options = {}) => {
    const contentInput = html && typeof html === 'object' && !Array.isArray(html) ? {
      ...options,
      ...html
    } : {
      ...options,
      html
    };
    const textOnly = contentInput.textOnly === true;
    const shouldResolveMedia = textOnly || contentInput.stripUnverifiableMedia !== false;
    const htmlSources = [
      contentInput.html,
      ...(Array.isArray(contentInput.tabs) ? contentInput.tabs.map(tab => tab?.html ?? tab?.payload ?? '') : [])
    ];
    const allMediaUrls = shouldResolveMedia
      ? [...new Set(htmlSources.flatMap(source => extractRemoteMediaFiles(source)))]
      : [];
    const mediaUrls = allMediaUrls.slice(0, 3);
    const mediaResults = await Promise.all(mediaUrls.map(async url => {
      if (contentInput.resolveMedia === false) {
        return { url, error: 'Media download disabled' };
      }
      try {
        return { url, media: await downloadRemoteHtmlMedia(url) };
      } catch (error) {
        logger?.warn?.({
          error: error?.message
        }, 'could not resolve remote media in HTML response');
        return { url, error };
      }
    }));
    const unresolvedMedia = shouldResolveMedia
      ? [...mediaResults.filter(result => !result.media).map(result => result.url), ...allMediaUrls.slice(3)]
      : [];
    const sendResolvedMedia = async () => {
      const failedUrls = [...unresolvedMedia];
      const sentMessages = [];
      for (const result of mediaResults) {
        if (!result.media) {
          continue;
        }
        const { buffer, mimetype, fileName } = result.media;
        const mediaContent = /^image\//.test(mimetype)
          ? { image: buffer, mimetype }
          : /^video\//.test(mimetype)
            ? { video: buffer, mimetype }
            : /^audio\//.test(mimetype)
              ? { audio: buffer, mimetype }
              : { document: buffer, mimetype, fileName };
        try {
          sentMessages.push(await sockWithSend.sendMessage(target, mediaContent, contentInput.quoted ? { quoted: contentInput.quoted } : {}));
        } catch (error) {
          logger?.warn?.({
            error: error?.message
          }, 'could not send resolved HTML media');
          failedUrls.push(result.url);
        }
      }
      let linksMessage;
      if (failedUrls.length) {
        linksMessage = await sockWithSend.sendMessage(target, {
          text: `Could not attach some media. Open the link${failedUrls.length > 1 ? 's' : ''}:\n${[...new Set(failedUrls)].join('\n')}`,
          linkPreview: false
        }, contentInput.quoted ? { quoted: contentInput.quoted } : {});
      }
      return sentMessages[0] || linksMessage;
    };
    if (textOnly) {
      const text = typeof contentInput.fallbackText === 'string'
        ? contentInput.fallbackText.trim()
        : htmlSources
          .map(source => htmlToWhatsAppText(source, { keepMedia: 'drop' }))
          .filter(Boolean)
          .join('\n\n');
      const textMessage = text
        ? await sockWithSend.sendMessage(target, { text }, contentInput.quoted ? { quoted: contentInput.quoted } : {})
        : undefined;
      const mediaMessage = await sendResolvedMedia();
      if (!textMessage && !mediaMessage) {
        throw new Boom('bot HTML responses require text or media in text-only mode', { statusCode: 400 });
      }
      return textMessage || mediaMessage;
    }
    const fallbackText = resolveHtmlFallbackText(html, contentInput);
    let content;
    try {
      content = generateBotHtmlResponse(html, options);
    } catch (error) {
      if (mediaUrls.length && error?.message === 'bot HTML responses require non-empty HTML content') {
        const mediaMessage = await sendResolvedMedia();
        if (mediaMessage) {
          return mediaMessage;
        }
      }
      throw error;
    }
    const waMsg = generateWAMessageFromContent(target, content, {
      ...options,
      quoted: undefined
    });
    const renderIds = new Set([waMsg.key.id]);
    let stopWatching = () => {};
    if (fallbackText && contentInput.fallbackToText !== false) {
      stopWatching = watchRichResponseRender(renderIds, (code, key, update) => {
        contentInput.onRichResponseError?.(code, key, update);
        void sendHtmlFallback(sockWithSend.sendMessage, target, fallbackText, {
          ...contentInput,
          code
        });
      }, {
        timeoutMs: contentInput.fallbackTimeoutMs
      });
    }
    try {
      await relayRichMessage(target, waMsg, {
        ...options,
        renderRichResponse: contentInput.renderRichResponse
      }, id => renderIds.add(id));
    } catch (error) {
      stopWatching();
      const fallbackMessage = await sendHtmlFallback(sockWithSend.sendMessage, target, fallbackText, contentInput);
      if (fallbackMessage) {
        await sendResolvedMedia();
        Object.defineProperty(fallbackMessage, 'richResponseError', {
          value: error,
          enumerable: false,
          configurable: true
        });
        return fallbackMessage;
      }
      await sendResolvedMedia();
      throw error;
    }
    await sendResolvedMedia();
    return waMsg;
  };
  const sockWithSend = {
    ...sock,
    userDevicesCache,
    devicesMutex,
    issuePrivacyTokens,
    assertSessions,
    relayMessage,
    sendReceipt,
    sendReceipts,
    readMessages,
    markStatusesRead: (messages, options) => markStatusesRead(sockWithSend, messages, options),
    markStatusRead: (message, options) => markStatusRead(sockWithSend, message, options),
    refreshMediaConn,
    getMediaHost: () => mediaHost,
    waUploadToServer,
    fetchPrivacySettings,
    sendPeerDataOperationMessage,
    createParticipantNodes,
    getUSyncDevices,
    messageRetryManager,
    updateMemberLabel,
    updateMediaMessage: async message => {
      const content = assertMediaContent(message.message);
      const mediaKey = content.mediaKey;
      const meId = authState.creds.me.id;
      const node = encryptMediaRetryRequest(message.key, mediaKey, meId);
      let error = undefined;
      await Promise.all([sendNode(node), waitForMsgMediaUpdate(async update => {
        const result = update.find(c => c.key.id === message.key.id);
        if (result) {
          if (result.error) {
            error = result.error;
          } else {
            try {
              const media = decryptMediaRetryData(result.media, mediaKey, result.key.id);
              if (media.result !== proto.MediaRetryNotification.ResultType.SUCCESS) {
                const resultStr = proto.MediaRetryNotification.ResultType[media.result];
                throw new Boom(`Media re-upload failed by device (${resultStr})`, {
                  data: media,
                  statusCode: getStatusCodeForMediaRetry(media.result) || 404
                });
              }
              content.directPath = media.directPath;
              content.url = getUrlFromDirectPath(content.directPath, mediaHost);
              logger.debug({
                directPath: media.directPath,
                key: result.key
              }, 'media update successful');
            } catch (err) {
              error = err;
            }
          }
          return true;
        }
      })]);
      if (error) {
        throw error;
      }
      ev.emit('messages.update', [{
        key: message.key,
        update: {
          message: message.message
        }
      }]);
      return message;
    },
    richMenu: async (target, content = {}) => {
      let header = content?.header;
      let body = content?.body;
      let footer = content?.footer;
      let dihh = {};
      let sex = [];
      const randomToolId = () => randomBytes(8).toString('hex');
      if (header) {
        const {
          disclaimer = false,
          disclaimerText = ' ',
          image = { inline: false },
          title = ''
        } = header ?? {};
        if (disclaimer) {
          dihh = {
            messageContextInfo: {
              botMetadata: {
                messageDisclaimerText: disclaimerText
              }
            }
          };
        }
        if (title) {
          sex.push({
            __typename: 'GenAIUnifiedResponseSection',
            view_model: {
              __typename: 'GenAISingleLayoutViewModel',
              primitive: {
                __typename: 'FOATextPrimitive',
                text: '# ' + title
              }
            }
          });
        }
        if (image?.url) {
          if (image?.inline) {
            sex.push({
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
            });
          } else {
            sex.push({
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
        }
      }
      if (body) {
        const {
          cards = null,
          buttons = null,
          title = '',
          toast = '',
          carousel = false,
          row = false
        } = body ?? {};
        if (carousel || row) {
          if (cards?.length >= 1) {
            sex.push({
              __typename: 'GenAIUnifiedResponseSection',
              view_model: {
                primitives: cards.map((card, cardIndex) => ({
                  __typename: 'GenAI3PExtWidgetPrimitive',
                  header: {
                    __typename: 'GenAI3PExtWidgetStandardHeader',
                    title: card?.title || ''
                  },
                  body: {
                    __typename: 'GenAI3PExtCalendarEventList',
                    ctas: (card?.buttons || []).map((text, buttonIndex) => ({
                      label: text,
                      state: 'PENDING',
                      kind: 'OTHER',
                      tool_call_id: randomToolId(),
                      toast: {
                        label: card?.toast || '',
                        __typename: 'GenAI3PExtWidgetToast'
                      },
                      __typename: 'GenAI3PExtWidgetCTA'
                    })),
                    sections: []
                  }
                })),
                __typename: carousel ? 'GenAIHScrollLayoutViewModel' : 'GenAIActionRowLayoutViewModel'
              }
            });
          }
        } else if (buttons?.length) {
          sex.push({
            __typename: 'GenAIUnifiedResponseSection',
            view_model: {
              primitive: {
                __typename: 'GenAI3PExtWidgetPrimitive',
                header: {
                  __typename: 'GenAI3PExtWidgetStandardHeader',
                  title: title || ''
                },
                body: {
                  __typename: 'GenAI3PExtCalendarEventList',
                  ctas: buttons.map((text, buttonIndex) => ({
                    label: text,
                    state: 'PENDING',
                    kind: 'OTHER',
                    tool_call_id: randomToolId(),
                    toast: {
                      label: toast,
                      __typename: 'GenAI3PExtWidgetToast'
                    },
                    __typename: 'GenAI3PExtWidgetCTA'
                  })),
                  sections: []
                }
              },
              __typename: 'GenAISingleLayoutViewModel'
            }
          });
        }
      }
      if (footer) {
        const {
          text = '',
          url = '',
          image = {}
        } = footer ?? {};
        let img = [];
        if (image?.url) {
          img.push({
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
          });
        }
        sex.push({
          view_model: {
            primitives: [{
              cta_text: text || 'Tg',
              cta_type: 'OPEN_URL',
              cta_url: url || 't.me/thesatanicmirror',
              __typename: 'GenAIFooterActionPrimitive'
            }, ...img],
            __typename: 'GenAIActionRowLayoutViewModel'
          }
        });
      }
      const waMsg = generateWAMessageFromContent(target, {
        ...dihh,
        botForwardedMessage: {
          message: {
            richResponseMessage: {
              unifiedResponse: {
                data: Buffer.from(JSON.stringify({
                  sections: sex
                })).toString('base64')
              },
              contextInfo: {
                isForwarded: true,
                forwardOrigin: 4,
                ...(content?.contextInfo ?? {})
              }
            }
          }
        }
      }, {});
      await relayMessage(target, waMsg.message, {
        messageId: waMsg.key.id
      });
      return waMsg;
    },
    sendMessage: async (jid, content, options = {}) => {
      jid = resolveJid(jid);
      if (options.groupStatus && !isJidGroup(jid)) {
        throw new Boom('Group statuses can only be sent to a group', {
          statusCode: 400
        });
      }
      const userJid = authState.creds.me.id;
      if (typeof content === 'object' && 'disappearingMessagesInChat' in content && typeof content['disappearingMessagesInChat'] !== 'undefined' && isJidGroup(jid)) {
        const {
          disappearingMessagesInChat
        } = content;
        const value = typeof disappearingMessagesInChat === 'boolean' ? disappearingMessagesInChat ? WA_DEFAULT_EPHEMERAL : 0 : disappearingMessagesInChat;
        await groupToggleEphemeral(jid, value);
      } else {
        const fullMsg = await generateWAMessage(jid, content, {
          logger,
          userJid,
          getUrlInfo: text => getUrlInfo(text, {
            thumbnailWidth: linkPreviewImageThumbnailWidth,
            fetchOpts: {
              timeout: 3000,
              ...(httpRequestOptions || {})
            },
            logger,
            uploadImage: generateHighQualityLinkPreview ? waUploadToServer : undefined
          }),
          getProfilePicUrl: sock.profilePictureUrl,
          getCallLink: sock.createCallLink,
          upload: waUploadToServer,
          mediaCache: config.mediaCache,
          options: config.options,
          messageId: generateMessageIDV2(sock.user?.id),
          ...options
        });
        const isEventMsg = 'event' in content && !!content.event;
        const isDeleteMsg = 'delete' in content && !!content.delete;
        const isEditMsg = 'edit' in content && !!content.edit;
        const isPinMsg = 'pin' in content && !!content.pin;
        const isPollMessage = 'poll' in content && !!content.poll;
        const additionalAttributes = {};
        const additionalNodes = [];
        if (isDeleteMsg) {
          if (isJidGroup(content.delete?.remoteJid) && !content.delete?.fromMe) {
            additionalAttributes.edit = '8';
          } else {
            additionalAttributes.edit = '7';
          }
        } else if (isEditMsg) {
          additionalAttributes.edit = '1';
        } else if (isPinMsg) {
          additionalAttributes.edit = '2';
        } else if (isPollMessage) {
          additionalNodes.push({
            tag: 'meta',
            attrs: {
              polltype: 'creation'
            }
          });
        } else if (isEventMsg) {
          additionalNodes.push({
            tag: 'meta',
            attrs: {
              event_type: 'creation'
            }
          });
        }
        await relayMessage(jid, fullMsg.message, {
          messageId: fullMsg.key.id,
          useCachedGroupMetadata: options.useCachedGroupMetadata,
          additionalAttributes,
          statusJidList: options.statusJidList,
          groupStatus: options.groupStatus,
          additionalNodes
        });
        if (config.emitOwnEvents) {
          process.nextTick(async () => {
            await messageMutex.mutex(() => upsertMessage(fullMsg, 'append'));
          });
        }
        return fullMsg;
      }
    },
    sendAlbum: async (jid, items, options = {}) => {
      const target = resolveJid(jid);
      if (!Array.isArray(items) || items.length < 2) {
        throw new Boom('sendAlbum requires at least two media items', { statusCode: 400 });
      }
      const mediaItems = items.map((item, index) => {
        if (!item || typeof item !== 'object' || (!item.image && !item.video)) {
          throw new Boom(`sendAlbum item ${index + 1} must contain image or video media`, { statusCode: 400 });
        }
        if (item.image && item.video) {
          throw new Boom(`sendAlbum item ${index + 1} cannot contain both image and video media`, { statusCode: 400 });
        }
        return item;
      });
      const expectedImageCount = mediaItems.filter(item => item.image).length;
      const expectedVideoCount = mediaItems.length - expectedImageCount;
      const userJid = authState.creds.me.id;
      const messageOptions = {
        logger,
        userJid,
        upload: waUploadToServer,
        mediaCache: config.mediaCache,
        options: config.options,
        messageId: generateMessageIDV2(sock.user?.id),
        ...options
      };
      const albumMessage = await generateWAMessage(target, {
        album: {
          expectedImageCount,
          expectedVideoCount
        }
      }, messageOptions);
      await relayMessage(target, albumMessage.message, {
        messageId: albumMessage.key.id,
        useCachedGroupMetadata: options.useCachedGroupMetadata
      });
      const sentMessages = [albumMessage];
      for (const item of mediaItems) {
        const mediaMessage = await generateWAMessage(target, {
          ...item,
          albumParentKey: albumMessage.key
        }, {
          ...messageOptions,
          messageId: generateMessageIDV2(sock.user?.id)
        });
        await relayMessage(target, mediaMessage.message, {
          messageId: mediaMessage.key.id,
          useCachedGroupMetadata: options.useCachedGroupMetadata
        });
        sentMessages.push(mediaMessage);
      }
      if (config.emitOwnEvents) {
        process.nextTick(async () => {
          await messageMutex.mutex(async () => {
            for (const message of sentMessages) {
              await upsertMessage(message, 'append');
            }
          });
        });
      }
      return {
        album: albumMessage,
        messages: sentMessages.slice(1)
      };
    },
    createFakeContact,
    sendContact: async (jid, contact, quoted, options = {}) => {
      let payload;
      let quoteObj = quoted;
      let opts = options;
      if (contact && typeof contact === 'object' && 'message' in contact && contact.message) {
        payload = contact.message.contactMessage || contact.message.contactsArrayMessage
          ? contact.message
          : contact;
      } else if (Array.isArray(contact)) {
        payload = { contacts: contact };
      } else if (typeof contact === 'string') {
        if (typeof quoted === 'string' && !quoted.includes('@')) {
          payload = {
            contact: {
              number: contact,
              displayName: quoted
            }
          };
          quoteObj = typeof options === 'object' && !('quoted' in options) ? options?.quoted : (typeof options === 'object' ? options : undefined);
          opts = typeof arguments[4] === 'object' ? arguments[4] : (typeof options === 'object' ? options : {});
        } else {
          payload = {
            contact: {
              number: contact,
              displayName: contact.split('@')[0]
            }
          };
        }
      } else if (contact && typeof contact === 'object') {
        if (contact.contactMessage || contact.contacts || contact.contact) {
          payload = contact;
        } else {
          payload = { contact };
        }
      } else {
        throw new Boom('Invalid contact parameter', { statusCode: 400 });
      }

      const sendOptions = { ...(opts || {}) };
      if (quoteObj && typeof quoteObj === 'object') {
        sendOptions.quoted = quoteObj;
      }
      return sockWithSend.sendMessage(jid, payload, sendOptions);
    },
    sendFakeContact: async (jid, content, fakeContactOptions = {}, options = {}) => {
      const fakeQuoted = createFakeContact(fakeContactOptions);
      const msgContent = typeof content === 'string' ? { text: content } : content;
      return sockWithSend.sendMessage(jid, msgContent, { quoted: fakeQuoted, ...(options || {}) });
    },
    sendReaction: async (jid, key, text, options = {}) => {
      if (!key || typeof key !== 'object') {
        throw new Boom('sendReaction requires a message key', { statusCode: 400 });
      }
      if (text !== '' && typeof text !== 'string') {
        throw new Boom('reaction text must be a string (use an empty string to remove a reaction)', { statusCode: 400 });
      }
      return sockWithSend.sendMessage(jid, {
        react: {
          key,
          ...(text ? { text } : {})
        }
      }, options);
    },
    removeReaction: async (jid, key, options = {}) => {
      return sockWithSend.sendReaction(jid, key, '', options);
    },
    /**
     * React to a message with one or more stickers / photos. Animated webp stays
     * animated; photos, GIFs and short videos given as a Buffer are converted first.
     * Accepts `(key, stickers, options)` or `(jid, key, stickers, options)`.
     */
    sendStickerReaction: async (target, second, third, fourth) => {
      let key;
      let stickers;
      let options;
      if (typeof target === 'string') {
        key = second;
        stickers = third;
        options = { ...(fourth || {}), jid: target };
      } else {
        key = target;
        stickers = second;
        options = third || {};
      }
      if (!key || typeof key !== 'object' || !key.remoteJid || !key.id) {
        throw new Boom('sendStickerReaction requires the key of the message to react to', { statusCode: 400 });
      }
      const list = Array.isArray(stickers) ? stickers : [stickers];
      if (!list.length || list.some(s => !s)) {
        throw new Boom('sendStickerReaction needs at least one sticker', { statusCode: 400 });
      }
      const {
        count = 1,
        delayMs = 0,
        relayOptions = {},
        ...stickerOptions
      } = options;
      const total = Math.min(MAX_STICKER_REACTIONS, Math.max(1, Math.floor(count) || 1));
      const jid = resolveJid(stickerOptions.jid || key.remoteJid);
      const prepared = [];
      for (const sticker of list.slice(0, total)) {
        prepared.push(await prepareStickerReactionSticker(sticker, {
          ...stickerOptions,
          upload: stickerOptions.upload || waUploadToServer,
          logger,
          options: config.options
        }));
      }
      const ids = [];
      for (let i = 0; i < total; i++) {
        if (i > 0 && delayMs > 0) {
          await new Promise(resolve => setTimeout(resolve, delayMs));
        }
        const messageId = generateMessageIDV2(sockWithSend.user?.id);
        await relayMessage(jid, buildStickerReaction(prepared[i % prepared.length], key), {
          ...relayOptions,
          messageId,
          useCachedGroupMetadata: stickerOptions.useCachedGroupMetadata
        });
        ids.push(messageId);
      }
      return ids;
    },
    sendPollVote: async (jid, pollVote) => {
      if (!pollVote || typeof pollVote !== 'object') {
        throw new Boom('sendPollVote requires a pollVote object', {
          statusCode: 400
        });
      }
      return sockWithSend.sendMessage(resolveJid(jid), {
        pollVote
      });
    },
    downloadViewOnce: async (message, type = 'buffer', options = {}) => {
      return downloadViewOnceMessage(message, type, options, {
        reuploadRequest: sockWithSend.updateMediaMessage,
        logger
      });
    },
    editMessage: async (jid, key, content, options = {}) => {
      if (!key || typeof key !== 'object') {
        throw new Boom('editMessage requires the key of the message to edit', { statusCode: 400 });
      }
      if (!content || typeof content !== 'object') {
        throw new Boom('editMessage requires new message content', { statusCode: 400 });
      }
      return sockWithSend.sendMessage(jid, { ...content, edit: key }, options);
    },
    sendList: async (jid, list, options = {}) => {
      if (typeof list === 'string') {
        return sockWithSend.sendMessage(jid, { list: { title: list } }, options);
      }
      if (!list || typeof list !== 'object') {
        throw new Boom('sendList requires a list object', { statusCode: 400 });
      }
      return sockWithSend.sendMessage(jid, { list }, options);
    },
    sendInteractiveRows: async (jid, content, options = {}) => {
      if (!content || typeof content !== 'object') {
        throw new Boom('sendInteractiveRows requires a content object', { statusCode: 400 });
      }
      return sockWithSend.sendMessage(jid, { ...content, interactiveRows: content.interactiveRows ?? content.rows ?? content.interactiveButtons }, options);
    },
    sendStickerPack: async (jid, pack, options = {}) => {
      if (!pack || typeof pack !== 'object') {
        throw new Boom('sendStickerPack requires a sticker pack object', { statusCode: 400 });
      }
      const message = await sockWithSend.sendMessage(jid, {
        stickerPack: {
          name: pack.name,
          publisher: pack.publisher,
          description: pack.description,
          cover: pack.cover ?? pack.trayIcon,
          packId: pack.packId ?? pack.stickerPackId,
          caption: pack.caption,
          stickers: (pack.stickers ?? []).map(sticker => ({
            data: sticker.data,
            emojis: sticker.emojis,
            accessibilityLabel: sticker.accessibilityLabel
          }))
        }
      }, options);
      return {
        message,
        stickerPackId: pack.packId ?? pack.stickerPackId ?? message?.message?.stickerPackMessage?.stickerPackId
      };
    },
    sendInteractiveMessage: async (jid, content, options = {}) => {
      if (!content || typeof content !== 'object') {
        throw new Boom('sendInteractiveMessage requires a content object', { statusCode: 400 });
      }
      return sockWithSend.sendMessage(jid, content, options);
    },
    sendHtml: async (jid, html, options = {}) => {
      const target = resolveJid(jid);
      return sendHtmlWithFallback(target, html, options);
    },
    sendBotHtml: async (jid, html, options = {}) => {
      return sockWithSend.sendHtml(jid, html, options);
    },
    sendRichHtml: async (jid, content, options = {}) => {
      const target = resolveJid(jid);
      const richContent = typeof content === 'string' ? { html: content } : content;
      if (!richContent || typeof richContent !== 'object') {
        throw new Boom('sendRichHtml requires HTML content or tabs', { statusCode: 400 });
      }
      return sendHtmlWithFallback(target, {
        ...richContent,
        rich: true
      }, options);
    },
    sendRichHtmlMessage: async (jid, content, options = {}) => {
      return sockWithSend.sendRichHtml(jid, content, options);
    },
    sendFakeVoiceNote: async (jid, audio, options = {}) => {
      if (!audio) {
        throw new Boom('sendFakeVoiceNote requires an audio Buffer', { statusCode: 400 });
      }
      const content = {
        audio,
        fake: true,
        ptt: true,
        ...(options.waveform !== undefined ? { waveform: options.waveform } : {}),
        ...(options.waveformProfile ? { waveformProfile: options.waveformProfile } : {}),
        ...(options.waveformSeed !== undefined ? { waveformSeed: options.waveformSeed } : {}),
        ...(options.waveformBars !== undefined ? { waveformBars: options.waveformBars } : {}),
        ...(options.seconds !== undefined ? { seconds: options.seconds } : {}),
        ...(options.mimetype ? { mimetype: options.mimetype } : {}),
        ...(options.foregroundColor ? { foregroundColor: options.foregroundColor } : {}),
        ...(options.backgroundColor ? { backgroundColor: options.backgroundColor } : {}),
        ...(options.contextInfo ? { contextInfo: options.contextInfo } : {})
      };
      return sockWithSend.sendMessage(jid, content, options.messageOptions || {});
    },
    buildFakeVoiceNote: (audio, options = {}) => buildFakePttMessage(audio, options),
    generateFakeWaveform: (options = {}) => generateFakeWaveform(options),
    sendRecordingBubble: async (jid, messageKey, options = {}) => {
      const recording = buildRecordingBubble({ key: messageKey, ...options });
      return sockWithSend.sendMessage(jid, {
        text: options.text ?? '',
        contextInfo: recording.contextInfo
      }, options.messageOptions || {});
    },
    sendVcardReply: async (jid, text, options = {}) => {
      const target = resolveJid(jid);
      return sendVcardReply(sockWithSend, target, text, {
        ...options,
        // Wire the internals so callers only pass text + senderJid.
        prepareWAMessageMedia,
        generateWAMessageFromContent
      });
    },
    sendContactCard: async (jid, text, options = {}) => {
      const target = resolveJid(jid);
      return sendContactCardReply(sockWithSend, target, text, {
        ...options,
        generateWAMessageFromContent
      });
    },
    fetchProfilePictureBuffer: async (jid, options = {}) => fetchProfilePictureBuffer(sockWithSend, jid, options),
    sendRawProto: async (jid, rawProto, options = {}) => {
      // Validate before going through sendMessage so bad input yields a clear 400.
      decodeRawProtoMessage(rawProto);
      return sockWithSend.sendMessage(jid, {
        rawProto
      }, options);
    },
    sendRichMessage: async (jid, content, options = {}) => {
      const target = resolveJid(jid);
      const isHtmlInput = typeof content === 'string' ||
        (content && typeof content === 'object' && !Array.isArray(content) && (
          typeof content.html === 'string' ||
          Array.isArray(content.tabs) ||
          content.rich === true ||
          content.richHtml === true
        ));
      if (isHtmlInput) {
        const htmlContent = typeof content === 'string' ? {
          html: content
        } : content;
        if (htmlContent.tabs !== undefined && (!Array.isArray(htmlContent.tabs) || !htmlContent.tabs.length)) {
          throw new Boom('sendRichMessage tabs must be a non-empty array of tab objects', {
            statusCode: 400
          });
        }
        if (htmlContent.html !== undefined && typeof htmlContent.html !== 'string') {
          throw new Boom('sendRichMessage html must be a string', {
            statusCode: 400
          });
        }
        if (htmlContent.html === undefined && !Array.isArray(htmlContent.tabs)) {
          throw new Boom('sendRichMessage requires html or tabs', {
            statusCode: 400
          });
        }
        return sendHtmlWithFallback(target, {
          ...htmlContent,
          rich: true
        }, options);
      }
      if (!content || typeof content !== 'object' || Array.isArray(content)) {
        throw new Boom('sendRichMessage requires HTML string, tabs, text, or rich response content', {
          statusCode: 400
        });
      }
      const richContent = generateRichResponseContent(content, options);
      const waMsg = generateWAMessageFromContent(target, richContent, {
        ...options,
        quoted: undefined
      });
      await relayRichMessage(target, waMsg, {
        ...options,
        renderRichResponse: options.renderRichResponse
      });
      return waMsg;
    },
    sendStatus: async (content, recipientJids = [], options = {}) => {
      const baseContent = typeof content === 'string' ? { text: content } : content;
      if (!baseContent || typeof baseContent !== 'object') {
        throw new Boom('sendStatus requires message content', { statusCode: 400 });
      }
      const msgContent = options.audience === 'close_friends' ? {
        ...baseContent,
        contextInfo: {
          ...(baseContent.contextInfo || {}),
          statusAudienceMetadata: {
            audienceType: 1
          }
        }
      } : baseContent;
      return sockWithSend.sendMessage('status@broadcast', msgContent, {
        ...options,
        statusJidList: recipientJids.map(recipient => resolveJid(recipient))
      });
    },
    sendNewsletterMessage: async (jid, content, options = {}) => {
      const newsletterJid = resolveJid(jid);
      if (!isJidNewsletter(newsletterJid)) {
        throw new Boom('sendNewsletterMessage requires a @newsletter JID', { statusCode: 400 });
      }
      const msgContent = typeof content === 'string' ? { text: content } : content;
      if (!msgContent || typeof msgContent !== 'object') {
        throw new Boom('sendNewsletterMessage requires message content', { statusCode: 400 });
      }
      return sockWithSend.sendMessage(newsletterJid, msgContent, options);
    },
    sendChannelMessage: async (jid, content, options = {}) => {
      return sockWithSend.sendNewsletterMessage(jid, content, options);
    },
    sendMetaAIMessage: async (jid, content, options = {}) => {
      const metaAIJid = resolveJid(jid);
      if (!isJidMetaAI(metaAIJid)) {
        throw new Boom('sendMetaAIMessage requires a Meta AI @bot JID', { statusCode: 400 });
      }
      const msgContent = typeof content === 'string' ? { text: content } : content;
      if (!msgContent || typeof msgContent !== 'object') {
        throw new Boom('sendMetaAIMessage requires message content', { statusCode: 400 });
      }
      return sockWithSend.sendMessage(metaAIJid, msgContent, options);
    },
    sendGroupMessage: async (jid, content, options = {}) => {
      const groupJid = resolveJid(jid);
      if (!groupJid.endsWith('@g.us')) {
        throw new Boom('sendGroupMessage requires a @g.us JID', { statusCode: 400 });
      }
      const msgContent = typeof content === 'string' ? { text: content } : content;
      if (!msgContent || typeof msgContent !== 'object') {
        throw new Boom('sendGroupMessage requires message content', { statusCode: 400 });
      }
      return sockWithSend.sendMessage(groupJid, msgContent, options);
    },
    sendGroupStatus: async (jid, content, options = {}) => {
      const groupJid = resolveJid(jid);
      if (!groupJid.endsWith('@g.us')) {
        throw new Boom('sendGroupStatus requires a @g.us JID', {
          statusCode: 400
        });
      }
      const msgContent = typeof content === 'string' ? {
        text: content
      } : content;
      if (!msgContent || typeof msgContent !== 'object') {
        throw new Boom('sendGroupStatus requires message content', {
          statusCode: 400
        });
      }
      return sockWithSend.sendMessage(groupJid, msgContent, {
        ...options,
        groupStatus: true
      });
    }
  };
  Object.assign(sockWithSend, createPasskeyMethods(sockWithSend));
  return sockWithSend;
};
