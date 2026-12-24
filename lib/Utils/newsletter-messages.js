import { proto } from '../../WAProto/compiler.js';
import { getBinaryNodeChild, getBinaryNodeChildren } from '../WABinary/index.js';

// Parsing for channel (newsletter) post records, ported from wolfsocket.
//
// The same record shape is carried by the newsletter fetch IQ results and by
// the <live_updates> notification pushed after subscribeNewsletterUpdates:
//
//   <message server_id="104" id="3EB0..." type="text" t="1797948757">
//     <views_count count="12"/>
//     <reactions><reaction code="🔥" count="3"/></reactions>
//     <plaintext>proto.Message bytes</plaintext>
//   </message>
//
// `serverId` is the small per-channel integer newsletterReactMessage
// expects — not the client message `id`.

/**
 * Parse one channel post record node. Tolerant by design: counters and
 * plaintext are optional, and a record that fails proto decode still
 * surfaces its ids and tallies.
 */
export const parseNewsletterMessageRecord = node => {
  const viewsNode = getBinaryNodeChild(node, 'views_count');
  const reactionsNode = getBinaryNodeChild(node, 'reactions');
  const reactions = reactionsNode ? getBinaryNodeChildren(reactionsNode, 'reaction').filter(reaction => reaction.attrs.code).map(reaction => ({
    code: reaction.attrs.code,
    count: parseInt(reaction.attrs.count || '0', 10) || 0
  })) : [];
  let message;
  const plaintextNode = getBinaryNodeChild(node, 'plaintext');
  if (plaintextNode?.content) {
    try {
      const contentBuf = typeof plaintextNode.content === 'string' ? Buffer.from(plaintextNode.content, 'binary') : Buffer.from(plaintextNode.content);
      message = proto.Message.decode(contentBuf);
    } catch {
      message = undefined;
    }
  }
  return {
    id: node.attrs.id || undefined,
    serverId: node.attrs.server_id || undefined,
    type: node.attrs.type || undefined,
    messageTimestamp: node.attrs.t ? +node.attrs.t : undefined,
    views: viewsNode?.attrs.count ? parseInt(viewsNode.attrs.count, 10) : undefined,
    reactions,
    message,
    raw: node
  };
};

/** Parse every <message> record under a container node. */
export const parseNewsletterMessageRecords = container => getBinaryNodeChildren(container, 'message').map(parseNewsletterMessageRecord);
