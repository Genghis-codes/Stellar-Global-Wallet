/**
 * Command palette and keyboard-shortcut logic, framework-free. Commands are
 * plain objects; the palette ranks them against a query and the shortcut
 * matcher turns key presses into "g d"-style sequences.
 */

export interface Command {
  id: string;
  title: string;
  /** Group heading in the palette ("Go to", "Actions", "Contacts"). */
  group: string;
  /** Extra words that should match (synonyms, addresses). */
  keywords?: string[];
  /** Key sequence shown next to the title, e.g. "g d". */
  shortcut?: string;
  run: () => void;
}

/**
 * Score how well `query` matches `text`: 0 for no match, higher is better.
 * Exact prefix > word-start > substring > in-order subsequence.
 */
export function matchScore(text: string, query: string): number {
  const t = text.toLowerCase();
  const q = query.trim().toLowerCase();
  if (!q) return 1;
  if (t.startsWith(q)) return 100 - Math.min(50, t.length - q.length);
  const wordStart = t.split(/[\s/:*-]+/).some((word) => word.startsWith(q));
  if (wordStart) return 60;
  if (t.includes(q)) return 40;
  let i = 0;
  for (const ch of t) {
    if (ch === q[i]) i++;
    if (i === q.length) return 10;
  }
  return 0;
}

/** Commands matching `query`, best first; ties keep their original order. */
export function rankCommands(commands: Command[], query: string): Command[] {
  return commands
    .map((command, index) => {
      const score = Math.max(
        matchScore(command.title, query),
        ...(command.keywords ?? []).map((k) => matchScore(k, query) * 0.9),
      );
      return { command, index, score };
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((entry) => entry.command);
}

/** Whether a key event comes from somewhere the user is typing. */
export function isTypingTarget(target: EventTarget | null): boolean {
  if (!target || typeof (target as HTMLElement).tagName !== "string") return false;
  const el = target as HTMLElement;
  const tag = el.tagName.toLowerCase();
  if (tag === "textarea" || tag === "select") return true;
  if (tag === "input") {
    const type = (el as HTMLInputElement).type;
    return !["checkbox", "radio", "button", "submit", "reset", "range", "color", "file"].includes(type);
  }
  return el.isContentEditable === true || el.getAttribute("contenteditable") === "true";
}

/** Ctrl+K / Cmd+K (opens the palette from anywhere, even inside inputs). */
export function isPaletteShortcut(event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">): boolean {
  return event.key.toLowerCase() === "k" && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey;
}

/** Max time between the keys of a sequence like "g d". */
export const SEQUENCE_TIMEOUT_MS = 1200;

/**
 * Tracks multi-key sequences. `push` returns the completed sequence that
 * matches one of `sequences`, or null (keeping a matching prefix pending).
 */
export function createSequenceMatcher(sequences: string[], timeoutMs = SEQUENCE_TIMEOUT_MS) {
  let buffer: string[] = [];
  let last = 0;
  return {
    push(key: string, now: number = Date.now()): string | null {
      if (now - last > timeoutMs) buffer = [];
      last = now;
      buffer.push(key);
      // Drop leading keys until the buffer is a prefix of some sequence.
      while (buffer.length > 0) {
        const joined = buffer.join(" ");
        if (sequences.includes(joined)) {
          buffer = [];
          return joined;
        }
        if (sequences.some((s) => s.startsWith(`${joined} `))) return null;
        buffer.shift();
      }
      return null;
    },
    reset() {
      buffer = [];
    },
  };
}
