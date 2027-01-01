import assert from 'node:assert/strict';
import { extractGroupMetadata } from '../lib/Socket/groups.js';

const result = { tag: 'result', attrs: {}, content: [{ tag: 'group', attrs: { id: '123', subject: 'Test', creator: '111@s.whatsapp.net' }, content: [
  { tag: 'participant', attrs: { jid: '111@s.whatsapp.net', type: 'admin' } },
  { tag: 'participant', attrs: { jid: '222@s.whatsapp.net', type: 'superadmin' } },
  { tag: 'participant', attrs: { jid: '333@s.whatsapp.net' } }
] }] };
const metadata = extractGroupMetadata(result);
assert.equal(metadata.participants.find(p => p.id.startsWith('111'))?.admin, 'admin');
assert.equal(metadata.participants.find(p => p.id.startsWith('222'))?.admin, 'superadmin');
assert.equal(metadata.participants.find(p => p.id.startsWith('333'))?.admin, null);
console.log('Group admin metadata tests passed.');
