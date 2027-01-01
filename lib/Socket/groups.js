import { Boom } from '@hapi/boom';
import { proto } from '../../WAProto/compiler.js';
import { WAMessageAddressingMode, WAMessageStubType } from '../Types/index.js';
import { generateMessageIDV2, unixTimestampSeconds } from '../Utils/index.js';
import { getBinaryNodeChild, getBinaryNodeChildren, getBinaryNodeChildString, isJidGroup, isLidUser, isPnUser, jidDecode, jidEncode, jidNormalizedUser, META_AI_BOT_JID } from '../WABinary/index.js';
import { makeChatsSocket } from './chats.js';
export const makeGroupsSocket = config => {
  const sock = makeChatsSocket(config);
  const {
    authState,
    ev,
    query,
    upsertMessage
  } = sock;
  // sendMessage is attached by makeMessagesSocket, which wraps groups later in
  // the layer chain. Resolve it from the final socket at call time.
  const sendMessageViaSocket = (socket, jid, ...args) => {
    const send = socket?.sendMessage?.bind(socket);
    if (typeof send !== 'function') {
      throw new Boom('sendMessage is not available on this socket', { statusCode: 501 });
    }
    return send(jid, ...args);
  };
  const groupQuery = async (jid, type, content) => query({
    tag: 'iq',
    attrs: {
      type,
      xmlns: 'w:g2',
      to: jid
    },
    content
  });
  const groupMetadata = async jid => {
    const result = await groupQuery(jid, 'get', [{
      tag: 'query',
      attrs: {
        request: 'interactive'
      }
    }]);
    return extractGroupMetadata(result);
  };
  const groupFetchAllParticipating = async () => {
    const result = await query({
      tag: 'iq',
      attrs: {
        to: '@g.us',
        xmlns: 'w:g2',
        type: 'get'
      },
      content: [{
        tag: 'participating',
        attrs: {},
        content: [{
          tag: 'participants',
          attrs: {}
        }, {
          tag: 'description',
          attrs: {}
        }]
      }]
    });
    const data = {};
    const groupsChild = getBinaryNodeChild(result, 'groups');
    if (groupsChild) {
      const groups = getBinaryNodeChildren(groupsChild, 'group');
      for (const groupNode of groups) {
        const meta = extractGroupMetadata({
          tag: 'result',
          attrs: {},
          content: [groupNode]
        });
        data[meta.id] = meta;
      }
    }
    sock.ev.emit('groups.update', Object.values(data));
    return data;
  };
  sock.ws.on('CB:ib,,dirty', async node => {
    const {
      attrs
    } = getBinaryNodeChild(node, 'dirty');
    if (attrs.type !== 'groups') {
      return;
    }
    await groupFetchAllParticipating();
    await sock.cleanDirtyBits('groups');
  });
  const resolveBotParticipant = async (jid, metadata = undefined) => {
    const group = metadata ?? await groupMetadata(jid);
    const me = authState.creds.me || {};
    const identities = [me.id, me.lid].filter(Boolean).map(jidNormalizedUser);
    const participant = group.participants.find(p => {
      const ids = [p.id, p.phoneNumber, p.lid].filter(Boolean).map(jidNormalizedUser);
      return ids.some(id => identities.includes(id));
    });
    return participant;
  };
  const getGroupAdminStatus = async (jid, participantJid) => {
    const metadata = await groupMetadata(jid);
    const target = jidNormalizedUser(participantJid);
    const participant = metadata.participants.find(p =>
      [p.id, p.phoneNumber, p.lid].filter(Boolean).some(value => jidNormalizedUser(value) === target)
    );
    return {
      jid: participant?.id || target,
      admin: participant?.admin || null,
      isAdmin: participant?.admin === 'admin' || participant?.admin === 'superadmin',
      isSuperAdmin: participant?.admin === 'superadmin',
      participant
    };
  };
  const getBotGroupAdminStatus = async jid => {
    const metadata = await groupMetadata(jid);
    const participant = await resolveBotParticipant(jid, metadata);
    return {
      jid: participant?.id || jidNormalizedUser(authState.creds.me?.lid || authState.creds.me?.id),
      admin: participant?.admin || null,
      isAdmin: participant?.admin === 'admin' || participant?.admin === 'superadmin',
      isSuperAdmin: participant?.admin === 'superadmin',
      participant
    };
  };
  const requireBotGroupAdmin = async jid => {
    const status = await getBotGroupAdminStatus(jid);
    if (!status.isAdmin) {
      throw new Boom(`Bot is not a group admin in ${jid}`, { statusCode: 403, data: status });
    }
    return status;
  };
  const groupParticipantsUpdate = async (jid, participants, action) => {
    if (!Array.isArray(participants)) {
      participants = [participants];
    }
    const formattedParticipants = participants.map(p => {
      const participantJid = typeof p === 'string' ? p : p?.id || p?.jid;
      return {
        tag: 'participant',
        attrs: {
          jid: participantJid
        }
      };
    });
    const result = await groupQuery(jid, 'set', [{
      tag: action,
      attrs: {},
      content: formattedParticipants
    }]);
    const node = getBinaryNodeChild(result, action);
    const participantsAffected = getBinaryNodeChildren(node, 'participant');
    return participantsAffected.map(p => {
      return {
        status: p.attrs.error || '200',
        jid: p.attrs.jid,
        content: p
      };
    });
  };
  const assertGroupJid = jid => {
    if (!isJidGroup(jid)) {
      throw new Boom(`Meta AI group helpers need a group jid (@g.us), got: ${jid}`, {
        statusCode: 400
      });
    }
  };
  /**
   * Adds Meta AI (META_AI_BOT_JID) to a group as a participant, the same
   * way the phone's group-info "Add Meta AI" does. The linked account
   * generally needs to be a group admin. Availability is account/region
   * gated by WhatsApp; a refusal comes back as a non-'200' status rather
   * than a throw ('200' added, '409' already a member).
   */
  const addMetaAIToGroup = async jid => {
    assertGroupJid(jid);
    const [result] = await groupParticipantsUpdate(jid, [META_AI_BOT_JID], 'add');
    const status = result?.status ?? '';
    return {
      status,
      added: status === '200',
      alreadyMember: status === '409'
    };
  };
  /** Removes Meta AI from a group. Generally needs group admin. */
  const removeMetaAIFromGroup = async jid => {
    assertGroupJid(jid);
    const [result] = await groupParticipantsUpdate(jid, [META_AI_BOT_JID], 'remove');
    const status = result?.status ?? '';
    return {
      status,
      removed: status === '200'
    };
  };
  /**
   * Whether Meta AI is in the group. Heuristic, because the group-info IQ
   * omits the `@bot` participant from its participant children (the
   * server-reported size counts it, the listed participants do not) — so
   * `groupMetadata().participants` never contains it. Returns true when a
   * listed participant matches the bot identity (directly, or a LID whose
   * phone number is the bot's), or when the server-reported `size`
   * exceeds the listed participant count. The size check can
   * false-positive if WhatsApp ever hides a different participant the
   * same way; for certainty, `addMetaAIToGroup()`'s '409' alreadyMember
   * is the server's own answer.
   */
  const isMetaAIInGroup = async jid => {
    assertGroupJid(jid);
    const metadata = await groupMetadata(jid);
    const botUser = jidDecode(META_AI_BOT_JID)?.user;
    const listed = metadata.participants.some(p => p.id === META_AI_BOT_JID || (botUser !== undefined && jidDecode(p.phoneNumber)?.user === botUser));
    if (listed) {
      return true;
    }
    return metadata.size !== undefined && metadata.size > metadata.participants.length;
  };
  const groupRequestParticipantsUpdate = async (jid, participants, action) => {
    if (!Array.isArray(participants)) {
      participants = [participants];
    }
    const result = await groupQuery(jid, 'set', [{
      tag: 'membership_requests_action',
      attrs: {},
      content: [{
        tag: action,
        attrs: {},
        content: participants.map(p => ({
          tag: 'participant',
          attrs: {
            jid: typeof p === 'string' ? p : p?.id || p?.jid
          }
        }))
      }]
    }]);
    const node = getBinaryNodeChild(result, 'membership_requests_action');
    const nodeAction = getBinaryNodeChild(node, action);
    const participantsAffected = getBinaryNodeChildren(nodeAction, 'participant');
    return participantsAffected.map(p => {
      return {
        status: p.attrs.error || '200',
        jid: p.attrs.jid
      };
    });
  };
  return {
    ...sock,
    groupMetadata,
    groupCreate: async (subject, participants) => {
      const key = generateMessageIDV2();
      const result = await groupQuery('@g.us', 'set', [{
        tag: 'create',
        attrs: {
          subject,
          key
        },
        content: participants.map(jid => ({
          tag: 'participant',
          attrs: {
            jid
          }
        }))
      }]);
      return extractGroupMetadata(result);
    },
    groupLeave: async id => {
      await groupQuery('@g.us', 'set', [{
        tag: 'leave',
        attrs: {},
        content: [{
          tag: 'group',
          attrs: {
            id
          }
        }]
      }]);
    },
    groupUpdateSubject: async (jid, subject) => {
      await groupQuery(jid, 'set', [{
        tag: 'subject',
        attrs: {},
        content: Buffer.from(subject, 'utf-8')
      }]);
    },
    groupRequestParticipantsList: async jid => {
      const result = await groupQuery(jid, 'get', [{
        tag: 'membership_approval_requests',
        attrs: {}
      }]);
      const node = getBinaryNodeChild(result, 'membership_approval_requests');
      const participants = getBinaryNodeChildren(node, 'membership_approval_request');
      return participants.map(v => v.attrs);
    },
    groupRequestParticipantsUpdate: async (jid, participants, action) => {
      const result = await groupQuery(jid, 'set', [{
        tag: 'membership_requests_action',
        attrs: {},
        content: [{
          tag: action,
          attrs: {},
          content: participants.map(p => ({
            tag: 'participant',
            attrs: {
              jid: typeof p === 'string' ? p : p?.id || p?.jid
            }
          }))
        }]
      }]);
      const node = getBinaryNodeChild(result, 'membership_requests_action');
      const nodeAction = getBinaryNodeChild(node, action);
      const participantsAffected = getBinaryNodeChildren(nodeAction, 'participant');
      return participantsAffected.map(p => {
        return {
          status: p.attrs.error || '200',
          jid: p.attrs.jid
        };
      });
    },
    groupParticipantsUpdate,
    groupParticipantsAdd: (jid, participants) => groupParticipantsUpdate(jid, participants, 'add'),
    groupParticipantsRemove: (jid, participants) => groupParticipantsUpdate(jid, participants, 'remove'),
    groupParticipantsPromote: (jid, participants) => groupParticipantsUpdate(jid, participants, 'promote'),
    groupParticipantsDemote: (jid, participants) => groupParticipantsUpdate(jid, participants, 'demote'),
    sendGroupMentionAll: async function (jid, text, options = {}) {
      if (!isJidGroup(jid)) {
        throw new Boom(`sendGroupMentionAll requires a group JID, got: ${jid}`, { statusCode: 400 });
      }
      if (typeof text !== 'string' || !text.trim()) {
        throw new Boom('sendGroupMentionAll requires non-empty text', { statusCode: 400 });
      }
      const metadata = await this.groupMetadata(jid);
      const participants = Array.isArray(metadata?.participants) ? metadata.participants : [];
      const mentions = [...new Set(participants.map(participant => {
        // Use the participant's canonical group identity. Falling back to the
        // phone/LID fields keeps mentions working with mixed addressing groups.
        const candidate = participant.id || participant.phoneNumber || participant.lid;
        return typeof candidate === 'string' ? jidNormalizedUser(candidate) : null;
      }).filter(Boolean))];
      const mentionText = mentions.map(mention => `@${jidDecode(mention)?.user || mention.split('@')[0]}`).join(' ');
      const content = {
        text: mentionText ? `${text.trim()}\\n${mentionText}` : text.trim(),
        mentions,
        ...options
      };
      // `mentions` contains every participant JID, so WhatsApp renders each
      // @tag as an individual mention for every viewer of the message.
      return this.sendMessage(jid, content);
    },
    tagAllGroupMembers: async function (jid, text, options = {}) {
      return this.sendGroupMentionAll(jid, text, options);
    },
    setGroupTheme: async function (jid, theme, options = {}) {
      if (!isJidGroup(jid)) {
        throw new Boom(`setGroupTheme requires a group JID, got: ${jid}`, { statusCode: 400 });
      }
      await this.requireBotGroupAdmin(jid);
      if (theme === null || theme === undefined) {
        throw new Boom('setGroupTheme requires a theme id or theme object', { statusCode: 400 });
      }
      const chatTheme = typeof theme === 'object' ? { ...theme } : { chatThemeId: String(theme) };
      if (options.colorSchemeId !== undefined) chatTheme.colorSchemeId = String(options.colorSchemeId);
      return this.sendMessage(jid, { chatTheme }, options.messageOptions || {});
    },
    clearGroupTheme: async function (jid, options = {}) {
      if (!isJidGroup(jid)) {
        throw new Boom(`clearGroupTheme requires a group JID, got: ${jid}`, { statusCode: 400 });
      }
      await this.requireBotGroupAdmin(jid);
      return this.sendMessage(jid, { chatTheme: { clearTheme: true } }, options.messageOptions || {});
    },
    sendGroupPoll: async function (jid, poll, options = {}) {
      if (!isJidGroup(jid)) {
        throw new Boom(`sendGroupPoll requires a group JID, got: ${jid}`, { statusCode: 400 });
      }
      if (!poll || typeof poll !== 'object' || Array.isArray(poll)) {
        throw new Boom('sendGroupPoll requires a poll object', { statusCode: 400 });
      }
      const values = poll.values ?? poll.options;
      if (typeof poll.name !== 'string' || !poll.name.trim()) {
        throw new Boom('sendGroupPoll requires a non-empty poll name', { statusCode: 400 });
      }
      if (!Array.isArray(values) || values.length < 2) {
        throw new Boom('sendGroupPoll requires at least two poll options', { statusCode: 400 });
      }
      return sendMessageViaSocket(this, jid, {
        poll: {
          ...poll,
          values
        }
      }, options);
    },
    getGroupAdminStatus,
    getBotGroupAdminStatus,
    isBotGroupAdmin: async jid => (await getBotGroupAdminStatus(jid)).isAdmin,
    requireBotGroupAdmin,
    groupParticipantsApprove: (jid, participants) => groupRequestParticipantsUpdate(jid, participants, 'approve'),
    groupParticipantsReject: (jid, participants) => groupRequestParticipantsUpdate(jid, participants, 'reject'),
    addMetaAIToGroup,
    removeMetaAIFromGroup,
    isMetaAIInGroup,
    groupUpdateDescription: async (jid, description) => {
      const metadata = await groupMetadata(jid);
      const prev = metadata.descId ?? null;
      await groupQuery(jid, 'set', [{
        tag: 'description',
        attrs: {
          ...(description ? {
            id: generateMessageIDV2()
          } : {
            delete: 'true'
          }),
          ...(prev ? {
            prev
          } : {})
        },
        content: description ? [{
          tag: 'body',
          attrs: {},
          content: Buffer.from(description, 'utf-8')
        }] : undefined
      }]);
    },
    groupInviteCode: async jid => {
      const result = await groupQuery(jid, 'get', [{
        tag: 'invite',
        attrs: {}
      }]);
      const inviteNode = getBinaryNodeChild(result, 'invite');
      return inviteNode?.attrs.code;
    },
    groupRevokeInvite: async jid => {
      const result = await groupQuery(jid, 'set', [{
        tag: 'invite',
        attrs: {}
      }]);
      const inviteNode = getBinaryNodeChild(result, 'invite');
      return inviteNode?.attrs.code;
    },
    groupAcceptInvite: async code => {
      const results = await groupQuery('@g.us', 'set', [{
        tag: 'invite',
        attrs: {
          code
        }
      }]);
      const result = getBinaryNodeChild(results, 'group');
      return result?.attrs.jid;
    },
    groupRevokeInviteV4: async (groupJid, invitedJid) => {
      const result = await groupQuery(groupJid, 'set', [{
        tag: 'revoke',
        attrs: {},
        content: [{
          tag: 'participant',
          attrs: {
            jid: invitedJid
          }
        }]
      }]);
      return !!result;
    },
    groupAcceptInviteV4: ev.createBufferedFunction(async (key, inviteMessage) => {
      key = typeof key === 'string' ? {
        remoteJid: key
      } : key;
      const results = await groupQuery(inviteMessage.groupJid, 'set', [{
        tag: 'accept',
        attrs: {
          code: inviteMessage.inviteCode,
          expiration: inviteMessage.inviteExpiration.toString(),
          admin: key.remoteJid
        }
      }]);
      if (key.id) {
        inviteMessage = proto.Message.GroupInviteMessage.fromObject(inviteMessage);
        inviteMessage.inviteExpiration = 0;
        inviteMessage.inviteCode = '';
        ev.emit('messages.update', [{
          key,
          update: {
            message: {
              groupInviteMessage: inviteMessage
            }
          }
        }]);
      }
      await upsertMessage({
        key: {
          remoteJid: inviteMessage.groupJid,
          id: generateMessageIDV2(sock.user?.id),
          fromMe: false,
          participant: key.remoteJid
        },
        messageStubType: WAMessageStubType.GROUP_PARTICIPANT_ADD,
        messageStubParameters: [JSON.stringify(authState.creds.me)],
        participant: key.remoteJid,
        messageTimestamp: unixTimestampSeconds()
      }, 'notify');
      return results.attrs.from;
    }),
    groupGetInviteInfo: async code => {
      const results = await groupQuery('@g.us', 'get', [{
        tag: 'invite',
        attrs: {
          code
        }
      }]);
      return extractGroupMetadata(results);
    },
    groupToggleEphemeral: async (jid, ephemeralExpiration) => {
      const content = ephemeralExpiration ? {
        tag: 'ephemeral',
        attrs: {
          expiration: ephemeralExpiration.toString()
        }
      } : {
        tag: 'not_ephemeral',
        attrs: {}
      };
      await groupQuery(jid, 'set', [content]);
    },
    groupSettingUpdate: async (jid, setting) => {
      await groupQuery(jid, 'set', [{
        tag: setting,
        attrs: {}
      }]);
    },
    groupMemberAddMode: async (jid, mode) => {
      await groupQuery(jid, 'set', [{
        tag: 'member_add_mode',
        attrs: {},
        content: mode
      }]);
    },
    groupJoinApprovalMode: async (jid, mode) => {
      await groupQuery(jid, 'set', [{
        tag: 'membership_approval_mode',
        attrs: {},
        content: [{
          tag: 'group_join',
          attrs: {
            state: mode
          }
        }]
      }]);
    },
    groupGetInviteLink: async jid => {
      const code = await (async () => {
        const result = await groupQuery(jid, 'get', [{
          tag: 'invite',
          attrs: {}
        }]);
        return getBinaryNodeChild(result, 'invite')?.attrs.code;
      })();
      if (!code) {
        throw new Boom('Group invite code is unavailable', {
          statusCode: 404
        });
      }
      return `https://chat.whatsapp.com/${code}`;
    },
    groupJoinInviteCode: async code => {
      if (typeof code !== 'string' || !code.trim()) {
        throw new Boom('A group invite code is required', {
          statusCode: 400
        });
      }
      const inviteCode = code.trim().replace(/^https?:\/\/chat\.whatsapp\.com\//i, '');
      const results = await groupQuery('@g.us', 'set', [{
        tag: 'invite',
        attrs: {
          code: inviteCode
        }
      }]);
      return getBinaryNodeChild(results, 'group')?.attrs.jid;
    },
    groupSetEphemeral: async (jid, ephemeralExpiration) => {
      const content = ephemeralExpiration ? {
        tag: 'ephemeral',
        attrs: {
          expiration: ephemeralExpiration.toString()
        }
      } : {
        tag: 'not_ephemeral',
        attrs: {}
      };
      await groupQuery(jid, 'set', [content]);
    },
    groupSetMemberAddMode: async (jid, mode) => {
      await groupQuery(jid, 'set', [{
        tag: 'member_add_mode',
        attrs: {},
        content: mode
      }]);
    },
    groupSetJoinApproval: async (jid, mode) => {
      await groupQuery(jid, 'set', [{
        tag: 'membership_approval_mode',
        attrs: {},
        content: [{
          tag: 'group_join',
          attrs: {
            state: mode
          }
        }]
      }]);
    },
    groupFetchAllParticipating
  };
};
export const extractGroupMetadata = result => {
  const group = getBinaryNodeChild(result, 'group');
  if (!group) {
    const errorNode = getBinaryNodeChild(result, 'error');
    if (errorNode) {
      const code = errorNode.attrs.code ? +errorNode.attrs.code : 500;
      const text = errorNode.attrs.text || 'group metadata query failed';
      throw new Boom(text, {
        statusCode: code,
        data: errorNode
      });
    }
    throw new Boom('Invalid group metadata response: missing <group> node', {
      data: result
    });
  }
  if (!group.attrs.id) {
    throw new Boom('Invalid group metadata response: missing group id', {
      data: group
    });
  }
  const descChild = getBinaryNodeChild(group, 'description');
  let desc;
  let descId;
  let descOwner;
  let descOwnerPn;
  let descOwnerUsername;
  let descTime;
  if (descChild) {
    desc = getBinaryNodeChildString(descChild, 'body');
    descOwner = descChild.attrs.participant ? jidNormalizedUser(descChild.attrs.participant) : undefined;
    descOwnerPn = descChild.attrs.participant_pn ? jidNormalizedUser(descChild.attrs.participant_pn) : undefined;
    descOwnerUsername = descChild.attrs.participant_username || undefined;
    descTime = +descChild.attrs.t;
    descId = descChild.attrs.id;
  }
  const groupId = group.attrs.id.includes('@') ? group.attrs.id : jidEncode(group.attrs.id, 'g.us');
  const eph = getBinaryNodeChild(group, 'ephemeral')?.attrs.expiration;
  const memberAddMode = getBinaryNodeChildString(group, 'member_add_mode') === 'all_member_add';
  const metadata = {
    id: groupId,
    notify: group.attrs.notify,
    addressingMode: group.attrs.addressing_mode === 'lid' ? WAMessageAddressingMode.LID : WAMessageAddressingMode.PN,
    subject: group.attrs.subject,
    subjectOwner: group.attrs.s_o,
    subjectOwnerPn: group.attrs.s_o_pn,
    subjectOwnerUsername: group.attrs.s_o_username,
    subjectTime: +group.attrs.s_t,
    size: group.attrs.size ? +group.attrs.size : getBinaryNodeChildren(group, 'participant').length,
    creation: +group.attrs.creation,
    owner: group.attrs.creator ? jidNormalizedUser(group.attrs.creator) : undefined,
    ownerPn: group.attrs.creator_pn ? jidNormalizedUser(group.attrs.creator_pn) : undefined,
    ownerUsername: group.attrs.creator_username || undefined,
    owner_country_code: group.attrs.creator_country_code,
    desc,
    descId,
    descOwner,
    descOwnerPn,
    descOwnerUsername,
    descTime,
    linkedParent: getBinaryNodeChild(group, 'linked_parent')?.attrs.jid || undefined,
    restrict: !!getBinaryNodeChild(group, 'locked'),
    announce: !!getBinaryNodeChild(group, 'announcement'),
    isCommunity: !!getBinaryNodeChild(group, 'parent'),
    isCommunityAnnounce: !!getBinaryNodeChild(group, 'default_sub_group'),
    joinApprovalMode: !!getBinaryNodeChild(group, 'membership_approval_mode'),
    memberAddMode,
    participants: getBinaryNodeChildren(group, 'participant').map(({
      attrs
    }) => {
      return {
        id: attrs.jid,
        phoneNumber: isLidUser(attrs.jid) && isPnUser(attrs.phone_number) ? attrs.phone_number : undefined,
        lid: isPnUser(attrs.jid) && isLidUser(attrs.lid) ? attrs.lid : undefined,
        username: attrs.participant_username || attrs.username || undefined,
        admin: attrs.type || null
      };
    }),
    ephemeralDuration: eph ? +eph : undefined
  };
  return metadata;
};
