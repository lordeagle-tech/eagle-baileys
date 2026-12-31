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
 *     senderJid: m.sender,          // command sender/viewer — see avatar note
 *     document: thumbBuffer,        // optional; falls back to plain text
 *     jpegThumbnail: thumbBuffer,   // optional
 *   })
 *   await sendHtmlCard(sock, jid, '<h1>Hello</h1>', { title: 'Menu' })
 *
 * AVATAR vs HEADER (Lord Eagle's correction — Exo variant 11):
 *   - Card avatar/profile picture = the vcard `waid=` number. Exo variant 11
 *     sets `waid=${senderNum}` (m.sender) while displayName stays the bot
 *     name, so WhatsApp shows the COMMAND SENDER/VIEWER's profile picture on
 *     the quoted contact card, not the bot's. Here: pass senderJid (alias
 *     viewerJid, or m: the message) and the waid defaults to that number.
 *     An explicit cardNumber overrides it (that number's picture then shows).
 *   - Quote header (author name / verified dressing above the card) =
 *     quoted key.participant. Exo defaults it to '0@s.whatsapp.net';
 *     variants 8-10 set participant: m.sender (sender name/avatar header).
 *     For the "Meta AI ✓" header pass metaAiHeader: true (participant =
 *     13135550002@s.whatsapp.net) or participant/headerJid explicitly.
 *     Header and avatar are independent: metaAiHeader + senderJid gives
 *     Meta AI header with the viewer's picture on the card.
 *   - senderJid must be a resolved phone JID (@s.whatsapp.net): a @lid has
 *     no phone digits for waid, so resolve LID first (participantAlt /
 *     lidMapping) — a @lid sender is ignored for waid, never guessed.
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

/** Command sender/viewer JID from options: senderJid | viewerJid | m.sender. */
const senderJidOf = (o = {}) => o.senderJid || o.viewerJid || o.m?.sender || undefined

/** Phone digits usable as vcard waid; '' for @lid/@bot/newsletter JIDs. */
const waidDigitsOf = (jid) => {
    const s = String(jid ?? '')
    if (s.includes('@') && !s.endsWith('@s.whatsapp.net')) return ''
    return digits(s.split('@')[0].split(':')[0])
}

/** Fake quoted contact card.
 *  Avatar: vcard waid — defaults to senderJid/viewerJid (command viewer,
 *  Exo variant 11), explicit cardNumber overrides.
 *  Header: key.participant — defaults to 0@s.whatsapp.net (Exo);
 *  metaAiHeader: true, or participant/headerJid, sets it separately. */
export function fakeQuotedContact(options = {}) {
    const { cardName = 'Bot', cardNumber, verified = false, org, sendEphemeral = true, metaAiHeader = false } = options
    const participant = options.participant || options.headerJid || (metaAiHeader ? META_AI_JID : undefined)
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
        fileLength,           // Exo faked 99999999999999; omitted unless caller sets it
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
    // Card avatar = viewer's picture via waid=sender number (unless explicit
    // cardNumber); header participant stays separate (metaAiHeader/participant).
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
    const data = Buffer.from(JSON.stringify({
        __typename: 'GenAIUnifiedResponse',
        response_id: responseId,
        sections: [{
            __typename: 'GenAIUnifiedResponseSection',
            view_model: {
                __typename: 'GenAISingleLayoutViewModel',
                primitive: {
                    __typename: 'GenAIaeacdsnwHtmlPrimitive',
                    payload: html,
                    trusted_sources: trustedSources
                }
            }
        }]
    })).toString('base64')
    return {
        messageContextInfo: {
            deviceListMetadata: {},
            deviceListMetadataVersion: 2,
            botMetadata: {
                messageDisclaimerText: '',
                botResponseId: responseId,
                verificationMetadata: { proofs: [{ version: 1, useCase: 1 }] }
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
