"use client";

import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { SearchIcon } from "@/components/icons";
import { rankCommands, type Command } from "@/lib/commands";
import { cn } from "@/lib/cn";

export interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  commands: Command[];
}

/**
 * Searchable list of commands (WAI-ARIA combobox + listbox). Arrow keys move
 * the selection, Enter runs it, Escape or a click outside closes.
 */
export function CommandPalette({ open, onClose, commands }: CommandPaletteProps) {
  if (!open) return null;
  return createPortal(<PaletteDialog onClose={onClose} commands={commands} />, document.body);
}

function PaletteDialog({ onClose, commands }: Omit<CommandPaletteProps, "open">) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const listId = useId();
  const results = useMemo(() => rankCommands(commands, query), [commands, query]);
  const current = Math.min(active, Math.max(0, results.length - 1));

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    inputRef.current?.focus();
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = overflow;
      previous?.focus?.();
    };
  }, []);

  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-index="${current}"]`)?.scrollIntoView?.({ block: "nearest" });
  }, [current]);

  function run(command: Command | undefined) {
    if (!command) return;
    onClose();
    command.run();
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActive((current + 1) % Math.max(1, results.length));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActive((current - 1 + results.length) % Math.max(1, results.length));
    } else if (event.key === "Home") {
      event.preventDefault();
      setActive(0);
    } else if (event.key === "End") {
      event.preventDefault();
      setActive(Math.max(0, results.length - 1));
    } else if (event.key === "Enter") {
      event.preventDefault();
      run(results[current]);
    } else if (event.key === "Escape") {
      event.preventDefault();
      onClose();
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center p-4 pt-[12vh]">
      <div className="absolute inset-0 bg-overlay" onClick={onClose} aria-hidden />
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        className="relative w-full max-w-lg overflow-hidden rounded-[var(--radius-card)] border border-border bg-surface shadow-xl"
      >
        <div className="flex items-center gap-2 border-b border-border px-4">
          <SearchIcon className="h-4 w-4 shrink-0 text-fg-muted" />
          <input
            ref={inputRef}
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-activedescendant={results[current] ? `${listId}-${results[current]!.id}` : undefined}
            aria-autocomplete="list"
            aria-label="Search commands"
            placeholder="Go to a page, run an action or find a contact…"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActive(0);
            }}
            onKeyDown={onKeyDown}
            className="h-12 w-full bg-transparent text-sm text-fg outline-none placeholder:text-fg-muted"
          />
          <kbd className="hidden rounded border border-border px-1.5 text-xs text-fg-muted sm:inline">Esc</kbd>
        </div>
        <ul ref={listRef} id={listId} role="listbox" aria-label="Commands" className="max-h-80 overflow-y-auto py-2">
          {results.length === 0 && <li className="px-4 py-6 text-center text-sm text-fg-muted">No matching commands.</li>}
          {results.map((command, index) => {
            const heading = query.trim() === "" && command.group !== results[index - 1]?.group ? command.group : null;
            return (
              <li key={command.id} role="presentation">
                {heading && <p className="px-4 pb-1 pt-2 text-xs font-medium uppercase tracking-wide text-fg-muted">{heading}</p>}
                <div
                  id={`${listId}-${command.id}`}
                  role="option"
                  aria-selected={index === current}
                  data-index={index}
                  onMouseMove={() => setActive(index)}
                  onClick={() => run(command)}
                  className={cn(
                    "mx-2 flex cursor-pointer items-center justify-between gap-3 rounded-lg px-3 py-2 text-sm",
                    index === current ? "bg-primary text-primary-fg" : "text-fg",
                  )}
                >
                  <span className="truncate">{command.title}</span>
                  {command.shortcut && (
                    <kbd className={cn("shrink-0 text-xs", index === current ? "text-primary-fg" : "text-fg-muted")}>{command.shortcut}</kbd>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
}
