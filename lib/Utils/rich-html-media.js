import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';

const MAX_MEDIA_BYTES = 26 * 1024 * 1024;
const MAX_REDIRECTS = 4;
const REQUEST_TIMEOUT_MS = 15000;

const isPublicAddress = address => {
  const version = isIP(address);
  if (version === 4) {
    const [first, second, third] = address.split('.').map(Number);
    return !(
      first === 0 ||
      first === 10 ||
      first === 127 ||
      (first === 100 && second >= 64 && second <= 127) ||
      (first === 169 && second === 254) ||
      (first === 172 && second >= 16 && second <= 31) ||
      (first === 192 && (second === 0 || second === 168)) ||
      (first === 198 && (second === 18 || second === 19 || (second === 51 && third === 100))) ||
      (first === 203 && second === 0 && third === 113) ||
      first >= 224
    );
  }
  if (version !== 6 || address.includes('%') || address.includes('.')) {
    return false;
  }
  const [left = '', right = ''] = address.toLowerCase().split('::');
  const leftParts = left ? left.split(':') : [];
  const rightParts = right ? right.split(':') : [];
  const missing = 8 - leftParts.length - rightParts.length;
  const parts = address.includes('::')
    ? [...leftParts, ...Array(Math.max(0, missing)).fill('0'), ...rightParts]
    : leftParts;
  const first = parseInt(parts[0], 16);
  const second = parseInt(parts[1], 16);
  return first >= 0x2000 && first <= 0x3fff &&
    !(first === 0x2001 && (second === 0 || second === 0x0db8)) &&
    first !== 0x2002 &&
    first !== 0x3fff;
};

const resolvePublicAddresses = async hostname => {
  const normalizedHost = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!normalizedHost || normalizedHost.endsWith('.localhost') || normalizedHost.endsWith('.local')) {
    throw new Error('Remote media host is not public');
  }
  const addresses = isIP(normalizedHost)
    ? [{ address: normalizedHost, family: isIP(normalizedHost) }]
    : await dns.lookup(normalizedHost, { all: true, verbatim: true });
  if (!addresses.length || addresses.some(entry => !isPublicAddress(entry.address))) {
    throw new Error('Remote media host is not public');
  }
  return addresses;
};

const fileNameFor = (url, mimetype) => {
  let name = '';
  try {
    name = decodeURIComponent(new URL(url).pathname.split('/').filter(Boolean).pop() || '');
  } catch {
    name = '';
  }
  name = name.replace(/[\u0000-\u001f<>:"/\\|?*]/g, '_').slice(0, 120);
  if (!name || !name.includes('.')) {
    const extension = mimetype === 'application/pdf' ? 'pdf' : mimetype.split('/')[1] || 'bin';
    name = `media.${extension}`;
  }
  return name;
};

const downloadAt = async (url, deadline) => {
  const parsed = new URL(url);
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new Error('Remote media URL must be a public HTTP(S) URL');
  }
  const addresses = await resolvePublicAddresses(parsed.hostname);
  if (Date.now() >= deadline) {
    throw new Error('Remote media download timed out');
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
  const transport = parsed.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const request = transport.request({
      hostname,
      port: parsed.port || undefined,
      path: `${parsed.pathname}${parsed.search}`,
      method: 'GET',
      headers: {
        accept: 'image/*,video/*,audio/*,application/pdf',
        'accept-encoding': 'identity'
      },
      lookup: (_hostname, options, callback) => {
        if (options?.all) {
          callback(null, addresses);
        } else {
          callback(null, addresses[0].address, addresses[0].family);
        }
      },
      servername: isIP(hostname) ? undefined : hostname
    }, response => {
      const status = response.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(status)) {
        const location = response.headers.location;
        response.resume();
        if (typeof location !== 'string') {
          reject(new Error('Remote media redirect did not include a location'));
          return;
        }
        try {
          resolve({ redirect: new URL(location, parsed).toString() });
        } catch (error) {
          reject(error);
        }
        return;
      }
      if (status !== 200) {
        response.resume();
        reject(new Error(`Remote media server returned HTTP ${status}`));
        return;
      }
      const mimetype = String(response.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      if (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity') {
        response.resume();
        reject(new Error('Compressed remote media responses are not supported'));
        return;
      }
      if (!/^(?:image|video|audio)\/[a-z0-9.+-]+$/.test(mimetype) && mimetype !== 'application/pdf') {
        response.resume();
        reject(new Error('Remote URL did not return supported media'));
        return;
      }
      const declaredLength = Number(response.headers['content-length']);
      if (Number.isFinite(declaredLength) && declaredLength > MAX_MEDIA_BYTES) {
        response.destroy();
        reject(new Error('Remote media exceeds the size limit'));
        return;
      }
      const chunks = [];
      let size = 0;
      response.on('data', chunk => {
        size += chunk.length;
        if (size > MAX_MEDIA_BYTES) {
          response.destroy(new Error('Remote media exceeds the size limit'));
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => {
        if (!size) {
          reject(new Error('Remote media response was empty'));
          return;
        }
        resolve({
          buffer: Buffer.concat(chunks),
          mimetype,
          fileName: fileNameFor(parsed.toString(), mimetype)
        });
      });
      response.on('error', reject);
    });
    request.on('error', reject);
    const timeout = setTimeout(() => {
      request.destroy(new Error('Remote media download timed out'));
    }, Math.max(1, deadline - Date.now()));
    request.on('close', () => clearTimeout(timeout));
    request.end();
  });
};

export const downloadRemoteHtmlMedia = async url => {
  const deadline = Date.now() + REQUEST_TIMEOUT_MS;
  let currentUrl = url;
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
    const result = await downloadAt(currentUrl, deadline);
    if (!result.redirect) {
      return result;
    }
    if (new URL(currentUrl).protocol === 'https:' && new URL(result.redirect).protocol !== 'https:') {
      throw new Error('Remote media redirect cannot downgrade HTTPS');
    }
    currentUrl = result.redirect;
  }
  throw new Error('Remote media exceeded the redirect limit');
};
