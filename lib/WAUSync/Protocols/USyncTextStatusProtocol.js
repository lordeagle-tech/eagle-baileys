import { assertNodeErrorFree, getBinaryNodeChild } from '../../WABinary/index.js';
// AB-prop 5839 gates the text_status USync protocol (evolved About with emoji / expiry)
export const USYNC_TEXT_STATUS_FLAG = 5839;
export class USyncTextStatusProtocol {
  constructor() {
    this.name = 'text_status';
  }
  getQueryElement() {
    return {
      tag: 'text_status',
      attrs: {}
    };
  }
  getUserElement() {
    return null;
  }
  parser(node) {
    if (node.tag !== 'text_status') return null;
    assertNodeErrorFree(node);
    const lastUpdateTimeSec = node.attrs?.last_update_time ? +node.attrs.last_update_time : 0;
    const ephemeralDurationSec = node.attrs?.ephemeral_duration_sec ? +node.attrs.ephemeral_duration_sec : 0;
    const text = node.attrs?.text ?? null;
    const emojiNode = getBinaryNodeChild(node, 'emoji');
    const emoji = emojiNode?.attrs?.content ?? null;
    // expiry is lastUpdateTime + ephemeralDuration (both in secs); 0 means no expiry
    const expiresAt = ephemeralDurationSec > 0
      ? new Date((lastUpdateTimeSec + ephemeralDurationSec) * 1000)
      : null;
    return {
      text,
      emoji,
      setAt: new Date(lastUpdateTimeSec * 1000),
      expiresAt
    };
  }
  getQueryNode() {
    return this.getQueryElement();
  }
  parseResult(node) {
    return this.parser(node);
  }
}
