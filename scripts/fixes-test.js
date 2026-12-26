import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { proto } from '../WAProto/compiler.js';
import { LIDMappingStore } from '../lib/Signal/lid-mapping.js';
import { buildPeerRecipientAttrs } from '../lib/Utils/peer-recipient-utils.js';
import { executeWMexQuery } from '../lib/Socket/mex.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const logger = { trace() {}, debug() {}, warn() {}, error() {}, info() {} };

// #1: WAProto refreshed to the latest WhatsApp Web version, with local compat fields preserved.
const protoSource = readFileSync(join(root, 'WAProto/WAProto.proto'), 'utf8');
assert.match(protoSource, /WhatsApp Version: 2\.3000\.1058448691/, 'WAProto.proto must be on the latest version');
assert.ok(proto.Message, 'proto.Message must be available');
assert.ok(proto.Message.prototype === undefined || proto.Message.encode);
const field117 = proto.Message.encode({ newsletterAdminProfileMessageV2: {} }).finish();
assert.deepEqual(Buffer.from(field117).toString('hex'), 'aa0700', 'field 117 must encode as length-delimited tag 117');
assert.deepEqual(proto.Message.decode(Buffer.from('aa0700', 'hex')), { newsletterAdminProfileMessageV2: {} });
const field134 = Buffer.from(proto.Message.encode({ audioStickerMessage: {} }).finish()).toString('hex');
assert.equal(field134, 'b20800', 'field 134 (audioStickerMessage) must encode as length-delimited tag 134');
const migrationPayload = proto.LIDMigrationMappingSyncPayload.decode(
  proto.LIDMigrationMappingSyncPayload.encode({
    pnToLidMappings: [{ pn: 254700000000n, assignedLid: 123456n }],
    chatDbMigrationTimestamp: 1700000000
  }).finish()
);
assert.equal(migrationPayload.pnToLidMappings.length, 1);
assert.equal(String(migrationPayload.chatDbMigrationTimestamp), '1700000000');
assert.equal(proto.Message.encode({ acp2SettingMessage: {} }).finish().length > 0, true, 'newer proto message fields must encode');

// #13: Linux case-sensitivity guard — every relative import must match exact on-disk casing.
const walk = path => {
  const st = statSync(path);
  if (st.isDirectory()) return readdirSync(path).flatMap(entry => walk(join(path, entry)));
  return path.endsWith('.js') || path.endsWith('.mjs') ? [path] : [];
};
const mismatches = [];
for (const file of walk(join(root, 'lib'))) {
  const source = readFileSync(file, 'utf8');
  for (const match of source.matchAll(/from\s+['"](\.[^'"]+)['"]/g)) {
    const target = resolve(dirname(file), match[1]);
    if (!existsSync(target)) mismatches.push(`${relative(root, file)} -> ${match[1]}`);
  }
}
assert.deepEqual(mismatches, [], 'all relative imports must match exact on-disk casing');
const usyncQuery = readFileSync(join(root, 'lib/WAUSync/USyncQuery.js'), 'utf8');
assert.match(usyncQuery, /UsyncBotProfileProtocol\.js/);
assert.match(usyncQuery, /UsyncLIDProtocol\.js/);

// #2: 1:1 PV delivery fix — cache-only LID lookup and peer_recipient_* stanza attributes.
let usyncCalls = 0;
const keys = {
  get: async () => ({}),
  set: async () => ({}),
  transaction: async cb => cb()
};
const lidMapping = new LIDMappingStore(keys, logger, async () => {
  usyncCalls += 1;
  return [{ pn: '254700000001@s.whatsapp.net', lid: '123456789@lid' }];
});
assert.equal(await lidMapping.getLIDForPN('254700000001@s.whatsapp.net', { useUSync: false }), null);
assert.equal(usyncCalls, 0, 'cache-only lookup must not trigger a USync round-trip');
await lidMapping.storeLIDPNMappings([{ pn: '254700000001@s.whatsapp.net', lid: '123456789@lid' }]);
assert.equal(await lidMapping.getLIDForPN('254700000001@s.whatsapp.net', { useUSync: false }), '123456789@lid');
assert.equal(usyncCalls, 0, 'stored mappings must resolve without USync');

const pnAttrs = await buildPeerRecipientAttrs({
  destinationJid: '254700000001@s.whatsapp.net',
  meId: '254700000000:0@s.whatsapp.net',
  meLid: '999999999@lid',
  lidMapping
});
assert.deepEqual(pnAttrs, { peer_recipient_lid: '123456789@lid' });
const lidAttrs = await buildPeerRecipientAttrs({
  destinationJid: '123456789@lid',
  meId: '254700000000:0@s.whatsapp.net',
  meLid: '999999999@lid',
  lidMapping,
  getKnownUsername: jid => jid === '123456789@lid' ? 'alice' : undefined,
  usernameContactDisplay: true
});
assert.deepEqual(lidAttrs, { peer_recipient_pn: '254700000001@s.whatsapp.net', peer_recipient_username: 'alice' });
assert.deepEqual(await buildPeerRecipientAttrs({
  destinationJid: '254700000001@s.whatsapp.net',
  meId: '254700000000:0@s.whatsapp.net',
  meLid: '999999999@lid',
  lidMapping,
  additionalAttributes: { recipient_pn: '254700000001@s.whatsapp.net' }
}), {}, 'explicit recipient_pn must not be overridden');
assert.equal(usyncCalls, 0);

// #14: GraphQL / MEX error handling returns structured Boom errors, never raw SyntaxError.
const queryErrors = async () => ({
  content: [{
    tag: 'result',
    content: Buffer.from(JSON.stringify({
      errors: [{ message: 'bad query', extensions: { error_code: 428 } }]
    }))
  }]
});
await assert.rejects(
  () => executeWMexQuery({}, 'QID', 'data_path', queryErrors, () => '1'),
  err => err.output?.statusCode === 428 && /GraphQL server error: bad query/.test(err.message)
);
const queryBadJson = async () => ({ content: [{ tag: 'result', content: Buffer.from('{not-json') }] });
await assert.rejects(
  () => executeWMexQuery({}, 'QID', 'data_path', queryBadJson, () => '1'),
  err => err.output?.statusCode === 400 && /Invalid w:mex result JSON/.test(err.message)
);
const queryOk = async () => ({ content: [{ tag: 'result', content: Buffer.from(JSON.stringify({ data: { xwa2_test: { ok: true } } })) }] });
assert.deepEqual(await executeWMexQuery({}, 'QID', 'xwa2_test', queryOk, () => '1'), { ok: true });

console.log('Fix & latest WAProto tests passed.');
