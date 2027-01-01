import assert from 'node:assert/strict';
import EventEmitter from 'node:events';
import { createServer } from 'node:http';
import { proto } from '../WAProto/compiler.js';
import { assertUserPresenceSubscriptionJid, dualWriteProfileStatus, isTextStatusGatingError } from '../lib/Socket/chats.js';
import { extractCommunityMetadata } from '../lib/Socket/communities.js';
import { makeMessagesSocket } from '../lib/Socket/messages-send.js';
import { WebSocketClient } from '../lib/Socket/Client/websocket.js';
import { BOT_HTML_RENDERING_CONFIG, createFakeContact, generateBotHtmlResponse, generateVCard, generateWAMessage, generateWAMessageContent, generateWAMessageFromContent, getButtonReplyInfo, getCtaReplyInfo, getListReplyInfo, htmlToPlainText, linkedTextToAIRichResponse } from '../lib/Utils/messages.js';
import { extractRemoteMedia, extractRemoteMediaFiles, htmlToWhatsAppText, stripUnverifiableMedia } from '../lib/Utils/rich-html.js';
import { downloadRemoteHtmlMedia } from '../lib/Utils/rich-html-media.js';
import makeWASocket, { createJidResolver, decryptPollVote, DEFAULT_CONNECTION_CONFIG, DEFAULT_PAIRING_CODE, encryptPollVote, filterOptInRecipients, getContentType, hasGroupStatusWrapper, isGroupStatusAddon, parseNewsletterMessageRecords, wrapGroupStatusMessage, getPreferredStatusParticipant, isOwnStatus, isViewableStatus, makeWASocketWithLatestVersion, buildStoredZip, markStatusRead, MAX_STICKERS_PER_PACK, META_AI_BOT_JID, prepareStickerPackMessage, markStatusesRead, normalizeGroupJid, normalizeJid, normalizeMessageContent, normalizeNewsletterJid, normalizePairingCode, normalizePhoneNumber, resolvePairingCode, resolveStatusParticipant, sha256, shouldShowPairingPushNotification, STATUS_JID, useMultiFileAuthState } from '../lib/index.js';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeReconnectableSocket } from '../lib/Socket/index.js';

const rejectedUpgradeServer = createServer((_request, response) => {
  response.writeHead(403);
  response.end('WebSocket upgrade rejected');
});
await new Promise((resolve, reject) => {
  rejectedUpgradeServer.once('error', reject);
  rejectedUpgradeServer.listen(0, '127.0.0.1', resolve);
});
const rejectedUpgradeAddress = rejectedUpgradeServer.address();
const rejectedUpgradeClient = new WebSocketClient(
  new URL(`ws://127.0.0.1:${rejectedUpgradeAddress.port}`),
  { connectTimeoutMs: 1000 }
);
const rejectedUpgradeErrorPromise = new Promise((resolve, reject) => {
  const timeout = setTimeout(() => reject(new Error('Timed out waiting for rejected WebSocket upgrade')), 3000);
  rejectedUpgradeClient.once('error', error => {
    clearTimeout(timeout);
    resolve(error);
  });
});
rejectedUpgradeClient.connect();
const rejectedUpgradeError = await rejectedUpgradeErrorPromise;
assert.match(rejectedUpgradeError.message, /Unexpected server response: 403/);
await new Promise((resolve, reject) => {
  rejectedUpgradeServer.close(error => error ? reject(error) : resolve());
});

assert.equal(DEFAULT_PAIRING_CODE, undefined);
assert.equal(DEFAULT_CONNECTION_CONFIG.pairingCode, DEFAULT_PAIRING_CODE);
// Explicit codes remain supported, while an omitted code is generated freshly
// for each request rather than falling back to a reusable hardcoded value.
assert.match(resolvePairingCode({}), /^[123456789ABCDEFGHJKLMNPQRSTVWXYZ]{8}$/);
assert.equal(resolvePairingCode({ pairingCode: 'NCKTECH1' }), 'NCKTECH1');
assert.equal(resolvePairingCode({ pairingCode: 'NCKTECH1' }, 'ABCDEFGH'), 'ABCDEFGH');
assert.equal(resolvePairingCode({}, 'nck-tech1'), 'NCKTECH1');
assert.match(resolvePairingCode({}, ''), /^[123456789ABCDEFGHJKLMNPQRSTVWXYZ]{8}$/);
assert.equal(normalizePairingCode('NCKTECH1'), 'NCKTECH1');
assert.equal(normalizePairingCode('NCK-TECH1'), 'NCKTECH1');
assert.equal(normalizePairingCode('NCK--TECH1'), 'NCKTECH1');
assert.equal(normalizePairingCode('nck tech1'), 'NCKTECH1');
assert.throws(() => normalizePairingCode('EAGLE-21'), /exactly 8 characters/);
assert.throws(() => normalizePairingCode('EAGLE/21X'), /exactly 8 characters/);
// pairing codes must stay inside the Crockford alphabet WhatsApp derives the
// key from — 0, I, O and U are silently reinterpreted by the phone otherwise
assert.throws(() => normalizePairingCode('NICKCORP'), /no 0, I, O or U/);
assert.throws(() => normalizePairingCode('ABCDEFGO'), /no 0, I, O or U/);
assert.equal(normalizePairingCode('NCKTECH2'), 'NCKTECH2');
// the "device linked" push request must stay on by default for pairing codes
assert.equal(DEFAULT_CONNECTION_CONFIG.showPairingPushNotification, true);
// the pairing-code "link a device" notification is requested by default
assert.equal(shouldShowPairingPushNotification(DEFAULT_CONNECTION_CONFIG), true);
assert.equal(DEFAULT_CONNECTION_CONFIG.autoUpdateWaWebVersion, true);
assert.equal(shouldShowPairingPushNotification({ showPairingPushNotification: false }), false);
assert.equal(shouldShowPairingPushNotification({ showPairingPushNotification: true }), true);
let latestSocketConfig;
const latestVersionSocket = await makeWASocketWithLatestVersion({
  socketFactory: socketConfig => {
    latestSocketConfig = socketConfig;
    return {
      ev: new EventEmitter(),
      connectionState: 'connecting',
      end: async () => {}
    };
  },
  logger: {
    info() {},
    warn() {},
    error() {}
  }
}, {
  fetch: async () => ({
    ok: true,
    text: async () => '"client_revision": 2048000000'
  })
});
assert.deepEqual(latestSocketConfig.version, [2, 3000, 2048000000]);
await latestVersionSocket.end();
let latestVersionFetchCount = 0;
const explicitVersionSocket = await makeWASocketWithLatestVersion({
  version: [2, 3000, 123],
  socketFactory: socketConfig => {
    latestSocketConfig = socketConfig;
    return {
      ev: new EventEmitter(),
      connectionState: 'connecting',
      end: async () => {}
    };
  }
}, {
  fetch: async () => {
    latestVersionFetchCount++;
    throw new Error('an explicit version should skip fetching');
  }
});
assert.equal(latestVersionFetchCount, 0);
assert.deepEqual(latestSocketConfig.version, [2, 3000, 123]);
await explicitVersionSocket.end();
let autoVersionFetchCount = 0;
const autoLatestSocket = makeWASocket({
  socketFactory: socketConfig => {
    latestSocketConfig = socketConfig;
    return {
      ev: new EventEmitter(),
      connectionState: 'connecting',
      end: async () => {}
    };
  },
  logger: {
    info() {},
    warn() {},
    error() {}
  },
  waWebVersionFetchOptions: {
    fetch: async () => {
      autoVersionFetchCount++;
      return {
        ok: true,
        text: async () => '"client_revision": 2048000001'
      };
    }
  }
});
await new Promise(resolve => setImmediate(resolve));
assert.equal(autoVersionFetchCount, 1);
assert.deepEqual(latestSocketConfig.version, [2, 3000, 2048000001]);
await autoLatestSocket.end();
assert.equal(normalizePhoneNumber('+254 (700) 000-000'), '254700000000');
assert.equal(normalizeJid('+254 700 000 000'), '254700000000@s.whatsapp.net');
assert.equal(normalizeJid('12345@c.us'), '12345@s.whatsapp.net');
assert.equal(normalizeJid('12345:2@lid'), '12345:2@lid');
assert.equal(normalizeGroupJid('120363000000000000'), '120363000000000000@g.us');
assert.equal(normalizeGroupJid('120363000000000000@g.us'), '120363000000000000@g.us');
assert.throws(() => normalizeGroupJid('254700000000@s.whatsapp.net'), /Expected a group JID/);
assert.equal(normalizeNewsletterJid('120363322464215140'), '120363322464215140@newsletter');
assert.equal(normalizeNewsletterJid('120363322464215140@newsletter'), '120363322464215140@newsletter');
assert.throws(() => normalizeNewsletterJid('254700000000@s.whatsapp.net'), /Expected a channel JID/);
const optedInContacts = [
  { jid: 'one@s.whatsapp.net', optedIn: true, tags: ['updates', 'events'] },
  { jid: 'two@s.whatsapp.net', optedIn: false, tags: ['updates'] },
  { jid: 'three@s.whatsapp.net', optedIn: true, tags: ['updates'] },
  { jid: 'four@s.whatsapp.net', optedIn: true }
];
assert.deepEqual(filterOptInRecipients(optedInContacts).map(contact => contact.jid), [
  'one@s.whatsapp.net',
  'three@s.whatsapp.net',
  'four@s.whatsapp.net'
]);
assert.deepEqual(filterOptInRecipients(optedInContacts, ['updates', 'events']).map(contact => contact.jid), [
  'one@s.whatsapp.net'
]);
assert.deepEqual(filterOptInRecipients([{ jid: '', optedIn: true }]), []);
assert.throws(() => filterOptInRecipients(null), /contacts must be an array/);
assert.throws(() => filterOptInRecipients(optedInContacts, [1]), /requiredTags must be an array of strings/);
assert.deepEqual(extractCommunityMetadata({
  tag: 'result',
  attrs: {},
  content: [{
    tag: 'group',
    attrs: {
      id: '120363000000000000',
      subject: 'Community response'
    },
    content: []
  }]
}), {
  id: '120363000000000000@g.us',
  subject: 'Community response',
  subjectOwner: undefined,
  subjectTime: 0,
  size: 0,
  creation: 0,
  owner: undefined,
  desc: undefined,
  descId: undefined,
  linkedParent: undefined,
  restrict: false,
  announce: false,
  isCommunity: false,
  isCommunityAnnounce: false,
  joinApprovalMode: false,
  memberAddMode: false,
  participants: [],
  ephemeralDuration: undefined,
  addressingMode: undefined
});
const jidResolver = createJidResolver({
  support: '+254700000001'
});
assert.equal(jidResolver.resolve('support'), '254700000001@s.whatsapp.net');
assert.equal(jidResolver.setAlias('team', '254700000002'), '254700000002@s.whatsapp.net');
assert.equal(jidResolver.removeAlias('team'), true);
assert.deepEqual(jidResolver.getAliases(), {
  support: '254700000001@s.whatsapp.net'
});
assert.throws(() => normalizeJid('unknown-contact'), /Phone number must contain/);

const generated = await generateWAMessageContent({
  text: 'Choose an option',
  title: 'Automation',
  footer: 'Lordeagle Baileys',
  buttons: [{
    id: 'approve',
    displayText: 'Approve'
  }, {
    id: 'decline',
    displayText: 'Decline'
  }]
}, {});

assert.equal(generated.interactiveMessage.body.text, 'Choose an option');
assert.equal(generated.interactiveMessage.header.title, 'Automation');
assert.equal(generated.interactiveMessage.footer.text, 'Lordeagle Baileys');
assert.equal(generated.interactiveMessage.nativeFlowMessage.messageVersion, 1);
assert.equal(generated.interactiveMessage.nativeFlowMessage.buttons.length, 2);
assert.deepEqual(JSON.parse(generated.interactiveMessage.nativeFlowMessage.buttons[0].buttonParamsJson), {
  display_text: 'Approve',
  id: 'approve'
});
assert.ok(proto.Message.encode(generated).finish().length > 0);

const generatedFromLegacyFields = await generateWAMessageContent({
  text: 'Choose an option',
  buttons: [{
    buttonId: 'legacy-shape',
    buttonText: {
      displayText: 'Legacy shape'
    }
  }]
}, {});
assert.deepEqual(JSON.parse(generatedFromLegacyFields.interactiveMessage.nativeFlowMessage.buttons[0].buttonParamsJson), {
  display_text: 'Legacy shape',
  id: 'legacy-shape'
});

await assert.rejects(() => generateWAMessageContent({
  text: 'Choose',
  buttons: []
}, {}), /at least one/);

// More than 3 buttons automatically fall back to native-flow rows instead of
// being rejected, so bots can pass any number of quick replies.
const manyButtons = await generateWAMessageContent({
  text: 'Choose',
  buttons: [{
    id: 'one',
    displayText: 'One'
  }, {
    id: 'two',
    displayText: 'Two'
  }, {
    id: 'three',
    displayText: 'Three'
  }, {
    id: 'four',
    displayText: 'Four'
  }]
}, {});
assert.equal(manyButtons.interactiveMessage.nativeFlowMessage.buttons.length, 4);
assert.equal(manyButtons.interactiveMessage.nativeFlowMessage.buttons[0].name, 'quick_reply');
assert.deepEqual(JSON.parse(manyButtons.interactiveMessage.nativeFlowMessage.buttons[3].buttonParamsJson), {
  display_text: 'Four',
  id: 'four'
});
assert.ok(proto.Message.encode(manyButtons).finish().length > 0);

// Mixed button types beyond 3 keep their CTA action when falling back
const mixedButtons = await generateWAMessageContent({
  text: 'Choose',
  buttons: [
    { id: 'one', displayText: 'One' },
    { id: 'two', displayText: 'Two' },
    { id: 'three', displayText: 'Three' },
    { displayText: 'Open site', url: 'https://example.com' },
    { displayText: 'Call us', phoneNumber: '+254700000000' }
  ]
}, {});
assert.equal(mixedButtons.interactiveMessage.nativeFlowMessage.buttons.length, 5);
assert.equal(mixedButtons.interactiveMessage.nativeFlowMessage.buttons[3].name, 'cta_url');
assert.equal(mixedButtons.interactiveMessage.nativeFlowMessage.buttons[4].name, 'cta_call');

await assert.rejects(() => generateWAMessageContent({
  text: 'Choose',
  buttons: [{
    id: 'same',
    displayText: 'First'
  }, {
    id: 'same',
    displayText: 'Second'
  }]
}, {}), /duplicate button id/);

await assert.rejects(() => generateWAMessageContent({
  text: 'Choose',
  buttons: [{
    id: 'too-long',
    displayText: 'This button label is longer than twenty characters'
  }]
}, {}), /no longer than 20 characters/);

await assert.rejects(() => generateWAMessageContent({
  text: '',
  buttons: [{
    id: 'valid',
    displayText: 'Valid'
  }]
}, {}), /require non-empty text/);

await assert.rejects(() => generateWAMessageContent({
  text: 'Choose',
  buttons: [{
    id: '',
    displayText: 'Missing ID'
  }]
}, {}), /id must be a non-empty string/);

assert.deepEqual(getButtonReplyInfo({
  message: {
    buttonsResponseMessage: {
      selectedButtonId: 'legacy-yes',
      selectedDisplayText: 'Yes'
    }
  }
}), {
  id: 'legacy-yes',
  displayText: 'Yes',
  type: 'legacy'
});

assert.deepEqual(getButtonReplyInfo({
  message: {
    templateButtonReplyMessage: {
      selectedId: 'template-yes',
      selectedDisplayText: 'Yes',
      selectedIndex: 1
    }
  }
}), {
  id: 'template-yes',
  displayText: 'Yes',
  type: 'template'
});

assert.deepEqual(getButtonReplyInfo({
  message: {
    viewOnceMessage: {
      message: {
        interactiveResponseMessage: {
          body: {
            text: 'Approve'
          },
          nativeFlowResponseMessage: {
            name: 'quick_reply',
            paramsJson: JSON.stringify({
              id: 'approve',
              display_text: 'Approve'
            }),
            version: 1
          }
        }
      }
    }
  }
}), {
  id: 'approve',
  displayText: 'Approve',
  type: 'interactive'
});

assert.equal(getButtonReplyInfo({
  interactiveResponseMessage: {
    nativeFlowResponseMessage: {
      paramsJson: '{not-json'
    }
  }
}), undefined);

// Interactive CTA rows
const ctaRows = await generateWAMessageContent({
  text: 'Track your order',
  title: 'Delivery',
  footer: 'Lordeagle Baileys',
  interactiveRows: [
    { type: 'quick_reply', id: 'track', displayText: 'Track order' },
    { type: 'url', displayText: 'Open site', url: 'https://example.com/track' },
    { type: 'call', displayText: 'Call us', phoneNumber: '+254700000000' },
    { type: 'copy', displayText: 'Copy code', couponCode: 'EAGLE10' }
  ]
}, {});
assert.equal(ctaRows.interactiveMessage.body.text, 'Track your order');
assert.equal(ctaRows.interactiveMessage.header.title, 'Delivery');
assert.equal(ctaRows.interactiveMessage.footer.text, 'Lordeagle Baileys');
const ctaButtons = ctaRows.interactiveMessage.nativeFlowMessage.buttons;
assert.equal(ctaButtons.length, 4);
assert.equal(ctaButtons[0].name, 'quick_reply');
assert.deepEqual(JSON.parse(ctaButtons[0].buttonParamsJson), { display_text: 'Track order', id: 'track' });
assert.equal(ctaButtons[1].name, 'cta_url');
assert.deepEqual(JSON.parse(ctaButtons[1].buttonParamsJson), { display_text: 'Open site', url: 'https://example.com/track' });
assert.equal(ctaButtons[2].name, 'cta_call');
assert.deepEqual(JSON.parse(ctaButtons[2].buttonParamsJson), { display_text: 'Call us', phone_number: '+254700000000' });
assert.equal(ctaButtons[3].name, 'cta_copy');
assert.deepEqual(JSON.parse(ctaButtons[3].buttonParamsJson), { display_text: 'Copy code', coupon_code: 'EAGLE10' });
assert.ok(proto.Message.encode(ctaRows).finish().length > 0);

// Advanced native-flow button types supported by gifted-btns
const advancedRows = await generateWAMessageContent({
  text: 'Advanced actions',
  interactiveRows: [
    { type: 'cta_reminder', displayText: 'Remind me' },
    { type: 'cta_cancel_reminder', displayText: 'Cancel reminder' },
    { type: 'address_message', displayText: 'Address' },
    { type: 'send_location', displayText: 'Location' },
    { type: 'open_webview', title: 'Open page', link: { url: 'https://example.com/app' } },
    { type: 'catalog', businessPhoneNumber: '+254700000001' },
    { type: 'mpm', displayText: 'Products', productId: 'p-1', catalogId: 'c-1' },
    { type: 'wa_payment_transaction_details', transactionId: 'txn-1' },
    { type: 'automated_greeting_message_view_catalog', businessPhoneNumber: '+254700000002', catalogProductId: 'cp-1' },
    { type: 'galaxy_message', flowToken: 'flow-token', flowId: 'flow-id' },
    { type: 'single_select', title: 'Pick one', sections: [{ title: 'Choices', rows: [{ id: 'a', title: 'Alpha' }] }] },
    { type: 'review_and_pay', params: { order_id: 'order-1' } },
    { type: 'payment_info', displayText: 'Payment details' },
    { type: 'call_permission_request', displayText: 'Allow calls' }
  ]
}, {});
const advancedButtons = advancedRows.interactiveMessage.nativeFlowMessage.buttons;
assert.deepEqual(advancedButtons.map(button => button.name), [
  'cta_reminder', 'cta_cancel_reminder', 'address_message', 'send_location',
  'open_webview', 'cta_catalog', 'mpm', 'wa_payment_transaction_details',
  'automated_greeting_message_view_catalog', 'galaxy_message', 'single_select',
  'review_and_pay', 'payment_info', 'call_permission_request'
]);
assert.deepEqual(JSON.parse(advancedButtons[4].buttonParamsJson), {
  title: 'Open page',
  link: { url: 'https://example.com/app' }
});
assert.deepEqual(JSON.parse(advancedButtons[5].buttonParamsJson), { business_phone_number: '+254700000001' });
assert.deepEqual(JSON.parse(advancedButtons[6].buttonParamsJson), { display_text: 'Products', product_id: 'p-1', catalog_id: 'c-1' });
assert.deepEqual(JSON.parse(advancedButtons[7].buttonParamsJson), { transaction_id: 'txn-1' });
assert.deepEqual(JSON.parse(advancedButtons[8].buttonParamsJson), { business_phone_number: '+254700000002', catalog_product_id: 'cp-1' });
assert.deepEqual(JSON.parse(advancedButtons[9].buttonParamsJson), { flow_token: 'flow-token', flow_id: 'flow-id' });
assert.deepEqual(JSON.parse(advancedButtons[10].buttonParamsJson), {
  title: 'Pick one',
  sections: [{ title: 'Choices', rows: [{ id: 'a', title: 'Alpha' }] }]
});
assert.deepEqual(JSON.parse(advancedButtons[11].buttonParamsJson), { order_id: 'order-1' });
assert.ok(proto.Message.encode(advancedRows).finish().length > 0);

// Raw gifted-btns style interactiveButtons payloads pass through untouched
const rawInteractive = await generateWAMessageContent({
  text: 'Raw native flow',
  interactiveButtons: [
    { name: 'quick_reply', buttonParamsJson: JSON.stringify({ display_text: 'Hi', id: 'hi' }) },
    { name: 'cta_reminder', buttonParamsJson: JSON.stringify({ display_text: 'Remind' }) }
  ]
}, {});
assert.deepEqual(rawInteractive.interactiveMessage.nativeFlowMessage.buttons, [
  { name: 'quick_reply', buttonParamsJson: JSON.stringify({ display_text: 'Hi', id: 'hi' }) },
  { name: 'cta_reminder', buttonParamsJson: JSON.stringify({ display_text: 'Remind' }) }
]);

const legacyInteractive = await generateWAMessageContent({
  text: 'Legacy interactive buttons',
  interactiveButtons: [
    { id: 'yes', text: 'Yes' },
    { buttonId: 'no', buttonText: { displayText: 'No' } },
    { text: 'Default id' }
  ]
}, {});
assert.deepEqual(legacyInteractive.interactiveMessage.nativeFlowMessage.buttons, [
  { name: 'quick_reply', buttonParamsJson: JSON.stringify({ display_text: 'Yes', id: 'yes' }) },
  { name: 'quick_reply', buttonParamsJson: JSON.stringify({ display_text: 'No', id: 'no' }) },
  { name: 'quick_reply', buttonParamsJson: JSON.stringify({ display_text: 'Default id', id: 'quick_3' }) }
]);

await assert.rejects(() => generateWAMessageContent({
  text: 'Bad raw button',
  interactiveButtons: [{ name: 'not_a_flow', buttonParamsJson: '{}' }]
}, {}), /not a supported native flow type/);

// CTA rows accept a product reference as header
const ctaProductRows = await generateWAMessageContent({
  text: 'Buy now',
  product: { productId: 'p-1', title: 'Eagle Tee', description: 'Cotton', productImage: Buffer.from('mock-product-image') },
  interactiveRows: [{ type: 'quick_reply', id: 'buy', displayText: 'Buy' }]
}, {
  upload: async () => ({ mediaUrl: 'https://mock/media', directPath: 'mock-path' })
});
assert.equal(ctaProductRows.interactiveMessage.header.hasMediaAttachment, true);
assert.ok(ctaProductRows.interactiveMessage.header.productMessage);

await assert.rejects(() => generateWAMessageContent({
  text: 'Pick',
  interactiveRows: []
}, {}), /at least one row/);

await assert.rejects(() => generateWAMessageContent({
  text: 'Pick',
  interactiveRows: [{ type: 'nope', id: 'x', displayText: 'X' }]
}, {}), /supported CTA type/);

await assert.rejects(() => generateWAMessageContent({
  text: 'Pick',
  interactiveRows: [{ type: 'url', displayText: 'No url' }]
}, {}), /url must be a non-empty string/);

await assert.rejects(() => generateWAMessageContent({
  text: 'Pick',
  interactiveRows: [{ type: 'quick_reply', id: 'dup', displayText: 'One' }, { type: 'quick_reply', id: 'dup', displayText: 'Two' }]
}, {}), /duplicate interactive row id/);

await assert.rejects(() => generateWAMessageContent({
  text: '',
  interactiveRows: [{ type: 'quick_reply', id: 'ok', displayText: 'Ok' }]
}, {}), /require non-empty text/);

// CTA reply parsing
assert.deepEqual(getCtaReplyInfo({
  message: {
    interactiveResponseMessage: {
      body: { text: 'Track order' },
      nativeFlowResponseMessage: {
        name: 'quick_reply',
        paramsJson: JSON.stringify({ id: 'track', display_text: 'Track order' }),
        version: 1
      }
    }
  }
}), {
  type: 'quick_reply',
  id: 'track',
  displayText: 'Track order'
});

assert.deepEqual(getCtaReplyInfo({
  interactiveResponseMessage: {
    nativeFlowResponseMessage: {
      name: 'cta_url',
      paramsJson: JSON.stringify({ display_text: 'Open site', url: 'https://example.com/track' })
    }
  }
}), {
  type: 'cta_url',
  displayText: 'Open site',
  url: 'https://example.com/track'
});

assert.equal(getCtaReplyInfo({
  interactiveResponseMessage: {
    nativeFlowResponseMessage: {
      paramsJson: '{not-json'
    }
  }
}), undefined);

assert.equal(getCtaReplyInfo({ text: 'plain' }), undefined);

// Native list messages (sections/rows)
const listGenerated = await generateWAMessageContent({
  list: {
    title: 'Main Menu',
    description: 'Choose a department',
    buttonText: 'Open',
    footer: 'Support',
    sections: [
      {
        title: 'Sales',
        rows: [
          { id: 'sales_1', title: 'New order', description: 'Start an order' },
          { id: 'sales_2', title: 'Track order' }
        ]
      },
      {
        title: 'Support',
        rows: [{ id: 'help', title: 'Talk to a human' }]
      }
    ]
  }
}, {});
assert.equal(listGenerated.listMessage.title, 'Main Menu');
assert.equal(listGenerated.listMessage.description, 'Choose a department');
assert.equal(listGenerated.listMessage.buttonText, 'Open');
assert.equal(listGenerated.listMessage.footerText, 'Support');
assert.equal(listGenerated.listMessage.listType, proto.Message.ListMessage.ListType.SINGLE_SELECT);
assert.equal(listGenerated.listMessage.sections.length, 2);
assert.equal(listGenerated.listMessage.sections[0].title, 'Sales');
assert.equal(listGenerated.listMessage.sections[0].rows.length, 2);
assert.equal(listGenerated.listMessage.sections[0].rows[0].rowId, 'sales_1');
assert.equal(listGenerated.listMessage.sections[0].rows[0].title, 'New order');
assert.equal(listGenerated.listMessage.sections[0].rows[0].description, 'Start an order');
assert.equal(listGenerated.listMessage.sections[1].rows[0].rowId, 'help');
assert.ok(proto.Message.encode(listGenerated).finish().length > 0);

// Flat rows shorthand
const flatList = await generateWAMessageContent({
  list: {
    title: 'Flat Menu',
    rows: [{ id: 'one', title: 'One' }]
  }
}, {});
assert.equal(flatList.listMessage.sections.length, 1);
assert.equal(flatList.listMessage.sections[0].rows[0].rowId, 'one');
assert.equal(flatList.listMessage.buttonText, 'Menu');

await assert.rejects(() => generateWAMessageContent({
  list: { title: '', rows: [{ id: 'a', title: 'A' }] }
}, {}), /list.title must be a non-empty string/);

await assert.rejects(() => generateWAMessageContent({
  list: { title: 'Menu' }
}, {}), /at least one section/);

await assert.rejects(() => generateWAMessageContent({
  list: { title: 'Menu', rows: [{ id: 'a', title: 'A' }, { id: 'a', title: 'B' }] }
}, {}), /duplicate list row id/);

await assert.rejects(() => generateWAMessageContent({
  list: { title: 'Menu', rows: [{ id: 'a', title: '' }] }
}, {}), /title must be a non-empty string/);

// List reply parsing
assert.deepEqual(getListReplyInfo({
  message: {
    listResponseMessage: {
      title: 'Main Menu',
      description: 'Choose a department',
      listType: proto.Message.ListResponseMessage.ListType.SINGLE_SELECT,
      singleSelectReply: { selectedRowId: 'sales_1' }
    }
  }
}), {
  rowId: 'sales_1',
  title: 'Main Menu',
  description: 'Choose a department'
});

assert.deepEqual(getListReplyInfo({
  viewOnceMessage: {
    message: {
      listResponseMessage: {
        singleSelectReply: { selectedRowId: 'help' }
      }
    }
  }
}), {
  rowId: 'help',
  title: '',
  description: ''
});

assert.equal(getListReplyInfo({ text: 'plain' }), undefined);
assert.equal(getListReplyInfo({ listResponseMessage: {} }), undefined);

// An explicit list must win over a stray text/caption field
const listWithText = await generateWAMessageContent({
  text: 'ignored',
  list: { title: 'Wins', rows: [{ id: 'a', title: 'A' }] }
}, {});
assert.ok(listWithText.listMessage);
assert.equal(listWithText.listMessage.title, 'Wins');
assert.equal(listWithText.conversation, undefined);

// Reactions
const reaction = await generateWAMessageContent({
  react: {
    key: { remoteJid: '254700000000@s.whatsapp.net', id: 'ABC123', fromMe: false },
    text: '👍'
  }
}, {});
assert.equal(reaction.reactionMessage.text, '👍');
assert.equal(reaction.reactionMessage.key.id, 'ABC123');
assert.ok(reaction.reactionMessage.senderTimestampMs > 0);

const reactionRemoval = await generateWAMessageContent({
  react: { key: { remoteJid: '254700000000@s.whatsapp.net', id: 'ABC123' } }
}, {});
// removing a reaction sends no text at all
assert.equal(reactionRemoval.reactionMessage.text || '', '');
assert.equal(reactionRemoval.reactionMessage.key.id, 'ABC123');

// Message edits
const edited = await generateWAMessageContent({
  text: 'Updated text',
  edit: { remoteJid: '254700000000@s.whatsapp.net', id: 'ABC123', fromMe: true }
}, {});
assert.equal(edited.protocolMessage.type, proto.Message.ProtocolMessage.Type.MESSAGE_EDIT);
assert.equal(edited.protocolMessage.key.id, 'ABC123');
assert.equal(edited.protocolMessage.editedMessage.extendedTextMessage.text, 'Updated text');
assert.ok(edited.protocolMessage.timestampMs > 0);

// Polls
const poll = await generateWAMessageContent({
  poll: {
    name: 'Lunch?',
    values: ['Pizza', 'Sushi', 'Salad']
  }
}, {});
assert.equal(poll.pollCreationMessage.name, 'Lunch?');
assert.equal(poll.pollCreationMessage.options.length, 3);
assert.equal(poll.pollCreationMessage.options[0].optionName, 'Pizza');
assert.equal(poll.pollCreationMessage.selectableOptionsCount, 0);
assert.ok(poll.messageContextInfo.messageSecret);

const quizPoll = await generateWAMessageContent({
  poll: {
    name: '2 + 2?',
    values: ['3', '4'],
    selectableCount: 1,
    pollType: 'QUIZ',
    correctAnswer: '4'
  }
}, {});
assert.equal(quizPoll.pollCreationMessageV3.pollType, proto.Message.PollType.QUIZ);
assert.equal(quizPoll.pollCreationMessageV3.correctAnswer.optionName, '4');

await assert.rejects(() => generateWAMessageContent({
  poll: { name: 'Quiz', values: ['A', 'B'], selectableCount: 1, pollType: 'QUIZ' }
}, {}), /require poll.correctAnswer/);

await assert.rejects(() => generateWAMessageContent({
  poll: { name: 'Quiz', values: ['A', 'B'], selectableCount: 2, pollType: 'QUIZ', correctAnswer: 'A' }
}, {}), /only support a single selectable option/);

// Timed polls and add-option permission pass through to the protobuf
const timedPoll = await generateWAMessageContent({
  poll: {
    name: 'Meeting',
    values: ['Today', 'Tomorrow'],
    endTime: 1799999999,
    allowAddOption: true,
    hideParticipantName: true
  }
}, {});
// API takes unix seconds; the protobuf field is unix milliseconds
assert.equal(timedPoll.pollCreationMessage.endTime, 1799999999000);
assert.equal(timedPoll.pollCreationMessage.allowAddOption, true);
assert.equal(timedPoll.pollCreationMessage.hideParticipantName, true);

await assert.rejects(() => generateWAMessageContent({
  poll: { name: 'Meeting', values: ['Today', 'Tomorrow'], endTime: 1799999999000 }
}, {}), /unix seconds, not milliseconds/);

await assert.rejects(() => generateWAMessageContent({
  poll: { name: 'Meeting', values: ['Today', 'Tomorrow'], endTime: 1000000000 }
}, {}), /must be in the future/);

// Sticker reactions: stickerMessage + STICKER_ANNOTATION association
const testSticker = Buffer.concat([
  Buffer.from('RIFF', 'latin1'), Buffer.from([18, 0, 0, 0]), Buffer.from('WEBPVP8X', 'latin1'), Buffer.alloc(10)
]);
// The minimal fixture is enough for the media preparation mock and has a valid RIFF/WEBP signature.
const stickerReaction = await generateWAMessageContent({
  stickerReact: {
    key: { remoteJid: '123@g.us', fromMe: false, id: 'PARENT1', participant: '456@s.whatsapp.net' },
    sticker: testSticker
  }
}, {
  upload: async () => ({ mediaUrl: 'https://mock/media', directPath: 'mock-path' })
});
assert.ok(stickerReaction.stickerMessage, 'sticker reaction must carry a stickerMessage');
assert.equal(
  stickerReaction.messageContextInfo.messageAssociation.associationType,
  proto.MessageAssociation.AssociationType.STICKER_ANNOTATION
);
assert.equal(stickerReaction.messageContextInfo.messageAssociation.parentMessageKey.id, 'PARENT1');

await assert.rejects(() => generateWAMessageContent({
  stickerReact: { sticker: testSticker }
}, {}), /stickerReact needs the key/);

// Poll voting: encrypt/decrypt round trip with LID and phone-number addressing
const pollEncKey = new Uint8Array(32).fill(5);
const pollCtx = {
  pollCreatorJid: '222@lid',
  pollMsgId: '3EB0POLL',
  pollEncKey,
  voterJid: '111@lid'
};
const vote = {
  selectedOptions: [sha256(Buffer.from('Yes')), sha256(Buffer.from('Maybe'))]
};
const encryptedVote = encryptPollVote(vote, pollCtx);
assert.equal(encryptedVote.encIv.length, 12);
assert.deepEqual(decryptPollVote(encryptedVote, pollCtx).selectedOptions.map(o => Buffer.from(o)), vote.selectedOptions);
assert.throws(() => decryptPollVote(encryptedVote, {
  ...pollCtx,
  voterJid: '254700000000@s.whatsapp.net'
}));
const pnCtx = {
  ...pollCtx,
  pollCreatorJid: '254700000001@s.whatsapp.net',
  voterJid: '254700000000@s.whatsapp.net'
};
assert.deepEqual(decryptPollVote(encryptPollVote(vote, pnCtx), pnCtx).selectedOptions.map(o => Buffer.from(o)), vote.selectedOptions);
assert.notDeepEqual(encryptPollVote(vote, pollCtx).encIv, encryptPollVote(vote, pollCtx).encIv);

const pollVoteKey = {
  remoteJid: '222@lid',
  id: '3EB0POLL',
  fromMe: false
};
const generatedVote = await generateWAMessageContent({
  pollVote: {
    pollCreationMessageKey: pollVoteKey,
    pollEncKey,
    selectedOptions: ['Yes'],
    ...pollCtx
  }
}, {});
assert.deepEqual(generatedVote.pollUpdateMessage.pollCreationMessageKey, pollVoteKey);
assert.deepEqual(generatedVote.pollUpdateMessage.metadata, {});
assert.ok(generatedVote.pollUpdateMessage.senderTimestampMs > 0);
assert.deepEqual(decryptPollVote(generatedVote.pollUpdateMessage.vote, pollCtx).selectedOptions.map(o => Buffer.from(o)), [sha256(Buffer.from('Yes'))]);

const withdrawnVote = await generateWAMessageContent({
  pollVote: {
    pollCreationMessageKey: pollVoteKey,
    pollEncKey,
    selectedOptions: [],
    ...pollCtx
  }
}, {});
assert.deepEqual(decryptPollVote(withdrawnVote.pollUpdateMessage.vote, pollCtx).selectedOptions || [], []);

await assert.rejects(() => generateWAMessageContent({
  pollVote: {
    pollCreationMessageKey: { remoteJid: '222@lid', fromMe: false },
    pollEncKey,
    selectedOptions: ['Yes'],
    ...pollCtx
  }
}, {}), /must have an id/);
await assert.rejects(() => generateWAMessageContent({
  pollVote: {
    pollCreationMessageKey: pollVoteKey,
    pollEncKey,
    selectedOptions: ['Yes'],
    pollCreatorJid: '222:1@lid',
    voterJid: pollCtx.voterJid
  }
}, {}), /must be a JID without device/);
await assert.rejects(() => generateWAMessageContent({
  pollVote: {
    pollCreationMessageKey: pollVoteKey,
    pollEncKey,
    selectedOptions: ['Yes'],
    pollCreatorJid: pollCtx.pollCreatorJid,
    voterJid: '254700000000@s.whatsapp.net'
  }
}, {}), /same addressing mode/);

assert.equal(assertUserPresenceSubscriptionJid('12345@c.us'), '12345@s.whatsapp.net');
assert.equal(assertUserPresenceSubscriptionJid('12345@lid'), '12345@lid');
assert.throws(() => assertUserPresenceSubscriptionJid('12345@g.us'), /individual user JIDs/);
assert.throws(() => assertUserPresenceSubscriptionJid('12345@newsletter'), /individual user JIDs/);
assert.throws(() => assertUserPresenceSubscriptionJid('status@broadcast'), /individual user JIDs/);
assert.throws(() => assertUserPresenceSubscriptionJid('@s.whatsapp.net'), /individual user JIDs/);
assert.throws(() => assertUserPresenceSubscriptionJid('@lid'), /individual user JIDs/);
assert.throws(() => assertUserPresenceSubscriptionJid('x@evil@s.whatsapp.net'), /individual user JIDs/);
assert.throws(() => assertUserPresenceSubscriptionJid('123:4@s.whatsapp.net'), /individual user JIDs/);
assert.throws(() => assertUserPresenceSubscriptionJid('not-a-number@s.whatsapp.net'), /individual user JIDs/);

// Test button message with caption instead of text
const captionGenerated = await generateWAMessageContent({
  caption: 'Body Caption',
  buttons: [{ id: 'opt1', displayText: 'Option 1' }]
}, {});
assert.equal(captionGenerated.interactiveMessage.body.text, 'Body Caption');

// Test location button message
const locationButtons = await generateWAMessageContent({
  text: 'Select Location',
  location: { degreesLatitude: -1.2, degreesLongitude: 36.8, name: 'Nairobi' },
  buttons: [{ id: 'loc1', displayText: 'Select' }]
}, {});
assert.equal(locationButtons.interactiveMessage.body.text, 'Select Location');
assert.equal(locationButtons.interactiveMessage.header.hasMediaAttachment, true);
assert.equal(locationButtons.interactiveMessage.header.locationMessage.degreesLatitude, -1.2);

// Test image buttons (with mock image buffer)
const imageButtons = await generateWAMessageContent({
  caption: 'Image buttons',
  image: Buffer.from('mock-image-data'),
  buttons: [{ id: 'img1', displayText: 'Click Me' }]
}, {
  upload: async (filePath) => {
    return { mediaUrl: 'https://mock/media', directPath: 'mock-path' };
  }
});
assert.equal(imageButtons.interactiveMessage.body.text, 'Image buttons');
assert.equal(imageButtons.interactiveMessage.header.hasMediaAttachment, true);
assert.ok(imageButtons.interactiveMessage.header.imageMessage);

// Native media album parent and child association
const albumParentKey = {
  remoteJid: '254700000000@s.whatsapp.net',
  fromMe: true,
  id: 'ALBUM-PARENT'
};
const albumParent = await generateWAMessageContent({
  album: { expectedImageCount: 2, expectedVideoCount: 1 }
}, {});
assert.equal(albumParent.albumMessage.expectedImageCount, 2);
assert.equal(albumParent.albumMessage.expectedVideoCount, 1);
const albumChild = await generateWAMessageContent({
  image: Buffer.from('mock-album-image'),
  albumParentKey
}, {
  upload: async () => ({ mediaUrl: 'https://mock/media', directPath: 'mock-album-path' })
});
assert.equal(albumChild.messageContextInfo.messageAssociation.parentMessageKey.id, 'ALBUM-PARENT');
assert.equal(albumChild.messageContextInfo.messageAssociation.associationType, proto.MessageAssociation.AssociationType.MEDIA_ALBUM);

// Bot HTML rich responses
const htmlResponse = generateBotHtmlResponse('  <h1>Hello</h1>  ', {
  responseId: 'html-response-id',
  contextInfo: { stanzaId: 'quoted-message-id' }
});
const encodedHtmlResponse = htmlResponse.botForwardedMessage.message.richResponseMessage;
assert.equal(encodedHtmlResponse.messageType, 1);
assert.equal(encodedHtmlResponse.contextInfo.isForwarded, true);
assert.equal(encodedHtmlResponse.contextInfo.forwardingScore, 1);
assert.equal(encodedHtmlResponse.contextInfo.forwardOrigin, 4);
assert.deepEqual(encodedHtmlResponse.contextInfo.forwardedAiBotMessageInfo, { botJid: '0@bot' });
assert.equal(encodedHtmlResponse.contextInfo.stanzaId, 'quoted-message-id');
const decodedHtmlPayload = JSON.parse(Buffer.from(encodedHtmlResponse.unifiedResponse.data, 'base64').toString());
assert.deepEqual(decodedHtmlPayload, {
  __typename: 'GenAIUnifiedResponse',
  response_id: 'html-response-id',
  sections: [{
    __typename: 'GenAIUnifiedResponseSection',
    view_model: {
      __typename: 'GenAISingleLayoutViewModel',
      primitive: {
        __typename: 'GenAIaeacdsnwHtmlPrimitive',
        trusted_sources: [],
        payload: '<h1>Hello</h1>'
      }
    }
  }]
});
assert.ok(proto.Message.encode(generateWAMessageFromContent('254700000000@s.whatsapp.net', htmlResponse, {}).message).finish().length > 0);
assert.deepEqual(htmlResponse.messageContextInfo.deviceListMetadata, {});
assert.equal(htmlResponse.messageContextInfo.deviceListMetadataVersion, 2);
assert.equal(htmlResponse.messageContextInfo.botMetadata.botResponseId, 'html-response-id');
assert.equal(htmlResponse.messageContextInfo.botMetadata.messageDisclaimerText, 'Preview');
assert.deepEqual(htmlResponse.messageContextInfo.botMetadata.botRenderingConfigMetadata, BOT_HTML_RENDERING_CONFIG);
const noRenderConfig = generateBotHtmlResponse('<p>No cfg</p>', { botRenderingConfigMetadata: false });
assert.equal(noRenderConfig.messageContextInfo.botMetadata.botRenderingConfigMetadata, undefined);
assert.deepEqual(htmlResponse.messageContextInfo.botMetadata.pluginMetadata, {});
// Unicode must be escaped before base64 encoding so normal clients can parse it.
const unicodeHtmlResponse = generateBotHtmlResponse('<p>Olá 🦅 ✓</p>', { responseId: 'unicode-id' });
const unicodeRawData = Buffer.from(
  unicodeHtmlResponse.botForwardedMessage.message.richResponseMessage.unifiedResponse.data,
  'base64'
).toString();
assert.match(unicodeRawData, /^[\x00-\x7f]*$/);
assert.equal(JSON.parse(unicodeRawData).sections[0].view_model.primitive.payload, '<p>Olá 🦅 ✓</p>');
const customBotJidHtml = generateBotHtmlResponse('<p>Bot</p>', { botJid: '123456@bot' });
assert.deepEqual(customBotJidHtml.botForwardedMessage.message.richResponseMessage.contextInfo.forwardedAiBotMessageInfo, { botJid: '123456@bot' });
const noBotJidHtml = generateBotHtmlResponse('<p>No bot</p>', { botJid: false });
assert.equal(noBotJidHtml.botForwardedMessage.message.richResponseMessage.contextInfo.forwardedAiBotMessageInfo, undefined);
const legacyHtmlResponse = generateBotHtmlResponse('<p>Legacy</p>', { primitive: 'FOAHtmlPrimitiveDemoDONOTUSE' });
assert.deepEqual(legacyHtmlResponse.messageContextInfo.botMetadata.botRenderingConfigMetadata, BOT_HTML_RENDERING_CONFIG);
assert.equal(JSON.parse(Buffer.from(
  legacyHtmlResponse.botForwardedMessage.message.richResponseMessage.unifiedResponse.data,
  'base64'
).toString()).sections[0].view_model.primitive.__typename, 'FOAHtmlPrimitiveDemoDONOTUSE');
const trustedHtmlResponse = generateBotHtmlResponse({
  html: '<p>Trusted</p>',
  trustedSources: [' https://example.com/docs ', '', 7]
});
const trustedHtmlPayload = JSON.parse(Buffer.from(
  trustedHtmlResponse.botForwardedMessage.message.richResponseMessage.unifiedResponse.data,
  'base64'
).toString());
assert.deepEqual(trustedHtmlPayload.sections[0].view_model.primitive.trusted_sources, ['https://example.com/docs']);
const richHtmlResponse = generateBotHtmlResponse({
  title: 'Dashboard',
  trustedSources: ['https://default.example'],
  tabs: [
    { id: 'one', tab_header: 'One', html: '<p>One</p>', trustedSources: ['https://one.example'] },
    { title: 'Two', payload: '<p>Two</p>', url: 'https://two.example' }
  ]
});
const richHtmlMessage = richHtmlResponse.botForwardedMessage.message.richResponseMessage;
const richHtmlPayload = JSON.parse(Buffer.from(richHtmlMessage.unifiedResponse.data, 'base64').toString());
assert.equal(richHtmlPayload.sections[0].view_model.primitive.text, '> Dashboard');
assert.equal(richHtmlPayload.embedded_screens.length, 1);
assert.equal(richHtmlPayload.embedded_screens[0].title, 'Dashboard');
const richTabSheet = richHtmlPayload.embedded_screens[0].content[0];
assert.equal(richTabSheet.__typename, 'FOAIDNixelButtonSheets');
assert.equal(richTabSheet.tabs.length, 2);
assert.equal(richTabSheet.tabs[0].sections[0].view_model.primitive.__typename, 'GenAIaeacdsnwHtmlPrimitive');
assert.deepEqual(richTabSheet.tabs[0].sections[0].view_model.primitive.trusted_sources, ['https://one.example']);
assert.equal(richTabSheet.tabs[1].sections[0].view_model.primitive.url, 'https://two.example');
assert.equal(richTabSheet.tabs[1].tab_header, 'Two');
assert.equal(richHtmlMessage.submessages[0].messageText, '> Dashboard');
assert.equal(richHtmlResponse.messageContextInfo.botMetadata.messageDisclaimerText, 'Dashboard');
const generatedHtmlResponseId = JSON.parse(Buffer.from(
  generateBotHtmlResponse('<p>UUID</p>').botForwardedMessage.message.richResponseMessage.unifiedResponse.data,
  'base64'
).toString()).response_id;
assert.match(generatedHtmlResponseId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
assert.equal(generateBotHtmlResponse('<p>UUID</p>').messageContextInfo.botMetadata.botResponseId.length > 0, true);
assert.equal(htmlToPlainText('<style>.x{color:red}</style><h1>Hello&nbsp;world</h1><p>Line&nbsp;two &amp; more</p>'), 'Hello world\nLine two & more');
assert.equal(htmlToPlainText('<ul><li>One</li><li>Two</li></ul>'), '• One\n• Two');
assert.equal(htmlToPlainText('<p>Trim me</p>', { maxLength: 5 }), 'Trim…');
assert.equal(htmlToPlainText(''), '');
assert.equal(
  htmlToWhatsAppText('<h1>Title</h1><p><strong>Hello</strong> &amp; welcome</p><ul><li>One</li><li>Two</li></ul><a href="https://example.com">Open</a>'),
  '*Title*\n*Hello* & welcome\n\n• One\n• Two\n\nOpen (https://example.com)'
);
assert.equal(htmlToWhatsAppText('<script>alert(1)</script><p>Safe</p>'), 'Safe');
assert.equal(htmlToWhatsAppText('<img src="https://cdn.example/image.png">'), 'https://cdn.example/image.png');
assert.equal(htmlToWhatsAppText('<img src="https://cdn.example/image.png">', { keepMedia: 'drop' }), '');
const sanitizedMedia = stripUnverifiableMedia('<p>Card</p><img src="https://cdn.example/image.png"><img src="data:image/png;base64,abc">');
assert.deepEqual(sanitizedMedia.removed, ['https://cdn.example/image.png']);
assert.equal(sanitizedMedia.html, '<p>Card</p><img src="data:image/png;base64,abc">');
assert.deepEqual(extractRemoteMedia('<video poster="//cdn.example/poster.jpg"><source src="https://cdn.example/video.mp4"></video>'), [
  'https://cdn.example/poster.jpg',
  'https://cdn.example/video.mp4'
]);
assert.deepEqual(extractRemoteMediaFiles('<img src="//cdn.example/image.png"><div style="background:url(https://cdn.example/bg.png)"></div>'), [
  'https://cdn.example/image.png'
]);
await assert.rejects(downloadRemoteHtmlMedia('http://127.0.0.1/private.png'), /not public/);
await assert.rejects(downloadRemoteHtmlMedia('http://[::1]/private.png'), /not public/);
const sanitizedHtmlResponse = generateBotHtmlResponse('<p>Card</p><img src="https://cdn.example/image.png">');
const sanitizedHtmlPayload = JSON.parse(Buffer.from(
  sanitizedHtmlResponse.botForwardedMessage.message.richResponseMessage.unifiedResponse.data,
  'base64'
).toString());
assert.equal(sanitizedHtmlPayload.sections[0].view_model.primitive.payload, '<p>Card</p>');
assert.deepEqual(sanitizedHtmlResponse.unverifiableMedia, ['https://cdn.example/image.png']);
assert.equal(Object.keys(sanitizedHtmlResponse).includes('unverifiableMedia'), false);
assert.throws(() => generateBotHtmlResponse(' \n '), /non-empty HTML content/);
assert.throws(() => generateBotHtmlResponse({ tabs: [{ html: ' ' }] }), /non-empty HTML content/);

// Test socket connection properties and ping exports
const mockSock = makeWASocket({
  auth: {
    creds: {
      noiseKey: { public: new Uint8Array(32), private: new Uint8Array(32) },
      pairingEphemeralKeyPair: { public: new Uint8Array(32), private: new Uint8Array(32) },
      signedIdentityKey: { public: new Uint8Array(32), private: new Uint8Array(32) },
      signedPreKey: { keyId: 1, keyPair: { public: new Uint8Array(32), private: new Uint8Array(32) } },
      registrationId: 1,
      advSecretKey: 'abc',
      nextPreKeyId: 1,
      firstUnuploadedPreKeyId: 1,
      accountSettings: { unarchiveChats: false }
    },
    keys: {
      get: async () => ({}),
      set: async () => ({}),
      transaction: async (cb) => cb()
    }
  },
  logger: {
    info: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {},
    trace: () => {},
    child: function() { return this; }
  },
  jidAliases: {
    support: '+254700000001'
  }
});

assert.equal(mockSock.connectionState, 'connecting');
assert.equal(mockSock.isConnected, false);
assert.ok(typeof mockSock.waitForConnection === 'function');
assert.ok(typeof mockSock.onConnected === 'function');
assert.ok(typeof mockSock.waitForConnectionUpdate === 'function');
let onConnectedCalls = 0;
const unsubscribeConnected = mockSock.onConnected(() => {
  onConnectedCalls += 1;
});
assert.equal(typeof unsubscribeConnected, 'function');
unsubscribeConnected();
assert.ok(typeof mockSock.groupParticipantsAdd === 'function');
assert.ok(typeof mockSock.groupParticipantsRemove === 'function');
assert.ok(typeof mockSock.groupParticipantsPromote === 'function');
assert.ok(typeof mockSock.groupParticipantsDemote === 'function');
assert.ok(typeof mockSock.groupParticipantsApprove === 'function');
assert.ok(typeof mockSock.groupParticipantsReject === 'function');
assert.ok(typeof mockSock.groupGetInviteLink === 'function');
assert.ok(typeof mockSock.groupJoinInviteCode === 'function');
assert.ok(typeof mockSock.groupSetEphemeral === 'function');
assert.ok(typeof mockSock.groupSetMemberAddMode === 'function');
assert.ok(typeof mockSock.groupSetJoinApproval === 'function');
assert.ok(typeof mockSock.channelCreate === 'function');
assert.ok(typeof mockSock.channelFollow === 'function');
assert.ok(typeof mockSock.channelUpdateName === 'function');
assert.ok(typeof mockSock.channelFetchMessages === 'function');

// Test groupInvite / groupMessageV2 generation
const groupInviteGenerated = await generateWAMessageContent({
  groupInvite: {
    groupJid: '120363000000000000@g.us',
    inviteCode: 'ABCDEF123456',
    inviteExpiration: 1700000000,
    groupName: 'Test Group V2',
    caption: 'Join our group'
  }
}, {});
assert.equal(groupInviteGenerated.groupInviteMessage.groupJid, '120363000000000000@g.us');
assert.equal(groupInviteGenerated.groupInviteMessage.inviteCode, 'ABCDEF123456');
assert.equal(groupInviteGenerated.groupInviteMessage.groupName, 'Test Group V2');
assert.equal(groupInviteGenerated.groupInviteMessage.caption, 'Join our group');

// Test top-level forwarding and externalAdReply properties
const forwardedMsg = await generateWAMessageContent({
  text: 'Forwarded bot reply test',
  isForwarded: true,
  forwardingScore: 999,
  forwardedNewsletterMessageInfo: {
    newsletterJid: '120363322464215140@newsletter',
    newsletterName: 'EAGLE-BOTS'
  }
}, {});
assert.equal(forwardedMsg.extendedTextMessage.contextInfo.isForwarded, true);
assert.equal(forwardedMsg.extendedTextMessage.contextInfo.forwardingScore, 999);
assert.equal(forwardedMsg.extendedTextMessage.contextInfo.forwardedNewsletterMessageInfo.newsletterJid, '120363322464215140@newsletter');

// linkedText (experimental): Markdown links ride the bot-forwarded AI
// rich-response envelope so Android renders the label as blue clickable
// text; WhatsApp Web shows the raw Markdown.
const linkedMsg = await generateWAMessageContent({
  linkedText: 'Visit [Example](https://example.com) for more info'
}, {});
const linkedRich = linkedMsg.botForwardedMessage.message.richResponseMessage;
assert.equal(linkedRich.messageType, 1);
assert.equal(linkedRich.submessages.length, 1);
assert.equal(linkedRich.submessages[0].messageType, 2);
assert.equal(linkedRich.submessages[0].messageText, 'Visit [Example](https://example.com) for more info');
assert.equal(linkedRich.contextInfo.isForwarded, true);
assert.equal(linkedRich.contextInfo.forwardOrigin, 4);
assert.deepEqual(linkedRich.contextInfo.forwardedAiBotMessageInfo, { botJid: '867051314767696@bot' });
assert.throws(() => linkedTextToAIRichResponse('Visit Example for more info'), /Markdown link/);
assert.throws(() => linkedTextToAIRichResponse(''), /non-empty/);
await assert.rejects(() => generateWAMessageContent({ linkedText: 'no link here' }, {}), /Markdown link/);

// Test contact and fake contact helpers on socket
assert.ok(typeof mockSock.sendContact === 'function');
assert.ok(typeof mockSock.sendFakeContact === 'function');
assert.ok(typeof mockSock.createFakeContact === 'function');

// Test the new interaction/status/newsletter helpers on socket
assert.ok(typeof mockSock.sendReaction === 'function');
assert.ok(typeof mockSock.removeReaction === 'function');
assert.ok(typeof mockSock.editMessage === 'function');
assert.ok(typeof mockSock.sendList === 'function');
assert.ok(typeof mockSock.sendInteractiveRows === 'function');
assert.ok(typeof mockSock.sendStatus === 'function');
assert.ok(typeof mockSock.onViewOnceMessage === 'function');
assert.ok(typeof mockSock.sendNewsletterMessage === 'function');
assert.ok(typeof mockSock.sendChannelMessage === 'function');
assert.ok(typeof mockSock.sendMetaAIMessage === 'function');
assert.ok(typeof mockSock.addMetaAIToGroup === 'function');
assert.ok(typeof mockSock.removeMetaAIFromGroup === 'function');
assert.ok(typeof mockSock.isMetaAIInGroup === 'function');
assert.equal(META_AI_BOT_JID, '867051314767696@bot');
assert.ok(typeof mockSock.sendGroupMessage === 'function');
assert.ok(typeof mockSock.sendHtml === 'function');
assert.ok(typeof mockSock.sendBotHtml === 'function');
assert.ok(typeof mockSock.sendRichHtml === 'function');
assert.ok(typeof mockSock.sendRichHtmlMessage === 'function');
assert.ok(typeof mockSock.getLinkedDevices === 'function');

// Newsletter send must reject non-newsletter JIDs
await assert.rejects(() => mockSock.sendNewsletterMessage('254700000000@s.whatsapp.net', { text: 'hi' }), /@newsletter JID/);
await assert.rejects(() => mockSock.sendChannelMessage('254700000000@s.whatsapp.net', { text: 'hi' }), /@newsletter JID/);
await assert.rejects(() => mockSock.sendMetaAIMessage('254700000000@s.whatsapp.net', { text: 'hi' }), /Meta AI @bot JID/);
// Meta AI group helpers reject non-group JIDs before any query is sent
await assert.rejects(() => mockSock.addMetaAIToGroup('254700000000@s.whatsapp.net'), /group jid/);
await assert.rejects(() => mockSock.removeMetaAIFromGroup('254700000000@s.whatsapp.net'), /group jid/);
await assert.rejects(() => mockSock.isMetaAIInGroup('254700000000@s.whatsapp.net'), /group jid/);
await assert.rejects(() => mockSock.sendGroupMessage('254700000000@s.whatsapp.net', { text: 'hi' }), /@g.us JID/);
assert.throws(() => mockSock.onViewOnceMessage(), /requires a callback/);
const detectedViewOnce = [];
const unsubscribeViewOnce = mockSock.onViewOnceMessage(metadata => detectedViewOnce.push(metadata));
mockSock.ev.emit('messages.upsert', {
  type: 'notify',
  messages: [
    {
      key: { remoteJid: '254700000001@s.whatsapp.net', id: 'VO1', fromMe: false },
      messageTimestamp: 123,
      message: { ephemeralMessage: { message: { viewOnceMessageV2: { message: { imageMessage: {} } } } } }
    },
    {
      key: { remoteJid: '254700000002@s.whatsapp.net', id: 'VO2', fromMe: true },
      message: { viewOnceMessage: { message: { videoMessage: {} } } }
    },
    {
      key: { remoteJid: '254700000003@s.whatsapp.net', id: 'NORMAL', fromMe: false },
      message: { conversation: 'not view once' }
    },
    {
      key: { remoteJid: '254700000004@s.whatsapp.net', id: 'VO3', fromMe: false },
      message: { imageMessage: { viewOnce: true } }
    }
  ]
});
mockSock.ev.flush();
// The listener also receives the full message, a download() helper, and
// isText/text fields (WhatsApp now ships text as view-once too).
assert.deepEqual(detectedViewOnce.map(({ message, download, isText, text, ...rest }) => rest), [
  {
    chatJid: '254700000001@s.whatsapp.net',
    participant: undefined,
    messageId: 'VO1',
    timestamp: 123,
    mediaType: 'imageMessage'
  },
  {
    chatJid: '254700000004@s.whatsapp.net',
    participant: undefined,
    messageId: 'VO3',
    timestamp: undefined,
    mediaType: 'imageMessage'
  }
]);
unsubscribeViewOnce();
mockSock.ev.emit('messages.upsert', {
  type: 'notify',
  messages: [{
    key: { remoteJid: '254700000005@s.whatsapp.net', id: 'VO4', fromMe: false },
    message: { viewOnceMessage: { message: { videoMessage: {} } } }
  }]
});
mockSock.ev.flush();
assert.equal(detectedViewOnce.length, 2);
await assert.rejects(() => mockSock.sendHtml('254700000000@s.whatsapp.net', '  '), /non-empty HTML content/);
await assert.rejects(() => mockSock.sendRichHtml('254700000000@s.whatsapp.net', '  '), /non-empty HTML content/);

// Standard HTML delivery should never require a network connection or rich relay
// when the underlying native message sender is stubbed.
const htmlSocket = makeMessagesSocket({
  ...DEFAULT_CONNECTION_CONFIG,
  auth: mockSock.authState,
  versionReady: new Promise(() => {})
});
try {
  const sent = [];
  const chat = '254700000000@s.whatsapp.net';
  const quoted = { key: { id: 'original', remoteJid: chat } };
  htmlSocket.sendMessage = async (jid, content, options) => {
    const message = { key: { id: String(sent.length + 1), remoteJid: jid }, content, options };
    sent.push(message);
    return message;
  };
  const delivered = await htmlSocket.sendHtml(chat, '<h1>Ready</h1><a href="https://example.com">Open</a>', {
    textOnly: true,
    quoted
  });
  assert.strictEqual(delivered, sent[0]);
  assert.deepEqual(sent[0].content, { text: '*Ready*\nOpen (https://example.com)' });
  assert.deepEqual(sent[0].options, { quoted });

  await htmlSocket.sendRichHtml(chat, {
    textOnly: true,
    tabs: [{ html: '<p>First tab</p>' }, { html: '<p>Second tab</p>' }]
  });
  assert.deepEqual(sent[1].content, { text: 'First tab\n\nSecond tab' });

  await htmlSocket.sendBotHtml(chat, '<img src="https://example.com/media.png">', {
    textOnly: true,
    resolveMedia: false
  });
  assert.match(sent[2].content.text, /https:\/\/example\.com\/media\.png/);
  assert.equal(sent.length, 3);
  await assert.rejects(() => htmlSocket.sendHtml(chat, '  ', { textOnly: true }), /require text or media/);
} finally {
  await htmlSocket.end();
}

// Reaction send must reject bad input
await assert.rejects(() => mockSock.sendReaction('254700000000@s.whatsapp.net', undefined, '👍'), /requires a message key/);
await assert.rejects(() => mockSock.sendReaction('254700000000@s.whatsapp.net', { id: 'A' }, 5), /must be a string/);
await assert.rejects(() => mockSock.editMessage('254700000000@s.whatsapp.net', undefined, { text: 'x' }), /requires the key/);
await assert.rejects(() => mockSock.editMessage('254700000000@s.whatsapp.net', { id: 'A' }, null), /requires new message content/);

// Test createFakeContact utility
const fakeContact = createFakeContact({
  name: 'chiethaa',
  number: '254700000000'
});
assert.equal(fakeContact.key.fromMe, false);
assert.equal(fakeContact.key.participant, '0@s.whatsapp.net');
assert.equal(fakeContact.key.remoteJid, 'status@broadcast');
assert.ok(typeof fakeContact.key.id === 'string' && fakeContact.key.id.length > 0);
assert.equal(fakeContact.message.contactMessage.displayName, 'chiethaa');
assert.ok(fakeContact.message.contactMessage.vcard.includes('FN:chiethaa'));
assert.ok(fakeContact.message.contactMessage.vcard.includes('waid=254700000000:254700000000'));
assert.ok(fakeContact.message.contactMessage.vcard.includes('item1.X-ABLabel:Ponsel'));

// Test quoting with user's exact snippet structure (without key.id)
const chiethaa = 'chiethaa';
const sender = '254700000000@s.whatsapp.net';
const userContactMessage = {
  key: { fromMe: false, participant: '0@s.whatsapp.net', remoteJid: 'status@broadcast' },
  message: {
    contactMessage: {
      displayName: chiethaa,
      vcard: `BEGIN:VCARD\nVERSION:3.0\nN:;${chiethaa};;;;\nFN:${chiethaa}\nitem1.TEL;waid=${sender?.split('@')[0] ?? 'unknown'}:${sender?.split('@')[0] ?? 'unknown'}\nitem1.X-ABLabel:Ponsel\nEND:VCARD`
    }
  }
};

const quotedFake = await generateWAMessage('254700000001@s.whatsapp.net', {
  text: 'Quoted bot reply'
}, {
  userJid: '254700000000@s.whatsapp.net',
  quoted: userContactMessage
});
const quotedCtx = quotedFake.message.extendedTextMessage.contextInfo;
assert.equal(quotedCtx.participant, '0@s.whatsapp.net');
assert.equal(quotedCtx.remoteJid, 'status@broadcast');
assert.equal(quotedCtx.stanzaId, undefined, 'id-less quoted keys must not fabricate a stanzaId');
assert.equal(quotedCtx.quotedMessage.contactMessage.displayName, 'chiethaa');

// Test sending userContactMessage directly as message content
const unwrappedContactMsg = await generateWAMessageContent(userContactMessage, {});
assert.equal(unwrappedContactMsg.contactMessage.displayName, 'chiethaa');
assert.ok(unwrappedContactMsg.contactMessage.vcard.includes('FN:chiethaa'));

// Test sending single contact via { contact: ... }
const singleContactMsg = await generateWAMessageContent({
  contact: {
    name: 'chiethaa',
    number: '254700000000'
  }
}, {});
assert.equal(singleContactMsg.contactMessage.displayName, 'chiethaa');
assert.ok(singleContactMsg.contactMessage.vcard.includes('FN:chiethaa'));

// Test sending multiple contacts via { contacts: [...] }
const multiContactsMsg = await generateWAMessageContent({
  contacts: [
    { name: 'One', number: '254700000001' },
    { name: 'Two', number: '254700000002' }
  ]
}, {});
assert.equal(multiContactsMsg.contactsArrayMessage.contacts.length, 2);

// Clean up/close socket connection so it doesn't keep the event loop open
mockSock.end(new Error('Test cleanup'));

const viewOnceMessage = await generateWAMessageContent({
  image: Buffer.from('fake-image'),
  viewOnce: true
}, {
  upload: async () => ({
    mediaUrl: 'https://mmg.whatsapp.net/fake',
    directPath: '/v/t62.7118-24/fake.enc',
    encFilehash: Buffer.from('enc'),
    filehash: Buffer.from('hash'),
    fileLength: 10
  })
});
assert.ok(viewOnceMessage.viewOnceMessage?.message?.imageMessage);
assert.equal(typeof mockSock.downloadViewOnce, 'function');
assert.equal(typeof mockSock.checkNumber, 'function');
assert.equal(typeof mockSock.blockContact, 'function');
assert.equal(typeof mockSock.unblockContact, 'function');
assert.equal(typeof mockSock.pinChat, 'function');
assert.equal(typeof mockSock.archiveChat, 'function');
assert.equal(typeof mockSock.unarchiveChat, 'function');
assert.equal(typeof mockSock.muteChat, 'function');
assert.equal(typeof mockSock.unmuteChat, 'function');
assert.equal(typeof mockSock.markChatRead, 'function');
assert.equal(typeof mockSock.markChatUnread, 'function');
assert.equal(typeof mockSock.clearChat, 'function');
assert.equal(typeof mockSock.deleteChat, 'function');
assert.equal(typeof mockSock.setAppTheme, 'function');
assert.equal(typeof mockSock.setChatTheme, 'function');
assert.equal(typeof mockSock.clearChatTheme, 'function');
assert.equal(typeof mockSock.setChatWallpaper, 'function');
assert.equal(typeof mockSock.clearChatWallpaper, 'function');
assert.throws(() => mockSock.setAppTheme('blue'), /Theme must be/);
assert.throws(() => mockSock.setChatWallpaper('254700000000@s.whatsapp.net', -1), /wallpaperId/);
const closeFriendsStatus = await generateWAMessageContent({
  text: 'Close friends only',
  contextInfo: {
    statusAudienceMetadata: { audienceType: 1 }
  }
}, {});
assert.equal(closeFriendsStatus.extendedTextMessage.contextInfo.statusAudienceMetadata.audienceType, 1);

const chatTheme = await generateWAMessageContent({
  chatTheme: {
    chatThemeId: 'Royal-Blue',
    animatedWallpaper: { id: 'wallpaper-1', dimLevel: 0.25 }
  }
}, {});
assert.equal(chatTheme.protocolMessage.type, proto.Message.ProtocolMessage.Type.CHAT_THEME_SETTING);
assert.equal(chatTheme.protocolMessage.chatThemeSetting.colorSchemeId, 'Royal-Blue@Tonal');
assert.equal(chatTheme.protocolMessage.chatThemeSetting.animatedWallpaper.animatedWallpaperId, 'wallpaper-1');
const decodedTheme = proto.Message.decode(proto.Message.encode(proto.Message.create(chatTheme)).finish());
assert.equal(decodedTheme.protocolMessage.chatThemeSetting.animatedWallpaper.animatedWallpaperId, 'wallpaper-1');

const solidTheme = await generateWAMessageContent({
  chatTheme: {
    solidColor: {
      colorLight: '#FFFFFFFF',
      colorDark: 0xff101010,
      doodleColorLight: '#FFCCE8FF',
      isDoodleEnabled: true
    }
  }
}, {});
assert.equal(solidTheme.protocolMessage.chatThemeSetting.solidColor.backgroundLightArgb, 0xffffffff);
assert.equal(solidTheme.protocolMessage.chatThemeSetting.solidColor.backgroundDarkArgb, 0xff101010);
assert.equal(solidTheme.protocolMessage.chatThemeSetting.solidColor.doodleLightArgb, 0xffcce8ff);
assert.equal(solidTheme.protocolMessage.chatThemeSetting.solidColor.isDoodleEnabled, true);


const noopLogger = {
  fatal() {}, error() {}, warn() {}, info() {}, debug() {}, trace() {},
  child() { return noopLogger; }
};
const fakeInnerSocket = {
  ev: new EventEmitter(),
  connectionState: 'open',
  ping: async () => true,
  end: async () => {},
  getConnectionHealth: () => ({ uptimeMs: 1 })
};
const wrapperSocket = makeReconnectableSocket({
  logger: noopLogger,
  socketFactory: () => fakeInnerSocket,
  defaultQueryTimeoutMs: 1000,
  shouldReconnect: () => false
});
const customDownloader = async () => Buffer.from('custom-download');
wrapperSocket.downloadMediaMessage = customDownloader;
assert.equal(wrapperSocket.downloadMediaMessage, customDownloader);
assert.deepEqual(await wrapperSocket.downloadMediaMessage(), Buffer.from('custom-download'));
assert.equal(wrapperSocket.connectionState, 'open');
assert.equal(wrapperSocket.isConnected, true);
assert.equal(await wrapperSocket.ping(), true);
let wrapperConnected = false;
const offWrapperConnected = wrapperSocket.onConnected(() => { wrapperConnected = true; });
await Promise.resolve();
assert.equal(wrapperConnected, true);
offWrapperConnected();
await wrapperSocket.end();

const communityNode = {
  tag: 'community',
  attrs: { id: '1234567890', subject: 'Test Community', creation: '1700000000', creator: '15551234567@s.whatsapp.net' },
  content: [
    { tag: 'participant', attrs: { jid: '15551234567@s.whatsapp.net', type: 'admin' } },
    { tag: 'description', attrs: { id: 'desc1' }, content: [{ tag: 'body', attrs: {}, content: Buffer.from('hello') }] }
  ]
};
const communityMeta = extractCommunityMetadata({ tag: 'iq', attrs: {}, content: [communityNode] });
assert.equal(communityMeta.id, '1234567890@g.us');
assert.equal(communityMeta.subject, 'Test Community');
assert.equal(communityMeta.owner, '15551234567@s.whatsapp.net');
assert.equal(communityMeta.desc, 'hello');
assert.equal(communityMeta.participants.length, 1);

const groupNode = {
  tag: 'group',
  attrs: { id: '0987654321', subject: 'Test Group', creation: '1700000001' },
  content: [
    { tag: 'participant', attrs: { jid: '15550001111@s.whatsapp.net' } }
  ]
};
const groupMeta = extractCommunityMetadata({ tag: 'iq', attrs: {}, content: [groupNode] });
assert.equal(groupMeta.id, '0987654321@g.us');
assert.equal(groupMeta.subject, 'Test Group');

assert.equal(normalizePhoneNumber('+254 700 000 001'), '254700000001');
assert.equal(normalizeJid('+254 700 000 001'), '254700000001@s.whatsapp.net');
assert.equal(normalizePairingCode('abcd-efgh'), 'ABCDEFGH');
assert.equal(normalizeGroupJid('120363000000000000'), '120363000000000000@g.us');
assert.equal(normalizeNewsletterJid('120363322464215140'), '120363322464215140@newsletter');

const wrapped = { ephemeralMessage: { message: { conversation: 'hello' } } };
const unwrapped = normalizeMessageContent(wrapped);
assert.equal(unwrapped.conversation, 'hello');
assert.equal(getContentType(unwrapped), 'conversation');

const statusKey = { remoteJid: STATUS_JID, id: 'STATUS1', participant: '111222333@lid', participantAlt: '254700000001@s.whatsapp.net', fromMe: false };
const statusMessage = { key: statusKey, message: { imageMessage: { mimetype: 'image/jpeg' } } };
assert.equal(isViewableStatus(statusMessage), true);
assert.equal(isViewableStatus({ key: { remoteJid: '254700000001@s.whatsapp.net', id: 'X1' }, message: { imageMessage: {} } }), false);
assert.equal(isViewableStatus({ key: statusKey, message: { reactionMessage: { text: 'x' } } }), false);
assert.equal(getPreferredStatusParticipant(statusKey), '254700000001@s.whatsapp.net');

const fakeStatusSock = {
  user: { id: '254799999999@s.whatsapp.net', lid: '999888777@lid' },
  receipts: [],
  signalRepository: {
    lidMapping: {
      getPNForLID: async lid => (lid === '111222333@lid' ? '254700000001@s.whatsapp.net' : null)
    }
  },
  sendReceipt: async (...args) => { fakeStatusSock.receipts.push(args); }
};
assert.equal(isOwnStatus(fakeStatusSock, { participant: '999888777@lid' }), true);
assert.equal(isOwnStatus(fakeStatusSock, { participant: statusKey.participant }), false);
assert.equal(await resolveStatusParticipant(fakeStatusSock, { participant: '111222333@lid' }), '254700000001@s.whatsapp.net');

const statusBatch = [
  statusMessage,
  { key: { remoteJid: STATUS_JID, id: 'STATUS2', participant: '111222333@lid', fromMe: false }, message: { videoMessage: { mimetype: 'video/mp4' } } },
  { key: { remoteJid: STATUS_JID, id: 'STATUS3', participant: '999888777@lid', fromMe: false }, message: { imageMessage: {} } },
  { key: { remoteJid: STATUS_JID, id: 'STATUS4', participant: '111222333@lid', fromMe: false }, message: { reactionMessage: { text: 'x' } } }
];
const statusResult = await markStatusesRead(fakeStatusSock, statusBatch);
assert.equal(statusResult.count, 2);
assert.equal(fakeStatusSock.receipts.length, 2);
assert.ok(fakeStatusSock.receipts.every(([jid, participant, ids, type]) => jid === STATUS_JID && participant === '254700000001@s.whatsapp.net' && ids.length === 1 && type === 'read'));
assert.equal(await markStatusRead(fakeStatusSock, { key: { remoteJid: '254700000001@s.whatsapp.net', id: 'X2' }, message: { imageMessage: {} } }), false);

const authDir = await mkdtemp(join(tmpdir(), 'baileys-auth-'));
try {
  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  state.creds.me = { id: '15551234567@s.whatsapp.net', name: 'Test' };
  await saveCreds();
  const reopened = await useMultiFileAuthState(authDir);
  assert.equal(reopened.state.creds.me.id, '15551234567@s.whatsapp.net');
  assert.equal(reopened.state.creds.me.name, 'Test');
} finally {
  await rm(authDir, { recursive: true, force: true });
}

// Sticker packs: publisher is required, stickers must be WebP (converted
// only when sharp is installed), and the pack uploads as an encrypted ZIP
// under the sticker-pack media type. These buffers carry only the format
// magic, so the assertions hold with or without sharp/jimp installed.
const fakeWebp = fill => Buffer.concat([
  Buffer.from('RIFF'), Buffer.from([16, 0, 0, 0]), Buffer.from('WEBP'), Buffer.alloc(16, fill)
]);
const fakeAnimatedWebp = Buffer.concat([
  Buffer.from('RIFF'), Buffer.from([22, 0, 0, 0]), Buffer.from('WEBPVP8X'),
  Buffer.from([10, 0, 0, 0, 0x02, 0, 0, 0]), Buffer.alloc(6, 7)
]);
const fakePngCover = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==', 'base64');
const packUploads = [];
const packOptions = {
  jid: '254700000001@s.whatsapp.net',
  upload: async (filePath, { mediaType }) => {
    packUploads.push({ mediaType, enc: await readFile(filePath) });
    return { mediaUrl: 'https://mock/media', directPath: `/v/t62.${mediaType}/0.enc` };
  }
};
const stickerPackContent = await generateWAMessageContent({
  stickerPack: {
    name: 'Colors',
    publisher: 'Eagle',
    description: 'Solid colors',
    packId: 'colors-pack',
    cover: fakePngCover,
    stickers: [
      { data: fakeWebp(1), emojis: ['red'], accessibilityLabel: 'red square' },
      { data: fakeAnimatedWebp }
    ]
  }
}, packOptions);
const sentPack = stickerPackContent.stickerPackMessage;
assert.equal(sentPack.stickerPackId, 'colors-pack');
assert.equal(sentPack.name, 'Colors');
assert.equal(sentPack.publisher, 'Eagle');
assert.equal(sentPack.packDescription, 'Solid colors');
assert.equal(sentPack.trayIconFileName, 'colors-pack.png');
assert.equal(sentPack.directPath, '/v/t62.sticker-pack/0.enc');
assert.ok(Number(sentPack.stickerPackSize) > 0);
assert.equal(sentPack.stickers.length, 2);
assert.match(sentPack.stickers[0].fileName, /\.webp$/);
assert.equal(sentPack.stickers[0].isAnimated, false);
assert.deepEqual(sentPack.stickers[0].emojis, ['red']);
assert.equal(sentPack.stickers[0].accessibilityLabel, 'red square');
assert.equal(sentPack.stickers[0].mimetype, 'image/webp');
assert.equal(sentPack.stickers[1].isAnimated, true);
assert.equal(packUploads[0].mediaType, 'sticker-pack');
assert.ok(packUploads[0].enc.length > 0);
assert.ok(proto.Message.encode(stickerPackContent).finish().length > 0);

const basePack = () => ({ name: 'N', publisher: 'P', cover: fakePngCover, stickers: [{ data: fakeWebp(2) }] });
await assert.rejects(() => prepareStickerPackMessage({ ...basePack(), publisher: '' }, packOptions), /needs a publisher/);
await assert.rejects(() => prepareStickerPackMessage({ ...basePack(), publisher: undefined }, packOptions), /needs a publisher/);
await assert.rejects(() => prepareStickerPackMessage({ ...basePack(), name: ' ' }, packOptions), /needs a name/);
await assert.rejects(() => prepareStickerPackMessage({ ...basePack(), cover: undefined }, packOptions), /needs a cover/);
await assert.rejects(() => prepareStickerPackMessage({ ...basePack(), stickers: [] }, packOptions), /at least one sticker/);
await assert.rejects(
  () => prepareStickerPackMessage({ ...basePack(), stickers: Array.from({ length: MAX_STICKERS_PER_PACK + 1 }, () => ({ data: fakeWebp(3) })) }, packOptions),
  /at most 60 stickers/
);
await assert.rejects(
  () => prepareStickerPackMessage({ ...basePack(), stickers: [{ data: fakeWebp(4), emojis: Array.from({ length: 181 }, () => 'x') }] }, packOptions),
  /at most 180 emojis/
);
await assert.rejects(
  () => prepareStickerPackMessage({ ...basePack(), stickers: [{ data: fakeWebp(5) }, { data: fakeWebp(5) }] }, packOptions),
  /same image/
);
await assert.rejects(() => prepareStickerPackMessage({ ...basePack(), packId: '../x' }, packOptions), /packId/);
await assert.rejects(
  () => prepareStickerPackMessage(basePack(), { ...packOptions, jid: '123@newsletter' }),
  /cannot be sent to channels/
);
// a renamed non-WebP sticker never uploads as-is: without sharp it is
// rejected as not WebP, with sharp the unreadable image is rejected
await assert.rejects(
  () => prepareStickerPackMessage({ ...basePack(), stickers: [{ data: Buffer.from('not an image at all') }] }, packOptions),
  /not a WebP image|could not be read as an image/
);
const oversizeWebp = Buffer.concat([fakeWebp(6).subarray(0, 12), Buffer.alloc(1024 * 1024)]);
await assert.rejects(
  () => prepareStickerPackMessage({ ...basePack(), stickers: [{ data: oversizeWebp }] }, packOptions),
  /at most 1 MB|over 1048576 bytes/
);
assert.throws(
  () => buildStoredZip([{ name: 'a', data: Buffer.from('1') }, { name: 'a', data: Buffer.from('2') }]),
  /duplicate ZIP entry/
);
assert.equal(buildStoredZip([{ name: 'x', data: Buffer.from('123456789') }]).readUInt32LE(14), 0xcbf43926);

// Limited-time offer: an explicit offer stays unwrapped and a cta_copy
// duplicating its code is dropped (double-spec unwrap); a plain cta_copy
// row is left untouched.
const offerRows = await generateWAMessageContent({
  text: 'Sale ends soon',
  limitedTimeOffer: { text: '10% off', url: 'https://example.com/sale', copyCode: 'EAGLE10', expirationTime: 1893456000 },
  interactiveRows: [
    { type: 'copy', displayText: 'Copy code', couponCode: 'EAGLE10' },
    { type: 'copy', displayText: 'Copy other', couponCode: 'OTHER' },
    { type: 'quick_reply', id: 'shop', displayText: 'Shop' }
  ]
}, {});
const offerFlow = offerRows.interactiveMessage.nativeFlowMessage;
assert.deepEqual(JSON.parse(offerFlow.messageParamsJson), {
  limited_time_offer: { text: '10% off', url: 'https://example.com/sale', copy_code: 'EAGLE10', expiration_time: 1893456000 }
});
assert.deepEqual(offerFlow.buttons.map(button => button.name), ['cta_copy', 'quick_reply']);
assert.equal(JSON.parse(offerFlow.buttons[0].buttonParamsJson).coupon_code, 'OTHER');
assert.ok(proto.Message.encode(offerRows).finish().length > 0);

const rawOfferParams = JSON.stringify({ limited_time_offer: { text: 'Raw offer', copy_code: 'RAW1' }, custom: true });
const rawOfferRows = await generateWAMessageContent({
  text: 'Raw offer',
  messageParamsJson: rawOfferParams,
  interactiveRows: [
    { name: 'cta_copy', buttonParamsJson: JSON.stringify({ display_text: 'Copy', copy_code: 'RAW1' }) },
    { type: 'quick_reply', id: 'ok', displayText: 'Ok' }
  ]
}, {});
assert.equal(rawOfferRows.interactiveMessage.nativeFlowMessage.messageParamsJson, rawOfferParams);
assert.deepEqual(
  rawOfferRows.interactiveMessage.nativeFlowMessage.buttons.map(button => button.name),
  ['quick_reply']
);

const plainCopyRows = await generateWAMessageContent({
  text: 'Copy this',
  interactiveRows: [{ type: 'copy', displayText: 'Copy code', couponCode: 'PLAIN1' }]
}, {});
assert.equal(plainCopyRows.interactiveMessage.nativeFlowMessage.messageParamsJson, undefined);
assert.equal(plainCopyRows.interactiveMessage.nativeFlowMessage.buttons[0].name, 'cta_copy');

const emptyParamsRows = await generateWAMessageContent({
  text: 'No params',
  messageParamsJson: '{}',
  interactiveRows: [{ type: 'quick_reply', id: 'ok', displayText: 'Ok' }]
}, {});
assert.equal(emptyParamsRows.interactiveMessage.nativeFlowMessage.messageParamsJson, undefined);

await assert.rejects(() => generateWAMessageContent({
  text: 'Bad offer',
  limitedTimeOffer: { copyCode: 'X' },
  interactiveRows: [{ type: 'quick_reply', id: 'ok', displayText: 'Ok' }]
}, {}), /limitedTimeOffer\.text/);



// Profile About dual-write: MEX xwa2_update_text_status first, then legacy IQ
const mexResultNode = payload => ({
  tag: 'iq',
  attrs: {},
  content: [{ tag: 'result', attrs: {}, content: Buffer.from(JSON.stringify(payload)) }]
});
const profileQueries = [];
await dualWriteProfileStatus('Listening to music', {
  generateMessageTag: () => 'mex-tag',
  logger: { warn() {} },
  query: async node => {
    profileQueries.push(node);
    return profileQueries.length === 1
      ? mexResultNode({ data: { xwa2_update_text_status: { result: 'SUCCESS' } } })
      : { tag: 'iq', attrs: {}, content: [] };
  }
});
assert.equal(profileQueries.length, 2);
assert.equal(profileQueries[0].attrs.xmlns, 'w:mex');
assert.equal(profileQueries[0].content[0].attrs.query_id, '9152604461510864');
assert.deepEqual(JSON.parse(profileQueries[0].content[0].content.toString()), {
  variables: { input: { text: 'Listening to music', ephemeral_duration_sec: -1 } }
});
assert.equal(profileQueries[1].attrs.xmlns, 'status');
assert.equal(profileQueries[1].content[0].content.toString(), 'Listening to music');

// Clearing the About sends text: null with a zero duration, then legacy ''
const clearQueries = [];
await dualWriteProfileStatus('', {
  generateMessageTag: () => 'mex-tag',
  logger: { warn() {} },
  query: async node => {
    clearQueries.push(node);
    return clearQueries.length === 1
      ? mexResultNode({ data: { xwa2_update_text_status: { result: 'SUCCESS' } } })
      : { tag: 'iq', attrs: {}, content: [] };
  }
});
assert.deepEqual(JSON.parse(clearQueries[0].content[0].content.toString()), {
  variables: { input: { text: null, ephemeral_duration_sec: 0 } }
});
assert.equal(clearQueries[1].content[0].content.toString(), '');

// A gating MEX failure falls through to the legacy write alone
const gatedQueries = [];
await dualWriteProfileStatus('Hello', {
  generateMessageTag: () => 'mex-tag',
  logger: { warn() {} },
  query: async node => {
    gatedQueries.push(node);
    return gatedQueries.length === 1
      ? mexResultNode({ errors: [{ message: 'not eligible', extensions: { error_code: 403 } }] })
      : { tag: 'iq', attrs: {}, content: [] };
  }
});
assert.equal(gatedQueries.length, 2);
assert.equal(gatedQueries[1].attrs.xmlns, 'status');

// A real MEX failure throws without writing legacy
const failedQueries = [];
await assert.rejects(() => dualWriteProfileStatus('Hello', {
  generateMessageTag: () => 'mex-tag',
  logger: { warn() {} },
  query: async node => {
    failedQueries.push(node);
    return mexResultNode({ errors: [{ message: 'bad text', extensions: { error_code: 400 } }] });
  }
}), /bad text/);
assert.equal(failedQueries.length, 1);
assert.equal(isTextStatusGatingError({ output: { statusCode: 403 }, message: 'x' }), true);
assert.equal(isTextStatusGatingError({ output: { statusCode: 400 }, message: 'bad text' }), false);

// Newsletter live-update records parse like fetch records
const liveUpdateRecords = parseNewsletterMessageRecords({
  tag: 'live_updates',
  attrs: {},
  content: [
    {
      tag: 'message',
      attrs: { server_id: '104', id: '3EB0ABC', type: 'text', t: '1797948757' },
      content: [
        { tag: 'views_count', attrs: { count: '12' } },
        { tag: 'reactions', attrs: {}, content: [{ tag: 'reaction', attrs: { code: '🔥', count: '3' } }] },
        { tag: 'plaintext', attrs: {}, content: proto.Message.encode({ conversation: 'channel post' }).finish() }
      ]
    },
    {
      tag: 'message',
      attrs: { server_id: '105' },
      content: [{ tag: 'plaintext', attrs: {}, content: 42 }]
    }
  ]
});
assert.equal(liveUpdateRecords.length, 2);
assert.equal(liveUpdateRecords[0].serverId, '104');
assert.equal(liveUpdateRecords[0].id, '3EB0ABC');
assert.equal(liveUpdateRecords[0].views, 12);
assert.deepEqual(liveUpdateRecords[0].reactions, [{ code: '🔥', count: 3 }]);
assert.equal(liveUpdateRecords[0].message.conversation, 'channel post');
assert.equal(liveUpdateRecords[1].serverId, '105');
assert.equal(liveUpdateRecords[1].message, undefined);
assert.deepEqual(liveUpdateRecords[1].reactions, []);

// Group status wrapping
const groupStatusWrapped = wrapGroupStatusMessage({ conversation: 'hello group' });
assert.equal(groupStatusWrapped.groupStatusMessageV2.message.extendedTextMessage.text, 'hello group');
assert.equal(groupStatusWrapped.groupStatusMessageV2.message.extendedTextMessage.contextInfo.isGroupStatus, true);
assert.equal(hasGroupStatusWrapper(groupStatusWrapped), true);
assert.equal(wrapGroupStatusMessage(groupStatusWrapped), groupStatusWrapped);
const groupStatusReaction = { reactionMessage: { text: '💚' } };
assert.equal(isGroupStatusAddon(groupStatusReaction), true);
assert.equal(wrapGroupStatusMessage(groupStatusReaction), groupStatusReaction);
const groupStatusImage = { imageMessage: { caption: 'pic', contextInfo: { mentionedJid: ['254700000001@s.whatsapp.net'] } }, messageContextInfo: { messageSecret: Buffer.from('secret') } };
const groupStatusImageWrapped = wrapGroupStatusMessage(groupStatusImage);
assert.equal(groupStatusImageWrapped.groupStatusMessageV2.message.imageMessage.contextInfo.isGroupStatus, true);
assert.deepEqual(groupStatusImageWrapped.groupStatusMessageV2.message.imageMessage.contextInfo.mentionedJid, ['254700000001@s.whatsapp.net']);
assert.ok(groupStatusImageWrapped.messageContextInfo);
assert.equal(groupStatusImage.imageMessage.contextInfo.isGroupStatus, undefined);

// generateWAMessageFromContent with the groupStatus option
const groupStatusMsg = generateWAMessageFromContent('120363000000000000@g.us', { conversation: 'status post' }, { userJid: '254700000001@s.whatsapp.net', groupStatus: true });
assert.equal(groupStatusMsg.isGroupStatus, true);
assert.equal(groupStatusMsg.message.groupStatusMessageV2.message.extendedTextMessage.text, 'status post');
assert.equal(groupStatusMsg.message.groupStatusMessageV2.message.extendedTextMessage.contextInfo.isGroupStatus, true);
assert.ok(proto.Message.encode(groupStatusMsg.message).finish().length > 0);
assert.throws(() => generateWAMessageFromContent('254700000001@s.whatsapp.net', { conversation: 'no' }, { userJid: '254700000001@s.whatsapp.net', groupStatus: true }), /Group statuses can only be sent to a group/);
const groupStatusAddonMsg = generateWAMessageFromContent('120363000000000000@g.us', { reactionMessage: { text: '💚', key: { id: 'X1', remoteJid: '120363000000000000@g.us' } } }, { userJid: '254700000001@s.whatsapp.net', groupStatus: true });
assert.equal(groupStatusAddonMsg.isGroupStatus, undefined);
assert.equal(groupStatusAddonMsg.message.groupStatusMessageV2, undefined);
assert.equal(groupStatusAddonMsg.message.reactionMessage.text, '💚');

console.log('Feature tests passed: buttons, interactive CTA rows, native lists, list/CTA reply parsing, reactions, edits, polls/quizzes, poll votes, subscription guards, group participant/v2 functions, channel/group aliases, normalized JIDs, forwarded reply options, contact/fake-contact, status/newsletter, linked-device helpers, reconnect wrapper overrides, community/group response parsing, JID/content helpers, auth round-trip, auto status-view helpers, profile About MEX dual-write, newsletter live-update parsing, and group status send wrapping.');
