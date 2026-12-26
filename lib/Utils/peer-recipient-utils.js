import { areJidsSameUser, isLidUser, isPnUser, jidNormalizedUser } from '../WABinary/index.js';

/**
 * Resolve the peer's stored LID/PN (and username, when known) for outgoing 1:1
 * stanzas. WhatsApp uses these attributes to route messages to the right
 * addressing mode; a cache-only LID lookup keeps cold contacts from blocking
 * the send path on a USync round-trip.
 */
export const buildPeerRecipientAttrs = async ({
  destinationJid,
  meId,
  meLid,
  lidMapping,
  getKnownUsername,
  usernameContactDisplay,
  additionalAttributes = {}
}) => {
  const attrs = {};
  if (additionalAttributes['recipient_pn']) {
    return attrs;
  }
  if (isLidUser(destinationJid)) {
    const peerPn = meLid && areJidsSameUser(destinationJid, meLid)
      ? meId
      : await lidMapping?.getPNForLID?.(destinationJid).catch(() => null);
    const normalizedPeerPn = peerPn ? jidNormalizedUser(peerPn) : undefined;
    if (normalizedPeerPn && isPnUser(normalizedPeerPn)) {
      attrs.peer_recipient_pn = normalizedPeerPn;
    }
    if (usernameContactDisplay && typeof getKnownUsername === 'function') {
      const peerUsername = getKnownUsername(destinationJid);
      if (peerUsername) {
        attrs.peer_recipient_username = peerUsername;
      }
    }
  } else if (isPnUser(jidNormalizedUser(destinationJid))) {
    const peerPn = jidNormalizedUser(destinationJid);
    const peerLid = areJidsSameUser(peerPn, meId)
      ? meLid
      : await lidMapping?.getLIDForPN?.(peerPn, { useUSync: false }).catch(() => null);
    const normalizedPeerLid = peerLid ? jidNormalizedUser(peerLid) : undefined;
    if (normalizedPeerLid && isLidUser(normalizedPeerLid)) {
      attrs.peer_recipient_lid = normalizedPeerLid;
    }
  }
  return attrs;
};
