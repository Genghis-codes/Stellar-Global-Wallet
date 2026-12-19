import { Horizon, Memo } from '@stellar/stellar-sdk';
import { isMemoRequired, validateRecipient } from '../recipient';
import { validateMemoForRecipient } from '../memo';

function mockServer(dataAttr: Record<string, string> | null): Horizon.Server {
  return {
    loadAccount: jest.fn().mockResolvedValue({
      data_attr: dataAttr ?? {},
    }),
  } as unknown as Horizon.Server;
}

const RECIPIENT = 'G' + 'A'.repeat(55);

describe('SEP-29 memo-required recipient checks', () => {
  it('detects config.memo_required data entry', async () => {
    const server = mockServer({
      'config.memo_required': Buffer.from('1').toString('base64'),
    });
    await expect(isMemoRequired(server, RECIPIENT)).resolves.toBe(true);
  });

  it('returns false when config.memo_required is absent', async () => {
    const server = mockServer({});
    await expect(isMemoRequired(server, RECIPIENT)).resolves.toBe(false);
  });

  it('blocks send without memo to memo-required account', async () => {
    const server = mockServer({
      'config.memo_required': Buffer.from('1').toString('base64'),
    });
    const result = await validateMemoForRecipient(server, RECIPIENT, undefined);
    expect(result.valid).toBe(false);
    expect(result.error).toMatch(/memo/i);
  });

  it('allows send with memo to memo-required account', async () => {
    const server = mockServer({
      'config.memo_required': Buffer.from('1').toString('base64'),
    });
    const result = await validateMemoForRecipient(
      server,
      RECIPIENT,
      Memo.text('12345'),
    );
    expect(result.valid).toBe(true);
  });

  it('allows send without memo to non-memo-required account', async () => {
    const server = mockServer({});
    const result = await validateMemoForRecipient(server, RECIPIENT, undefined);
    expect(result.valid).toBe(true);
  });

  it('validateRecipient reports memoRequired flag', async () => {
    const server = mockServer({
      'config.memo_required': Buffer.from('1').toString('base64'),
    });
    const result = await validateRecipient(server, RECIPIENT);
    expect(result.valid).toBe(true);
    expect(result.memoRequired).toBe(true);
  });
});
