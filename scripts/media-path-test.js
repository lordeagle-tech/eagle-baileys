import assert from 'node:assert/strict';
import { getUrlFromDirectPath } from '../lib/Utils/messages-media.js';

// Leading-slash paths
assert.equal(
  getUrlFromDirectPath('/mms/image/abc'),
  'https://mmg.whatsapp.net/mms/image/abc'
);

// Missing leading slash (the shape that produced host+path mashups)
assert.equal(
  getUrlFromDirectPath('mms/image/abc'),
  'https://mmg.whatsapp.net/mms/image/abc'
);

// Custom host preserved
assert.equal(
  getUrlFromDirectPath('mms/video/xyz', 'media.example.net'),
  'https://media.example.net/mms/video/xyz'
);

// The previous bug: https://mmg.whatsapp.netmms/... must never happen
assert.ok(!getUrlFromDirectPath('mms/image/abc').includes('netmms'));

console.log('Media path normalisation tests passed.');
