import assert from 'node:assert/strict';
import {
  decodeHtmlEntities,
  extractRemoteMedia,
  extractRemoteMediaFiles,
  htmlToWhatsAppText,
  htmlTrustedHosts,
  stripUnverifiableMedia
} from '../lib/Utils/rich-html.js';

// --- basic formatting ------------------------------------------------------
assert.equal(htmlToWhatsAppText('<b>bold</b>'), '*bold*');
assert.equal(htmlToWhatsAppText('<strong>bold</strong>'), '*bold*');
assert.equal(htmlToWhatsAppText('<i>italic</i>'), '_italic_');
assert.equal(htmlToWhatsAppText('<em>italic</em>'), '_italic_');
assert.equal(htmlToWhatsAppText('<s>struck</s>'), '~struck~');
assert.equal(htmlToWhatsAppText('<del>struck</del>'), '~struck~');

// Nested inline formatting
assert.equal(htmlToWhatsAppText('<b>bold <i>and italic</i></b>'), '*bold _and italic_*');

// --- marker safety ---------------------------------------------------------
// Identical nested markers must not produce `**x**` (unbalanced pair).
assert.equal(htmlToWhatsAppText('<b><b>x</b></b>'), '*x*');
// A marker-containing body must not emit an unterminated run.
assert.equal(htmlToWhatsAppText('<code>a`b</code>'), '`ab`');

// Multi-line bold cannot be marked as a whole (WhatsApp markers are per-line).
assert.equal(htmlToWhatsAppText('<b>line one\nline two</b>'), 'line one\nline two');

// A stray single marker in plain text is neutralised (escaped) so the rest of
// the message is not swallowed by an unterminated run.
const stray = htmlToWhatsAppText('total * of 5');
assert.ok(!/\* of 5$/.test(stray) || stray.includes('\u2060'), 'stray marker escaped');
assert.equal(htmlToWhatsAppText('a *b* c'), 'a *b* c', 'balanced markers preserved');

// snake_case is not treated as italic; the underscore is escaped.
const snake = htmlToWhatsAppText('snake_case and <b>bold</b>');
assert.match(snake, /snake\u2060_case and \*bold\*/);

// --- code blocks -----------------------------------------------------------
assert.equal(
  htmlToWhatsAppText('<pre><code class="language-js">const a = 1;</code></pre>'),
  '```\nconst a = 1;\n```'
);
assert.equal(htmlToWhatsAppText('<code>x</code> and <b>y</b>'), '`x` and *y*');

// --- links -----------------------------------------------------------------
assert.equal(htmlToWhatsAppText('<a href="https://x.com">site</a>'), 'site (https://x.com)');
assert.equal(htmlToWhatsAppText('<a href="https://x.com">https://x.com</a>'), 'https://x.com');
assert.equal(htmlToWhatsAppText('<a href="https://x.com"></a>'), 'https://x.com');
// A link wrapping an image surfaces the image URL, not the bare href.
assert.equal(
  htmlToWhatsAppText('<a href="https://x.com"><img src="https://y.com/i.png"></a>'),
  'https://y.com/i.png (https://x.com)'
);

// --- lists -----------------------------------------------------------------
assert.equal(htmlToWhatsAppText('<ul><li>a</li><li>b</li></ul>'), '• a\n• b');
assert.equal(htmlToWhatsAppText('<ol><li>one</li><li>two</li></ol>'), '1. one\n2. two');
assert.equal(htmlToWhatsAppText('<ol start="5"><li>five</li><li>six</li></ol>'), '5. five\n6. six');
// Nested lists keep the parent numbering.
assert.equal(
  htmlToWhatsAppText('<ol><li>a<ul><li>b</li></ul></li><li>c</li></ol>'),
  '1. a\n\n• b\n\n2. c'
);
assert.equal(
  htmlToWhatsAppText('<ol><li>a<ol><li>b</li></ol></li><li>c</li></ol>'),
  '1. a\n\n1. b\n\n2. c'
);

// --- tables ----------------------------------------------------------------
assert.equal(
  htmlToWhatsAppText('<table><tr><th>H1</th><th>H2</th></tr><tr><td>a</td><td>b</td></tr></table>'),
  'H1 | H2\na | b'
);

// --- quotes ----------------------------------------------------------------
assert.equal(htmlToWhatsAppText('<blockquote>x</blockquote>'), '> x');

// --- headings --------------------------------------------------------------
assert.equal(htmlToWhatsAppText('<h2>Title</h2>'), '*Title*');
assert.equal(htmlToWhatsAppText('<h2><b>Title</b></h2>'), '*Title*');

// --- details / definition lists -------------------------------------------
assert.equal(htmlToWhatsAppText('<details><summary>Q</summary>A</details>'), 'Q\nA');
assert.equal(htmlToWhatsAppText('<dl><dt>T</dt><dd>D</dd></dl>'), 'T\n• D');
assert.equal(htmlToWhatsAppText('<mark>hi</mark>'), 'hi');

// --- entities --------------------------------------------------------------
assert.equal(htmlToWhatsAppText('5 &gt; 3 &amp; 2 &lt; 4'), '5 > 3 & 2 < 4');
assert.equal(decodeHtmlEntities('a&nbsp;&nbsp;b'), 'a  b');

// --- scripts are never rendered -------------------------------------------
assert.equal(htmlToWhatsAppText('a<script>bad()</script>b'), 'a b');

// --- media -----------------------------------------------------------------
const imgHtml = '<p>see <img src="https://cdn.example/x.png"> now</p>';
assert.equal(htmlToWhatsAppText(imgHtml), 'see https://cdn.example/x.png now');
assert.equal(htmlToWhatsAppText(imgHtml, { keepMedia: 'drop' }), 'see now');
assert.deepEqual(extractRemoteMedia(imgHtml), ['https://cdn.example/x.png']);

// --- stripUnverifiableMedia -----------------------------------------------
const stripped = stripUnverifiableMedia('<p>hi</p><img src="https://cdn.example/x.png">');
assert.ok(stripped.html.includes('hi'));
assert.ok(!stripped.html.includes('cdn.example'));
assert.deepEqual(stripped.removed, ['https://cdn.example/x.png']);

// Data-URI media is verifiable and survives stripping.
const kept = stripUnverifiableMedia('<img src="data:image/png;base64,iVBORw0KGgo=">');
assert.ok(kept.html.includes('data:image/png;base64'));

// protocol-relative becomes https
assert.deepEqual(extractRemoteMedia('<img src="//cdn.example/a.png">'), ['https://cdn.example/a.png']);

// --- trusted hosts ---------------------------------------------------------
const hosts = htmlTrustedHosts('<img src="https://cdn.example/a.png"><a href="https://site.com">s</a>');
assert.ok(hosts.includes('cdn.example'));
assert.ok(hosts.includes('site.com'));
assert.ok(htmlTrustedHosts('<img src="https://a.example/x">', ['extra.example']).includes('extra.example'));

// --- files -----------------------------------------------------------------
const files = extractRemoteMediaFiles('<img src="https://cdn.example/a.png"><video src="https://cdn.example/b.mp4"></video>');
assert.equal(files.length, 2);
assert.ok(files.every(f => typeof f === 'string'), 'returns URL strings');
assert.ok(files.includes('https://cdn.example/a.png'));

// srcset candidate is used when there is no src
assert.deepEqual(
  extractRemoteMediaFiles('<img srcset="https://cdn.example/s1.png 1x, https://cdn.example/s2.png 2x">'),
  ['https://cdn.example/s1.png']
);

console.log('Rich HTML tests passed.');
