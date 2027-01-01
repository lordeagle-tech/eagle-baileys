/**
 * Helpers that turn HTML into something WhatsApp itself can display.
 *
 * Two problems this solves:
 *
 * 1. HTML is not WhatsApp markup. Sending `<b>hi</b>` (or relying on a GenAI
 *    bot card) leaves normal clients with raw tags, no formatting, dead links
 *    or a blank "download" tile. `htmlToWhatsAppText` converts HTML into real
 *    WhatsApp formatting: *bold*, _italic_, ~strike~, `code`, ```blocks```,
 *    "> " quotes, bullets, and keeps link targets visible.
 *
 * 2. Remote media inside an HTML payload (`<img src="https://...">`) makes
 *    WhatsApp show "Can't verify the security of this media / Download",
 *    because the client is asked to fetch a file it cannot verify.
 *    `stripUnverifiableMedia` removes those references so the payload only
 *    ever contains inline (data:) media, and reports what was removed so the
 *    caller can send it as a native message instead.
 */

const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ensp: ' ',
  emsp: ' ',
  thinsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  bull: '•',
  middot: '·',
  copy: '©',
  reg: '®',
  trade: '™',
  euro: '€',
  pound: '£',
  yen: '¥',
  cent: '¢',
  laquo: '«',
  raquo: '»',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  times: '×',
  divide: '÷',
  deg: '°',
  plusmn: '±',
  frac12: '½',
  frac14: '¼',
  frac34: '¾',
  check: '✓',
  cross: '✗',
  star: '★'
};

const fromCodePoint = code => {
  if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) {
    return '';
  }
  // Lone surrogates throw; drop them instead of failing the whole message.
  try {
    return String.fromCodePoint(code);
  } catch {
    return '';
  }
};

export const decodeHtmlEntities = input =>
  String(input ?? '')
    .replace(/&#x([0-9a-f]+);?/gi, (_, code) => fromCodePoint(parseInt(code, 16)))
    .replace(/&#(\d+);?/g, (_, code) => fromCodePoint(Number(code)))
    .replace(/&([a-z][a-z0-9]*);/gi, (match, name) => NAMED_ENTITIES[name.toLowerCase()] ?? match);

const stripTagsLite = value => String(value ?? '').replace(/<[^>]*>/g, '').trim();

// Wrap inner content in a WhatsApp marker while keeping surrounding whitespace
// outside the markers — "* bold *" does not render in WhatsApp, "*bold*" does.
/**
 * Wrap inner content in a WhatsApp marker.
 *
 * WhatsApp only renders a marker pair on a single line, and nesting a marker
 * inside an identical one breaks both. This helper therefore:
 *  - leaves content containing newlines unbolded (it would render literally),
 *  - strips the same marker from the inner text so we never emit `**a**` or
 *    `` `a`b` `` (an unbalanced pair swallows the rest of the message).
 */
const wrapMarker = (marker, inner) => {
  const text = String(inner ?? '');
  const parts = /^(\s*)([\s\S]*?)(\s*)$/.exec(text);
  if (!parts || !parts[2]) {
    return text;
  }
  let body = parts[2];
  if (body.includes('\n')) {
    // Multi-line content cannot be marked as a whole; leave it plain.
    return text;
  }
  if (body.includes(marker)) {
    body = body.split(marker).join('');
    if (!body.trim()) {
      return text;
    }
  }
  return `${parts[1]}${marker}${body}${marker}${parts[3]}`;
};

const attrValue = (tagSource, attribute) => {
  const match = new RegExp(`\\b${attribute}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(String(tagSource ?? ''));
  if (!match) {
    return '';
  }
  return decodeHtmlEntities((match[1] ?? match[2] ?? match[3] ?? '').trim());
};

const MEDIA_TAG = '(?:img|video|audio|source|track|iframe|embed|object|picture)';

const isRemoteUrl = value => /^(?:https?:)?\/\//i.test(String(value ?? '').trim());

/**
 * Collect every remote media URL referenced by an HTML snippet.
 */
export const extractRemoteMedia = html => {
  const urls = [];
  const push = raw => {
    const rawUrl = String(raw ?? '').trim();
    const url = rawUrl.startsWith('//') ? `https:${rawUrl}` : rawUrl;
    if (isRemoteUrl(url) && !urls.includes(url)) {
      urls.push(url);
    }
  };
  const source = String(html ?? '');
  for (const match of source.matchAll(new RegExp(`<${MEDIA_TAG}\\b[^>]*>`, 'gi'))) {
    push(attrValue(match[0], 'src'));
    push(attrValue(match[0], 'poster'));
    push(attrValue(match[0], 'data-src'));
    const srcset = attrValue(match[0], 'srcset');
    for (const candidate of srcset.split(',')) {
      push(candidate.trim().split(/\s+/)[0]);
    }
  }
  for (const match of source.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]+))\s*\)/gi)) {
    push(match[1] ?? match[2] ?? match[3]);
  }
  return urls;
};

/**
 * Collect remote media element URLs suitable for sending as native WhatsApp media.
 * CSS resources are intentionally excluded.
 */
export const extractRemoteMediaFiles = html => {
  const urls = [];
  const push = raw => {
    const rawUrl = String(raw ?? '').trim();
    const url = rawUrl.startsWith('//') ? `https:${rawUrl}` : rawUrl;
    if (isRemoteUrl(url) && !urls.includes(url)) {
      urls.push(url);
    }
  };
  for (const match of String(html ?? '').matchAll(/<(img|video|audio|source|iframe|embed|object)\b[^>]*>/gi)) {
    const tag = /^<([a-z]+)/i.exec(match[0])?.[1]?.toLowerCase();
    const source = attrValue(match[0], 'src') || attrValue(match[0], 'data-src');
    if (source) {
      push(source);
    } else {
      const firstSourceSetCandidate = attrValue(match[0], 'srcset').split(',')[0]?.trim().split(/\s+/)[0];
      push(firstSourceSetCandidate);
    }
    if (tag === 'video' && !source) {
      push(attrValue(match[0], 'poster'));
    }
  }
  return urls;
};

/**
 * Remove media elements that point at a remote URL. Inline media (data: URIs)
 * is kept, since the client can verify it without a network fetch.
 *
 * @returns {{ html: string, removed: string[] }}
 */
export const stripUnverifiableMedia = html => {
  const source = String(html ?? '');
  const removed = extractRemoteMedia(source);
  if (!removed.length) {
    return { html: source, removed };
  }
  let output = source;
  output = output.replace(new RegExp(`<${MEDIA_TAG}\\b[^>]*>`, 'gi'), tag => {
    const referencesRemoteMedia =
      isRemoteUrl(attrValue(tag, 'src')) ||
      isRemoteUrl(attrValue(tag, 'poster')) ||
      isRemoteUrl(attrValue(tag, 'data-src')) ||
      attrValue(tag, 'srcset')
        .split(',')
        .some(candidate => isRemoteUrl(candidate.trim().split(/\s+/)[0]));
    return referencesRemoteMedia ? '' : tag;
  });
  // Drop now-empty media wrappers and orphaned closing tags.
  output = output.replace(/<(video|audio|picture)\b[^>]*>\s*<\/\1>/gi, '');
  for (const name of ['video', 'audio', 'picture', 'object', 'iframe']) {
    if (!new RegExp(`<${name}\\b`, 'i').test(output)) {
      output = output.replace(new RegExp(`</${name}\\s*>`, 'gi'), '');
    }
  }
  output = output.replace(/\bsrcset\s*=\s*(?:"[^"]*"|'[^']*')/gi, '');
  output = output.replace(/url\(\s*(?:"[^"]*"|'[^']*'|[^)\s]*)\s*\)/gi, match =>
    /(?:https?:)?\/\//i.test(match) ? 'none' : match
  );
  return { html: output, removed };
};

/**
 * Hosts referenced by an HTML snippet, used to populate `trusted_sources`.
 */
export const htmlTrustedHosts = (html, extra = []) => {
  const hosts = new Set();
  const scan = value => {
    for (const match of String(value ?? '').matchAll(/https?:\/\/([^/\s"'<>)]+)/gi)) {
      hosts.add(match[1].toLowerCase());
    }
  };
  scan(html);
  for (const value of Array.isArray(extra) ? extra : [extra]) {
    const raw = String(value ?? '').trim();
    if (!raw) continue;
    if (/^https?:\/\//i.test(raw) || raw.startsWith('//')) {
      scan(raw.startsWith('//') ? `https:${raw}` : raw);
    } else {
      // Bare hostname (e.g. 'cdn.example') — accept directly.
      hosts.add(raw.replace(/^\/+/, '').split('/')[0].toLowerCase());
    }
  }
  return [...hosts];
};

const normalizeWhatsAppText = input => {
  const segments = String(input ?? '')
    .replace(/\r\n?/g, '\n')
    .split('```');
  const normalized = segments
    .map((segment, index) => {
      if (index % 2 === 1) {
        return segment;
      }
      return segment
        .replace(/[ \t]+$/gm, '')
        .replace(/^[ \t]+/gm, '')
        .replace(/[ \t]{2,}/g, ' ')
        .replace(/ \|\s*$/gm, '');
    })
    .join('```');
  return normalized
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]+\n/g, '\n')
    .trim();
};

/**
 * Neutralise unpaired WhatsApp formatting markers in already-converted text.
 *
 * We walk code-fenced regions first (their contents are literal) and then
 * check each marker. A marker is only kept if it has a matching partner later
 * in the same region; otherwise it is escaped with a zero-width join so it
 * cannot begin an unterminated run that swallows the rest of the message.
 */
const balanceMarkers = input => {
  const ZWJ = '\u2060';
  const parts = String(input ?? '').split('```');
  return parts
    .map((part, index) => {
      if (index % 2 === 1) {
        // Inside a fenced block: leave content untouched.
        return part;
      }
      // Work per line: WhatsApp markers do not span newlines.
      return part
        .split('\n')
        .map(line => {
          let out = line;
          for (const marker of ['*', '_', '~', '`']) {
            const positions = [];
            for (let i = 0; i < out.length; i += 1) {
              if (out[i] === marker) positions.push(i);
            }
            if (positions.length % 2 === 0) {
              continue;
            }
            // Escape the trailing (unpaired) marker.
            const last = positions[positions.length - 1];
            out = `${out.slice(0, last)}${ZWJ}${out.slice(last)}`;
          }
          return out;
        })
        .join('\n');
    })
    .join('```');
};

/**
 * Convert HTML to WhatsApp-native text with real formatting.
 *
 * @param {string} html
 * @param {{ maxLength?: number, keepMedia?: 'link'|'drop' }} [options]
 * @returns {string}
 */
export const htmlToWhatsAppText = (html, options = {}) => {
  const maxLength =
    Number.isFinite(options.maxLength) && options.maxLength > 0 ? Math.floor(options.maxLength) : 4000;
  const keepMedia = options.keepMedia !== 'drop';

  let text = String(html ?? '');

  // Never render code/stylesheet/template bodies.
  text = text.replace(/<(script|style|head|template|noscript)\b[\s\S]*?<\/\1>/gi, ' ');
  text = text.replace(/<!--[\s\S]*?-->/g, ' ');

  // Fenced code blocks become WhatsApp monospace blocks.
  text = text.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_, body) => {
    const code = decodeHtmlEntities(stripTagsLite(body))
      .replace(/\r\n?/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    return code ? `\n\`\`\`\n${code}\n\`\`\`\n` : '';
  });

  // Inline code.
  text = text.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_, body) => {
    const code = decodeHtmlEntities(stripTagsLite(body));
    return code.trim() ? wrapMarker('`', code) : code;
  });

  // Media: surface the URL as text instead of an unverifiable inline file.
  // Runs before the <a> rule so an <img> inside a link still surfaces its src.
  // <picture>/<track> are skipped (their child <img>/<source> carries the URL).
  text = text.replace(new RegExp(`<${MEDIA_TAG}\\b([^>]*)\\/?>`, 'gi'), match => {
    if (!keepMedia) {
      return '';
    }
    const tag = /^<([a-z]+)/i.exec(match)?.[1]?.toLowerCase() ?? '';
    const attrs = match.replace(/^<[a-z]+/i, '').replace(/\/?>$/, '');
    const url =
      tag === 'img' || tag === 'iframe' || tag === 'embed' || tag === 'object'
        ? attrValue(attrs, 'src') || attrValue(attrs, 'data-src')
        : tag === 'video' || tag === 'audio' || tag === 'source'
          ? attrValue(attrs, 'src')
          : '';
    return url ? ` ${url} ` : ' ';
  });

  // Links keep their target so recipients can still open them.
  text = text.replace(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi, (_, attrs, label) => {
    const href = attrValue(attrs, 'href');
    // Preserve an inner media URL already surfaced by the media pass.
    const mediaUrl = /(?:^|\s)(https?:\/\/[^\s]+)/i.exec(label)?.[1];
    const labelText = decodeHtmlEntities(stripTagsLite(label)).trim();
    if (!href) {
      return labelText || (mediaUrl ? ` ${mediaUrl} ` : '');
    }
    const shown = labelText || mediaUrl || '';
    if (!shown || shown === href) {
      return href;
    }
    // Don't wrap a URL label in parens that duplicate the href.
    return shown.includes(href) ? shown : `${shown} (${href})`;
  });

  // Inline formatting first, so nested markup inside headings survives.
  text = text.replace(/<(b|strong)\b[^>]*>([^\n]*?)<\/\1>/gi, (_, _tag, body) => wrapMarker('*', body));
  text = text.replace(/<(i|em)\b[^>]*>([^\n]*?)<\/\1>/gi, (_, _tag, body) => wrapMarker('_', body));
  text = text.replace(/<(s|strike|del)\b[^>]*>([^\n]*?)<\/\1>/gi, (_, _tag, body) => wrapMarker('~', body));

  // Quotes.
  text = text.replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, (_, body) => {
    const inner = decodeHtmlEntities(stripTagsLite(body));
    if (!inner) {
      return '\n';
    }
    return `\n${inner
      .split('\n')
      .map(line => `> ${line.trim()}`)
      .join('\n')}\n`;
  });

  // Headings become bold lines. If the heading already contains WhatsApp
  // markers (from nested <b>/<i>), skip the outer bold: "*a *b**" does not
  // render, plain "a *b*" does.
  text = text.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_, _level, body) => {
    const heading = String(body).replace(/^\s+|\s+$/g, '');
    if (!heading) {
      return '\n';
    }
    return /[*_~`]/.test(heading) ? `\n${heading}\n` : `\n${wrapMarker('*', heading)}\n`;
  });

  // Details/summary and definition lists: keep the pieces on their own lines
  // instead of mashing them into one word ("QA", "TD").
  text = text.replace(/<summary\b[^>]*>/gi, '\n');
  text = text.replace(/<\/summary>/gi, '\n');
  text = text.replace(/<(\/?)details\b[^>]*>/gi, '\n');
  text = text.replace(/<dt\b[^>]*>/gi, '\n');
  text = text.replace(/<dd\b[^>]*>/gi, '\n• ');
  text = text.replace(/<\/dl>/gi, '\n\n');
  // <mark> has no WhatsApp equivalent; keep the text, no marker.
  text = text.replace(/<\/?mark\b[^>]*>/gi, '');

  // Lists: a single left-to-right pass so nesting depth is tracked correctly.
  // Ordered lists carry their index (honouring `start`); unordered get bullets.
  const listStack = [];
  text = text.replace(/<(\/?)(ol|ul|li)\b([^>]*)>/gi, (match, closing, tag, attrs) => {
    const name = tag.toLowerCase();
    if (name === 'li') {
      if (closing) return '';
      const counter = listStack.length ? listStack[listStack.length - 1] : null;
      if (counter === null) return '\n• ';
      listStack[listStack.length - 1] = counter + 1;
      return `\n${counter}. `;
    }
    if (closing) {
      listStack.pop();
      return '\n\n';
    }
    if (name === 'ol') {
      const start = Number(attrValue(attrs, 'start'));
      listStack.push(Number.isFinite(start) && start > 0 ? start : 1);
    } else {
      listStack.push(null);
    }
    return '\n';
  });
  text = text.replace(/<\/(td|th)>/gi, ' | ');
  text = text.replace(/<\/tr>/gi, '\n');

  // Block boundaries.
  text = text.replace(/<br\s*\/?>/gi, '\n');
  text = text.replace(/<hr\b[^>]*>/gi, '\n---\n');
  text = text.replace(/<\/(p|div|section|article|header|footer|main|aside|figure|figcaption|tr|table|body|html)>/gi, '\n');

  // Anything left is not renderable by WhatsApp.
  text = text.replace(/<[^>]*>/g, '');
  text = decodeHtmlEntities(text);

  // A lone WhatsApp marker would start formatting that never terminates and
  // swallow the rest of the message. Drop unpaired markers from plain text
  // (region-aware: we only touch markers we are not emitting as formatting).
  text = balanceMarkers(text);

  text = normalizeWhatsAppText(text);

  return text.length > maxLength ? `${text.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…` : text;
};
