import { config } from "../config";
import { AppError } from "../errors/appError";

/**
 * Builds a network-scoped Redis key to prevent cross-network key collisions
 * between testnet, mainnet, or local environments.
 *
 * Example:
 *   scopedKey("soroban-cache:C123:method") => "orbit-wal:testnet:soroban-cache:C123:method"
 */
export function scopedKey(key: string, network: string = config.STELLAR_NETWORK): string {
  // Strip any existing "orbit-wal:" prefix if present before tagging
  const cleanKey = key.startsWith("orbit-wal:") ? key.slice("orbit-wal:".length) : key;
  return `orbit-wal:${network}:${cleanKey}`;
}

/**
 * Thrown when stored state or a request is tagged with a network other than
 * the active one. Same API contract as a wrong-network signature:
 * 400 INVALID_TRANSACTION with `details.reason = "WRONG_NETWORK"`.
 */
export class NetworkMismatchError extends AppError {
  readonly expected: string;
  readonly actual: string;

  constructor(actual: string, expected: string = config.STELLAR_NETWORK) {
    super(`Network mismatch: expected "${expected}" but received "${actual}"`, {
      code: "INVALID_TRANSACTION",
      status: 400,
      retryable: false,
      details: { reason: "WRONG_NETWORK", expected, actual },
    });
    this.name = "NetworkMismatchError";
    this.expected = expected;
    this.actual = actual;
  }
}

/**
 * Asserts that the given network matches the active network, throwing a
 * NetworkMismatchError otherwise. Use on every submit path to refuse
 * mixed-network requests (e.g. a testnet envelope submitted to mainnet).
 */
export function assertNetwork(network: string | undefined | null, expected: string = config.STELLAR_NETWORK): void {
  if (!network || network !== expected) {
    throw new NetworkMismatchError(network ?? "<missing>", expected);
  }
}
