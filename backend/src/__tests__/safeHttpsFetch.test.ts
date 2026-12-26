import { safeHttpsGetText, SafeFetchError, isValidPublicHostname, isBlockedAddress } from "../services/safeHttpsFetch";

const TIMEOUT_MS = 5000;
const MAX_BYTES = 100 * 1024;

describe("isValidPublicHostname", () => {
  test("accepts valid public hostnames", () => {
    expect(isValidPublicHostname("example.com")).toBe(true);
    expect(isValidPublicHostname("sub.example.com")).toBe(true);
    expect(isValidPublicHostname("stellar.org")).toBe(true);
    expect(isValidPublicHostname("api.github.com")).toBe(true);
  });

  test("rejects IP addresses (dotted-quad)", () => {
    expect(isValidPublicHostname("127.0.0.1")).toBe(false);
    expect(isValidPublicHostname("8.8.8.8")).toBe(false);
    expect(isValidPublicHostname("10.0.0.1")).toBe(false);
    expect(isValidPublicHostname("255.255.255.255")).toBe(false);
  });

  test("rejects octal IP literals", () => {
    expect(isValidPublicHostname("0177.0.0.1")).toBe(false);
    expect(isValidPublicHostname("010.0.0.1")).toBe(false);
  });

  test("rejects hex IP literals", () => {
    expect(isValidPublicHostname("0x7f000001")).toBe(false);
    expect(isValidPublicHostname("0x00000000")).toBe(false);
    expect(isValidPublicHostname("0x0100007f")).toBe(false);
  });

  test("rejects decimal IP literals", () => {
    expect(isValidPublicHostname("2130706433")).toBe(false); // 127.0.0.1
    expect(isValidPublicHostname("3232235521")).toBe(false); // 192.168.1.1
    expect(isValidPublicHostname("167772161")).toBe(false); // 10.0.0.1
  });

  test("rejects IPv6 literals", () => {
    expect(isValidPublicHostname("::1")).toBe(false);
    expect(isValidPublicHostname("2001:4860:4860::8888")).toBe(false);
    expect(isValidPublicHostname("[::1]")).toBe(false);
  });

  test("rejects non-DNS strings", () => {
    expect(isValidPublicHostname("")).toBe(false);
    expect(isValidPublicHostname("justastring")).toBe(false);
    expect(isValidPublicHostname("123")).toBe(false);
    expect(isValidPublicHostname("example.com:8080")).toBe(false);
    expect(isValidPublicHostname("http://example.com")).toBe(false);
  });
});

describe("isBlockedAddress", () => {
  test("blocks IPv4 private ranges", () => {
    expect(isBlockedAddress("10.0.0.1")).toBe(true);
    expect(isBlockedAddress("10.255.255.255")).toBe(true);
    expect(isBlockedAddress("172.16.0.1")).toBe(true);
    expect(isBlockedAddress("172.31.255.255")).toBe(true);
    expect(isBlockedAddress("192.168.1.1")).toBe(true);
  });

  test("blocks IPv4 loopback", () => {
    expect(isBlockedAddress("127.0.0.1")).toBe(true);
    expect(isBlockedAddress("127.255.255.255")).toBe(true);
  });

  test("blocks IPv4 link-local / cloud metadata", () => {
    expect(isBlockedAddress("169.254.0.1")).toBe(true);
    expect(isBlockedAddress("169.254.255.255")).toBe(true);
    expect(isBlockedAddress("169.254.169.254")).toBe(true); // AWS metadata
  });

  test("blocks IPv4 CGNAT", () => {
    expect(isBlockedAddress("100.64.0.1")).toBe(true);
    expect(isBlockedAddress("100.127.255.255")).toBe(true);
  });

  test("blocks IPv4 multicast", () => {
    expect(isBlockedAddress("224.0.0.1")).toBe(true);
    expect(isBlockedAddress("239.255.255.255")).toBe(true);
  });

  test("blocks IPv4 reserved ranges", () => {
    expect(isBlockedAddress("0.0.0.1")).toBe(true);
    expect(isBlockedAddress("240.0.0.1")).toBe(true);
    expect(isBlockedAddress("255.255.255.255")).toBe(true);
  });

  test("blocks IPv6 loopback", () => {
    expect(isBlockedAddress("::")).toBe(true);
    expect(isBlockedAddress("::1")).toBe(true);
  });

  test("blocks IPv6 unique local addresses", () => {
    expect(isBlockedAddress("fc00::1")).toBe(true);
    expect(isBlockedAddress("fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff")).toBe(true);
  });

  test("blocks IPv6 link-local addresses", () => {
    expect(isBlockedAddress("fe80::1")).toBe(true);
    expect(isBlockedAddress("febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff")).toBe(true);
  });

  test("blocks IPv6 multicast", () => {
    expect(isBlockedAddress("ff02::1")).toBe(true);
    expect(isBlockedAddress("ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff")).toBe(true);
  });

  test("blocks IPv4-mapped IPv6", () => {
    expect(isBlockedAddress("::ffff:127.0.0.1")).toBe(true);
    expect(isBlockedAddress("::ffff:10.0.0.1")).toBe(true);
    expect(isBlockedAddress("::ffff:169.254.169.254")).toBe(true);
  });

  test("blocks NAT64 addresses", () => {
    expect(isBlockedAddress("64:ff9b::1")).toBe(true);
  });

  test("blocks documentation addresses", () => {
    expect(isBlockedAddress("2001:db8::1")).toBe(true);
  });

  test("accepts public IPv4", () => {
    expect(isBlockedAddress("8.8.8.8")).toBe(false);
    expect(isBlockedAddress("1.1.1.1")).toBe(false);
    // 203.0.113.0/24 is TEST-NET-3 (documentation) and is rightly blocked.
    expect(isBlockedAddress("203.0.113.1")).toBe(true);
  });

  test("accepts public IPv6", () => {
    expect(isBlockedAddress("2001:4860:4860::8888")).toBe(false);
    expect(isBlockedAddress("2606:4700:4700::1111")).toBe(false);
  });
});

/** Rejects with a SafeFetchError of the given reason. */
async function expectReason(promise: Promise<unknown>, reason: string) {
  await expect(promise).rejects.toBeInstanceOf(SafeFetchError);
  await promise.catch((err: SafeFetchError) => expect(err.reason).toBe(reason));
}

const opts = (resolve?: (h: string) => Promise<string[]>) => ({ timeoutMs: TIMEOUT_MS, maxBytes: MAX_BYTES, resolve });
const neverResolve = async (): Promise<string[]> => {
  throw new Error("must not resolve");
};

describe("safeHttpsGetText", () => {
  // IP literals never reach DNS or a socket: the URL itself is refused.
  test.each([
    "https://127.0.0.1/",
    "https://10.0.0.1/",
    "https://169.254.169.254/",
    "https://0177.0.0.1/",
    "https://0x7f000001/",
    "https://2130706433/",
    "https://[::ffff:127.0.0.1]/",
    "https://[fe80::1]/",
    "https://[fc00::1]/",
  ])("refuses the IP-literal URL %s", async (url) => {
    await expectReason(safeHttpsGetText(url, opts(neverResolve)), "INVALID_URL");
  });

  test.each([
    ["non-https URLs", "http://example.com/"],
    ["URLs with credentials", "https://user:pass@example.com/"],
    ["URLs with non-default ports", "https://example.com:8080/"],
    ["non-FQDN hostnames", "https://localhost/"],
  ])("rejects %s", async (_label, url) => {
    await expectReason(safeHttpsGetText(url, opts(neverResolve)), "INVALID_URL");
  });

  test.each([
    ["loopback", ["127.0.0.1"]],
    ["private IPv4", ["10.0.0.1"]],
    ["cloud metadata", ["169.254.169.254"]],
    ["unique local IPv6", ["fc00::1"]],
  ])("blocks a hostname that resolves to a %s address", async (_label, addresses) => {
    await expectReason(safeHttpsGetText("https://example.com/", opts(async () => addresses)), "BLOCKED_ADDRESS");
  });

  test("reports DNS failures", async () => {
    await expectReason(
      safeHttpsGetText("https://nonexistent.example/", opts(async () => {
        throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
      })),
      "DNS_FAILURE"
    );
  });
});

describe("DNS rebinding protection", () => {
  test("blocks mix of public and private records", async () => {
    await expectReason(
      safeHttpsGetText("https://example.com/", opts(async () => ["93.184.216.34", "127.0.0.1"])),
      "BLOCKED_ADDRESS"
    );
  });

  test("blocks mix with cloud metadata", async () => {
    await expectReason(
      safeHttpsGetText("https://example.com/", opts(async () => ["93.184.216.34", "169.254.169.254"])),
      "BLOCKED_ADDRESS"
    );
  });
});

describe("edge cases", () => {
  test("accepts valid subdomain with hyphen", () => {
    expect(isValidPublicHostname("api-test.example.com")).toBe(true);
  });

  test("rejects hostname starting with hyphen", () => {
    expect(isValidPublicHostname("-example.com")).toBe(false);
  });

  test("rejects hostname ending with hyphen", () => {
    expect(isValidPublicHostname("example-.com")).toBe(false);
  });

  test("rejects hostname with leading/trailing dots", () => {
    expect(isValidPublicHostname(".example.com")).toBe(false);
    expect(isValidPublicHostname("example.com.")).toBe(false);
  });

  test("blocks empty resolve result", async () => {
    await expectReason(safeHttpsGetText("https://example.com/", opts(async () => [])), "DNS_FAILURE");
  });
});
