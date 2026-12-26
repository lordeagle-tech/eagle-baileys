import { Boom } from '@hapi/boom';
import { executeWMexQuery } from './mex.js';

/**
 * WhatsApp passkey MEX (GraphQL-over-WebSocket) operation IDs.
 *
 * These query IDs and xwa2_* data paths are taken from the public Baileys
 * forks that captured them from WAWeb (phoenix-baileys-v2 and
 * baron-baileys-v2, src/Socket/registration.js + src/Socket/managed-account.js).
 * They cover two distinct passkey systems:
 *   - Account / registration passkeys (WebAuthn/FIDO2 login & registration)
 *   - Payments passkeys (WebAuthn authorization for WhatsApp Pay)
 *
 * Note on verification: the IDs and variables below are wire-derived from
 * those forks, NOT newly sniffed from WhatsApp in this repo. The exact GraphQL
 * response field names for a given WAWeb build can change (e.g. baron marks
 * PAYMENTS_PASSKEY_HAS_CREDENTIAL as re-verified on 2026-08-28 with a newer ID
 * than phoenix); `executeWMexQuery` will surface server errors as Boom errors.
 */
export const PASSKEY_OPERATIONS = {
  // Account-level passkeys
  PASSKEY_EXIST: {
    queryId: '25188064727509430', // PasskeyExistResponseQuery
    dataPath: 'xwa2_passkey_exist_response'
  },
  PASSKEY_LIST_EXIST: {
    queryId: '26930537423220681', // PasskeyListExistResponseQuery
    dataPath: 'xwa2_passkey_list_exist_response'
  },
  PASSKEY_REQUEST_CHALLENGE: {
    queryId: '26311497405176139', // PasskeyRequestChallengeMutation
    dataPath: 'xwa2_passkey_request_challenge'
  },
  PASSKEY_VERIFY_CHALLENGE: {
    queryId: '26876394218624479', // PasskeyVerifyChallengeMutation
    dataPath: 'xwa2_passkey_verify_challenge'
  },
  PASSKEY_DELETE: {
    queryId: '25225683640428243', // PasskeyDeleteMutation
    dataPath: 'xwa2_passkey_delete'
  },
  // Registration passkey flow
  REG_PASSKEY_START: {
    queryId: '25415371271434748', // RegistrationPasskeyStartRegisterMutation
    dataPath: 'xwa2_reg_passkey_start_register'
  },
  REG_PASSKEY_FINISH: {
    queryId: '24611221275218156', // RegistrationPasskeyFinishRegisterMutation
    dataPath: 'xwa2_reg_passkey_finish_register'
  },
  REG_PASSKEY_ENABLE: {
    queryId: '25147880151540247', // RegistrationPasskeyEnableMutation
    dataPath: 'xwa2_reg_passkey_enable'
  },
  REG_PASSKEY_DISABLE: {
    queryId: '27775237998742831', // RegistrationPasskeyDisableMutation
    dataPath: 'xwa2_reg_passkey_disable'
  },
  REG_PASSKEY_CLEAR: {
    queryId: '25111972538494859', // RegistrationPasskeyClear
    dataPath: 'xwa2_reg_passkey_clear'
  },
  REG_PASSKEY_UPDATE_ENCRYPTION_STATUS: {
    queryId: '24866837389649930', // RegistrationPasskeyUpdateClientEncryptionStatusMutation
    dataPath: 'xwa2_reg_passkey_update_encryption_status'
  },
  // Payments passkeys (WebAuthn for WhatsApp Pay)
  PAYMENTS_PASSKEY_HAS_CREDENTIAL: {
    queryId: '36878915648418618', // PaymentsPasskeyHasCredential (baron re-verified 2026-08-28; phoenix used 26328228500182426)
    dataPath: 'xwa2_payments_passkey_has_credential'
  },
  PAYMENTS_PASSKEY_ENROLL_CHALLENGE: {
    queryId: '25233109079721001', // PaymentsPasskeyEnrollChallengeMutation
    dataPath: 'xwa2_payments_passkey_enroll_challenge'
  },
  PAYMENTS_PASSKEY_ENROLL_VERIFY: {
    queryId: '26563835863283058', // PaymentsPasskeyEnrollVerifyMutation
    dataPath: 'xwa2_payments_passkey_enroll_verify'
  },
  PAYMENTS_PASSKEY_REGISTER_FINISH: {
    queryId: '26658791263822236', // PaymentsPasskeyRegisterFinishMutation
    dataPath: 'xwa2_payments_passkey_register_finish'
  },
  PAYMENTS_PASSKEY_AUTH_CHALLENGE: {
    queryId: '26425370627105628', // PaymentsPasskeyAuthChallengeMutation
    dataPath: 'xwa2_payments_passkey_auth_challenge'
  },
  PAYMENTS_PASSKEY_TOGGLE_ON: {
    queryId: '25841989828834577', // PaymentsPasskeyToggleOnMutation
    dataPath: 'xwa2_payments_passkey_toggle_on'
  },
  PAYMENTS_PASSKEY_TOGGLE_OFF: {
    queryId: '26267673096201391', // PaymentsPasskeyToggleOffMutation
    dataPath: 'xwa2_payments_passkey_toggle_off'
  },
  PAYMENTS_PASSKEY_TOGGLE_CHALLENGE: {
    queryId: '26133062322993192', // PaymentsPasskeyToggleChallengeMutation
    dataPath: 'xwa2_payments_passkey_toggle_challenge'
  },
  PAYMENTS_PASSKEY_TOGGLE_CLEANUP: {
    queryId: '26492078607084840', // PaymentsPasskeyToggleCleanupMutation
    dataPath: 'xwa2_payments_passkey_toggle_cleanup'
  },
  PAYMENTS_PASSKEY_CLEANUP: {
    queryId: '26538338805859092', // PaymentsPasskeyCleanupMutation
    dataPath: 'xwa2_payments_passkey_cleanup'
  },
  PAYMENTS_IS_RECOVERABLE: {
    queryId: '27351347491148282', // PaymentsIsAccountRecoverable
    dataPath: 'xwa2_payments_is_account_recoverable'
  }
};
export const PASSKEY_MEX_IDS = Object.fromEntries(Object.entries(PASSKEY_OPERATIONS).map(([name, op]) => [name, op.queryId]));
export const PASSKEY_DATA_PATHS = Object.fromEntries(Object.entries(PASSKEY_OPERATIONS).map(([name, op]) => [name, op.dataPath]));
const toBase64 = value => {
  if (typeof value === 'string') {
    return value.trim();
  }
  if (value instanceof Uint8Array) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64');
  }
  if (value && typeof value === 'object' && value.type === 'Buffer' && Array.isArray(value.data)) {
    return Buffer.from(value.data).toString('base64');
  }
  return undefined;
};
const assertNonEmptyString = (value, name) => {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) {
    throw new Boom(`${name} is required and must be a non-empty string`, {
      statusCode: 400
    });
  }
  return text;
};
const assertBase64Like = (value, name) => assertNonEmptyString(toBase64(value), name);
const normalizeCredential = credential => {
  if (!credential || typeof credential !== 'object' || Array.isArray(credential)) {
    throw new Boom('passkey credential must be an object with credentialId, attestationObject and clientDataJson', {
      statusCode: 400
    });
  }
  return {
    credentialId: assertNonEmptyString(credential.credentialId ?? credential.credential_id ?? credential.id ?? toBase64(credential.rawId), 'credentialId'),
    attestationObject: assertBase64Like(credential.attestationObject ?? credential.attestation_object, 'attestationObject'),
    clientDataJson: assertBase64Like(credential.clientDataJson ?? credential.client_data_json, 'clientDataJson')
  };
};
const resolveFlow = options => {
  const flow = options?.flow ?? (options?.payments === true ? 'payments' : 'account');
  if (flow !== 'account' && flow !== 'payments') {
    throw new Boom('passkey flow must be "account" or "payments"', {
      statusCode: 400
    });
  }
  return flow;
};
const deriveExists = data => {
  if (data === null || data === undefined) {
    return false;
  }
  if (typeof data === 'boolean') {
    return data;
  }
  if (typeof data === 'object') {
    for (const key of ['exists', 'passkeyExists', 'passkey_exists', 'hasCredential', 'has_credential', 'hasPasskey', 'has_passkey']) {
      if (typeof data[key] === 'boolean') {
        return data[key];
      }
    }
  }
  return Boolean(data);
};
/**
 * Build the passkey method set for a socket.
 *
 * High-level workflow:
 *   const { challenge } = await sock.registerPasskey({ flow: 'account' });
 *   // run WebAuthn attestation on the client / authenticator, then:
 *   await sock.registerPasskey({ flow: 'account', credentialId, attestationObject, clientDataJson });
 *
 *   const status = await sock.getPasskeyStatus({ flow: 'payments' });
 *   const { challenge } = await sock.payWithPasskey({ credentialId, amount, currency });
 *   // sign the challenge with the payment passkey authenticator and submit
 *   // via `options.submitAssertion` if your integration owns that endpoint.
 *
 * WebAuthn authenticators live outside Node; this layer performs the WhatsApp
 * MEX ceremony steps and validates all inputs, but never fabricates a
 * signed assertion or a successful payment.
 */
export const createPasskeyMethods = sock => {
  const {
    query,
    generateMessageTag
  } = sock || {};
  const mexQuery = async (operation, variables = {}) => {
    if (typeof query !== 'function' || typeof generateMessageTag !== 'function') {
      throw new Boom('passkey methods require an active socket with query and generateMessageTag', {
        statusCode: 400
      });
    }
    return executeWMexQuery(variables, operation.queryId, operation.dataPath, query, generateMessageTag);
  };
  // ── Account-level passkeys ──────────────────────────────────────────────
  const passkeyExists = () => mexQuery(PASSKEY_OPERATIONS.PASSKEY_EXIST);
  const passkeyListExists = () => mexQuery(PASSKEY_OPERATIONS.PASSKEY_LIST_EXIST);
  const passkeyRequestChallenge = () => mexQuery(PASSKEY_OPERATIONS.PASSKEY_REQUEST_CHALLENGE);
  const passkeyVerifyChallenge = async (credentialId, authenticatorData, clientDataJson, signature) => mexQuery(PASSKEY_OPERATIONS.PASSKEY_VERIFY_CHALLENGE, {
    credential_id: assertNonEmptyString(credentialId, 'credentialId'),
    authenticator_data: assertBase64Like(authenticatorData, 'authenticatorData'),
    client_data_json: assertBase64Like(clientDataJson, 'clientDataJson'),
    signature: assertBase64Like(signature, 'signature')
  });
  const passkeyDelete = async credentialId => mexQuery(PASSKEY_OPERATIONS.PASSKEY_DELETE, {
    credential_id: assertNonEmptyString(credentialId, 'credentialId')
  });
  // ── Registration passkey flow ───────────────────────────────────────────
  const regPasskeyStart = () => mexQuery(PASSKEY_OPERATIONS.REG_PASSKEY_START);
  const regPasskeyFinish = async credential => {
    const {
      credentialId,
      attestationObject,
      clientDataJson
    } = normalizeCredential(credential);
    return mexQuery(PASSKEY_OPERATIONS.REG_PASSKEY_FINISH, {
      credential_id: credentialId,
      attestation_object: attestationObject,
      client_data_json: clientDataJson
    });
  };
  const regPasskeyEnable = () => mexQuery(PASSKEY_OPERATIONS.REG_PASSKEY_ENABLE);
  const regPasskeyDisable = () => mexQuery(PASSKEY_OPERATIONS.REG_PASSKEY_DISABLE);
  const regPasskeyClear = () => mexQuery(PASSKEY_OPERATIONS.REG_PASSKEY_CLEAR);
  const regPasskeyUpdateEncryptionStatus = async encryptionEnabled => {
    if (typeof encryptionEnabled !== 'boolean') {
      throw new Boom('encryptionEnabled must be a boolean', {
        statusCode: 400
      });
    }
    return mexQuery(PASSKEY_OPERATIONS.REG_PASSKEY_UPDATE_ENCRYPTION_STATUS, {
      encryption_enabled: encryptionEnabled
    });
  };
  // ── Payments passkeys ───────────────────────────────────────────────────
  const paymentsPasskeyHasCredential = () => mexQuery(PASSKEY_OPERATIONS.PAYMENTS_PASSKEY_HAS_CREDENTIAL);
  const paymentsPasskeyEnrollChallenge = () => mexQuery(PASSKEY_OPERATIONS.PAYMENTS_PASSKEY_ENROLL_CHALLENGE);
  const paymentsPasskeyEnrollVerify = async credential => {
    const {
      credentialId,
      attestationObject,
      clientDataJson
    } = normalizeCredential(credential);
    return mexQuery(PASSKEY_OPERATIONS.PAYMENTS_PASSKEY_ENROLL_VERIFY, {
      credential_id: credentialId,
      attestation_object: attestationObject,
      client_data_json: clientDataJson
    });
  };
  const paymentsPasskeyRegisterFinish = async credential => {
    const {
      credentialId,
      attestationObject,
      clientDataJson
    } = normalizeCredential(credential);
    return mexQuery(PASSKEY_OPERATIONS.PAYMENTS_PASSKEY_REGISTER_FINISH, {
      credential_id: credentialId,
      attestation_object: attestationObject,
      client_data_json: clientDataJson
    });
  };
  const paymentsPasskeyAuthChallenge = async credentialId => mexQuery(PASSKEY_OPERATIONS.PAYMENTS_PASSKEY_AUTH_CHALLENGE, {
    credential_id: assertNonEmptyString(credentialId, 'credentialId')
  });
  const paymentsPasskeyToggleOn = () => mexQuery(PASSKEY_OPERATIONS.PAYMENTS_PASSKEY_TOGGLE_ON);
  const paymentsPasskeyToggleOff = () => mexQuery(PASSKEY_OPERATIONS.PAYMENTS_PASSKEY_TOGGLE_OFF);
  const paymentsPasskeyToggleChallenge = async credentialId => mexQuery(PASSKEY_OPERATIONS.PAYMENTS_PASSKEY_TOGGLE_CHALLENGE, {
    credential_id: assertNonEmptyString(credentialId, 'credentialId')
  });
  const paymentsPasskeyToggleCleanup = () => mexQuery(PASSKEY_OPERATIONS.PAYMENTS_PASSKEY_TOGGLE_CLEANUP);
  const paymentsPasskeyCleanup = () => mexQuery(PASSKEY_OPERATIONS.PAYMENTS_PASSKEY_CLEANUP);
  const paymentsIsAccountRecoverable = () => mexQuery(PASSKEY_OPERATIONS.PAYMENTS_IS_RECOVERABLE);
  // ── High-level structured APIs ──────────────────────────────────────────
  /**
   * Register an account or payments passkey.
   * Call with no credential to obtain a server challenge, then call again with
   * `{ flow, credentialId, attestationObject, clientDataJson }` (or positional
   * `(credentialId, attestationObject, clientDataJson)` for account flow).
   */
  const registerPasskey = async (options = {}, attestationObjectArg, clientDataJsonArg) => {
    if (options === null || options === undefined) {
      options = {};
    }
    const isPositional = typeof options === 'string' ||
      (typeof options === 'object' && !Array.isArray(options) && (options.credentialId || options.attestationObject || options.credential));
    const flow = isPositional ? (typeof options === 'object' ? resolveFlow(options) : 'account') : resolveFlow(options);
    let credential;
    if (isPositional) {
      credential = typeof options === 'string' ? {
        credentialId: options,
        attestationObject: attestationObjectArg,
        clientDataJson: clientDataJsonArg
      } : (options.credential ? normalizeCredential(options.credential) : normalizeCredential(options));
    } else if (options.credential) {
      credential = normalizeCredential(options.credential);
    } else if (options.credentialId || options.attestationObject) {
      credential = normalizeCredential(options);
    }
    if (credential) {
      const result = flow === 'payments'
        ? await paymentsPasskeyRegisterFinish(credential)
        : await regPasskeyFinish(credential);
      return {
        flow,
        step: 'registered',
        result
      };
    }
    const challenge = flow === 'payments'
      ? await paymentsPasskeyEnrollChallenge()
      : await regPasskeyStart();
    return {
      flow,
      step: 'challenge',
      challenge
    };
  };
  /** Check whether an account or payments passkey is registered. */
  const getPasskeyStatus = async (options = {}) => {
    if (typeof options === 'string') {
      options = {
        flow: options
      };
    }
    const flow = resolveFlow(options);
    const data = flow === 'payments'
      ? await paymentsPasskeyHasCredential()
      : await passkeyExists();
    return {
      flow,
      exists: deriveExists(data),
      data
    };
  };
  /**
   * Start a passkey-authorized payment by requesting the server challenge for
   * an enrolled payments passkey. The WebAuthn assertion itself must be signed
   * by an authenticator outside this library; pass `submitAssertion(challenge,
   * payment)` if your integration owns the payment-submission endpoint.
   */
  const payWithPasskey = async (options = {}) => {
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw new Boom('payWithPasskey requires an options object with credentialId', {
        statusCode: 400
      });
    }
    const credentialId = assertNonEmptyString(options.credentialId ?? options.credential?.credentialId ?? options.credential?.id, 'credentialId');
    if (options.amount !== undefined && (typeof options.amount !== 'number' || !Number.isFinite(options.amount) || options.amount <= 0)) {
      throw new Boom('payWithPasskey amount must be a positive number', {
        statusCode: 400
      });
    }
    if (options.currency !== undefined && (typeof options.currency !== 'string' || !options.currency.trim())) {
      throw new Boom('payWithPasskey currency must be a non-empty string', {
        statusCode: 400
      });
    }
    const receiverVpa = options.receiverVpa ?? options.receiver;
    if (receiverVpa !== undefined && (typeof receiverVpa !== 'string' || !receiverVpa.trim())) {
      throw new Boom('payWithPasskey receiverVpa must be a non-empty string', {
        statusCode: 400
      });
    }
    const challenge = await paymentsPasskeyAuthChallenge(credentialId);
    const payment = {
      credentialId,
      ...(options.amount !== undefined ? { amount: options.amount } : {}),
      ...(options.currency !== undefined ? { currency: options.currency } : {}),
      ...(receiverVpa !== undefined ? { receiverVpa } : {})
    };
    if (typeof options.submitAssertion === 'function') {
      const result = await options.submitAssertion(challenge, payment);
      return {
        flow: 'payments',
        step: 'submitted',
        ...payment,
        challenge,
        result
      };
    }
    return {
      flow: 'payments',
      step: 'challenge',
      ...payment,
      challenge,
      notice: 'Passkey payment challenge obtained. Sign it with the WebAuthn authenticator and submit via options.submitAssertion; no client-side assertion is fabricated.'
    };
  };
  /** Verify an externally produced WebAuthn assertion for an account passkey. */
  const verifyPasskeyChallenge = async options => {
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw new Boom('verifyPasskeyChallenge requires an assertion object', {
        statusCode: 400
      });
    }
    return passkeyVerifyChallenge(
      options.credentialId ?? options.credential_id ?? options.id,
      options.authenticatorData ?? options.authenticator_data,
      options.clientDataJson ?? options.client_data_json,
      options.signature
    );
  };
  return {
    ...sock,
    PASSKEY_OPERATIONS,
    PASSKEY_MEX_IDS,
    PASSKEY_DATA_PATHS,
    // High-level API
    registerPasskey,
    getPasskeyStatus,
    payWithPasskey,
    verifyPasskeyChallenge,
    // Account-level
    passkeyExists,
    passkeyListExists,
    passkeyRequestChallenge,
    passkeyVerifyChallenge,
    passkeyDelete,
    // Registration flow
    regPasskeyStart,
    regPasskeyFinish,
    regPasskeyEnable,
    regPasskeyDisable,
    regPasskeyClear,
    regPasskeyUpdateEncryptionStatus,
    // Payments passkey
    paymentsPasskeyHasCredential,
    paymentsPasskeyEnrollChallenge,
    paymentsPasskeyEnrollVerify,
    paymentsPasskeyRegisterFinish,
    paymentsPasskeyAuthChallenge,
    paymentsPasskeyToggleOn,
    paymentsPasskeyToggleOff,
    paymentsPasskeyToggleChallenge,
    paymentsPasskeyToggleCleanup,
    paymentsPasskeyCleanup,
    paymentsIsAccountRecoverable
  };
};
export const makePasskeySocket = sock => createPasskeyMethods(sock);
export default createPasskeyMethods;
