import assert from 'node:assert/strict';
import makeWASocket from '../lib/index.js';

const logger = { info() {}, warn() {}, error() {}, debug() {}, trace() {}, child() { return this; } };
const auth = { creds: { noiseKey: { public: new Uint8Array(32), private: new Uint8Array(32) }, pairingEphemeralKeyPair: { public: new Uint8Array(32), private: new Uint8Array(32) }, signedIdentityKey: { public: new Uint8Array(32), private: new Uint8Array(32) }, signedPreKey: { keyId: 1, keyPair: { public: new Uint8Array(32), private: new Uint8Array(32) } }, registrationId: 1, advSecretKey: 'abc', nextPreKeyId: 1, firstUnuploadedPreKeyId: 1, accountSettings: { unarchiveChats: false } }, keys: { get: async () => ({}), set: async () => ({}), transaction: async cb => cb() } };
const sock = makeWASocket({ auth, logger, autoReconnect: false, versionReady: new Promise(() => {}) });
for (const method of ['initVoip', 'startCall', 'initiateCall', 'endCall', 'endAllCalls', 'acceptCall', 'rejectCall', 'getActiveCalls', 'getActiveCallCount']) assert.equal(typeof sock[method], 'function', method);
assert.deepEqual(sock.getActiveCalls(), []);
assert.equal(sock.getActiveCallCount(), 0);
await assert.rejects(() => sock.startCall(''), /requires a recipient/);
await sock.end();
console.log('Calls API tests passed.');
