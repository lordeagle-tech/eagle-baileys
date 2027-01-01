import assert from 'node:assert/strict';
import makeWASocket from '../lib/index.js';

const logger = (() => {
  const l = { level: 'silent', info() {}, warn() {}, error() {}, debug() {}, trace() {}, fatal() {} };
  l.child = () => l;
  return l;
})();

// No live socket is needed here — sendMessage is stubbed below.
const sock = makeWASocket({
  auth: {
    creds: { me: { id: '1@s.whatsapp.net' }, registered: true },
    keys: { get: async () => ({}), set: async () => ({}) }
  },
  logger,
  autoReconnect: false,
  versionReady: new Promise(() => {})
});

const sent = [];
sock.sendMessage = async (jid, content, options) => {
  sent.push([jid, content, options]);
  return { key: { id: 'poll-id', remoteJid: jid } };
};

await sock.sendGroupPoll('123-456@g.us', { name: 'Lunch?', options: ['Pizza', 'Rice'], selectableCount: 1 });
assert.equal(sent[0][0], '123-456@g.us');
assert.equal(sent[0][1].poll.name, 'Lunch?');
assert.deepEqual(sent[0][1].poll.values, ['Pizza', 'Rice']);
assert.equal(sent[0][1].poll.selectableCount, 1);

await sock.sendGroupPoll('123-456@g.us', {
  name: 'Quiz',
  values: ['A', 'B'],
  selectableCount: 1,
  pollType: 'QUIZ',
  correctAnswer: 'A'
});
assert.deepEqual(sent[1][1].poll.values, ['A', 'B']);
assert.equal(sent[1][1].poll.pollType, 'QUIZ');

await assert.rejects(
  () => sock.sendGroupPoll('123@s.whatsapp.net', { name: 'Bad', values: ['A', 'B'] }),
  /requires a group JID/
);
await assert.rejects(
  () => sock.sendGroupPoll('123-456@g.us', { name: '', values: ['A', 'B'] }),
  /non-empty poll name/
);
await assert.rejects(
  () => sock.sendGroupPoll('123-456@g.us', { name: 'One', values: ['A'] }),
  /at least two poll options/
);
await assert.rejects(
  () => sock.sendGroupPoll('123-456@g.us', null),
  /requires a poll object/
);

await sock.end();
console.log('Group poll tests passed.');
