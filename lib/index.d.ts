export interface AuthenticationState {
  creds: Record<string, any>
  keys: Record<string, any>
}

export interface WASocketConfig {
  auth?: AuthenticationState
  pairingCode?: string
  showPairingPushNotification?: boolean
  version?: [number, number, number]
  autoUpdateWaWebVersion?: boolean
  waWebVersionFetchOptions?: Record<string, any>
  browser?: any
  logger?: any
  autoReconnect?: boolean
  maxReconnectAttempts?: number
  getMessage?: (key: any) => Promise<any>
  [key: string]: any
}

export interface WASocket {
  ev: any
  ws?: any
  user?: any
  authState?: AuthenticationState
  readonly connectionState: 'connecting' | 'open' | 'close'
  readonly isConnected: boolean
  waitForConnection: (timeoutMs?: number) => Promise<void>
  onConnected: (handler: () => void) => () => void
  waitForConnectionUpdate: (predicate: (update: any) => boolean, timeoutMs?: number) => Promise<any>
  reconnect: () => Promise<WASocket>
  end: (error?: any) => Promise<void> | void
  getConnectionHealth: () => {
    state: string
    connectedAt?: Date
    uptimeMs: number
    lastReceivedAt?: Date
    lastKeepAliveSent?: Date
    lastKeepAliveResponse?: Date
    keepAliveFailures: number
    lastDisconnect?: { at: Date; error?: any }
    reconnectable: boolean
    isReconnecting: boolean
  }
  sendAlbum: (jid: string, items: Array<{ image?: any; video?: any; [key: string]: any }>, options?: any) => Promise<{
    album: any
    messages: any[]
  }>
  sendStickerPack: (jid: string, pack: StickerPackOptions, options?: any) => Promise<{
    message: any
    stickerPackId: string | undefined
  }>
  createCallLink: (type: 'audio' | 'video', event?: { startTime: number }, timeoutMs?: number) => Promise<string | undefined>
  updateCallPrivacy: (value: 'all' | 'known') => Promise<void>
  requestPairingCode: (phoneNumber: string, customPairingCode?: string) => Promise<string>
  getLinkedDevices: () => Promise<any[]>
  sendReceipt: (jid: string, participant: string | undefined, messageIds: string[], type?: string) => Promise<void>
  sendReceipts: (keys: any[], type?: string) => Promise<void>
  readMessages: (keys: any[], forceRead?: boolean) => Promise<void>
  markStatusesRead: (messages: any[], options?: StatusReadOptions) => Promise<StatusReadResult>
  markStatusRead: (message: any, options?: StatusReadOptions) => Promise<boolean>
  sendHtml: (jid: string, html: string | BotHtmlOptions, options?: BotHtmlOptions) => Promise<any>
  sendBotHtml: (jid: string, html: string | BotHtmlOptions, options?: BotHtmlOptions) => Promise<any>
  sendRichHtml: (jid: string, content: BotHtmlOptions | string, options?: BotHtmlOptions) => Promise<any>
  sendRichHtmlMessage: (jid: string, content: BotHtmlOptions | string, options?: BotHtmlOptions) => Promise<any>
  /**
   * Send audio that WhatsApp renders as a voice note (PTT), with a synthetic
   * waveform so the bubble looks like a real recording.
   */
  sendFakeVoiceNote: (jid: string, audio: Uint8Array, options?: FakeVoiceNoteOptions) => Promise<any>
  /** Build (without sending) an audioMessage proto shaped like a voice note. */
  buildFakeVoiceNote: (audio: Uint8Array, options?: FakeVoiceNoteOptions) => { audioMessage: any; audio: Buffer; waveform?: Uint8Array; seconds: number }
  /** Generate a synthetic PTT waveform (64 bars, 0-100). */
  generateFakeWaveform: (options?: FakeWaveformOptions) => Uint8Array
  /** Quote a message with a "recording audio" bubble. */
  sendRecordingBubble: (jid: string, messageKey: any, options?: { text?: string; participant?: string; remoteJid?: string; mentionedJid?: string[]; messageOptions?: SendMessageOptions }) => Promise<any>
  /**
   * Send a document-with-caption reply that quotes a fake vCard contact
   * (the "Exo variant 2" card). The image shown on the card resolves to the
   * command sender's avatar unless a `thumbnail` is supplied.
   */
  sendVcardReply: (jid: string, text: string, options?: VcardReplyOptions) => Promise<any>
  /** Send an HTML rich contact card quoting the sender's avatar. */
  sendContactCard: (jid: string, text: string, options?: { cardName?: string; senderJid?: string; picUrl?: string }) => Promise<any>
  /** Fetch a profile picture as a JPEG Buffer (preview, then full image). */
  fetchProfilePictureBuffer: (jid: string, options?: { timeoutMs?: number; maxBytes?: number }) => Promise<Buffer | undefined>
  /** Send a raw `proto.Message` object or encoded `Uint8Array`/Buffer without re-composing it. */
  sendRawProto: (jid: string, rawProto: any, options?: SendMessageOptions) => Promise<any>
  /** Send rich HTML, tabs, or GenAI rich-response content (`text`, `buttons`, `cards`, `carousel`). */
  sendRichMessage: (jid: string, content: any, options?: any) => Promise<any>
  sendMessage: (jid: string, content: any, options?: SendMessageOptions) => Promise<any>
  sendGroupMessage: (jid: string, content: any, options?: SendMessageOptions) => Promise<any>
  /** Post to a group's status. Equivalent to sendMessage(jid, content, { groupStatus: true }). */
  sendGroupStatus: (jid: string, content: any, options?: SendMessageOptions) => Promise<any>
  /** Update your About. Dual-writes the MEX text-status store and the legacy status IQ; '' clears it. */
  updateProfileStatus: (status: string) => Promise<void>
  /**
   * Subscribe to live view/reaction counter updates for a channel. Updates
   * arrive as 'newsletter.live-update' events (NewsletterLiveUpdate) until
   * the returned duration lapses; subscribe again to keep them coming.
   */
  subscribeNewsletterUpdates: (jid: string) => Promise<{ duration: string } | null>
  subscribeChannelUpdates: (jid: string) => Promise<{ duration: string } | null>
  sendNewsletterMessage: (jid: string, content: any, options?: any) => Promise<any>
  sendChannelMessage: (jid: string, content: any, options?: any) => Promise<any>
  sendMetaAIMessage: (jid: string, content: any, options?: any) => Promise<any>
  addMetaAIToGroup: (jid: string) => Promise<MetaAIGroupAddResult>
  removeMetaAIFromGroup: (jid: string) => Promise<MetaAIGroupRemoveResult>
  isMetaAIInGroup: (jid: string) => Promise<boolean>
  sendReaction: (jid: string, key: any, text: string, options?: any) => Promise<any>
  removeReaction: (jid: string, key: any, options?: any) => Promise<any>
  sendStickerReaction: ((key: any, stickers: any, options?: StickerReactionOptions) => Promise<string[]>) & ((jid: string, key: any, stickers: any, options?: StickerReactionOptions) => Promise<string[]>)
  sendPollVote: (jid: string, pollVote: any) => Promise<any>
  /** Mention every participant individually in a WhatsApp group. */
  sendGroupMentionAll: (groupJid: string, text: string, options?: SendMessageOptions) => Promise<any>
  /** Alias for sendGroupMentionAll. */
  tagAllGroupMembers: (groupJid: string, text: string, options?: SendMessageOptions) => Promise<any>
  /** Apply a WhatsApp group theme. The bot must be a group admin. */
  setGroupTheme: (groupJid: string, theme: string | number | Record<string, any>, options?: { colorSchemeId?: string | number; messageOptions?: SendMessageOptions }) => Promise<any>
  /** Clear the WhatsApp group theme. The bot must be a group admin. */
  clearGroupTheme: (groupJid: string, options?: { messageOptions?: SendMessageOptions }) => Promise<any>
  /** Create and send a poll to a WhatsApp group. */
  sendGroupPoll: (groupJid: string, poll: { name: string; values?: string[]; options?: string[]; selectableCount?: number; pollType?: 'QUIZ' | string; correctAnswer?: string; endTime?: number; hideParticipantName?: boolean; allowAddOption?: boolean }, options?: SendMessageOptions) => Promise<any>
  sendStatus: (content: any, recipientJids?: string[], options?: any) => Promise<any>
  downloadViewOnce: (message: any, type?: 'buffer' | 'stream' | string, options?: any) => Promise<any>
  onViewOnceMessage: (handler: (metadata: ViewOnceMessageMetadata) => void | Promise<void>) => () => void
  updateMediaMessage: (message: any) => Promise<any>
  checkNumber: (phoneNumber: string | number) => Promise<{ jid: string; exists: boolean }>
  blockContact: (jid: string) => Promise<any>
  unblockContact: (jid: string) => Promise<any>
  pinChat: (jid: string, pin?: boolean) => Promise<any>
  archiveChat: (jid: string, archive?: boolean, lastMessages?: any[]) => Promise<any>
  unarchiveChat: (jid: string, lastMessages?: any[]) => Promise<any>
  muteChat: (jid: string, muteEndTimestamp?: number) => Promise<any>
  unmuteChat: (jid: string) => Promise<any>
  markChatRead: (jid: string, read?: boolean, lastMessages?: any[]) => Promise<any>
  markChatUnread: (jid: string, lastMessages?: any[]) => Promise<any>
  clearChat: (jid: string, lastMessages?: any[]) => Promise<any>
  deleteChat: (jid: string, lastMessages?: any[]) => Promise<any>
  setAppTheme: (theme: 'system' | 'light' | 'dark' | number) => Promise<any>
  setChatTheme: (jid: string, chatThemeId: string | number, colorSchemeId?: string | number) => Promise<any>
  clearChatTheme: (jid: string) => Promise<any>
  setChatWallpaper: (jid: string, wallpaperId?: number, options?: { doodle?: boolean }) => Promise<any>
  clearChatWallpaper: (jid: string, options?: { doodle?: boolean }) => Promise<any>
  fetchBlocklist: () => Promise<string[]>
  updateBlockStatus: (jid: string, action: 'block' | 'unblock') => Promise<void>
  setPrivacy: (privacy: Record<string, any>) => Promise<any>
  getPrivacy: () => Promise<Record<string, any>>
  getGroupAdminStatus: (groupJid: string, participantJid: string) => Promise<{ jid: string; admin: string | null; isAdmin: boolean; isSuperAdmin: boolean; participant?: any }>
  getBotGroupAdminStatus: (groupJid: string) => Promise<{ jid: string; admin: string | null; isAdmin: boolean; isSuperAdmin: boolean; participant?: any }>
  isBotGroupAdmin: (groupJid: string) => Promise<boolean>
  requireBotGroupAdmin: (groupJid: string) => Promise<any>
  /** Execute a MEX GraphQL query via `w:mex` IQ. */
  executeWMexQuery: (variables: any, queryId: string, dataPath: string) => Promise<any>
  /** Execute a WWW / Facebook / Wamo GraphQL document over HTTPS. */
  executeWWWGraphQL: (docId: string, variables?: any, dataPath?: string | null) => Promise<any>
  executeFacebookGraphQL: (docId: string, variables?: any, dataPath?: string | null) => Promise<any>
  executeWamoGraphQL: (docId: string, variables?: any, dataPath?: string | null) => Promise<any>
  setAccessToken: (token: string | null) => void
  setWamoAuth: (auth: Record<string, any>, host?: string | null) => void
  acquireAccessToken: () => Promise<string>
  /** Passkey registration / status / payment MEX methods. */
  registerPasskey: (options?: any, attestationObject?: any, clientDataJson?: any) => Promise<any>
  getPasskeyStatus: (options?: any) => Promise<any>
  payWithPasskey: (options?: any) => Promise<any>
  verifyPasskeyChallenge: (options: any) => Promise<any>
  /** Start an experimental real WhatsApp Web VoIP call (not a call link). */
  initVoip: (options?: any) => Promise<any>
  startCall: (jidOrPhone: string, options?: any) => Promise<any>
  initiateCall: (jidOrPhone: string, options?: any) => Promise<any>
  endCall: (callId: string, reason?: string) => Promise<any>
  endAllCalls: () => Promise<any>
  acceptCall: (callId: string, options?: any) => Promise<any>
  rejectCall: (callId: string, reason?: string) => Promise<any>
  getActiveCalls: () => any[]
  getActiveCallCount: () => number
  /** Interop layer constants and methods are available on the socket (see lib/Socket/interop.js). */
  fetchIntegrators: () => Promise<any[]>
  optInIntegrators: (...args: any[]) => Promise<any>
  optOutIntegrators: (...args: any[]) => Promise<any>
  [key: string]: any
}

declare function makeWASocket(config: WASocketConfig): WASocket
export default makeWASocket
export { makeWASocket }
export declare function makeWASocketWithLatestVersion(
  config?: WASocketConfig,
  fetchOptions?: Record<string, any>
): Promise<WASocket>
export declare function fetchLatestWaWebVersion(options?: Record<string, any>): Promise<{
  version: [number, number, number]
  isLatest: boolean
  error?: any
}>

export declare function useMultiFileAuthState(folder: string): Promise<{
  state: AuthenticationState
  saveCreds: () => Promise<void>
}>

export interface OptInRecipient {
  jid: string
  optedIn: boolean
  tags?: string[]
  [key: string]: any
}

export interface BotHtmlTab {
  id?: string
  tab_header?: string
  title?: string
  html?: string
  payload?: string
  url?: string
  trustedSources?: string[]
}

export interface BotHtmlOptions {
  html?: string
  tabs?: BotHtmlTab[]
  title?: string
  tabHeader?: string
  trustedSources?: string[]
  url?: string
  rich?: boolean
  richHtml?: boolean
  responseId?: string
  primitive?: string
  botJid?: string | false
  disclaimerText?: string
  contextInfo?: Record<string, any>
  quoted?: any
  fallbackText?: string | false
  /** Send WhatsApp text and media directly without a rich HTML card. */
  textOnly?: boolean
  fallbackToText?: boolean
  fallbackTimeoutMs?: number
  renderRichResponse?: boolean
  stripUnverifiableMedia?: boolean
  resolveMedia?: boolean
  autoTrustedSources?: boolean
  onRichResponseError?: (code: string | undefined, key: any, update: any) => void
  [key: string]: any
}

export interface StickerPackSticker {
  /** WebP image, at most 1 MB. Other formats are converted only when sharp is installed. */
  data: any
  /** Emojis the sticker stands for; the pack can carry at most 180 in total. */
  emojis?: string[]
  accessibilityLabel?: string
}

export interface StickerPackOptions {
  name: string
  /** Required: shown with the pack. */
  publisher: string
  /** Tray icon / cover. PNG, or any image when sharp or jimp is installed. Alias: trayIcon. */
  cover?: any
  trayIcon?: any
  /** 1 to 60 stickers. */
  stickers: StickerPackSticker[]
  description?: string
  caption?: string
  /** Letters, digits, `.`, `_` and `-`; a random ID is used when not set. Alias: stickerPackId. */
  packId?: string
  stickerPackId?: string
}

export interface LimitedTimeOfferOptions {
  text: string
  url?: string
  copyCode?: string
  couponCode?: string
  code?: string
  expirationTime?: number
  expiration?: number
}

export declare function prepareStickerPackMessage(pack: StickerPackOptions, options: any): Promise<any>
export declare const MAX_STICKERS_PER_PACK: number
export declare const MAX_STICKER_PACK_EMOJIS: number
export declare const MAX_STICKER_PACK_ENTRY_BYTES: number
export declare function buildStoredZip(entries: Array<{ name: string; data: Uint8Array }>): Uint8Array

export interface StatusReadOptions {
  type?: 'read' | 'read-self'
  batchSize?: number
  delayMs?: number
  includeOwn?: boolean
  onError?: (error: any, key: any) => void
}

export interface StatusReadResult {
  count: number
  keys: any[]
  errors: Array<{ key: any; error: any }>
}

export declare function isViewableStatus(message: any): boolean
export declare function isOwnStatus(socket: any, key: any): boolean
export declare function getPreferredStatusParticipant(key: any): string | undefined
export declare function resolveStatusParticipant(socket: any, key: any): Promise<string | undefined>
export declare function markStatusesRead(socket: any, messages: any[], options?: StatusReadOptions): Promise<StatusReadResult>
export declare function markStatusRead(socket: any, message: any, options?: StatusReadOptions): Promise<boolean>
export declare const STATUS_JID: 'status@broadcast'
/** Meta AI phone-number identity (1:1 chats / mentions). */
export declare const META_AI_JID: '13135550002@c.us'
/** Meta AI bot participant identity it joins groups with. The group-info IQ omits it from participants. */
export declare const META_AI_BOT_JID: '867051314767696@bot'

export interface MetaAIGroupAddResult {
  /** raw server status, e.g. '200' added, '409' already a member, '403' refused, '401' not admin */
  status: string
  /** true when this call added Meta AI (status '200') */
  added: boolean
  /** true when Meta AI was already in the group (status '409') */
  alreadyMember: boolean
}

export interface MetaAIGroupRemoveResult {
  /** raw server status, e.g. '200' removed, '401' not admin */
  status: string
  /** true when this call removed Meta AI (status '200') */
  removed: boolean
}
export declare function htmlToPlainText(html: string, options?: { maxLength?: number }): string
export declare function htmlToWhatsAppText(html: string, options?: { maxLength?: number; keepMedia?: 'link' | 'drop' }): string
export declare function extractRemoteMedia(html: string): string[]
export declare function extractRemoteMediaFiles(html: string): string[]
export declare function stripUnverifiableMedia(html: string): { html: string; removed: string[] }
export declare function htmlTrustedHosts(html: string | string[], extra?: string | string[]): string[]
export declare function downloadRemoteHtmlMedia(url: string): Promise<{ buffer: Uint8Array; mimetype: string; fileName: string }>
export declare function generateBotHtmlResponse(html: string | BotHtmlOptions, options?: BotHtmlOptions): any
/**
 * Experimental: build the AI rich-response payload behind
 * `sendMessage(jid, { linkedText: 'Visit [Example](https://example.com)' })`,
 * whose Markdown links render as blue clickable text on Android
 * (WhatsApp Web shows the raw Markdown).
 */
export declare function linkedTextToAIRichResponse(text: string): any

export interface SendMessageOptions {
  /** Send to a group as a group status (posts are wrapped in groupStatusMessageV2). */
  groupStatus?: boolean
  quoted?: any
  statusJidList?: string[]
  useCachedGroupMetadata?: boolean
  ephemeralExpiration?: number
  /** Alias for `isSecret` / `protected`: signals secret-message delivery. */
  isProtected?: boolean
  [key: string]: any
}

export type FakeWaveformProfile = 'speech' | 'music' | 'shout' | 'whisper' | 'flat' | 'random'

export interface FakeWaveformOptions {
  /** Number of bars. WhatsApp renders 64. */
  bars?: number
  profile?: FakeWaveformProfile
  /** Deterministic seed for reproducible waveforms. */
  seed?: number
  min?: number
  max?: number
}

export interface FakeVoiceNoteOptions extends FakeWaveformOptions {
  /** Duration in seconds. Estimated from the data when omitted. */
  seconds?: number
  /** Explicit waveform bytes; overrides `profile`/`seed`. Pass false to omit. */
  waveform?: Uint8Array | number[] | boolean
  waveformProfile?: FakeWaveformProfile
  waveformSeed?: number
  waveformBars?: number
  mimetype?: string
  foregroundColor?: string
  backgroundColor?: string
  contextInfo?: Record<string, any>
  /** Extra options forwarded to sendMessage. */
  messageOptions?: SendMessageOptions
}

export interface VcardReplyOptions {
  /** Display name on the quoted contact card. */
  cardName?: string
  /** JID of the person who issued the command; drives the avatar and mention. */
  senderJid?: string
  /** Alias for senderJid. */
  viewerJid?: string
  /** Override which JID's avatar is shown on the card. */
  avatarJid?: string
  /** Pre-resolved avatar/thumbnail JPEG to use instead of fetching one. */
  thumbnail?: Uint8Array
  /** Set false to skip avatar resolution entirely. */
  resolveAvatar?: boolean
  /** Document body sent alongside the caption. Defaults to `{"name": cardName}`. */
  document?: Uint8Array
  fileName?: string
  mimetype?: string
  fileLength?: number
  mentions?: string[]
  contextInfo?: Record<string, any>
  participant?: string
  remoteJid?: string
  [key: string]: any
}

/** One channel post record, as parsed from fetch results and live updates. */
export interface NewsletterMessageRecord {
  id?: string
  /** Server-assigned id (`server_id` attr) — use this for reactions/deletes. */
  serverId?: string
  type?: string
  messageTimestamp?: number
  views?: number
  reactions: Array<{ code: string; count: number }>
  /** Decoded proto.Message from <plaintext>, when present and decodable. */
  message?: any
  raw: any
}

/** Payload of the 'newsletter.live-update' event. */
export interface NewsletterLiveUpdate {
  /** Channel JID the update came from. */
  id: string
  messages: NewsletterMessageRecord[]
}

export declare function parseNewsletterMessageRecord(node: any): NewsletterMessageRecord
export declare function parseNewsletterMessageRecords(container: any): NewsletterMessageRecord[]
export declare function wrapGroupStatusMessage(message: any): any
export declare function hasGroupStatusWrapper(message: any): boolean
export declare function isGroupStatusAddon(message: any): boolean

export interface ViewOnceMessageMetadata {
  chatJid?: string
  participant?: string
  messageId?: string
  timestamp?: any
  mediaType: string
}

export declare function filterOptInRecipients<T extends OptInRecipient>(
  contacts: readonly T[],
  requiredTags?: readonly string[]
): T[]

export declare function useSqliteAuthState(path: string, options?: {
  fileName?: string
  migrateFromFolder?: string
  logger?: any
}): Promise<{
  state: AuthenticationState
  saveCreds: () => Promise<void>
  close: () => Promise<void> | void
}>

export declare function normalizePairingCode(code: string): string
export declare function normalizePhoneNumber(phoneNumber: string): string
export declare function normalizeGroupJid(value: string | number, aliases?: Record<string, string> | Map<string, string>): string
export declare function normalizeNewsletterJid(value: string | number, aliases?: Record<string, string> | Map<string, string>): string
export declare function resolvePairingCode(config?: WASocketConfig, customPairingCode?: string): string
export declare function shouldShowPairingPushNotification(config?: WASocketConfig): boolean
export declare const DEFAULT_PAIRING_CODE: undefined
export declare const DEFAULT_CONNECTION_CONFIG: WASocketConfig
export declare const proto: any
export declare const WAProto: any
export declare const DisconnectReason: Record<string, number>
export declare const Browsers: any
export declare const makeInMemoryStore: (...args: any[]) => any
export declare const makeCacheableSignalKeyStore: (...args: any[]) => any
export declare const generateWAMessage: (...args: any[]) => Promise<any>
export declare const generateWAMessageContent: (...args: any[]) => Promise<any>
export declare const generateWAMessageFromContent: (...args: any[]) => Promise<any>
export declare const prepareWAMessageMedia: (...args: any[]) => Promise<any>
export declare const downloadMediaMessage: (...args: any[]) => Promise<any>
export declare const downloadViewOnceMessage: (message: any, type?: 'buffer' | 'stream' | string, options?: any, ctx?: any) => Promise<any>
export declare const encryptPollVote: (vote: { selectedOptions: Uint8Array[] }, context: {
  pollCreatorJid: string
  pollMsgId: string
  pollEncKey: Uint8Array
  voterJid: string
}) => { encPayload: Uint8Array; encIv: Uint8Array }
export declare const decryptPollVote: (...args: any[]) => any
export declare const getAggregateVotesInPollMessage: (...args: any[]) => Promise<any>

export declare function getButtonReplyInfo(message: any): { id?: string; displayText?: string; source?: string } | null
export declare function getListReplyInfo(message: any): { rowId?: string; title?: string; description?: string; listType?: number } | null
export declare function getCtaReplyInfo(message: any): { type: string; id?: string; displayText?: string; url?: string; phoneNumber?: string; couponCode?: string } | null

export declare function jidDecode(jid?: string): { user: string; server: string; device?: number; domainType?: number; agent?: number } | undefined
export declare function jidEncode(user: string | number | undefined, server: string, device?: number, agent?: number): string
export declare function jidNormalizedUser(jid: string | undefined): string
export declare function areJidsSameUser(jid1?: string, jid2?: string): boolean
export declare function isJidGroup(jid?: string): boolean
export declare function isJidBroadcast(jid?: string): boolean
export declare function isJidStatusBroadcast(jid?: string): boolean
export declare function isJidNewsletter(jid?: string): boolean
export declare function isJidMetaAI(jid?: string): boolean
export declare function isLidUser(jid?: string): boolean
export declare function isPnUser(jid?: string): boolean
export declare function getContentType(content: any): string | undefined
export declare function normalizeMessageContent(content: any): any
export declare function downloadContentFromMessage(message: any, type: string, options?: any): Promise<any>
export declare function getDevice(id: string): number

export interface StickerReactionOptions {
  /** force the animated flag; by default it is read from the webp itself */
  animated?: boolean
  /** alias for `animated` */
  isAnimated?: boolean
  isAiSticker?: boolean
  isAvatar?: boolean
  isLottie?: boolean
  accessibilityLabel?: string
  width?: number
  height?: number
  [key: string]: any
  /** how many sticker reactions to add (1 to 30, default 1) */
  count?: number
  /** wait between two reactions in ms (default 0) */
  delayMs?: number
  /** photos, GIFs and short videos given as a Buffer are turned into a sticker first (default true) */
  convert?: boolean | { size?: number; fps?: number; maxSeconds?: number; ffmpegPath?: string }
  ffmpegPath?: string
  upload?: (...args: any[]) => Promise<any>
  jid?: string
  useCachedGroupMetadata?: boolean
  relayOptions?: Record<string, any>
}

export declare const MAX_STICKER_REACTIONS: number
export declare function isWebp(data: any): boolean
export declare function isAnimatedWebp(data: any): boolean
export declare function makeStickerWebp(data: any, options?: any): Promise<{ data: Buffer; isAnimated: boolean }>
export declare function prepareStickerReactionSticker(sticker: any, options?: any): Promise<any>
export declare function buildStickerReaction(sticker: any, key: any): any

export declare function prepareAudioStickerMessage(content: {
  audioSticker?: {
    sticker: any
    audio: any
    isAnimated?: boolean
    seconds?: number
    waveform?: Uint8Array
    emojis?: string
    premium?: number
    messageSecret?: Uint8Array
    contextInfo?: any
  }
  sticker?: any
  audio?: any
  isAnimated?: boolean
}, options: any): Promise<any>

export declare class VoipClient {
  constructor(config?: {
    pthreadPoolSize?: number
    maxConcurrentCalls?: number
    onLimit?: 'reject' | 'queue'
    logger?: any
    diagnostic?: boolean
    debugVoip?: boolean
  })
  connect: () => Promise<void>
  initWithSocket: (socket: any) => Promise<void>
  call: (phoneNumber: string, opts?: any) => Promise<any>
  callMany: (requests: Array<{ jid: string; options?: any }>) => Promise<any[]>
  endAllCalls: (reason?: string) => void
  getActiveCalls: () => any[]
  getActiveCallCount: () => number
  getWaitingCalls: () => any[]
  getMemoryStats: () => any
  cleanup: () => void
  disconnect: () => void
  destroy: () => void
  on: (event: string, handler: (...args: any[]) => void) => any
  off: (event: string, handler: (...args: any[]) => void) => any
  once: (event: string, handler: (...args: any[]) => void) => any
}

export declare const ActiveCall: any
export declare const CallSession: any
export declare const CallManager: any
export declare const SignalingBridge: any
export declare const WasmEngine: any
export declare const ensureWasmAssets: (...args: any[]) => Promise<any>
export declare const VideoFeeder: any
export declare const AudioFeeder: any
export declare const VoipResourceManager: any
export declare const CallState: Record<string, any>
export declare const CallDirection: Record<string, any>
export declare const CallMediaType: Record<string, any>

export declare function makeGraphQLSocket(sock: any): any
export declare function makePrivacySocket(sock: any): any
export declare function makeInteropSocket(sock: any): any
export declare const bindExecuteWMexQuery: (sock: any) => (variables: any, queryId: string, dataPath: string) => Promise<any>
export declare const executeWWWGraphQL: (docId: string, variables?: any, accessToken?: string, dataPath?: string | null) => Promise<any>
export declare const executeFacebookGraphQL: (docId: string, variables?: any, accessToken?: string, dataPath?: string | null, lang?: string) => Promise<any>
export declare const executeWamoGraphQL: (docId: string, variables?: any, auth?: Record<string, any>, dataPath?: string | null, host?: string) => Promise<any>
export declare const executeWMexQuery: (variables: any, queryId: string, dataPath: string, query: any, generateMessageTag: any) => Promise<any>
export declare function createPasskeyMethods(sock: any): any
export declare function makePasskeySocket(sock: any): any
export declare const PASSKEY_OPERATIONS: Record<string, any>
export declare const PASSKEY_MEX_IDS: Record<string, string>
export declare const PASSKEY_DATA_PATHS: Record<string, string>
export declare const isRawProtoLike: (value: any) => boolean
export declare function decodeRawProtoMessage(value: any): any
export declare function generateRichResponseContent(content?: any, options?: any): any
export declare function buildPeerRecipientAttrs(options: any): Promise<Record<string, string>>
export declare const USYNC_FEATURES: string[]
export declare const USYNC_TEXT_STATUS_FLAG: number
