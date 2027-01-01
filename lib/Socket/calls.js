import { Boom } from '@hapi/boom';
import { VoipClient } from '../Voip/index.mjs';

export const makeCallsSocket = sock => {
  let voip;
  const getVoip = () => {
    if (!voip) voip = new VoipClient({ logger: sock.logger });
    return voip;
  };
  const initVoip = async options => {
    const client = getVoip();
    if (options && typeof options === 'object' && typeof client.setOptions === 'function') client.setOptions(options);
    if (!client.__eagleInitialized) {
      await client.initWithSocket(sock);
      client.__eagleInitialized = true;
    }
    return client;
  };
  const startCall = async (jid, options = {}) => {
    if (typeof jid !== 'string' || !jid.trim()) throw new Boom('startCall requires a recipient JID or phone number', { statusCode: 400 });
    const client = await initVoip(options.voip);
    return client.call(jid.trim(), options);
  };
  const endCall = async (callId, reason) => {
    const client = await initVoip();
    return client.endCall(callId, reason);
  };
  const endAllCalls = async () => {
    const client = await initVoip();
    return client.endAllCalls();
  };
  return {
    ...sock,
    initVoip,
    startCall,
    initiateCall: startCall,
    endCall,
    endAllCalls,
    acceptCall: async (id, options) => (await initVoip()).acceptCall(id, options),
    rejectCall: async (id, reason) => (await initVoip()).rejectCall(id, reason),
    getActiveCalls: () => voip?.getActiveCalls?.() ?? [],
    getActiveCallCount: () => voip?.getActiveCallCount?.() ?? 0,
    getVoipClient: () => voip
  };
};
