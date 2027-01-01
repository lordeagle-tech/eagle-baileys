import assert from 'node:assert/strict';
import { proto } from '../WAProto/compiler.js';
import { generateWAMessage, generateWAMessageContent } from '../lib/Utils/messages.js';
import { shouldIncludeReportingToken } from '../lib/Utils/reporting-utils.js';

// Mirrors the wrapping performed by sendMessage (lib/Socket/messages-send.js).
// Kept in sync deliberately: this is the shape that determines whether iOS
// renders an interactive payload.
const wrapInteractive = message => {
  const requiresViewOnce = !!(message.buttonsMessage || message.templateMessage || message.listMessage || message.interactiveMessage);
  if (!requiresViewOnce) return message;
  const { messageContextInfo, ...inner } = message;
  return {
    viewOnceMessage: { message: inner },
    ...(messageContextInfo ? { messageContextInfo } : {})
  };
};

const upload = async () => ({});

// --- interactive buttons: secret must survive the view-once wrap -----------
const buttons = await generateWAMessage('123@s.whatsapp.net', {
  text: 'Approve?',
  buttons: [
    { id: 'yes', displayText: 'Yes' },
    { id: 'no', displayText: 'No' }
  ]
}, { userJid: '1@s.whatsapp.net', upload, messageId: 'B1' });

assert.ok(buttons.message.messageContextInfo?.messageSecret, 'secret seeded at root');
const wrapped = wrapInteractive(buttons.message);

assert.ok(wrapped.viewOnceMessage, 'wrapped in view-once');
assert.ok(wrapped.viewOnceMessage.message.interactiveMessage, 'interactive payload preserved');
assert.equal(
  wrapped.viewOnceMessage.message.messageContextInfo,
  undefined,
  'messageContextInfo must NOT be swept inside viewOnceMessage'
);
assert.ok(
  wrapped.messageContextInfo?.messageSecret,
  'messageSecret stays at the proto root so iOS can render the buttons'
);
// Encoding the wrapped message must not throw and must retain the secret
const encoded = proto.Message.encode(wrapped).finish();
assert.ok(encoded.length > 0);
const decoded = proto.Message.decode(encoded);
assert.ok(decoded.messageContextInfo?.messageSecret, 'secret survives protobuf round-trip');
assert.ok(decoded.viewOnceMessage.message.interactiveMessage);

// --- list messages: same rule ---------------------------------------------
const list = await generateWAMessage('123@s.whatsapp.net', {
  text: 'Choose',
  list: {
    title: 'Menu',
    buttonText: 'Open',
    sections: [{ title: 'Items', rows: [{ id: 'r1', title: 'One', description: 'first' }] }]
  }
}, { userJid: '1@s.whatsapp.net', upload, messageId: 'L1' });
const wrappedList = wrapInteractive(list.message);
assert.ok(wrappedList.viewOnceMessage.message.listMessage, 'list preserved');
assert.equal(wrappedList.viewOnceMessage.message.messageContextInfo, undefined);
assert.ok(wrappedList.messageContextInfo?.messageSecret);

// --- plain text is not wrapped --------------------------------------------
const plain = await generateWAMessage('123@s.whatsapp.net', { text: 'hi' }, {
  userJid: '1@s.whatsapp.net', upload, messageId: 'T1'
});
assert.equal(wrapInteractive(plain.message).viewOnceMessage, undefined, 'text is not view-once wrapped');

// --- >3 buttons promote to native flow, keeping each as quick_reply --------
const four = await generateWAMessageContent({
  text: 'Pick one',
  buttons: [
    { id: 'a', displayText: 'A' }, { id: 'b', displayText: 'B' },
    { id: 'c', displayText: 'C' }, { id: 'd', displayText: 'D' }
  ]
}, { upload });
const flow = four.interactiveMessage.nativeFlowMessage;
assert.equal(flow.buttons.length, 4);
assert.ok(flow.buttons.every(b => b.name === 'quick_reply'));
assert.equal(flow.messageVersion, 1);
assert.equal(flow.messageParamsJson, undefined, 'empty params must be omitted');
assert.deepEqual(JSON.parse(flow.buttons[0].buttonParamsJson), { display_text: 'A', id: 'a' });

// --- forceNativeFlow pins the flow shape for <=3 ---------------------------
const forced = await generateWAMessageContent({
  text: 'Pick',
  forceNativeFlow: true,
  buttons: [{ id: 'x', displayText: 'X' }, { id: 'y', displayText: 'Y' }]
}, { upload });
assert.equal(forced.interactiveMessage.nativeFlowMessage.buttons.length, 2);
assert.equal(forced.interactiveMessage.nativeFlowMessage.buttons[0].name, 'quick_reply');

// --- reporting token still applies to interactive -------------------------
assert.equal(shouldIncludeReportingToken({ interactiveMessage: {} }), true);
assert.equal(shouldIncludeReportingToken({ reactionMessage: {} }), false);

// --- >10 native-flow rows warns rather than throws ------------------------
const many = [];
for (let i = 0; i < 14; i += 1) {
  many.push({ type: 'quick_reply', id: `q${i}`, displayText: `Q${i}` });
}
const warnings = [];
const overflow = await generateWAMessageContent({
  text: 'many',
  interactiveRows: many
}, { upload, logger: { warn: (meta, msg) => warnings.push({ meta, msg }) } });
assert.equal(overflow.interactiveMessage.nativeFlowMessage.buttons.length, 14, 'all buttons kept');
assert.equal(warnings.length, 1, 'a warning was emitted');
assert.match(warnings[0].msg, /more native-flow buttons than iOS renders/);

console.log('iOS button visibility tests passed.');
