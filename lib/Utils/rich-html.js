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
const wrapMarker = (marker, inner) => {
  const text = String(inner ?? '');
  const parts = /^(\s*)([\s\S]*?)(\s*)$/.exec(text);
  if (!parts || !parts[2]) {
    return text;
  }
  return `${parts[1]}${marker}${parts[2]}${marker}${parts[3]}`;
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
    scan(value);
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

  // Links keep their target so recipients can still open them.
  text = text.replace(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi, (_, attrs, label) => {
    const href = attrValue(attrs, 'href');
    const labelText = decodeHtmlEntities(stripTagsLite(label));
    if (!href) {
      return labelText;
    }
    if (!labelText || labelText === href) {
      return href;
    }
    return `${labelText} (${href})`;
  });

  // Inline formatting first, so nested markup inside headings survives.
  text = text.replace(/<(b|strong)\b[^>]*>([^\n]*?)<\/\1>/gi, (_, _tag, body) => wrapMarker('*', body));
  text = text.replace(/<(i|em)\b[^>]*>([^\n]*?)<\/\1>/gi, (_, _tag, body) => wrapMarker('_', body));
  text = text.replace(/<(s|strike|del)\b[^>]*>([^\n]*?)<\/\1>/gi, (_, _tag, body) => wrapMarker('~', body));

  // Media: surface the URL as text instead of an unverifiable inline file.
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

  // Lists and tables.
  text = text.replace(/<li\b[^>]*>/gi, '\n• ');
  text = text.replace(/<\/(ul|ol)>/gi, '\n\n');
  text = text.replace(/<\/(td|th)>/gi, ' | ');
  text = text.replace(/<\/tr>/gi, '\n');

  // Block boundaries.
  text = text.replace(/<br\s*\/?>/gi, '\n');
  text = text.replace(/<hr\b[^>]*>/gi, '\n---\n');
  text = text.replace(/<\/(p|div|section|article|header|footer|main|aside|figure|figcaption|tr|table|body|html)>/gi, '\n');

  // Anything left is not renderable by WhatsApp.
  text = text.replace(/<[^>]*>/g, '');
  text = decodeHtmlEntities(text);
  text = normalizeWhatsAppText(text);

  return text.length > maxLength ? `${text.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…` : text;
};
