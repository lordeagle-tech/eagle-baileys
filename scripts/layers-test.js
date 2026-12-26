import assert from 'node:assert/strict'
import { Boom } from '@hapi/boom'
import makeWASocket, {
  bindExecuteWMexQuery,
  executeFacebookGraphQL,
  executeWamoGraphQL,
  executeWWWGraphQL,
  makeGraphQLSocket,
  makeInteropSocket,
  makePrivacySocket
} from '../lib/index.js'

const logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  trace: () => {},
  child: function () { return this }
}

const auth = {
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
    transaction: async cb => cb()
  }
}

const createSocket = async (extra = {}) => makeWASocket({
  auth,
  logger,
  autoReconnect: false,
  printQRInTerminal: false,
  // Never triggers a real WebSocket connection during offline tests.
  versionReady: new Promise(() => {}),
  ...extra
})

const INTEROP_METHODS = [
  'fetchIntegrators', 'acceptInteropTOS', 'optInIntegrators', 'optOutIntegrators',
  'resolveInteropUser', 'resolveInteropUsers', 'getReachabilitySettings',
  'setReachabilitySettings', 'updateInteropBlockStatus', 'blockInteropUser',
  'unblockInteropUser', 'reportInteropSpam', 'trustInteropContact', 'initInterop',
  'resetInteropSession', 'createInteropGroup', 'leaveInteropGroup',
  'addParticipantsToInteropGroup', 'queryInteropGroupInfo',
  'updateInteropPrivacySetting', 'updateInteropPrivacySettingWithContactList',
  'getInteropGroupAddPrivacy', 'INTEGRATOR_BIRDYCHAT', 'INTEGRATOR_HAIKET',
  'INTEROP_MEX_QUERY_IDS'
]

const PRIVACY_METHODS = [
  'getPrivacySettings', 'setPrivacySetting', 'updatePrivacyContactList',
  'getPrivacyContactList', 'updateTextStatus', 'getTextStatusList',
  'updateUserStatus', 'fetchUserPictureInfo', 'setProfilePictureMex',
  'accountLogin', 'accountLogout', 'addMultiAccountLink', 'addTrustedDevice',
  'getTrustedDevices', 'untrustTrustedDevice', 'deleteTrustedDevice',
  'revokeMultiAccount', 'fetchMobileConfig', 'notifyPushName',
  'contactIntegrityQuery', 'bizIntegrityQuery', 'linkedProfilesSet',
  'linkedProfilesRemove', 'linkedProfilesUpdate', 'migrateBlocklistLid',
  'qrCodeScan', 'PRIVACY_MEX_IDS',
  'getPrivacy', 'setPrivacy', 'privacyQuery'
]

const GRAPHQL_METHODS = [
  'setAccessToken', 'setWamoAuth', 'acquireAccessToken',
  'executeWWWGraphQL', 'executeFacebookGraphQL', 'executeWamoGraphQL',
  'executeWMexQuery',
  'aiStudioMemoryQuery', 'aiStudioMemoryDelete', 'metaAiMemoryQuery',
  'imagineEdit', 'createEvent', 'getEvent',
  'brGetAuthOptions', 'getUpiAccounts',
  'wamoSubQueryStatus', 'wamoSubCancelSubscription', 'wamoSubOverrideStatus',
  'wamoAfsSubscriptionInfo', 'wamoPromoIdQuery', 'wamoPromoIdSet', 'wamoPromoIdDelete',
  'wamoUserBasic', 'wamoCreateUser', 'wamoDeleteUser', 'wamoLinkUser',
  'wamoHeartbeat', 'wamoHidePage', 'wamoUnhidePage', 'wamoUnhidePageV2',
  'wamoHidePromo', 'wamoReportPromo', 'wamoStartViewerSession',
  'wamoBloksGetLayout', 'wamoDyiJobCreate', 'wamoDyiJobDelete', 'wamoDyiJobStatus',
  'bizAlertsNotificationList', 'bizAlertsUpdate', 'getCompliance', 'setCompliance',
  'WWW_GQL_IDS', 'FACEBOOK_GQL_IDS', 'WAMO_GQL_IDS', 'CLIENT_PERSIST_GQL_IDS', 'ENDPOINTS'
]

const ARITY = {
  // interop
  fetchIntegrators: 0,
  acceptInteropTOS: 0,
  resolveInteropUsers: 1,
  resolveInteropUser: 2,
  getReachabilitySettings: 0,
  setReachabilitySettings: 1,
  updateInteropBlockStatus: 2,
  blockInteropUser: 1,
  unblockInteropUser: 1,
  reportInteropSpam: 1,
  trustInteropContact: 1,
  initInterop: 0,
  resetInteropSession: 1,
  createInteropGroup: 1,
  leaveInteropGroup: 1,
  addParticipantsToInteropGroup: 2,
  queryInteropGroupInfo: 1,
  updateInteropPrivacySetting: 2,
  updateInteropPrivacySettingWithContactList: 4,
  getInteropGroupAddPrivacy: 2,
  // privacy
  getPrivacySettings: 1,
  setPrivacySetting: 2,
  updatePrivacyContactList: 3,
  getPrivacyContactList: 2,
  updateTextStatus: 1,
  getTextStatusList: 1,
  updateUserStatus: 1,
  fetchUserPictureInfo: 1,
  setProfilePictureMex: 1,
  accountLogin: 1,
  accountLogout: 1,
  addTrustedDevice: 2,
  getTrustedDevices: 0,
  untrustTrustedDevice: 1,
  deleteTrustedDevice: 1,
  fetchMobileConfig: 0,
  notifyPushName: 2,
  contactIntegrityQuery: 1,
  bizIntegrityQuery: 1,
  linkedProfilesSet: 1,
  linkedProfilesRemove: 1,
  linkedProfilesUpdate: 1,
  migrateBlocklistLid: 1,
  qrCodeScan: 1,
  setPrivacy: 1,
  privacyQuery: 2,
  // graphql
  setAccessToken: 1,
  acquireAccessToken: 0,
  aiStudioMemoryQuery: 0,
  aiStudioMemoryDelete: 1,
  metaAiMemoryQuery: 0,
  imagineEdit: 2,
  createEvent: 1,
  getEvent: 1,
  wamoSubQueryStatus: 1,
  wamoPromoIdSet: 2,
  wamoUserBasic: 0,
  wamoBloksGetLayout: 1,
  wamoDyiJobDelete: 1,
  bizAlertsUpdate: 2,
  getCompliance: 0,
  // mex transport bound on socket
  executeWMexQuery: 3
}

const assertBoom = async (promise, statusCode, messagePattern) => {
  await assert.rejects(promise, err => {
    assert.ok(err instanceof Boom, `expected Boom error, got ${err?.name}: ${err?.message}`)
    if (statusCode !== undefined) {
      assert.equal(err.output?.statusCode, statusCode)
    }
    if (messagePattern) {
      assert.match(err.message, messagePattern)
    }
    return true
  })
}

// ── 1. makeWASocket exposes all three layers + getPrivacy/setPrivacy ──────
const sock = await createSocket()
for (const name of [...INTEROP_METHODS, ...PRIVACY_METHODS, ...GRAPHQL_METHODS]) {
  assert.ok(name in sock, `socket is missing ${name}`)
}
assert.equal(typeof sock.getPrivacy, 'function')
assert.equal(typeof sock.setPrivacy, 'function')
assert.equal(typeof sock.executeWMexQuery, 'function')
assert.equal(typeof sock.communityCreate, 'function', 'existing community methods must be preserved')
assert.equal(typeof sock.fetchPrivacySettings, 'function', 'existing chats methods must be preserved')

for (const [name, expected] of Object.entries(ARITY)) {
  assert.equal(typeof sock[name], 'function', `${name} must be a function`)
  assert.equal(sock[name].length, expected, `unexpected arity for ${name}`)
}
assert.equal(typeof sock.setWamoAuth, 'function')
assert.equal(typeof sock.optInIntegrators, 'function')

// Reconnectable sockets use makeCommunitiesSocket via the default socketFactory.
const reconnectable = await createSocket({ autoReconnect: true })
assert.equal(typeof reconnectable.executeWMexQuery, 'function')
assert.equal(typeof reconnectable.getPrivacy, 'function')
assert.equal(typeof reconnectable.setPrivacy, 'function')
assert.equal(typeof reconnectable.wamoUserBasic, 'function')
assert.equal(typeof reconnectable.fetchIntegrators, 'function')
await reconnectable.end()

// ── 2. executeWMexQuery bound on socket with mocked query result node ─────
const mexResultNode = {
  tag: 'iq',
  attrs: { type: 'result', to: '@s.whatsapp.net' },
  content: [{
    tag: 'result',
    attrs: {},
    content: Buffer.from(JSON.stringify({ data: { xwa2_test_result: { ok: true, value: 42 } } }), 'utf-8')
  }]
}

Object.defineProperty(sock.ws, 'isOpen', { value: true, configurable: true })
// sendPromise captured WebSocketClient.prototype.send at socket creation, so
// stub the underlying ws socket instead of ws.send.
sock.ws.socket = {
  send: (_bytes, cb) => {
    cb?.()
    return true
  }
}
const origWsOn = sock.ws.on.bind(sock.ws)
sock.ws.on = (event, listener) => {
  const ret = origWsOn(event, listener)
  if (typeof event === 'string' && event.startsWith('TAG:')) {
    queueMicrotask(() => sock.ws.emit(event, mexResultNode))
  }
  return ret
}
assert.deepEqual(
  await sock.executeWMexQuery({ hello: 'world' }, '123456789', 'xwa2_test_result'),
  { ok: true, value: 42 }
)
await assertBoom(
  sock.executeWMexQuery({}, '123456789', 'xwa2_missing_path'),
  400,
  /unexpected response structure/
)

// Direct binding helper with mocked query verifies query_id / variables transport.
const captured = []
const mockMexSock = {
  query: async node => {
    captured.push(node)
    return mexResultNode
  },
  generateMessageTag: () => 'TAG-1'
}
assert.deepEqual(
  await bindExecuteWMexQuery(mockMexSock)({ a: 1 }, '999', 'xwa2_test_result'),
  { ok: true, value: 42 }
)
assert.equal(captured[0].attrs.xmlns, 'w:mex')
assert.equal(captured[0].attrs.id, 'TAG-1')
assert.equal(captured[0].content[0].attrs.query_id, '999')
assert.deepEqual(JSON.parse(captured[0].content[0].content.toString()), { variables: { a: 1 } })

// ── 3. GraphQL HTTP / GraphQL error handling produces Boom errors ─────────
const originalFetch = globalThis.fetch
const fetchCalls = []
const withFetch = async (handler, fn) => {
  globalThis.fetch = async (url, options) => {
    fetchCalls.push({ url: String(url), options })
    return handler(url, options)
  }
  try {
    return await fn()
  } finally {
    globalThis.fetch = originalFetch
  }
}
const jsonResponse = (json, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => json
})

await withFetch(() => jsonResponse({ data: { xwa2_ok: { hi: 1 } } }), async () => {
  assert.deepEqual(
    await executeWWWGraphQL('123', { a: 1 }, 'token', 'xwa2_ok'),
    { hi: 1 }
  )
  assert.equal(fetchCalls.at(-1).url, 'https://graph.whatsapp.com/graphql')
  assert.deepEqual(JSON.parse(fetchCalls.at(-1).options.body), {
    access_token: 'token',
    doc_id: '123',
    variables: { a: 1 },
    lang: 'en'
  })
  assert.deepEqual(
    await executeFacebookGraphQL('456', {}, 'token', 'xwa2_ok'),
    { hi: 1 }
  )
  assert.equal(fetchCalls.at(-1).url, 'https://acs.whatsapp.com/graphql')
})

await withFetch(() => jsonResponse({}, 503), async () => {
  await assertBoom(executeWWWGraphQL('123', {}, 'token'), 503, /GraphQL HTTP error 503/)
  await assertBoom(executeWamoGraphQL('123', {}), 503, /Wamo GraphQL HTTP error 503/)
})

await withFetch(
  () => jsonResponse({ errors: [{ message: 'permission denied', extensions: { error_code: 403 } }] }),
  async () => {
    await assertBoom(executeWWWGraphQL('123', {}, 'token'), 403, /GraphQL error: permission denied/)
  }
)

await withFetch(() => jsonResponse({ data: {} }), async () => {
  await assertBoom(executeWWWGraphQL('123', {}, 'token', 'xwa2_missing'), 400, /Unexpected GraphQL response/)
})

await withFetch(() => ({ ok: true, status: 200, json: async () => { throw new Error('bad json') } }), async () => {
  await assertBoom(executeWWWGraphQL('123', {}, 'token'), 502, /Invalid GraphQL response JSON/)
})

// setWamoAuth / setAccessToken / GraphQL dictionaries on socket
assert.equal(await sock.acquireAccessToken(), 'WA|1015890928915437|3201f239340c1c8ec6262a6dad04200e')
sock.setAccessToken('MY_TOKEN')
assert.equal(await sock.acquireAccessToken(), 'MY_TOKEN')
sock.setWamoAuth({ accessToken: 'WAMO_TOKEN', credential: 'cred', userId: '123' }, 'custom.wamo.host')
await withFetch(() => jsonResponse({ data: { xwa2_wamo_user_basic: { id: 'u1' } } }), async () => {
  assert.deepEqual(await sock.wamoUserBasic(), { id: 'u1' })
  assert.equal(fetchCalls.at(-1).url, 'https://custom.wamo.host/api/wamo/graphql/')
  const params = new URLSearchParams(fetchCalls.at(-1).options.body)
  assert.equal(params.get('access_token'), 'WAMO_TOKEN')
  assert.equal(params.get('doc_id'), sock.WAMO_GQL_IDS.USER_BASIC)
})
assert.equal(sock.executeWMexQuery.length, 3)
assert.equal(typeof makeGraphQLSocket, 'function')
assert.equal(typeof makePrivacySocket, 'function')
assert.equal(typeof makeInteropSocket, 'function')

// ── 4. getPrivacy / setPrivacy behavior via chats.js privacyQuery path ────
const privacyCalls = []
const mockPrivacySock = {
  query: async node => {
    privacyCalls.push(node)
    return { tag: 'iq', attrs: {}, content: [] }
  },
  fetchPrivacySettings: async force => ({ readreceipts: force ? 'all' : 'contacts', last: 'all' })
}
const privacyLayer = makePrivacySocket(mockPrivacySock)
assert.deepEqual(await privacyLayer.getPrivacy(), { readreceipts: 'contacts', last: 'all' })
assert.deepEqual(await privacyLayer.setPrivacy({ readreceipts: 'all', last: 'contacts' }), {
  readreceipts: 'all',
  last: 'all'
})
assert.equal(privacyCalls.length, 2)
assert.deepEqual(privacyCalls[0].attrs, { xmlns: 'privacy', to: '@s.whatsapp.net', type: 'set' })
assert.deepEqual(privacyCalls[0].content[0].content[0].attrs, { name: 'readreceipts', value: 'all' })
assert.deepEqual(privacyCalls[1].content[0].content[0].attrs, { name: 'last', value: 'contacts' })
await assertBoom(privacyLayer.setPrivacy(null), 400, /privacy must be an object/)

// Restore ws state before end() so WebSocketClient.close() sees no fake socket.
sock.ws.socket = null
await sock.end()
console.log('Layers test passed (graphql, privacy, interop, executeWMexQuery, getPrivacy/setPrivacy)')
