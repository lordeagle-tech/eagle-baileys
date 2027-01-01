/**
 * rich-reply.js — unified rich / fake-quoted reply helpers for eagle-baileys.
 *
 * Consolidates the 11 `replyVariant` styles from ExoFloods Gen32
 * (exo-serialize.js m.reply, temp/exo-context.js createFakeQuoted,
 * lib/jpm.js getVerifiedQuoted, lib/sendcard.js + lib/connection/richui.js
 * HTML cards) into one dependency-free module.
 *
 * No extra dependencies: thumbnails/documents/videos are caller-supplied
 * Buffers (Exo used sharp + bundled assets; resize before calling if needed).
 *
 * WARNING: several variants quote messages that never existed and/or dress
 * the reply as verified / Meta AI / newsletter-forwarded. That is
 * fake-verified impersonation dressing — it does not make an account
 * verified, rendering is client-dependent, and WhatsApp can change or
 * block it. Use at your own risk.
 *
 * Usage:
 *   import { sendRichReply, RichReplyVariant } from '@lordeagle21/baileys'
 *   await sendRichReply(sock, jid, 'Only Owner', {
 *     variant: RichReplyVariant.CONTACT_CARD, // 2, the screenshot style
 *     cardName: '𝐙𝐘𝐍𝐄𝐗-𝐌𝐃',
 *     metaAiHeader: true,           // exact Exo variant-2 quote (see below)
 *     document: packageJsonBuffer,  // Exo sends document-with-caption;
 *                                   // without it this falls back to plain
 *                                   // text, which renders as a compact quote
 *     jpegThumbnail: viewerPicBuffer, // command sender/viewer profile pic
 *   })
 *   await sendHtmlCard(sock, jid, '<h1>Hello</h1>', { title: 'Menu' })
 *
 * EXO SCREENSHOT RENDERING (variant 2, corrected 2027-01-01):
 *   The large "Meta AI ✓ / Verified Meta AI Automatic" block + big contact
 *   card ("<bot name> / View details") + caption text below is Exo
 *   exo-serialize.js replyVariant 2 EXACTLY, and every field matters:
 *     quoted key:      { participant: '0@s.whatsapp.net',
 *                        remoteJid: 'status@broadcast' }   // NO fromMe, NO id
 *     quoted message:  contactMessage {
 *                        displayName: '🪸 <bot name>',
 *                        vcard: 'BEGIN:VCARD\nVERSION:3.0\nN:XL;ttname,;;;\n'
 *                             + 'FN:ttname\n'
 *                             + 'item1.TEL;waid=13135550002:+1 (313) 555-0002\n'
 *                             + 'item1.X-ABLabel:Ponsel\nEND:VCARD',
 *                        sendEphemeral: true }
 *     main message:    documentMessage-with-caption { document: <bytes>,
 *                        mimetype: 'image/png', fileName: <bot name>,
 *                        fileLength: 99999999999999,
 *                        jpegThumbnail: <300x300 image>, caption: text }
 *   WhatsApp resolves the quoted contact's waid (13135550002 = Meta AI's
 *   official number) for the verified header/card. Putting Meta AI in
 *   key.participant instead (our first version) renders only a compact
 *   "Meta AI ✓ • Status / Contact: <bot name>" quote — wrong.
 *   metaAiHeader: true therefore means this exact Exo quote: participant
 *   stays '0@s.whatsapp.net', waid is Meta AI, vcard name fields are the
 *   literal 'ttname'. The viewer/sender profile picture Exo shows is the
 *   document jpegThumbnail (caller supplies the sender's pic buffer);
 *   it is NOT the vcard waid in variant 2. (Variant 11 is the one with
 *   waid = sender number; there senderJid still drives the waid.)
 *   senderJid must be a resolved phone JID for variant 11 waid use: a
 *   @lid has no phone digits, so resolve LID first — never guessed.
 */
import { randomUUID } from 'crypto'

export const RichReplyVariant = Object.freeze({
    PLAIN: 1,                    // text, quoted = original message
    CONTACT_CARD: 2,             // document/text quoting fake contact card (Meta AI look)
    GIF: 3,                      // gifPlayback video + caption
    LINK_PREVIEW_NEWSLETTER: 4,  // externalAdReply preview + forwarded-newsletter context
    ORDER_QUOTE: 5,              // text quoting fake orderMessage
    DOCUMENT: 6,                 // document + caption, quoted = original
    INTERACTIVE_LOCATION: 7,     // viewOnce interactive, location header
    INTERACTIVE_SIGNUP: 8,       // viewOnce interactive, inapp_signup button, order quote in context
    ORDER: 9,                    // raw orderMessage relay
    PAYMENT_REQUEST: 10,         // raw requestPaymentMessage relay
    LINK_PREVIEW_CONTACT: 11,    // extendedText link preview quoting fake contact card
    HTML_CARD: 'html'            // botForwardedMessage richResponse HTML card
})

const digits = (v) => String(v ?? '').replace(/\D/g, '')

export const META_AI_JID = '13135550002@s.whatsapp.net'
export const META_AI_NUMBER = '13135550002'
export const META_AI_BOT_JID = '867051314767696@bot'

/** Command sender/viewer JID from options: senderJid | viewerJid | m.sender. */
const senderJidOf = (o = {}) => o.senderJid || o.viewerJid || o.m?.sender || undefined

/** Phone digits usable as vcard waid; '' for @lid/@bot/newsletter JIDs. */
const waidDigitsOf = (jid) => {
    const s = String(jid ?? '')
    if (s.includes('@') && !s.endsWith('@s.whatsapp.net')) return ''
    return digits(s.split('@')[0].split(':')[0])
}

/** Fake quoted contact card.
 *  metaAiHeader: true = exact Exo variant-2 quote (participant
 *  '0@s.whatsapp.net', remoteJid 'status@broadcast', no fromMe/id,
 *  displayName '🪸 <cardName>', literal-ttname vcard with
 *  waid=13135550002:+1 (313) 555-0002, sendEphemeral) — this is what
 *  renders the large Meta AI verified block + contact card. Do NOT put
 *  Meta AI in key.participant: that renders a compact Status quote.
 *  Without metaAiHeader: waid defaults to senderJid/viewerJid (Exo
 *  variant 11, viewer's profile pic on the card), explicit cardNumber
 *  overrides; participant defaults to '0@s.whatsapp.net'. */
export function fakeQuotedContact(options = {}) {
    const { cardName = 'Bot', cardNumber, verified = false, org, sendEphemeral = true, metaAiHeader = false } = options
    if (metaAiHeader) {
        return {
            key: {
                participant: options.participant || options.headerJid || '0@s.whatsapp.net',
                remoteJid: 'status@broadcast'
            },
            message: {
                contactMessage: {
                    displayName: `🪸 ${cardName}`,
                    vcard: 'BEGIN:VCARD\nVERSION:3.0\nN:XL;ttname,;;;\nFN:ttname\nitem1.TEL;waid=13135550002:+1 (313) 555-0002\nitem1.X-ABLabel:Ponsel\nEND:VCARD',
                    sendEphemeral: true
                }
            }
        }
    }
    const participant = options.participant || options.headerJid
    const num = digits(cardNumber) || waidDigitsOf(senderJidOf(options))
    const vcard = [
        'BEGIN:VCARD',
        'VERSION:3.0',
        `N:XL;${cardName};;;`,
        `FN:${cardName}`,
        ...(org || verified ? [`ORG:${org || 'Verified Bot'}`] : []),
        ...(num ? [`item1.TEL;waid=${num}:+${num}`, 'item1.X-ABLabel:Ponsel'] : []),
        'END:VCARD'
    ].join('\n')
    return {
        key: { fromMe: false, participant: participant || '0@s.whatsapp.net', remoteJid: 'status@broadcast' },
        message: {
            contactMessage: {
                displayName: verified ? `✅ ${cardName}` : cardName,
                vcard,
                ...(sendEphemeral ? { sendEphemeral: true } : {})
            }
        }
    }
}

/** Exo temp/exo-context.js createFakeQuoted(botName, verified). */
export function createFakeQuoted(botName = 'Bot', verified = true, options = {}) {
    return fakeQuotedContact({ cardName: botName, verified, ...options })
}

/** Exo lib/jpm.js getVerifiedQuoted(), parameterised. */
export function getVerifiedQuoted({ cardName = 'Bot', ...options } = {}) {
    return fakeQuotedContact({ cardName, ...options }) // senderJid/viewerJid/metaAiHeader pass through
}

/** Forwarded-newsletter contextInfo (Exo saluranCtx / variants 4 & 11). */
export function newsletterContextInfo({ newsletterJid, newsletterName, forwardingScore = 9, serverMessageId, mentions = [] } = {}) {
    return {
        mentionedJid: mentions,
        isForwarded: true,
        forwardingScore,
        ...(newsletterJid ? {
            forwardedNewsletterMessageInfo: {
                newsletterJid,
                newsletterName: newsletterName || '',
                ...(serverMessageId !== undefined ? { serverMessageId } : {})
            }
        } : {})
    }
}

/** externalAdReply contextInfo (Exo variant 4 preview / RPG context). */
export function externalAdReplyContextInfo({ title = '', body = '', sourceUrl = '', thumbnail, mediaType = 1, renderLargerThumbnail = false, mentions = [], ...rest } = {}) {
    return {
        mentionedJid: mentions,
        ...rest,
        externalAdReply: {
            title,
            body,
            sourceUrl,
            mediaType,
            renderLargerThumbnail,
            ...(thumbnail ? { thumbnail } : {})
        }
    }
}

function fakeOrderQuote({ botName = 'Bot', chatJid, thumbnail, orderTitle = 'System Notification', currency = 'IDR', totalAmount1000 = '1000000', itemCount = 999 } = {}) {
    return {
        key: { participant: '0@s.whatsapp.net', remoteJid: chatJid, fromMe: false },
        message: {
            orderMessage: {
                orderId: '123456',
                itemCount,
                status: 1,
                surface: 1,
                message: botName,
                orderTitle,
                sellerJid: '0@s.whatsapp.net',
                token: 'ARU1+',
                totalAmount1000: String(totalAmount1000),
                totalCurrencyCode: currency,
                ...(thumbnail ? { thumbnail } : {})
            }
        }
    }
}

const quotedMessageOf = (options) =>
    options.quotedMessage || options.quoted?.message || { conversation: options.quotedText || '' }

/**
 * Build (but do not send) a rich reply.
 * Returns { kind: 'send'|'relay', content, quoted? } — 'send' goes through
 * sock.sendMessage(jid, content, { quoted }), 'relay' through
 * sock.relayMessage(jid, content, {}).
 */
export function buildRichReply(text, options = {}) {
    const {
        variant = RichReplyVariant.PLAIN,
        botName = 'Bot',
        cardName = botName,
        cardNumber,
        participant,
        headerJid,
        metaAiHeader = false,
        mentions,
        quoted,               // original message object, for variants quoting it
        chatJid,
        thumbnail,            // Buffer, optional everywhere Exo used sharp/assets
        jpegThumbnail = thumbnail,
        document,             // Buffer for variants 2/6
        video,                // Buffer for variant 3
        fileName = botName,
        mimetype = 'image/png',
        fileLength = 99999999999999, // Exo variant 2/6 fake huge fileLength
        url = '',
        title = botName,
        description = '',
        newsletterJid,
        newsletterName,
        currency = 'IDR',
        amount1000 = '0',     // variant 10; Exo hard-coded a real-looking amount
        contextInfo: extraContext = {}
    } = options
    const senderJid = senderJidOf(options) // senderJid | viewerJid | m.sender
    const mentionList = mentions || (senderJid ? [senderJid] : []) // Exo: mentions || [m.sender]
    const contextInfo = { mentionedJid: mentionList, ...extraContext }
    // metaAiHeader = exact Exo v2 quote (waid=Meta AI, participant 0@);
    // otherwise waid=sender number (v11 viewer pic). See header docs.
    const contactQuoted = () => fakeQuotedContact({ cardName, cardNumber, participant, headerJid, metaAiHeader, senderJid })

    switch (variant) {
        case RichReplyVariant.CONTACT_CARD: // 2
            return document
                ? { kind: 'send', quoted: contactQuoted(), content: { document, mimetype, fileName, ...(fileLength ? { fileLength } : {}), ...(jpegThumbnail ? { jpegThumbnail } : {}), caption: text, contextInfo } }
                : { kind: 'send', quoted: contactQuoted(), content: { text, contextInfo } }
        case RichReplyVariant.GIF: // 3
            return video
                ? { kind: 'send', quoted, content: { video, caption: text, gifPlayback: true, contextInfo } }
                : { kind: 'send', quoted, content: { text, contextInfo } }
        case RichReplyVariant.LINK_PREVIEW_NEWSLETTER: // 4 (Exo sock.sendPreview)
            return {
                kind: 'send', quoted,
                content: {
                    text: url ? `${url}\n\n${text}` : text,
                    contextInfo: externalAdReplyContextInfo({
                        title, body: description, sourceUrl: url, thumbnail: jpegThumbnail, mentions: mentionList,
                        ...newsletterContextInfo({ newsletterJid, newsletterName, mentions: mentionList })
                    })
                }
            }
        case RichReplyVariant.ORDER_QUOTE: // 5
            return { kind: 'send', quoted: fakeOrderQuote({ botName, chatJid, thumbnail }), content: { text, contextInfo } }
        case RichReplyVariant.DOCUMENT: // 6
            return document
                ? { kind: 'send', quoted, content: { document, mimetype, fileName, ...(fileLength ? { fileLength } : {}), ...(jpegThumbnail ? { jpegThumbnail } : {}), caption: text, contextInfo } }
                : { kind: 'send', quoted, content: { text, contextInfo } }
        case RichReplyVariant.INTERACTIVE_LOCATION: // 7
            return {
                kind: 'relay',
                content: {
                    viewOnceMessage: {
                        message: {
                            messageContextInfo: {},
                            interactiveMessage: {
                                header: {
                                    hasMediaAttachment: true,
                                    locationMessage: {
                                        degreesLatitude: options.latitude ?? 0,
                                        degreesLongitude: options.longitude ?? 0,
                                        name: botName,
                                        address: options.address || 'Bot Wa Multi Device',
                                        ...(jpegThumbnail ? { jpegThumbnail } : {})
                                    }
                                },
                                body: { text },
                                contextInfo: { ...contextInfo, isForwarded: true, forwardingScore: 9 },
                                nativeFlowMessage: { buttons: options.buttons || [] }
                            }
                        }
                    }
                }
            }
        case RichReplyVariant.INTERACTIVE_SIGNUP: // 8
            return {
                kind: 'relay',
                content: {
                    viewOnceMessage: {
                        message: {
                            interactiveMessage: {
                                header: { title: botName },
                                body: { text },
                                nativeFlowMessage: { buttons: [{ name: 'inapp_signup', buttonParamsJson: '{}' }] },
                                contextInfo: {
                                    ...contextInfo,
                                    groupMentions: [],
                                    statusAttributions: [],
                                    participant: senderJid,
                                    quotedMessage: {
                                        orderMessage: {
                                            orderId: '8999999999999',
                                            ...(thumbnail ? { thumbnail } : {}),
                                            itemCount: 999,
                                            status: 1,
                                            surface: 1,
                                            message: options.quotedText || '',
                                            orderTitle: options.orderTitle || botName,
                                            sellerJid: '0@s.whatsapp.net',
                                            totalAmount1000: 0,
                                            totalCurrencyCode: currency
                                        }
                                    },
                                    remoteJid: chatJid,
                                    forwardingScore: 999,
                                    isForwarded: true
                                }
                            }
                        }
                    }
                }
            }
        case RichReplyVariant.ORDER: // 9
            return {
                kind: 'relay',
                content: {
                    orderMessage: {
                        orderId: options.orderId || 'WXX',
                        ...(thumbnail ? { thumbnail } : {}),
                        itemCount: 1,
                        status: 'INQUIRY',
                        surface: 'CATALOG',
                        message: text,
                        orderTitle: options.orderTitle || botName,
                        token: options.orderToken || '',
                        totalAmount1000: '0',
                        totalCurrencyCode: currency,
                        messageVersion: 1,
                        contextInfo: { mentionedJid: mentionList, participant: senderJid, quotedMessage: quotedMessageOf(options) }
                    }
                }
            }
        case RichReplyVariant.PAYMENT_REQUEST: // 10
            return {
                kind: 'relay',
                content: {
                    requestPaymentMessage: {
                        currencyCodeIso4217: currency,
                        amount1000: String(amount1000),
                        requestFrom: senderJid || '0@s.whatsapp.net',
                        noteMessage: {
                            extendedTextMessage: {
                                text,
                                contextInfo: { mentionedJid: mentionList, participant: senderJid, quotedMessage: quotedMessageOf(options) }
                            }
                        }
                    }
                }
            }
        case RichReplyVariant.LINK_PREVIEW_CONTACT: // 11
            // Exo uploaded thumbnail/favicon via prepareWAMessageMedia
            // (mediaTypeOverride 'thumbnail-link'); pass the resulting
            // faviconMMSMetadata in options if you want that dressing.
            return {
                kind: 'relay',
                quoted: contactQuoted(), // Exo v11: waid=senderNum -> viewer's profile pic, displayName=bot name
                content: {
                    extendedTextMessage: {
                        text: url ? `${url}\n${text}` : text,
                        matchedText: url,
                        title: botName,
                        description: description || 'Hello User',
                        ...(jpegThumbnail ? { jpegThumbnail } : {}),
                        previewType: 1,
                        ...(options.faviconMMSMetadata ? { faviconMMSMetadata: options.faviconMMSMetadata } : {}),
                        contextInfo: newsletterContextInfo({ newsletterJid, newsletterName, forwardingScore: 999, mentions: mentionList })
                    }
                }
            }
        case RichReplyVariant.HTML_CARD:
            return { kind: 'relay', content: buildHtmlCardMessage(text, options) }
        case RichReplyVariant.PLAIN: // 1
        default:
            return { kind: 'send', quoted, content: { text, contextInfo } }
    }
}

/** Send a rich reply of any variant through a Baileys socket. */
export async function sendRichReply(sock, jid, text, options = {}) {
    const built = buildRichReply(text, { chatJid: jid, ...options })
    if (built.kind === 'relay') {
        // Variant 11 quotes via generateWAMessageFromContent when available.
        if (built.quoted && typeof options.generateWAMessageFromContent === 'function') {
            const msg = options.generateWAMessageFromContent(jid, built.content, { quoted: built.quoted, userJid: sock.user?.id })
            return sock.relayMessage(jid, msg.message, { messageId: msg.key.id })
        }
        return sock.relayMessage(jid, built.content, {})
    }
    return sock.sendMessage(jid, built.content, built.quoted ? { quoted: built.quoted } : {})
}

/** HTML rich-response card message (Exo sendcard.js / richui.js sendHtml). */
export function buildHtmlCardMessage(html, { title = '', trustedSources = [], botJid, responseId = randomUUID() } = {}) {
    // richui sendHtml / htmlSender shape: no top-level __typename,
    // stringifyEscaped (non-ASCII as \uXXXX) before base64.
    const data = Buffer.from(JSON.stringify({
        response_id: responseId,
        sections: [{
            view_model: {
                primitive: {
                    __typename: 'GenAIaeacdsnwHtmlPrimitive',
                    payload: html,
                    trusted_sources: trustedSources
                },
                __typename: 'GenAISingleLayoutViewModel'
            }
        }]
    }).replace(/[\u007f-\uffff]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))).toString('base64')
    return {
        messageContextInfo: {
            deviceListMetadata: {},
            deviceListMetadataVersion: 2,
            botMetadata: {
                messageDisclaimerText: '',
                richResponseSourcesMetadata: { sources: [] },
                botResponseId: responseId
                // No placeholder verificationMetadata: fake proofs
                // {version:1,useCase:1} fail client verification
                // ("can't verify the security of this media", no Meta AI
                // attribution). AIRich verification:'auto' omits it;
                // htmlSender omits it too.
            }
        },
        botForwardedMessage: {
            message: {
                richResponseMessage: {
                    messageType: 1,
                    submessages: title ? [{ messageType: 2, messageText: String(title).slice(0, 120) }] : [],
                    unifiedResponse: { data },
                    contextInfo: {
                        forwardingScore: 1,
                        isForwarded: true,
                        ...(botJid ? { forwardedAiBotMessageInfo: { botJid } } : {}),
                        forwardOrigin: 4
                    }
                }
            }
        }
    }
}

export async function sendHtmlCard(sock, jid, html, options = {}) {
    return sock.relayMessage(jid, buildHtmlCardMessage(html, options), {})
}
const escapeHtml = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/**
 * Target construction (Exo richui.js): richui.install() wraps sock.sendMessage
 * so EVERY plain-text command reply becomes an HTML rich-response card;
 * sendHtml relays botForwardedMessage.richResponseMessage with
 * botMetadata.verificationMetadata proofs + forwardedAiBotMessageInfo
 * { botJid: '867051314767696@bot' }, then re-relays an edit (bypassDownload)
 * so the card renders inline. WhatsApp attributes it "Meta AI / Verified
 * Meta AI Automatic"; the HTML itself draws the large contact card (round
 * avatar + check badge, name / View details) with the reply text below.
 * Quoted-contact variants render only compact "WhatsApp Business • Status"
 * (testrich 1-6), so this is the default.
 */
export function contactCardHtml({ cardName = '𝐙𝐘𝐍𝐄𝐗-𝐌𝐃', picUrl = '', text = '' } = {}) {
    const body = escapeHtml(text).replace(/\n/g, '<br/>')
    // Avatar must be a data: URI (richui avatarUri) — external
    // profilePictureUrl hosts are not trusted_sources and render as a
    // broken-image icon. No pic -> initial-letter circle (richui
    // avatarHtml fallback), never an empty/broken <img>.
    const initial = (escapeHtml(cardName).match(/[A-Za-z0-9]/) || ['Z'])[0].toUpperCase()
    const avatar = picUrl && picUrl.startsWith('data:')
        ? `<img src="${escapeHtml(picUrl)}" style="display:block;width:56px;height:56px;border-radius:50%;object-fit:cover"/>`
        : `<div style="width:56px;height:56px;border-radius:50%;background:#7c5cff;color:#fff;font-size:24px;line-height:56px;text-align:center">${initial}</div>`
    // Meta AI attribution block drawn in the card (native attribution
    // does not render for unsigned rich responses; only "Forwarded").
    return `<div style="font-family:sans-serif;padding:12px">`
        + `<div style="border-left:3px solid #a970ff;padding:2px 0 2px 10px;margin-bottom:14px">`
        + `<div style="font-weight:bold">Meta AI <span style="color:#1d9bf0">✓</span></div>`
        + `<div style="opacity:.7">Verified Meta AI Automatic</div></div>`
        + `<div style="display:flex;align-items:center;gap:12px">`
        + `<div style="position:relative;width:56px;height:56px;flex:none">${avatar}`
        + `<span style="position:absolute;right:-2px;bottom:-2px;background:#fff;color:#111;border-radius:50%;width:20px;height:20px;line-height:20px;text-align:center;font-size:13px">✓</span></div>`
        + `<div><div style="font-weight:bold">${escapeHtml(cardName)}</div>`
        + `<div style="opacity:.7">View details</div></div></div>`
        + `<div style="margin-top:10px;white-space:pre-wrap">${body}</div></div>`
}

export const _avatarCache = new Map() // senderJid -> { uri, at }

/**
 * Fetch a profile picture and return a raw JPEG Buffer (no data-URI prefix).
 * `preview` is tried first; on failure it falls back to `image` so accounts
 * that only expose the full-size URL still resolve.
 */
export async function fetchProfilePictureBuffer(sock, jid, options = {}) {
    const { timeoutMs = 5000, maxBytes = 120 * 1024 } = options
    if (!jid || typeof sock?.profilePictureUrl !== 'function') return undefined
    for (const type of ['preview', 'image']) {
        try {
            const url = await sock.profilePictureUrl(jid, type)
            if (!url) continue
            const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
            if (!res.ok) continue
            const buf = Buffer.from(await res.arrayBuffer())
            if (buf.length && buf.length <= maxBytes) return buf
        } catch { /* try next type */ }
    }
    return undefined
}

async function avatarDataUri(sock, senderJid) {
    const hit = _avatarCache.get(senderJid)
    if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.uri
    let uri = ''
    // richui avatarUri: jpeg data URI, capped to keep the card payload sane.
    const buf = await fetchProfilePictureBuffer(sock, senderJid)
    if (buf) uri = `data:image/jpeg;base64,${buf.toString('base64')}`
    _avatarCache.set(senderJid, { uri, at: Date.now() })
    return uri
}

export async function sendContactCardReply(sock, jid, text, options = {}) {
    const { cardName = '𝐙𝐘𝐍𝐄𝐗-𝐌𝐃', senderJid, generateWAMessageFromContent } = options
    let picUrl = options.picUrl || ''
    if (!picUrl && senderJid?.endsWith('@s.whatsapp.net')) {
        picUrl = await avatarDataUri(sock, senderJid)
    }
    const responseId = randomUUID()
    const html = contactCardHtml({ cardName, picUrl, text })
    const message = buildHtmlCardMessage(html, {
        title: String(text).slice(0, 120), botJid: META_AI_BOT_JID, responseId,
    })
    const messageId = randomUUID().replace(/-/g, '').slice(0, 20)
    const sent = await sock.relayMessage(jid, message, { messageId })
    // Edit-bypass (htmlSender/AIRich): re-relay same message as an edit
    // so the card renders inline instead of behind a download button.
    // The edit relay MUST reuse the same messageId — a fresh id makes
    // WhatsApp show it as a second, unverified-media message.
    if (typeof generateWAMessageFromContent === 'function') {
        try {
            await new Promise((r) => setTimeout(r, 120))
            const key = { remoteJid: jid, fromMe: true, id: messageId }
            const edit = generateWAMessageFromContent(jid,
                { botForwardedMessage: { message: { protocolMessage: {
                    key, type: 14, timestampMs: Date.now(), editedMessage: message } } } },
                { messageId })
            await sock.relayMessage(jid, edit.message, { messageId })
        } catch { /* card already sent */ }
    }
    return sent
}

/**
 * Exo variant-2 VCARD-attached reply, relayed as a fully constructed proto.
 *
 * Why not sock.sendMessage(jid, content, { quoted }) like Exo's literal
 * code? Exo runs upstream Baileys, where generateWAMessageFromContent sets
 * contextInfo.stanzaId = quoted.key.id — undefined for the fake contact
 * key, so the field is omitted from the proto. Our fork instead sets
 * stanzaId = quoted.key.id || generateMessageIDV2() (lib/Utils/messages.js),
 * inventing a random stanza id for a nonexistent status@broadcast message;
 * WhatsApp then renders the compact "WhatsApp Business ✓ • Status /
 * Contact: NAME" quote instead of the large Meta AI block + contact card.
 * Embedding the contextInfo ourselves (participant 0@, remoteJid
 * status@broadcast, quotedMessage contactMessage, NO stanzaId) and
 * relaying the proto bypasses that normalization entirely.
 *
 * Main message = Exo variant 2 exactly: document-with-caption
 * (document = package.json bytes, mimetype image/png, fileName = bot
 * name, fileLength 99999999999999, jpegThumbnail = sender/viewer pic),
 * quoted contact displayName '🪸 NAME', ttname vcard with
 * waid=13135550002 (Meta AI), sendEphemeral true. No HTML anywhere.
 */
export function vcardQuotedContextInfo({ cardName = 'Bot', mentions = [], contextInfo: extra = {}, participant = '0@s.whatsapp.net', remoteJid = 'status@broadcast' } = {}) {
    return {
        mentionedJid: mentions,
        ...extra,
        // participant/remoteJid may be null to omit the field entirely
        // (testrich variants isolate whether remoteJid=status@broadcast
        // is what forces the compact 'Status / Contact' rendering).
        ...(participant ? { participant } : {}),
        ...(remoteJid ? { remoteJid } : {}),
        // stanzaId deliberately absent — see above.
        quotedMessage: {
            contactMessage: {
                displayName: `🪸 ${cardName}`,
                vcard: 'BEGIN:VCARD\nVERSION:3.0\nN:XL;ttname,;;;\nFN:ttname\nitem1.TEL;waid=13135550002:+1 (313) 555-0002\nitem1.X-ABLabel:Ponsel\nEND:VCARD',
                sendEphemeral: true
            }
        }
    }
}

export async function sendVcardReply(sock, jid, text, options = {}) {
    const {
        cardName = 'Bot', fileName = cardName,
        mimetype = 'image/png', fileLength = 99999999999999,
        mentions, contextInfo: extraContext, participant, remoteJid,
        prepareWAMessageMedia, generateWAMessageFromContent,
        thumbnail, avatarJid, resolveAvatar = true
    } = options
    const senderJid = senderJidOf(options)
    // The image shown on the card should be the person who used the command,
    // not a static sender image. When no thumbnail is supplied, resolve the
    // avatar of the command sender (or an explicit avatarJid) from WhatsApp.
    let document = options.document
    let jpegThumbnail = options.jpegThumbnail
    if (!document) {
        document = Buffer.from(JSON.stringify({ name: cardName }))
    }
    if (!jpegThumbnail && thumbnail) {
        jpegThumbnail = thumbnail
    }
    if (!jpegThumbnail && resolveAvatar) {
        const targetJid = avatarJid || senderJid
        if (targetJid) {
            jpegThumbnail = await fetchProfilePictureBuffer(sock, targetJid)
        }
    }
    const contextInfo = vcardQuotedContextInfo({
        cardName,
        mentions: mentions || (senderJid ? [senderJid] : []),
        contextInfo: extraContext,
        ...(participant !== undefined ? { participant } : {}),
        ...(remoteJid !== undefined ? { remoteJid } : {})
    })
    if (document && typeof prepareWAMessageMedia === 'function'
        && typeof generateWAMessageFromContent === 'function') {
        const media = await prepareWAMessageMedia(
            { document, mimetype, fileName },
            { upload: sock.waUploadToServer })
        const documentMessage = {
            ...media.documentMessage,
            caption: String(text),
            fileLength,
            ...(jpegThumbnail ? { jpegThumbnail } : {}),
            contextInfo
        }
        const msg = generateWAMessageFromContent(
            jid, { documentMessage }, { userJid: sock.user?.id })
        let relayId
        try {
            relayId = await sock.relayMessage(jid, msg.message, { messageId: msg.key.id })
        } catch (e) {
            // Relay was attempted: the message may already be delivered.
            // Mark it so callers do NOT fall back to a second send
            // (that fallback was one source of duplicate replies).
            e.vcardRelayAttempted = true
            e.vcardMessageId = msg.key.id
            throw e
        }
        // relayMessage returns a bare msgId string; sendMessage callers
        // expect { key, message }. Returning the string made sent.key
        // undefined, so e.g. ping's live-text path thought the send had
        // failed and fell through to a second reply — duplicate ping.
        return { key: { id: relayId || msg.key.id, remoteJid: jid, fromMe: true }, message: msg.message }
    }
    if (document) {
        // No prepare/generate injected: embedded contextInfo, NO quoted
        // option, so no stanzaId is invented for the fake contact.
        return sock.sendMessage(jid, {
            document, mimetype, fileName, fileLength,
            ...(jpegThumbnail ? { jpegThumbnail } : {}),
            caption: String(text), contextInfo
        }, {})
    }
    return sock.sendMessage(jid, { text: String(text), contextInfo }, {})
}

