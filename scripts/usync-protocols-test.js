import assert from 'node:assert/strict';
import * as usync from '../lib/WAUSync/index.js';
import * as protocols from '../lib/WAUSync/Protocols/index.js';

const {
  USyncQuery,
  USyncUser,
  USyncBusinessProtocol,
  USyncPictureProtocol,
  USyncTextStatusProtocol,
  USyncSidelistProtocol,
  USyncFeatureProtocol,
  USYNC_FEATURES,
  USYNC_TEXT_STATUS_FLAG,
  // existing exports must remain intact
  USyncDeviceProtocol,
  USyncContactProtocol,
  USyncStatusProtocol,
  USyncDisappearingModeProtocol,
  USyncUsernameProtocol,
  USyncBotProfileProtocol,
  USyncLIDProtocol
} = usync;

const protocolExports = [
  'USyncBusinessProtocol',
  'USyncPictureProtocol',
  'USyncTextStatusProtocol',
  'USyncSidelistProtocol',
  'USyncFeatureProtocol',
  'USYNC_FEATURES',
  'USYNC_TEXT_STATUS_FLAG',
  'USyncDeviceProtocol',
  'USyncContactProtocol',
  'USyncStatusProtocol',
  'USyncDisappearingModeProtocol',
  'USyncUsernameProtocol',
  'USyncBotProfileProtocol',
  'USyncLIDProtocol'
];
for (const name of [...protocolExports, 'USyncQuery', 'USyncUser']) {
  assert.ok(usync[name], `missing top-level WAUSync export: ${name}`);
}
for (const name of protocolExports) {
  assert.equal(protocols[name], usync[name], `Protocols/index.js mismatch for: ${name}`);
}
assert.equal(USYNC_TEXT_STATUS_FLAG, 5839, 'text_status is gated by AB-prop 5839');
for (const feature of ['encrypt_v2', 'voip_legacy', 'multi_agent', 'bot_eligible']) {
  assert.ok(USYNC_FEATURES.includes(feature), `missing default feature: ${feature}`);
}

// Business protocol
{
  const protocol = new USyncBusinessProtocol();
  assert.equal(protocol.name, 'business');
  assert.deepEqual(protocol.getQueryElement(), {
    tag: 'business',
    attrs: {},
    content: [
      { tag: 'verified_name', attrs: {} },
      { tag: 'profile', attrs: { v: '2' } }
    ]
  });
  assert.deepEqual(new USyncBusinessProtocol('3').getQueryElement().content[1], {
    tag: 'profile',
    attrs: { v: '3' }
  });
  assert.equal(protocol.getUserElement(new USyncUser()), null);
  assert.deepEqual(
    protocol.getUserElement(new USyncUser().withVerifiedNameSerial('42').withBusinessProfileTag('tag-7')),
    {
      tag: 'business',
      attrs: {},
      content: [
        { tag: 'verified_name', attrs: { serial: '42' } },
        { tag: 'profile', attrs: { tag: 'tag-7' } }
      ]
    }
  );
  const stanza = {
    tag: 'business',
    attrs: { pn_jid: '491234567890@s.whatsapp.net' },
    content: [
      { tag: 'verified_name', attrs: { verified_level: '2' }, content: 'Acme Inc' },
      { tag: 'profile', attrs: { tag: 'tag-7' } }
    ]
  };
  const expected = {
    verifiedName: 'Acme Inc',
    verifiedLevel: '2',
    profileTag: 'tag-7',
    pnJid: '491234567890@s.whatsapp.net'
  };
  assert.deepEqual(protocol.parser(stanza), expected);
  assert.deepEqual(protocol.parseResult(stanza), expected);
  assert.equal(protocol.parser({ tag: 'status', attrs: {} }), null);
  assert.throws(() => protocol.parser({
    tag: 'business',
    attrs: {},
    content: [{ tag: 'error', attrs: { code: '401', text: 'not-authorized' } }]
  }));
}

// Picture protocol
{
  const protocol = new USyncPictureProtocol();
  assert.equal(protocol.name, 'picture');
  assert.deepEqual(protocol.getQueryElement(), { tag: 'picture', attrs: { type: 'image' } });
  assert.deepEqual(new USyncPictureProtocol('preview').getQueryElement(), {
    tag: 'picture',
    attrs: { type: 'preview' }
  });
  assert.equal(protocol.getUserElement(new USyncUser()), null);
  assert.deepEqual(protocol.getUserElement(new USyncUser().withPictureId(12345)), {
    tag: 'picture',
    attrs: { id: '12345' }
  });
  const stanza = {
    tag: 'picture',
    attrs: { id: '12345', direct_path: '/v/tstamp/12345', hash: 'abc' }
  };
  const expected = { id: '12345', directPath: '/v/tstamp/12345', hash: 'abc' };
  assert.deepEqual(protocol.parser(stanza), expected);
  assert.deepEqual(protocol.parseResult(stanza), expected);
  assert.equal(protocol.parser({ tag: 'picture', attrs: {} }), null);
  assert.equal(protocol.parser({ tag: 'status', attrs: {} }), null);
  assert.throws(() => protocol.parser({
    tag: 'picture',
    attrs: {},
    content: [{ tag: 'error', attrs: { code: '401', text: 'not-authorized' } }]
  }));
}

// TextStatus protocol (AB-prop 5839)
{
  const protocol = new USyncTextStatusProtocol();
  assert.equal(protocol.name, 'text_status');
  assert.deepEqual(protocol.getQueryElement(), { tag: 'text_status', attrs: {} });
  assert.equal(protocol.getUserElement(new USyncUser()), null);
  const stanza = {
    tag: 'text_status',
    attrs: {
      last_update_time: '1700000000',
      ephemeral_duration_sec: '86400',
      text: 'Having a great day!'
    },
    content: [{ tag: 'emoji', attrs: { content: '😊' } }]
  };
  const expected = {
    text: 'Having a great day!',
    emoji: '😊',
    setAt: new Date(1700000000 * 1000),
    expiresAt: new Date((1700000000 + 86400) * 1000)
  };
  assert.deepEqual(protocol.parser(stanza), expected);
  assert.deepEqual(protocol.parseResult(stanza), expected);
  assert.deepEqual(protocol.parser({
    tag: 'text_status',
    attrs: { last_update_time: '1700000000', text: 'No expiry' }
  }), {
    text: 'No expiry',
    emoji: null,
    setAt: new Date(1700000000 * 1000),
    expiresAt: null
  });
  assert.equal(protocol.parser({ tag: 'status', attrs: {} }), null);
  assert.throws(() => protocol.parser({
    tag: 'text_status',
    attrs: {},
    content: [{ tag: 'error', attrs: { code: '403', text: 'forbidden' } }]
  }));
}

// Sidelist protocol
{
  const protocol = new USyncSidelistProtocol();
  assert.equal(protocol.name, 'sidelist');
  assert.deepEqual(protocol.getQueryElement(), { tag: 'sidelist', attrs: { addressing_mode: 'lid' } });
  assert.deepEqual(new USyncSidelistProtocol(false).getQueryElement(), {
    tag: 'sidelist',
    attrs: {}
  });
  assert.equal(protocol.getUserElement(new USyncUser()), null);
  assert.deepEqual(protocol.getUserElement(new USyncUser().withSidelistDelete()), {
    tag: 'sidelist',
    attrs: { type: 'delete' }
  });
  assert.deepEqual(protocol.parser({ tag: 'sidelist', attrs: { type: 'delete' } }), { type: 'delete' });
  assert.deepEqual(protocol.parseResult({ tag: 'side_list', attrs: { type: 'add' } }), { type: 'add' });
  assert.deepEqual(protocol.parser({ tag: 'sidelist', attrs: {} }), { type: null });
  assert.equal(protocol.parser({ tag: 'status', attrs: {} }), null);
}

// Feature protocol
{
  const protocol = new USyncFeatureProtocol();
  assert.equal(protocol.name, 'feature');
  assert.deepEqual(protocol.getQueryElement(), {
    tag: 'feature',
    attrs: {},
    content: USYNC_FEATURES.map(feature => ({ tag: feature, attrs: {} }))
  });
  const custom = new USyncFeatureProtocol(['encrypt_v2', 'voip_legacy', 'multi_agent', 'bot_eligible']);
  assert.deepEqual(custom.getQueryElement().content, [
    { tag: 'encrypt_v2', attrs: {} },
    { tag: 'voip_legacy', attrs: {} },
    { tag: 'multi_agent', attrs: {} },
    { tag: 'bot_eligible', attrs: {} }
  ]);
  assert.equal(protocol.getUserElement(new USyncUser()), null);
  const stanza = {
    tag: 'feature',
    attrs: {},
    content: [
      { tag: 'encrypt_v2', attrs: { value: 'true' } },
      { tag: 'voip_legacy', attrs: { value: 'false' } },
      { tag: 'multi_agent', attrs: { value: 'true' } },
      { tag: 'bot_eligible', attrs: { value: '1' } },
      { tag: 'document', attrs: { value: 'true' } },
      { tag: 'ignored', attrs: {} }
    ]
  };
  const expected = {
    encryptV2: 'true',
    voipLegacy: 'false',
    multiAgent: 'true',
    botEligible: '1',
    document: 'true'
  };
  assert.deepEqual(protocol.parser(stanza), expected);
  assert.deepEqual(protocol.parseResult(stanza), expected);
  assert.deepEqual(protocol.parser({
    tag: 'feature',
    attrs: {},
    content: [{ tag: 'error', attrs: { code: '404', text: 'item-not-found' } }]
  }), { errorCode: 404, errorText: 'item-not-found' });
  assert.equal(protocol.parser({ tag: 'status', attrs: {} }), null);
}

// USyncQuery wiring: all 5 new protocols + side_list parsing
{
  const query = new USyncQuery()
    .withDeviceProtocol()
    .withContactProtocol()
    .withStatusProtocol()
    .withDisappearingModeProtocol()
    .withBotProfileProtocol()
    .withLIDProtocol()
    .withUsernameProtocol()
    .withBusinessProtocol('2')
    .withPictureProtocol('preview')
    .withTextStatusProtocol()
    .withSidelistProtocol()
    .withFeatureProtocol(['encrypt_v2', 'multi_agent']);

  assert.deepEqual(query.protocols.map(p => p.name), [
    'devices', 'contact', 'status', 'disappearing_mode', 'bot', 'lid', 'username',
    'business', 'picture', 'text_status', 'sidelist', 'feature'
  ]);
  assert.deepEqual(query.protocols.slice(7).map(p => p.getQueryElement()), [
    { tag: 'business', attrs: {}, content: [{ tag: 'verified_name', attrs: {} }, { tag: 'profile', attrs: { v: '2' } }] },
    { tag: 'picture', attrs: { type: 'preview' } },
    { tag: 'text_status', attrs: {} },
    { tag: 'sidelist', attrs: { addressing_mode: 'lid' } },
    { tag: 'feature', attrs: {}, content: [{ tag: 'encrypt_v2', attrs: {} }, { tag: 'multi_agent', attrs: {} }] }
  ]);

  const user = new USyncUser()
    .withId('491234567890@s.whatsapp.net')
    .withVerifiedNameSerial('42')
    .withBusinessProfileTag('tag-7')
    .withPictureId(99)
    .withSidelistDelete();
  const userElements = query.protocols.slice(7).map(p => p.getUserElement(user));
  assert.deepEqual(userElements, [
    {
      tag: 'business',
      attrs: {},
      content: [
        { tag: 'verified_name', attrs: { serial: '42' } },
        { tag: 'profile', attrs: { tag: 'tag-7' } }
      ]
    },
    { tag: 'picture', attrs: { id: '99' } },
    null,
    { tag: 'sidelist', attrs: { type: 'delete' } },
    null
  ]);

  const result = {
    tag: 'iq',
    attrs: { type: 'result' },
    content: [{
      tag: 'usync',
      attrs: {},
      content: [{
        tag: 'list',
        attrs: {},
        content: [{
          tag: 'user',
          attrs: { jid: '491234567890@s.whatsapp.net' },
          content: [
            {
              tag: 'business',
              attrs: { pn_jid: '491234567890@s.whatsapp.net' },
              content: [
                { tag: 'verified_name', attrs: { verified_level: '1' }, content: 'Acme' },
                { tag: 'profile', attrs: { tag: 'tag-7' } }
              ]
            },
            { tag: 'picture', attrs: { id: '99', direct_path: '/v/99', hash: 'h' } },
            {
              tag: 'text_status',
              attrs: { last_update_time: '1700000000', ephemeral_duration_sec: '3600', text: 'Busy' },
              content: [{ tag: 'emoji', attrs: { content: '⏳' } }]
            },
            { tag: 'side_list', attrs: { type: 'add' } },
            {
              tag: 'feature',
              attrs: {},
              content: [
                { tag: 'encrypt_v2', attrs: { value: 'true' } },
                { tag: 'multi_agent', attrs: { value: 'false' } }
              ]
            }
          ]
        }]
      }, {
        tag: 'side_list',
        attrs: {},
        content: [{
          tag: 'user',
          attrs: { jid: '491234567890@s.whatsapp.net' },
          content: [{ tag: 'sidelist', attrs: { type: 'delete' } }]
        }]
      }]
    }]
  };
  const expectedResult = {
    list: [{
      id: '491234567890@s.whatsapp.net',
      business: {
        verifiedName: 'Acme',
        verifiedLevel: '1',
        profileTag: 'tag-7',
        pnJid: '491234567890@s.whatsapp.net'
      },
      picture: { id: '99', directPath: '/v/99', hash: 'h' },
      text_status: {
        text: 'Busy',
        emoji: '⏳',
        setAt: new Date(1700000000 * 1000),
        expiresAt: new Date((1700000000 + 3600) * 1000)
      },
      side_list: { type: 'add' },
      feature: { encryptV2: 'true', multiAgent: 'false' }
    }],
    sideList: [{
      id: '491234567890@s.whatsapp.net',
      sidelist: { type: 'delete' }
    }]
  };
  assert.deepEqual(query.parseUSyncQueryResult(result), expectedResult);
  assert.deepEqual(query.parseResult(result), expectedResult);
  assert.equal(query.parseUSyncQueryResult({ tag: 'iq', attrs: { type: 'get' } }), undefined);
}

// Alias compatibility: getQueryNode / parseResult match getQueryElement / parser
for (const protocol of [
  new USyncBusinessProtocol(),
  new USyncPictureProtocol(),
  new USyncTextStatusProtocol(),
  new USyncSidelistProtocol(),
  new USyncFeatureProtocol()
]) {
  assert.deepEqual(protocol.getQueryNode(), protocol.getQueryElement(), `getQueryNode mismatch: ${protocol.name}`);
  assert.equal(typeof protocol.parseResult, 'function', `missing parseResult: ${protocol.name}`);
}

console.log('USync protocols test passed (5 new protocols + 7 existing protocols intact).');
