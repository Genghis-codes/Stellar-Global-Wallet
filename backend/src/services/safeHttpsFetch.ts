/**
 * Outbound HTTPS GET for attacker-influenced URLs (issue #52).
 *
 * An issuer's `home_domain` is set by whoever controls the issuing account,
 * so fetching `https://<home_domain>/.well-known/stellar.toml` is a request
 * to an arbitrary host chosen by a third party. Without guards that is a
 * textbook SSRF: a home domain resolving to 127.0.0.1, 10.x, 169.254.169.254
 * (cloud metadata) etc. would make this API probe its own network.
 *
 * Guards, in order:
 *   - https only, default port only (no `host:port` smuggling);
 *   - the hostname must be a syntactically valid DNS name (no IP literals);
 *   - every address the name resolves to is checked against private,
 *     loopback, link-local, CGNAT, multicast and reserved ranges, and the
 *     check runs inside the socket's own `lookup` hook — so the address we
 *     validate is the address we connect to (no DNS-rebinding window
 *     between "check" and "connect");
 *   - redirects are followed at most MAX_REDIRECTS times and each hop goes
 *     through the same checks;
 *   - hard timeout and response-size cap, enforced while streaming;
 *   - blocks octal/hex/decimal IP literals (e.g. 0x7f000001, 0177.0.0.1);
 *   - blocks IPv4-mapped IPv6 addresses.
 */
import * as https from "node:https";
import * as dns from "node:dns";
import * as net from "node:net";
import type { LookupFunction } from "node:net";

export type SafeFetchFailure =
  | "INVALID_URL"
  | "BLOCKED_ADDRESS"
  | "DNS_FAILURE"
  | "TIMEOUT"
  | "TOO_LARGE"
  | "HTTP_STATUS"
  | "TOO_MANY_REDIRECTS"
  | "REDIRECT_BLOCKED"
  | "NETWORK_ERROR";

export class SafeFetchError extends Error {
  constructor(readonly reason: SafeFetchFailure, message: string) {
    super(message);
    this.name = "SafeFetchError";
  }
}

export interface SafeFetchOptions {
  timeoutMs: number;
  maxBytes: number;
  /** Injected in tests; defaults to `dns.lookup` with `all: true`. */
  resolve?: (hostname: string) => Promise<string[]>;
}

export type SafeHttpsMethod = "GET" | "POST" | "PUT" | "DELETE";

export interface SafeHttpsRequestOptions extends SafeFetchOptions {
  method?: SafeHttpsMethod;
  headers?: Record<string, string>;
  body?: string;
}

export interface SafeHttpsResponse {
  status: number;
  body: string;
}

const MAX_REDIRECTS = 3;

// RFC 1123 hostname: dot-separated labels of letters/digits/hyphens, at least
// one dot, TLD not purely numeric (rules out dotted-quad IPv4 literals).
const HOSTNAME_PATTERN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/i;

export function isValidPublicHostname(hostname: string): boolean {
  // Must be a syntactically valid multi-label DNS name AND not any form of
  // IP literal (octal/hex/decimal, e.g. 0x7f000001, 0177.0.0.1, 2130706433).
  // Previously anything failing the pattern fell through to the literal
  // check, so "localhost", "127.1" or "intranet" were accepted.
  return (
    HOSTNAME_PATTERN.test(hostname) &&
    net.isIP(hostname) === 0 &&
    !isValidIPLiteral(hostname)
  );
}

function isValidIPLiteral(hostname: string): boolean {
  // Octal IPv4 (0177.0.0.1)
  if (/^0[0-7]\.[0-7]+\.[0-7]+\.[0-7]+$/.test(hostname)) return true;
  // Hex IPv4 (0x7f000001)
  if (/^0x[0-9a-fA-F]{8}$/.test(hostname)) return true;
  // Decimal IPv4 (2130706433)
  if (/^\d+$/.test(hostname) && net.isIP(hostname) === 4) return true;
  // Standard dotted-quad IPv4
  if (/^\d+\.\d+\.\d+\.\d+$/.test(hostname)) return true;
  // IPv6 literal (starts with [ or contains ::)
  if (hostname.startsWith("[") || hostname.includes("::")) return true;
  return false;
}

function ipv4ToInt(ip: string): number {
  return ip.split(".").reduce((acc, octet) => (acc << 8) + Number(octet), 0) >>> 0;
}

const BLOCKED_IPV4_CIDRS: Array<[string, number]> = [
  ["0.0.0.0", 8], // "this" network
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // CGNAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local / cloud metadata
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // TEST-NET-1
  ["192.88.99.0", 24], // 6to4 relay anycast
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // TEST-NET-2
  ["203.0.113.0", 24], // TEST-NET-3
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved + broadcast
];

function isBlockedIPv4(ip: string): boolean {
  const value = ipv4ToInt(ip);
  return BLOCKED_IPV4_CIDRS.some(([base, bits]) => {
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return (value & mask) === (ipv4ToInt(base) & mask);
  });
}

function isBlockedIPv6(ip: string): boolean {
  const lower = ip.toLowerCase();
  // IPv4-mapped (::ffff:a.b.c.d) — judge by the embedded IPv4 address.
  const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isBlockedIPv4(mapped[1]);
  // IPv4-mapped/compatible in hex form (::ffff:7f00:1, ::7f00:1): DNS can
  // return these and they route to the embedded IPv4 address.
  const mappedHex = lower.match(/^::(?:ffff:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1], 16);
    const lo = parseInt(mappedHex[2], 16);
    return isBlockedIPv4(`${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`);
  }
  // NAT64 well-known prefix with a dotted IPv4 tail, IPv4-compatible dotted.
  const compat = lower.match(/^::(\d+\.\d+\.\d+\.\d+)$/);
  if (compat) return isBlockedIPv4(compat[1]);
  if (lower === "::" || lower === "::1") return true;
  const firstHextet = parseInt(lower.split(":")[0] || "0", 16);
  if ((firstHextet & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((firstHextet & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((firstHextet & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  if (lower.startsWith("64:ff9b:")) return true; // NAT64 can reach IPv4 private space
  if (lower.startsWith("2001:db8:")) return true; // documentation
  return false;
}

export function isBlockedAddress(ip: string): boolean {
  const family = net.isIP(ip);
  if (family === 4) return isBlockedIPv4(ip);
  if (family === 6) return isBlockedIPv6(ip);
  return true;
}

async function defaultResolve(hostname: string): Promise<string[]> {
  const records = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  return records.map((r) => r.address);
}

/** `lookup` hook for https.request that refuses to hand a blocked address to the socket. */
function guardedLookup(resolve: (hostname: string) => Promise<string[]>): LookupFunction {
  return (hostname, options, callback) => {
    resolve(hostname)
      .then((addresses) => {
        if (addresses.length === 0) {
          callback(new SafeFetchError("DNS_FAILURE", `No addresses for ${hostname}`), "", 4);
          return;
        }
        // Reject if *any* record is internal: a name that mixes public and
        // private records is either misconfigured or an attack.
        if (addresses.some(isBlockedAddress)) {
          callback(
            new SafeFetchError("BLOCKED_ADDRESS", `${hostname} resolves to a non-public address`),
            "",
            4
          );
          return;
        }
        const address = addresses[0];
        const family = net.isIP(address);
        if ((options as { all?: boolean }).all) {
          (callback as unknown as (err: null, addrs: Array<{ address: string; family: number }>) => void)(
            null,
            addresses.map((a) => ({ address: a, family: net.isIP(a) }))
          );
          return;
        }
        callback(null, address, family);
      })
      .catch(() => {
        callback(new SafeFetchError("DNS_FAILURE", `Could not resolve ${hostname}`), "", 4);
      });
  };
}

function parseTarget(rawUrl: string): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new SafeFetchError("INVALID_URL", "Malformed URL");
  }
  if (url.protocol !== "https:") throw new SafeFetchError("INVALID_URL", "Only https URLs are allowed");
  if (url.port !== "" && url.port !== "443") {
    throw new SafeFetchError("INVALID_URL", "Non-default ports are not allowed");
  }
  if (url.username || url.password) throw new SafeFetchError("INVALID_URL", "Credentials in URL are not allowed");
  if (!isValidPublicHostname(url.hostname)) {
    throw new SafeFetchError("INVALID_URL", "Host must be a public DNS name");
  }
  return url;
}

interface RequestOnceOptions {
  timeoutMs: number;
  maxBytes: number;
  resolve: (hostname: string) => Promise<string[]>;
  deadline: number;
  method: SafeHttpsMethod;
  headers: Record<string, string>;
  body?: string;
  followRedirects: boolean;
}

function requestOnce(
  url: URL,
  options: RequestOnceOptions
): Promise<{ status: number; location?: string; body?: string }> {
  return new Promise((resolvePromise, reject) => {
    const remaining = options.deadline - Date.now();
    if (remaining <= 0) {
      reject(new SafeFetchError("TIMEOUT", "Request timed out"));
      return;
    }

    const headers: Record<string, string> = {
      Accept: "text/plain, application/toml, */*;q=0.1",
      "User-Agent": "GlobeWallet/1.0",
      ...options.headers,
    };
    if (options.body !== undefined) {
      headers["Content-Length"] = String(Buffer.byteLength(options.body));
    }

    const req = https.request(
      url,
      {
        method: options.method,
        lookup: guardedLookup(options.resolve),
        headers,
        timeout: remaining,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.resume();
          if (!options.followRedirects) {
            reject(new SafeFetchError("REDIRECT_BLOCKED", "Redirects are not allowed"));
            return;
          }
          if (res.headers.location) {
            resolvePromise({ status, location: res.headers.location });
            return;
          }
          reject(new SafeFetchError("HTTP_STATUS", `Upstream responded ${status}`));
          return;
        }
        if (options.followRedirects && status !== 200) {
          res.resume();
          reject(new SafeFetchError("HTTP_STATUS", `Upstream responded ${status}`));
          return;
        }

        const declared = Number(res.headers["content-length"]);
        if (Number.isFinite(declared) && declared > options.maxBytes) {
          res.destroy();
          reject(new SafeFetchError("TOO_LARGE", "Response exceeds size limit"));
          return;
        }

        const chunks: Buffer[] = [];
        let received = 0;
        res.on("data", (chunk: Buffer) => {
          received += chunk.length;
          if (received > options.maxBytes) {
            res.destroy();
            reject(new SafeFetchError("TOO_LARGE", "Response exceeds size limit"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => resolvePromise({ status, body: Buffer.concat(chunks).toString("utf8") }));
        res.on("error", () => reject(new SafeFetchError("NETWORK_ERROR", "Response stream failed")));
      }
    );

    const timer = setTimeout(() => {
      req.destroy(new SafeFetchError("TIMEOUT", "Request timed out"));
    }, remaining);

    req.on("timeout", () => req.destroy(new SafeFetchError("TIMEOUT", "Request timed out")));
    req.on("error", (err) => {
      clearTimeout(timer);
      reject(err instanceof SafeFetchError ? err : new SafeFetchError("NETWORK_ERROR", "Request failed"));
    });
    req.on("close", () => clearTimeout(timer));
    req.end(options.body);
  });
}

/**
 * Authenticated JSON-style request for fixed, operator-configured endpoints.
 * Same SSRF and resource guards as {@link safeHttpsGetText}, but:
 *   - supports GET/POST/PUT/DELETE with caller headers/body;
 *   - never follows redirects, so `Authorization` headers cannot leak to
 *     another host or path chosen by the upstream;
 *   - returns 4xx/5xx statuses instead of throwing, so callers can map them
 *     to their own error vocabulary.
 */
export async function safeHttpsRequest(
  rawUrl: string,
  options: SafeHttpsRequestOptions
): Promise<SafeHttpsResponse> {
  const resolve = options.resolve ?? defaultResolve;
  const deadline = Date.now() + options.timeoutMs;
  const url = parseTarget(rawUrl);
  const res = await requestOnce(url, {
    timeoutMs: options.timeoutMs,
    maxBytes: options.maxBytes,
    resolve,
    deadline,
    method: options.method ?? "GET",
    headers: options.headers ?? {},
    body: options.body,
    followRedirects: false,
  });
  return { status: res.status, body: res.body ?? "" };
}

/**
 * GET `rawUrl` as UTF-8 text under the SSRF, size and time guards described
 * above. Rejects with {@link SafeFetchError}; never with a raw socket error.
 */
export async function safeHttpsGetText(rawUrl: string, options: SafeFetchOptions): Promise<string> {
  const resolve = options.resolve ?? defaultResolve;
  const deadline = Date.now() + options.timeoutMs;
  let url = parseTarget(rawUrl);

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const res = await requestOnce(url, {
      timeoutMs: options.timeoutMs,
      maxBytes: options.maxBytes,
      resolve,
      deadline,
      method: "GET",
      headers: {},
      followRedirects: true,
    });
    if (res.body !== undefined) return res.body;
    url = parseTarget(new URL(res.location as string, url).toString());
  }

  throw new SafeFetchError("TOO_MANY_REDIRECTS", "Too many redirects");
}
