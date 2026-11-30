import { describe, expect, it } from "vitest";
import { createSequenceMatcher, isPaletteShortcut, isTypingTarget, matchScore, rankCommands, type Command } from ".";

const cmd = (id: string, title: string, keywords?: string[]): Command => ({ id, title, group: "Go to", keywords, run: () => {} });

describe("matchScore", () => {
  it("prefers prefixes, then word starts, substrings and subsequences", () => {
    expect(matchScore("Settings", "set")).toBeGreaterThan(matchScore("Reset all", "set"));
    expect(matchScore("Smart wallet", "wal")).toBe(60);
    expect(matchScore("Dashboard", "shb")).toBe(40);
    expect(matchScore("Dashboard", "dbd")).toBe(10);
    expect(matchScore("Dashboard", "xyz")).toBe(0);
    expect(matchScore("Anything", "  ")).toBe(1);
  });
});

describe("rankCommands", () => {
  const commands = [cmd("dash", "Dashboard"), cmd("send", "Send", ["pay", "transfer"]), cmd("settings", "Settings"), cmd("swap", "Swap")];

  it("keeps the original order for an empty query", () => {
    expect(rankCommands(commands, "").map((c) => c.id)).toEqual(["dash", "send", "settings", "swap"]);
  });

  it("ranks by score and matches keywords", () => {
    expect(rankCommands(commands, "s").map((c) => c.id)).toEqual(["send", "swap", "settings", "dash"]);
    expect(rankCommands(commands, "pay").map((c) => c.id)).toEqual(["send"]);
    expect(rankCommands(commands, "zzz")).toEqual([]);
  });
});

describe("keyboard helpers", () => {
  it("detects typing targets", () => {
    const input = document.createElement("input");
    const checkbox = Object.assign(document.createElement("input"), { type: "checkbox" });
    const div = document.createElement("div");
    expect(isTypingTarget(input)).toBe(true);
    expect(isTypingTarget(document.createElement("textarea"))).toBe(true);
    expect(isTypingTarget(checkbox)).toBe(false);
    expect(isTypingTarget(div)).toBe(false);
    expect(isTypingTarget(null)).toBe(false);
  });

  it("recognises Ctrl/Cmd+K only", () => {
    const base = { key: "k", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false };
    expect(isPaletteShortcut({ ...base, ctrlKey: true })).toBe(true);
    expect(isPaletteShortcut({ ...base, metaKey: true, key: "K" })).toBe(true);
    expect(isPaletteShortcut(base)).toBe(false);
    expect(isPaletteShortcut({ ...base, ctrlKey: true, shiftKey: true })).toBe(false);
  });

  it("matches key sequences within the timeout", () => {
    const m = createSequenceMatcher(["g d", "g s", "?"], 1000);
    expect(m.push("g", 0)).toBeNull();
    expect(m.push("d", 500)).toBe("g d");
    expect(m.push("?", 600)).toBe("?");
    expect(m.push("g", 700)).toBeNull();
    expect(m.push("s", 2000)).toBeNull(); // too late: "s" alone is no sequence
    expect(m.push("x", 2100)).toBeNull();
    expect(m.push("g", 2200)).toBeNull();
    expect(m.push("g", 2300)).toBeNull(); // restarts the prefix
    expect(m.push("s", 2400)).toBe("g s");
  });
});
