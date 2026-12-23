"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { SearchIcon } from "@/components/icons";
import { useTheme } from "@/components/theme/ThemeProvider";
import { Modal } from "@/components/ui/Modal";
import { useToast } from "@/components/ui/Toast";
import { useAuth } from "@/hooks/useAuth";
import { useContacts } from "@/hooks/useContacts";
import { useT } from "@/hooks/useT";
import { NAV_ITEMS } from "@/config/nav";
import { createSequenceMatcher, isPaletteShortcut, isTypingTarget, type Command } from "@/lib/commands";
import { sendHref } from "@/components/contacts/ContactsView";
import { CommandPalette } from "./CommandPalette";

/** "g <key>" shortcuts for pages. */
export const GO_SHORTCUTS: Record<string, string> = {
  "/dashboard": "g d",
  "/send": "g s",
  "/receive": "g r",
  "/swap": "g w",
  "/activity": "g a",
  "/insights": "g i",
  "/contacts": "g c",
  "/settings": "g t",
};

const GO_ROUTES: Record<string, string> = Object.fromEntries(Object.entries(GO_SHORTCUTS).map(([href, keys]) => [keys, href]));

const HELP_SHORTCUT = "?";

interface CommandCenterValue {
  openPalette: () => void;
  openHelp: () => void;
}

const CommandCenterContext = createContext<CommandCenterValue | null>(null);

/** Open the palette from anywhere inside the signed-in shell (null outside it). */
export function useCommandCenter(): CommandCenterValue | null {
  return useContext(CommandCenterContext);
}

/**
 * Command palette (Ctrl/Cmd+K) and global keyboard shortcuts for the
 * signed-in area: "g d" style navigation and "?" for the shortcut list.
 * Shortcuts are ignored while the user types in a field.
 */
export function CommandCenter({ children }: { children: ReactNode }) {
  const router = useRouter();
  const t = useT();
  const toast = useToast();
  const { account, signOut } = useAuth();
  const { resolved, setPreference } = useTheme();
  const { contacts } = useContacts();
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);

  const openPalette = useCallback(() => setPaletteOpen(true), []);
  const openHelp = useCallback(() => setHelpOpen(true), []);

  const commands = useMemo<Command[]>(() => {
    const go: Command[] = NAV_ITEMS.map((item) => ({
      id: `go:${item.href}`,
      title: item.labelKey ? t(item.labelKey) : item.label,
      group: "Go to",
      keywords: [item.href.replace(/\//g, " ")],
      shortcut: GO_SHORTCUTS[item.href],
      run: () => router.push(item.href),
    }));
    const actions: Command[] = [
      {
        id: "action:theme",
        title: resolved === "dark" ? "Switch to light theme" : "Switch to dark theme",
        group: "Actions",
        keywords: ["theme", "dark", "light", "appearance"],
        run: () => setPreference(resolved === "dark" ? "light" : "dark"),
      },
      ...(account
        ? [
            {
              id: "action:copy-address",
              title: "Copy my address",
              group: "Actions",
              keywords: ["account", "public key", "receive"],
              run: () => {
                void navigator.clipboard?.writeText(account).then(
                  () => toast.show({ id: "copy-address", title: "Address copied", tone: "success" }),
                  () => toast.show({ id: "copy-address", title: "Couldn't copy the address", tone: "danger" }),
                );
              },
            },
          ]
        : []),
      { id: "action:shortcuts", title: "Keyboard shortcuts", group: "Actions", keywords: ["help", "keys"], shortcut: HELP_SHORTCUT, run: openHelp },
      {
        id: "action:sign-out",
        title: "Sign out",
        group: "Actions",
        keywords: ["logout", "log out"],
        run: () => void signOut().then(() => router.replace("/")),
      },
    ];
    const people: Command[] = contacts.map((contact) => ({
      id: `contact:${contact.id}`,
      title: `Send to ${contact.name}`,
      group: "Contacts",
      keywords: [contact.name, contact.address],
      run: () => router.push(sendHref(contact)),
    }));
    return [...go, ...actions, ...people];
  }, [t, router, resolved, setPreference, account, toast, openHelp, signOut, contacts]);

  // Read by the long-lived key listener.
  const overlayOpenRef = useRef(false);
  useEffect(() => {
    overlayOpenRef.current = paletteOpen || helpOpen;
  }, [paletteOpen, helpOpen]);

  // Keep the key listener (and its sequence buffer) alive across re-renders:
  // a router object that changes identity must not reset a half-typed "g s".
  const routerRef = useRef(router);
  useEffect(() => {
    routerRef.current = router;
  }, [router]);

  useEffect(() => {
    const matcher = createSequenceMatcher([...Object.values(GO_SHORTCUTS), HELP_SHORTCUT]);
    function onKeyDown(event: KeyboardEvent) {
      if (isPaletteShortcut(event)) {
        event.preventDefault();
        setHelpOpen(false);
        setPaletteOpen((open) => !open);
        return;
      }
      if (overlayOpenRef.current || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      if (isTypingTarget(event.target)) return;
      if (event.key.length !== 1) return;
      const sequence = matcher.push(event.key);
      if (!sequence) return;
      event.preventDefault();
      if (sequence === HELP_SHORTCUT) setHelpOpen(true);
      else if (GO_ROUTES[sequence]) routerRef.current.push(GO_ROUTES[sequence]);
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  const value = useMemo(() => ({ openPalette, openHelp }), [openPalette, openHelp]);

  return (
    <CommandCenterContext.Provider value={value}>
      {children}
      <CommandPalette open={paletteOpen} onClose={() => setPaletteOpen(false)} commands={commands} />
      <Modal open={helpOpen} onClose={() => setHelpOpen(false)} title="Keyboard shortcuts" size="sm">
        <dl className="grid grid-cols-[1fr_auto] gap-x-6 gap-y-2 text-sm">
          <dt className="text-fg">Command palette</dt>
          <dd>
            <kbd className="rounded border border-border px-1.5 text-xs text-fg-muted">Ctrl K</kbd>
          </dd>
          {NAV_ITEMS.filter((item) => GO_SHORTCUTS[item.href]).map((item) => (
            <ShortcutRow key={item.href} label={`Go to ${item.labelKey ? t(item.labelKey) : item.label}`} keys={GO_SHORTCUTS[item.href]!} />
          ))}
          <ShortcutRow label="Show this list" keys={HELP_SHORTCUT} />
        </dl>
      </Modal>
    </CommandCenterContext.Provider>
  );
}

function ShortcutRow({ label, keys }: { label: string; keys: string }) {
  return (
    <>
      <dt className="text-fg">{label}</dt>
      <dd className="flex gap-1">
        {keys.split(" ").map((key, i) => (
          <kbd key={i} className="rounded border border-border px-1.5 text-xs text-fg-muted">
            {key}
          </kbd>
        ))}
      </dd>
    </>
  );
}

/** Top-bar button that opens the palette; renders nothing outside the command center. */
export function CommandButton() {
  const center = useCommandCenter();
  if (!center) return null;
  return (
    <button
      type="button"
      onClick={center.openPalette}
      aria-label="Open command palette"
      aria-keyshortcuts="Control+K Meta+K"
      className="inline-flex h-9 items-center gap-2 rounded-lg border border-border px-2.5 text-sm text-fg-muted hover:bg-surface-muted hover:text-fg"
    >
      <SearchIcon className="h-4 w-4" />
      <span className="hidden md:inline">Search</span>
      <kbd className="hidden rounded border border-border px-1 text-xs md:inline">Ctrl K</kbd>
    </button>
  );
}
