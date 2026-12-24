// Group status helpers, ported from wolfsocket's group-status handling.
//
// A group status post is a normal group message whose content is wrapped in
// `groupStatusMessageV2 { message }`, with `contextInfo.isGroupStatus` set on
// the inner content and `<meta is_group_status="true"/>` on the stanza (the
// stanza node is added by relayMessage in messages-send.js).

// Content that refers to another message instead of being a post. WhatsApp
// sends these to a group status as plain group messages carrying the
// is_group_status meta node, so they are never wrapped.
const UNWRAPPED_GROUP_STATUS_KEYS = new Set([
  'reactionMessage',
  'encReactionMessage',
  'protocolMessage',
  'pollUpdateMessage',
  'encCommentMessage',
  'commentMessage',
  'encEventResponseMessage',
  'secretEncryptedMessage',
  'keepInChatMessage',
  'pinInChatMessage',
  'senderKeyDistributionMessage',
  'groupStatusMessageV2',
  'groupStatusMessage'
]);

// Keys whose value wraps the real content (view once, ephemeral, ...)
const FUTURE_PROOF_KEYS = new Set([
  'ephemeralMessage',
  'viewOnceMessage',
  'viewOnceMessageV2',
  'viewOnceMessageV2Extension',
  'documentWithCaptionMessage'
]);

/**
 * True when the message is an addon or protocol message that must not be
 * wrapped as a group status post. Looks inside future-proof wrappers, so
 * `ephemeralMessage { protocolMessage }` counts as an addon.
 */
export const isGroupStatusAddon = message => {
  if (!message || typeof message !== 'object') {
    return false;
  }
  return Object.keys(message).some(key => {
    const content = message[key];
    if (!content) {
      return false;
    }
    if (UNWRAPPED_GROUP_STATUS_KEYS.has(key)) {
      return true;
    }
    const inner = FUTURE_PROOF_KEYS.has(key) ? content.message : undefined;
    return !!inner && isGroupStatusAddon(inner);
  });
};

// Copy `message` with `contextInfo.isGroupStatus` set on its first content,
// looking through future-proof wrappers. The caller's objects are not modified.
const markGroupStatusContent = message => {
  for (const key of Object.keys(message)) {
    const content = message[key];
    if (key === 'conversation' || !content || typeof content !== 'object') {
      continue;
    }
    if (FUTURE_PROOF_KEYS.has(key)) {
      if (content.message) {
        return {
          ...message,
          [key]: {
            ...content,
            message: markGroupStatusContent(content.message)
          }
        };
      }
      continue;
    }
    return {
      ...message,
      [key]: {
        ...content,
        contextInfo: {
          ...(content.contextInfo || {}),
          isGroupStatus: true
        }
      }
    };
  }
  return message;
};

/**
 * Wrap content as a group status post:
 * `Message.groupStatusMessageV2 { message }`. `messageContextInfo` stays on
 * the outer message. Addons and protocol messages are returned unchanged.
 */
export const wrapGroupStatusMessage = message => {
  if (!message || typeof message !== 'object' || isGroupStatusAddon(message)) {
    return message;
  }
  const {
    messageContextInfo,
    ...rest
  } = message;
  let inner = rest;
  if (typeof inner.conversation === 'string') {
    inner = {
      ...inner,
      extendedTextMessage: {
        text: inner.conversation
      }
    };
    delete inner.conversation;
  }
  inner = markGroupStatusContent(inner);
  return {
    groupStatusMessageV2: {
      message: inner
    },
    ...(messageContextInfo ? {
      messageContextInfo
    } : {})
  };
};

/** True when the proto carries a group status post wrapper. */
export const hasGroupStatusWrapper = message => !!message?.groupStatusMessageV2?.message || !!message?.groupStatusMessage?.message;
