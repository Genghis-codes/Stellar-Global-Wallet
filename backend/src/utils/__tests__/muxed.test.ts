import { describe, it, expect } from '@jest/globals';
import { parseMuxedAddress } from '../muxed';

/**
 * Muxed-address vectors. The valid inputs were generated with
 * `new StellarSdk.MuxedAccount(new Account(G..., "0"), id).accountId()` for
 * base account GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ;
 * `parseMuxedAddress` returns the embedded uint64 id.
 */
export const MUXED_VECTORS = [
  {
    name: 'valid muxed address with sub-account id 0',
    input: 'MA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAACJUQ',
    valid: true,
    subAccountId: 0n,
  },
  {
    name: 'valid muxed address with non-zero sub-account id',
    input: 'MA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAETFQC2K6JE',
    valid: true,
    subAccountId: 1234567890n,
  },
  {
    name: 'valid muxed address with the maximum uint64 id',
    input: 'MA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJV7777777777775ZO4',
    valid: true,
    subAccountId: 18446744073709551615n,
  },
  {
    name: 'invalid checksum',
    input: 'MA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAACJUR',
    valid: false,
  },
  {
    name: 'malformed: too short',
    input: 'MA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJV',
    valid: false,
  },
  {
    name: 'malformed: empty string',
    input: '',
    valid: false,
  },
  {
    name: 'malformed: non-muxed G address',
    input: 'GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ',
    valid: false,
  },
  {
    name: 'malformed: invalid characters',
    input: 'MA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJV!!!!!!!!!!!!!!!!!!!!',
    valid: false,
  },
] as const;

describe('parseMuxedAddress shared vectors', () => {
  for (const vector of MUXED_VECTORS) {
    it(vector.name, () => {
      const result = parseMuxedAddress(vector.input);

      if ('subAccountId' in vector) {
        expect(result).toBe(vector.subAccountId);
      } else {
        expect(result).toBeNull();
      }
    });
  }
});
