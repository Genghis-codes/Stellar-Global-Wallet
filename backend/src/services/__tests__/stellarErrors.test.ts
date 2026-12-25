import { xdr } from '@stellar/stellar-sdk';
import { HORIZON_RESULT_CODE_MESSAGES } from '../stellarErrors';
import { mapSorobanResultCode } from '../sorobanErrors';

/**
 * Every transaction result code the SDK knows must map to a specific,
 * user-facing message, so no code leaks to users as a generic error (#416).
 * Codes are read from the SDK's own enum, so a new protocol code fails this
 * test until it is mapped.
 */
const TX_RESULT_CODES = Object.getOwnPropertyNames(xdr.TransactionResultCode).filter((n) => /^tx[A-Z]/.test(n));

/** Horizon spells result codes in snake_case, with two historical aliases. */
const HORIZON_ALIASES: Record<string, string> = {
  txNoAccount: 'tx_no_source_account',
  txBadMinSeqAgeOrGap: 'tx_bad_minseq_age_or_gap',
};
const toHorizon = (code: string) => HORIZON_ALIASES[code] ?? code.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

/** Successful outcomes are not errors and carry no failure copy. */
const SUCCESS_CODES = new Set(['txSuccess']);

const OPERATION_RESULT_CODES = [
  'op_inner',
  'op_bad_auth',
  'op_no_source_account',
  'op_not_supported',
  'op_too_many_subentries',
  'op_exceeded_work_limit',
  'op_too_many_sponsoring',
];

describe('stellarErrors mapping coverage (#416)', () => {
  it('reads a non-trivial list of codes from the SDK', () => {
    expect(TX_RESULT_CODES.length).toBeGreaterThanOrEqual(19);
  });

  it.each(TX_RESULT_CODES.filter((c) => !SUCCESS_CODES.has(c)))('Horizon result code for %s has a message', (code) => {
    expect(HORIZON_RESULT_CODE_MESSAGES[toHorizon(code)]).toBeTruthy();
  });

  it.each(OPERATION_RESULT_CODES)('operation result code %s has a message', (code) => {
    expect(HORIZON_RESULT_CODE_MESSAGES[code]).toBeTruthy();
  });
});

describe('sorobanErrors mapping coverage (#416)', () => {
  it.each(TX_RESULT_CODES)('Soroban result code %s maps to a stable code and message', (code) => {
    const mapped = mapSorobanResultCode(code);
    expect(mapped).toBeDefined();
    expect(mapped!.code).not.toBe('UNKNOWN_ERROR');
    expect(mapped!.message).toBeTruthy();
  });
});
