/* Lucian UX/UI Prompt #408 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#408 */
import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent, ReactNode } from "react";
import "./AccountMenu408.css";

export interface AccountMenuEntry {
  key: string;
  label: ReactNode;
  icon: ReactNode;
  onSelect: () => void;
  testId?: string;
}

interface AccountMenu408Props {
  /** Content of the avatar button (real photo / initial). */
  avatar: ReactNode;
  avatarLabel: string;
  menuLabel: string;
  name: ReactNode;
  email?: string;
  /** Non-item controls (language picker, theme toggle) shown under the header. */
  tools?: ReactNode;
  /** Hide the tools row from the md breakpoint up (when the bar itself already shows them). */
  toolsHiddenFromMd?: boolean;
  items: AccountMenuEntry[];
  logout: AccountMenuEntry;
}

// Lucian #408 sample icons (Profile / Settings / Log out), verbatim.
export const AccountMenuProfileIcon = () => (
  <svg viewBox="0 0 18 18" aria-hidden="true"><circle cx="9" cy="6.2" r="3.2" /><path d="M3 16c.6-3.2 3-5 6-5s5.4 1.8 6 5" /></svg>
);
export const AccountMenuSettingsIcon = () => (
  <svg viewBox="0 0 18 18" aria-hidden="true"><circle cx="9" cy="9" r="2.4" /><path d="M9 1.8v2M9 14.2v2M1.8 9h2M14.2 9h2M3.9 3.9l1.4 1.4M12.7 12.7l1.4 1.4M3.9 14.1l1.4-1.4M12.7 5.3l1.4-1.4" /></svg>
);
export const AccountMenuLogoutIcon = () => (
  <svg viewBox="0 0 18 18" aria-hidden="true"><path d="M7 3H4.5A1.5 1.5 0 0 0 3 4.5v9A1.5 1.5 0 0 0 4.5 15H7" /><path d="M11.5 12.5 15 9l-3.5-3.5M15 9H7.5" /></svg>
);

const FOCUSABLE = '[role="menuitem"], .lx-acct-tools select, .lx-acct-tools button';
const idx = (i: number): CSSProperties => ({ "--i": i }) as CSSProperties;

export function AccountMenu408({ avatar, avatarLabel, menuLabel, name, email, tools, toolsHiddenFromMd, items, logout }: AccountMenu408Props) {
  const [open, setOpen] = useState(false);
  const avRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const pendingFocus = useRef<number | null>(null);
  const menuId = useId();

  const focusables = useCallback(
    () => Array.from(menuRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? []),
    [],
  );
  const focusAt = useCallback(
    (at: number) => {
      const list = focusables();
      if (list.length) list[((at % list.length) + list.length) % list.length].focus({ preventScroll: true });
    },
    [focusables],
  );

  const openMenu = (at?: number) => {
    if (open) {
      if (at != null) focusAt(at);
      return;
    }
    pendingFocus.current = at ?? null;
    setOpen(true);
  };
  const closeMenu = useCallback((back?: boolean) => {
    setOpen(false);
    if (back) avRef.current?.focus({ preventScroll: true });
  }, []);

  // Focus the first/last entry once the menu is visible (state commit, not a DOM class toggle).
  useEffect(() => {
    if (open && pendingFocus.current != null) focusAt(pendingFocus.current);
    pendingFocus.current = null;
  }, [open, focusAt]);

  // Click/tap outside folds the menu; listener lives only while open and is removed on close/unmount.
  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside, true);
    return () => document.removeEventListener("pointerdown", outside, true);
  }, [open]);

  const onAvatarKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      openMenu(e.key === "ArrowDown" ? 0 : -1);
    } else if (e.key === "Escape" && open) {
      e.stopPropagation();
      closeMenu();
    }
  };

  const onMenuKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const list = focusables();
    const i = list.indexOf(document.activeElement as HTMLElement);
    if (e.key === "ArrowDown") { e.preventDefault(); focusAt(i + 1); }
    else if (e.key === "ArrowUp") { e.preventDefault(); focusAt(i - 1); }
    else if (e.key === "Home") { e.preventDefault(); focusAt(0); }
    else if (e.key === "End") { e.preventDefault(); focusAt(-1); }
    else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeMenu(true); }
    else if (e.key === "Tab") closeMenu();
  };

  const select = (entry: AccountMenuEntry) => {
    closeMenu(true);
    entry.onSelect();
  };

  let n = 0;
  const hdIdx = n++;
  const itemIdx = items.map(() => n++);
  const toolsIdx = tools ? n++ : -1;
  const hrIdx = n++;
  const outIdx = n++;

  return (
    <div className={`lx-acct${open ? " is-open" : ""}`}>
      <div className="lx-acct-w" ref={wrapRef}>
        <button
          ref={avRef}
          type="button"
          className="lx-acct-av"
          aria-label={avatarLabel}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-controls={menuId}
          onClick={() => (open ? closeMenu() : openMenu())}
          onKeyDown={onAvatarKeyDown}
        >
          {avatar}
        </button>
        <div className="lx-acct-m" id={menuId} ref={menuRef} role="menu" aria-label={menuLabel} onKeyDown={onMenuKeyDown}>
          <div className="lx-acct-hd" style={idx(hdIdx)}>
            <b>{name}</b>
            {email ? <span>{email}</span> : null}
          </div>
          {items.map((it, k) => (
            <button key={it.key} type="button" className="lx-acct-it" role="menuitem" tabIndex={-1} data-testid={it.testId} style={idx(itemIdx[k])} onClick={() => select(it)}>
              {it.icon}
              <span>{it.label}</span>
            </button>
          ))}
          {tools ? <div className={`lx-acct-tools${toolsHiddenFromMd ? " lx-acct-tools--sm" : ""}`} role="group" style={idx(toolsIdx)}>{tools}</div> : null}
          <div className="lx-acct-hr" role="separator" style={idx(hrIdx)} />
          <button type="button" className="lx-acct-it is-out" role="menuitem" tabIndex={-1} style={idx(outIdx)} onClick={() => select(logout)}>
            {logout.icon}
            <span>{logout.label}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
