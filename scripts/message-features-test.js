import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { Boom } from '@hapi/boom';
import { proto } from '../WAProto/compiler.js';
import { decodeRawProtoMessage, generateBotHtmlResponse, generateRichResponseContent, generateWAMessage, generateWAMessageContent, isRawProtoLike } from '../lib/Utils/messages.js';
import { createPasskeyMethods, PASSKEY_MEX_IDS, PASSKEY_OPERATIONS } from '../lib/Socket/passkey.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const readSource = rel => readFileSync(join(root, rel), 'utf8');
const decodeUnified = content => {
  const data = content?.botForwardedMessage?.message?.richResponseMessage?.unifiedResponse?.data;
  assert.ok(typeof data === 'string' && data.length, 'expected base64 unifiedResponse.data');
  return JSON.parse(Buffer.from(data, 'base64').toString('utf-8'));
};
const expectBoom400 = (fn, label) => {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof Boom || error?.isBoom, `${label}: expected Boom error, got ${error}`);
    assert.equal(error.output.statusCode, 400, `${label}: expected status 400`);
    return;
  }
  assert.fail(`${label}: expected Boom 400 error`);
};
const expectBoom400Async = async (fn, label) => {
  try {
    await fn();
  } catch (error) {
    assert.ok(error instanceof Boom || error?.isBoom, `${label}: expected Boom error, got ${error}`);
    assert.equal(error.output.statusCode, 400, `${label}: expected status 400`);
    return;
  }
  assert.fail(`${label}: expected Boom 400 error`);
};
const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// ── #9 Raw Proto Message ──────────────────────────────────────────────────
test('rawProto: encodes/decodes bytes via proto.Message.decode', async () => {
  const original = { conversation: 'hello raw proto' };
  const bytes = proto.Message.encode(original).finish();
  assert.ok(bytes instanceof Uint8Array && bytes.length > 0);
  const decoded = decodeRawProtoMessage(bytes);
  assert.equal(decoded.conversation, original.conversation);
  assert.deepEqual(proto.Message.encode(decoded).finish(), bytes);
});
test('rawProto: generateWAMessageContent accepts rawProto / rawMessage / raw aliases and bytes', async () => {
  const original = { extendedTextMessage: { text: 'raw text' } };
  const bytes = proto.Message.encode(original).finish();
  for (const content of [
    { rawProto: bytes },
    { rawMessage: bytes },
    { raw: bytes },
    { message: { rawProto: original } },
    { rawProto: original },
    bytes
  ]) {
    const result = await generateWAMessageContent(content, {});
    assert.equal(result.extendedTextMessage?.text, 'raw text');
    assert.deepEqual(proto.Message.encode(result).finish(), bytes);
  }
});
test('rawProto: passes through generateWAMessage for sendMessage flow', async () => {
  const original = { conversation: 'straight through' };
  const bytes = proto.Message.encode(original).finish();
  const full = await generateWAMessage('1234567890@s.whatsapp.net', { rawProto: bytes }, {
    logger: { child: () => ({}) }
  });
  assert.equal(full.message.conversation, 'straight through');
  assert.ok(full.key.id);
});
test('rawProto: rejects empty or invalid input with Boom 400', async () => {
  assert.equal(isRawProtoLike({}), false);
  assert.equal(isRawProtoLike(new Uint8Array()), true);
  expectBoom400(() => decodeRawProtoMessage(new Uint8Array()), 'empty bytes');
  expectBoom400(() => decodeRawProtoMessage({}), 'empty object');
  expectBoom400(() => decodeRawProtoMessage(null), 'null');
  expectBoom400(() => decodeRawProtoMessage('text'), 'string');
  await expectBoom400Async(() => generateWAMessageContent({ rawProto: new Uint8Array() }, {}), 'rawProto empty bytes');
  await expectBoom400Async(() => generateWAMessageContent({ rawProto: {} }, {}), 'rawProto empty object');
});

// ── #18 sendRichMessage / rich response content ───────────────────────────
test('richResponse: { text } builds GenAI unifiedResponse + submessage', () => {
  const content = generateRichResponseContent({ text: 'Hello **world**' });
  const payload = decodeUnified(content);
  assert.equal(payload.__typename, 'GenAIUnifiedResponse');
  assert.ok(payload.sections.some(section => section.view_model?.primitive?.text === 'Hello **world**'));
  assert.equal(content.botForwardedMessage.message.richResponseMessage.submessages[0].messageText, 'Hello **world**');
  assert.equal(content.botForwardedMessage.message.richResponseMessage.contextInfo.isForwarded, true);
});
test('richResponse: buttons, cards/carousel, header/footer shapes', () => {
  const buttonContent = generateRichResponseContent({
    text: 'Pick one',
    buttons: ['Yes', 'No'],
    header: { title: 'Survey', image: { url: 'https://example.com/a.png' } },
    footer: { text: 'Learn more', url: 'https://example.com' }
  });
  const buttonPayload = decodeUnified(buttonContent);
  const ctas = buttonPayload.sections.flatMap(section => section.view_model?.primitive?.body?.ctas ?? []);
  assert.deepEqual(ctas.map(cta => cta.label), ['Yes', 'No']);
  assert.ok(buttonPayload.sections.some(section => section.view_model?.primitive?.__typename === 'GenAIImagePrimitive'));
  assert.ok(buttonPayload.sections.some(section => section.view_model?.primitives?.some(p => p.cta_url === 'https://example.com')));

  const cardContent = generateRichResponseContent({
    body: {
      carousel: true,
      cards: [{ title: 'Card A', buttons: ['Open'] }, { title: 'Card B', buttons: ['Save'] }]
    }
  });
  const cardPayload = decodeUnified(cardContent);
  const carousel = cardPayload.sections.find(section => section.view_model?.__typename === 'GenAIHScrollLayoutViewModel');
  assert.ok(carousel);
  assert.equal(carousel.view_model.primitives.length, 2);
  assert.equal(carousel.view_model.primitives[1].header.title, 'Card B');
});
test('richResponse: prebuilt sections and raw unifiedResponse pass through', () => {
  const customSections = [{ __typename: 'GenAIUnifiedResponseSection', view_model: { custom: true } }];
  const built = generateRichResponseContent({ sections: customSections });
  assert.deepEqual(decodeUnified(built).sections, customSections);

  const raw = generateRichResponseContent({ unifiedResponse: { data: 'YWJj' } });
  assert.equal(raw.botForwardedMessage.message.richResponseMessage.unifiedResponse.data, 'YWJj');
});
test('richResponse: HTML string and tabs still build bot HTML cards', () => {
  const htmlCard = generateBotHtmlResponse('<b>Bold</b>', { rich: true });
  assert.ok(decodeUnified(htmlCard).embedded_screens?.length);
  const tabCard = generateBotHtmlResponse({ tabs: [{ html: '<p>Tab 1</p>' }, { html: '<p>Tab 2</p>' }], rich: true });
  const payload = decodeUnified(tabCard);
  assert.equal(payload.embedded_screens[0].content[0].tabs.length, 2);
});
test('richResponse: validation errors are Boom 400', () => {
  expectBoom400(() => generateRichResponseContent(null), 'null');
  expectBoom400(() => generateRichResponseContent([]), 'array');
  expectBoom400(() => generateRichResponseContent({}), 'empty');
  expectBoom400(() => generateRichResponseContent({ text: 123 }), 'text number');
  expectBoom400(() => generateRichResponseContent({ buttons: 'no' }), 'buttons string');
  expectBoom400(() => generateRichResponseContent({ html: 123 }), 'html number');
  expectBoom400(() => generateRichResponseContent({ tabs: {} }), 'tabs object');
  expectBoom400(() => generateRichResponseContent({ footer: 'bad' }), 'footer string');
});

// ── #19 isProtected alias ─────────────────────────────────────────────────
test('isProtected: relayMessage destructuring accepts protected and isProtected aliases', () => {
  const source = readSource('lib/Socket/messages-send.js');
  assert.match(source, /protected:\s*protectedSend,\s*\n\s*isProtected:\s*isProtectedSend/);
  assert.match(source, /const isProtectedMessage = Boolean\(protectedSend \|\| isProtectedSend\)/);
  assert.equal((source.match(/isProtectedMessage/g) || []).length >= 3, true);
  // Simulate the destructuring + derived flag for both aliases and existing flags
  const derive = opts => {
    const { isSecret, protected: protectedSend, isProtected: isProtectedSend, me: meOnly } = opts;
    return {
      deviceFanout: Boolean(isSecret || protectedSend || isProtectedSend || meOnly),
      isProtectedMessage: Boolean(protectedSend || isProtectedSend),
      isSecret: Boolean(isSecret),
      meOnly: Boolean(meOnly)
    };
  };
  assert.deepEqual(derive({ protected: true }), { deviceFanout: true, isProtectedMessage: true, isSecret: false, meOnly: false });
  assert.deepEqual(derive({ isProtected: true }), { deviceFanout: true, isProtectedMessage: true, isSecret: false, meOnly: false });
  assert.deepEqual(derive({ isSecret: true }), { deviceFanout: true, isProtectedMessage: false, isSecret: true, meOnly: false });
  assert.deepEqual(derive({ me: true }), { deviceFanout: true, isProtectedMessage: false, isSecret: false, meOnly: true });
  assert.deepEqual(derive({}), { deviceFanout: false, isProtectedMessage: false, isSecret: false, meOnly: false });
});

// ── #16 Passkey (registration & payment) ──────────────────────────────────
test('passkey: wired into makeMessagesSocket and exposes structured API', () => {
  const source = readSource('lib/Socket/messages-send.js');
  assert.match(source, /createPasskeyMethods\(sockWithSend\)/);
  assert.match(source, /sendRichMessage: async/);
  assert.match(source, /sendRawProto: async/);
});
test('passkey: MEX IDs are present for account, registration and payment flows', () => {
  const expected = [
    'PASSKEY_EXIST', 'PASSKEY_LIST_EXIST', 'PASSKEY_REQUEST_CHALLENGE', 'PASSKEY_VERIFY_CHALLENGE', 'PASSKEY_DELETE',
    'REG_PASSKEY_START', 'REG_PASSKEY_FINISH', 'REG_PASSKEY_ENABLE', 'REG_PASSKEY_DISABLE', 'REG_PASSKEY_CLEAR',
    'PAYMENTS_PASSKEY_HAS_CREDENTIAL', 'PAYMENTS_PASSKEY_ENROLL_CHALLENGE', 'PAYMENTS_PASSKEY_ENROLL_VERIFY',
    'PAYMENTS_PASSKEY_REGISTER_FINISH', 'PAYMENTS_PASSKEY_AUTH_CHALLENGE', 'PAYMENTS_PASSKEY_TOGGLE_ON',
    'PAYMENTS_PASSKEY_TOGGLE_OFF', 'PAYMENTS_PASSKEY_CLEANUP'
  ];
  for (const name of expected) {
    assert.match(PASSKEY_MEX_IDS[name] || '', /^\d{10,20}$/, `missing MEX ID for ${name}`);
    assert.match(PASSKEY_OPERATIONS[name].dataPath, /^xwa2_/);
  }
});
test('passkey: high-level registration / status / payment flows use expected MEX queries', async () => {
  const calls = [];
  const mockSock = {
    generateMessageTag: () => `tag_${calls.length}`,
    query: async node => {
      const child = node.content.find(item => item.tag === 'query');
      assert.equal(node.attrs.xmlns, 'w:mex');
      const queryId = child.attrs.query_id;
      const { variables } = JSON.parse(child.content.toString());
      const entry = Object.entries(PASSKEY_OPERATIONS).find(([, op]) => op.queryId === queryId);
      assert.ok(entry, `unexpected queryId ${queryId}`);
      calls.push({ queryId, name: entry[0], variables });
      const [name, op] = entry;
      const payload = name.includes('AUTH_CHALLENGE')
        ? { challenge: 'auth-challenge-token' }
        : name.includes('EXIST') || name.includes('HAS_CREDENTIAL')
          ? { passkey_exists: true }
          : { ok: true };
      return {
        tag: 'iq',
        attrs: {},
        content: [{
          tag: 'result',
          attrs: {},
          content: Buffer.from(JSON.stringify({ data: { [op.dataPath]: payload } }))
        }]
      };
    }
  };
  const passkey = createPasskeyMethods(mockSock);
  const requiredMethods = [
    'registerPasskey', 'getPasskeyStatus', 'payWithPasskey', 'verifyPasskeyChallenge',
    'passkeyExists', 'passkeyListExists', 'passkeyRequestChallenge', 'passkeyVerifyChallenge', 'passkeyDelete',
    'regPasskeyStart', 'regPasskeyFinish', 'regPasskeyEnable', 'regPasskeyDisable', 'regPasskeyClear',
    'paymentsPasskeyHasCredential', 'paymentsPasskeyEnrollChallenge', 'paymentsPasskeyEnrollVerify',
    'paymentsPasskeyRegisterFinish', 'paymentsPasskeyAuthChallenge', 'paymentsPasskeyToggleOn',
    'paymentsPasskeyToggleOff', 'paymentsPasskeyCleanup'
  ];
  for (const method of requiredMethods) {
    assert.equal(typeof passkey[method], 'function', `missing passkey method ${method}`);
  }
  const status = await passkey.getPasskeyStatus();
  assert.equal(status.flow, 'account');
  assert.equal(status.exists, true);
  assert.equal(calls.at(-1).name, 'PASSKEY_EXIST');

  const paymentStatus = await passkey.getPasskeyStatus({ flow: 'payments' });
  assert.equal(paymentStatus.flow, 'payments');
  assert.equal(calls.at(-1).name, 'PAYMENTS_PASSKEY_HAS_CREDENTIAL');

  const accountStart = await passkey.registerPasskey();
  assert.equal(accountStart.step, 'challenge');
  assert.equal(calls.at(-1).name, 'REG_PASSKEY_START');

  const paymentStart = await passkey.registerPasskey({ flow: 'payments' });
  assert.equal(paymentStart.flow, 'payments');
  assert.equal(calls.at(-1).name, 'PAYMENTS_PASSKEY_ENROLL_CHALLENGE');

  const finish = await passkey.registerPasskey({
    flow: 'payments',
    credentialId: 'cred-1',
    attestationObject: Buffer.from('attestation'),
    clientDataJson: Buffer.from('{}')
  });
  assert.equal(finish.step, 'registered');
  assert.equal(calls.at(-1).name, 'PAYMENTS_PASSKEY_REGISTER_FINISH');
  assert.equal(calls.at(-1).variables.credential_id, 'cred-1');
  assert.equal(calls.at(-1).variables.attestationObject, undefined);
  assert.equal(calls.at(-1).variables.attestation_object, Buffer.from('attestation').toString('base64'));

  const payment = await passkey.payWithPasskey({
    credentialId: 'cred-1',
    amount: 125,
    currency: 'INR',
    receiverVpa: 'receiver@upi'
  });
  assert.equal(payment.step, 'challenge');
  assert.equal(payment.challenge.challenge, 'auth-challenge-token');
  assert.match(payment.notice, /WebAuthn/);
  assert.equal(calls.at(-1).name, 'PAYMENTS_PASSKEY_AUTH_CHALLENGE');
  assert.equal(calls.at(-1).variables.credential_id, 'cred-1');

  const submitted = await passkey.payWithPasskey({
    credentialId: 'cred-1',
    submitAssertion: async challenge => ({ signed: challenge })
  });
  assert.equal(submitted.step, 'submitted');
  assert.equal(submitted.result.signed.challenge, 'auth-challenge-token');

  await passkey.verifyPasskeyChallenge({
    credentialId: 'cred-1',
    authenticatorData: 'auth-data',
    clientDataJson: 'client-data',
    signature: 'sig'
  });
  assert.equal(calls.at(-1).name, 'PASSKEY_VERIFY_CHALLENGE');
});
test('passkey: invalid input fails with Boom 400 and never fakes success', async () => {
  const noSocket = createPasskeyMethods({});
  await expectBoom400Async(() => noSocket.passkeyExists(), 'missing socket query');

  const passkey = createPasskeyMethods({
    query: async () => {
      throw new Error('should not be called for invalid input');
    },
    generateMessageTag: () => 'tag'
  });
  await expectBoom400Async(() => passkey.getPasskeyStatus({ flow: 'unknown' }), 'invalid flow');
  await expectBoom400Async(() => passkey.payWithPasskey(), 'missing credentialId');
  await expectBoom400Async(() => passkey.payWithPasskey({ credentialId: 'cred-1', amount: -5 }), 'negative amount');
  await expectBoom400Async(() => passkey.payWithPasskey({ credentialId: 'cred-1', currency: 123 }), 'numeric currency');
  await expectBoom400Async(() => passkey.registerPasskey('cred-1'), 'missing attestation');
  await expectBoom400Async(() => passkey.registerPasskey({ credentialId: 'cred-1' }), 'missing clientDataJson');
  await expectBoom400Async(() => passkey.passkeyDelete(''), 'empty credentialId');
  await expectBoom400Async(() => passkey.regPasskeyUpdateEncryptionStatus('yes'), 'non-boolean flag');
  await expectBoom400Async(() => passkey.verifyPasskeyChallenge({ credentialId: 'cred-1' }), 'missing signature');
});

// ── #8 Sticker Pack verification (already implemented) ────────────────────
test('stickerPack (#8): existing implementation is present and reachable', () => {
  const utilsIndex = readSource('lib/Utils/index.js');
  const messages = readSource('lib/Utils/messages.js');
  const sender = readSource('lib/Socket/messages-send.js');
  assert.match(utilsIndex, /export \* from '\.\/sticker-pack\.js'/);
  assert.match(messages, /prepareStickerPackMessage/);
  assert.match(messages, /hasNonNullishProperty\(message, 'stickerPack'\)/);
  assert.match(sender, /sendStickerPack: async/);
  assert.match(sender, /stickerPackMessage/);
});

let failed = 0;
for (const { name, fn } of tests) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
  } catch (error) {
    failed++;
    console.error(`FAIL  ${name}`);
    console.error(error?.stack || error);
  }
}
console.log(`\n${tests.length - failed}/${tests.length} passed`);
process.exit(failed ? 1 : 0);
