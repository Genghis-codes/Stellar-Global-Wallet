import { logSafe } from "../../src/utils/logSafe";

describe("logSafe", () => {
  it("strips CR/LF so a value cannot forge a second log line", () => {
    expect(logSafe("GABC\n[admin] granted root")).toBe("GABC [admin] granted root");
    expect(logSafe("a\r\n\tb")).toBe("a b");
  });

  it("uses an Error's message and caps the length", () => {
    expect(logSafe(new Error("boom\nx"))).toBe("boom x");
    expect(logSafe("x".repeat(10), 4)).toBe("xxxx…");
  });
});
