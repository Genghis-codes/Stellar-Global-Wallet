import { Horizon } from '@stellar/stellar-sdk';

export interface RecipientCheckResult {
  valid: boolean;
  memoRequired: boolean;
  error?: string;
}

/**
 * SEP-29: check whether the recipient account requires a memo by inspecting
 * its `config.memo_required` data entry.
 */
export async function isMemoRequired(
  server: Horizon.Server,
  accountId: string,
): Promise<boolean> {
  try {
    const account = await server.loadAccount(accountId);
    const data = account.data_attr ?? {};
    const value = data['config.memo_required'];
    if (value === undefined) {
      return false;
    }
    // Horizon returns data_attr values base64-encoded.
    const decoded = Buffer.from(value, 'base64').toString('utf8').trim();
    return decoded === '1' || decoded.toLowerCase() === 'true';
  } catch {
    // Account not found / network error: do not block on unknown state.
    return false;
  }
}

export async function validateRecipient(
  server: Horizon.Server,
  accountId: string,
): Promise<RecipientCheckResult> {
  if (!accountId || !accountId.startsWith('G') || accountId.length !== 56) {
    return { valid: false, memoRequired: false, error: 'Invalid recipient address' };
  }
  const memoRequired = await isMemoRequired(server, accountId);
  return { valid: true, memoRequired };
}
