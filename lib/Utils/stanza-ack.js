export function buildAckStanza(node, errorCode, meId) {
  const {
    tag,
    attrs = {}
  } = node ?? {};
  // An ack without an id or a `to` is a malformed stanza the server rejects;
  // fail loudly so callers skip sending instead of emitting garbage.
  if (!attrs.id || !attrs.from) {
    throw new Error(`cannot build ack for ${tag ?? 'unknown'} stanza without id/from`);
  }
  const stanza = {
    tag: 'ack',
    attrs: {
      id: attrs.id,
      to: attrs.from,
      class: tag
    }
  };
  if (errorCode) {
    stanza.attrs.error = errorCode.toString();
  }
  if (attrs.participant) {
    stanza.attrs.participant = attrs.participant;
  }
  if (attrs.recipient) {
    stanza.attrs.recipient = attrs.recipient;
  }
  if (attrs.type) {
    stanza.attrs.type = attrs.type;
  }
  if (tag === 'message' && meId) {
    stanza.attrs.from = meId;
  }
  return stanza;
}
