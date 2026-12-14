import { Boom } from '@hapi/boom';
import { isJidStatusBroadcast, isLidUser, jidDecode } from '../WABinary/index.js';

export const STATUS_JID = 'status@broadcast';
export const DEFAULT_STATUS_BATCH_SIZE = 5;
export const DEFAULT_STATUS_DELAY_MS = 250;

const userOf = jid => jidDecode(jid)?.user;

/**
 * A status entry that can be "viewed". Protocol/reaction/poll-update entries
 * and sender-key distributions are not real viewable media/content.
 */
export const isViewableStatus = message => {
  if (!message?.key || !isJidStatusBroadcast(message.key.remoteJid)) {
    return false;
  }
  const content = message.message;
  if (!content) {
    return false;
  }
  return !(content.protocolMessage || content.reactionMessage || content.pollUpdateMessage || content.senderKeyDistributionMessage);
};

/** True when the status belongs to the connected account (own status). */
export const isOwnStatus = (socket, key) => {
  if (!key) {
    return false;
  }
  if (key.fromMe) {
    return true;
  }
  const participantUser = userOf(key.participant || key.participantAlt || key.remoteJidAlt);
  if (!participantUser) {
    return false;
  }
  const meUser = userOf(socket?.user?.id);
  const meLidUser = userOf(socket?.user?.lid);
  return Boolean((meUser && participantUser === meUser) || (meLidUser && participantUser === meLidUser));
};

/**
 * Prefer a phone-number identity when the message carries one. Status read
 * receipts addressed with a LID are rejected by WhatsApp (smax-invalid 479).
 */
export const getPreferredStatusParticipant = key => {
  const candidates = [key?.participantAlt, key?.participantPn, key?.remoteJidAlt, key?.participant].filter(Boolean);
  return candidates.find(jid => !isLidUser(jid)) || candidates[0];
};

/**
 * Resolve the status author to a phone-number JID when only a LID is known.
 * Falls back to the original value if the mapping is unavailable.
 */
export const resolveStatusParticipant = async (socket, key) => {
  const candidate = getPreferredStatusParticipant(key);
  if (!candidate || !isLidUser(candidate)) {
    return candidate;
  }
  try {
    const pn = await socket?.signalRepository?.lidMapping?.getPNForLID?.(candidate);
    if (pn && !isLidUser(pn)) {
      return pn;
    }
  } catch {
    // Mapping miss is non-fatal; caller still gets a usable candidate.
  }
  return candidate;
};

/**
 * Send status read receipts for a batch of incoming status messages.
 *
 * Defaults to a forced `read` receipt (visible even when the account has read
 * receipts disabled) and resolves LID authors to their phone-number JID.
 *
 * @returns {Promise<{ count: number, keys: any[], errors: Array<{ key: any, error: any }> }>}
 */
export const markStatusesRead = async (socket, messages, options = {}) => {
  if (!socket) {
    throw new Boom('markStatusesRead requires a connected socket', { statusCode: 400 });
  }
  const {
    type = 'read',
    batchSize = DEFAULT_STATUS_BATCH_SIZE,
    delayMs = DEFAULT_STATUS_DELAY_MS,
    includeOwn = false,
    onError
  } = options;

  const candidates = (messages || []).filter(isViewableStatus).filter(message => includeOwn || !isOwnStatus(socket, message.key));

  const keys = [];
  for (const message of candidates) {
    const participant = await resolveStatusParticipant(socket, message.key);
    const key = participant && participant !== message.key.participant ? { ...message.key, participant } : message.key;
    if (key?.id) {
      keys.push(key);
    }
  }

  let count = 0;
  const errors = [];
  const sendOne = async key => {
    try {
      if (typeof socket.sendReceipt === 'function') {
        await socket.sendReceipt(key.remoteJid, key.participant, [key.id], type);
      } else {
        await socket.readMessages([key]);
      }
      count++;
    } catch (error) {
      errors.push({ key, error });
      onError?.(error, key);
    }
  };

  for (let i = 0; i < keys.length; i += batchSize) {
    const batch = keys.slice(i, i + batchSize);
    await Promise.all(batch.map(sendOne));
    if (i + batchSize < keys.length) {
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
  }

  return { count, keys, errors };
};

/**
 * Convenience wrapper for a single status message.
 * Resolves to `true` when a receipt was sent.
 */
export const markStatusRead = async (socket, message, options = {}) => {
  const { count } = await markStatusesRead(socket, [message], options);
  return count > 0;
};
