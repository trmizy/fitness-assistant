import { useEffect, useId, useMemo, useRef, useState } from "react";
import { CircleNotchIcon as Loader2, XIcon as X, CheckIcon as Check } from "@phosphor-icons/react";
import { optionLabel, type BrandOption } from "../../utils/brandPartnership";
import {
  brandOptionDomId,
  clampActive,
  comboBodyState,
  moveActive,
  shouldLoadMore,
} from "../../utils/brandCombobox";

/**
 * Searchable "which brand do you want to partner with" picker for the PT proposal dialog.
 *
 * The parent owns the data (infinite query on GET /gyms/brand-options?q=, 200 ms debounce, blocked set); this
 * component only owns the open/highlight state and the keyboard handling. The suggestion list sits right under the
 * input (in the flow of the dialog, not a floating layer, so it can never be clipped or overflow the dialog on a
 * 360 px phone) and scrolls on its own: more pages load on scroll or via the last row.
 *
 * ARIA: input role="combobox" + aria-expanded/-controls/-activedescendant, list role="listbox", rows role="option".
 */

export const BRAND_BLOCKED_SUFFIX = " — đã có đề xuất/thỏa thuận";

interface Props {
  inputId: string;
  inputClassName: string;
  /** What the user typed (immediate, not debounced). */
  search: string;
  onSearchChange: (value: string) => void;
  /** The brand picked so far; while set the input shows its name. */
  selected: BrandOption | null;
  onSelect: (option: BrandOption | null) => void;
  options: BrandOption[];
  blocked: ReadonlySet<string>;
  /** First page of the current query not here yet (includes the debounce gap after a keystroke). */
  loading: boolean;
  error: boolean;
  hasNextPage: boolean;
  fetchingNextPage: boolean;
  onLoadMore: () => void;
  /** The parent uses this to keep Esc from closing the whole dialog while the list is open. */
  onOpenChange?: (open: boolean) => void;
}

const cityLine = (o: BrandOption) =>
  [...new Set(o.branches.map((b) => b.city).filter((c): c is string => !!c))].join(", ");

export function BrandCombobox({
  inputId,
  inputClassName,
  search,
  onSearchChange,
  selected,
  onSelect,
  options,
  blocked,
  loading,
  error,
  hasNextPage,
  fetchingNextPage,
  onLoadMore,
  onOpenChange,
}: Props) {
  const listId = `${useId()}-brand-list`;
  const [open, setOpenState] = useState(false);
  const [active, setActive] = useState(-1);
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);

  const showList = open && !selected;
  const setOpen = setOpenState;
  useEffect(() => {
    onOpenChange?.(showList);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showList]);
  // The dialog can unmount us while the list is open; never leave the parent believing it still is.
  useEffect(() => () => onOpenChange?.(false), []); // eslint-disable-line react-hooks/exhaustive-deps

  const disabledFlags = useMemo(() => options.map((o) => blocked.has(o.brandId)), [options, blocked]);
  // Keep the highlight on a selectable row after every list change (new results land on the first one).
  useEffect(() => {
    setActive((cur) => clampActive(cur, disabledFlags));
  }, [disabledFlags]);

  useEffect(() => {
    if (!showList || active < 0) return;
    document.getElementById(brandOptionDomId(listId, active))?.scrollIntoView({ block: "nearest" });
  }, [active, showList, listId]);

  const body = comboBodyState({ loading, error, count: options.length });

  const choose = (opt: BrandOption) => {
    if (blocked.has(opt.brandId)) return;
    onSelect(opt);
    onSearchChange("");
    setOpenState(false);
  };

  const reset = () => {
    onSelect(null);
    onSearchChange("");
    setActive(-1);
    setOpen(true);
    inputRef.current?.focus();
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (selected) return;
      e.preventDefault();
      if (!showList) {
        setOpen(true);
        return;
      }
      setActive((cur) => moveActive(cur, e.key === "ArrowDown" ? 1 : -1, disabledFlags));
    } else if (e.key === "Enter") {
      if (showList && active >= 0 && options[active]) {
        e.preventDefault();
        choose(options[active]);
      }
    } else if (e.key === "Escape") {
      if (showList) {
        // consumed here; the dialog only sees the next Esc (its closeOnEscape follows onOpenChange)
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
      }
    }
  };

  const onListScroll = (e: React.UIEvent<HTMLUListElement>) => {
    const el = e.currentTarget;
    if (shouldLoadMore(el, hasNextPage, fetchingNextPage)) onLoadMore();
  };

  const inputValue = selected ? selected.brandName : search;
  const activeId = showList && active >= 0 && options[active] ? brandOptionDomId(listId, active) : undefined;

  return (
    <div
      ref={rootRef}
      data-testid="collab-brand-combobox"
      onBlur={(e) => {
        if (!rootRef.current?.contains(e.relatedTarget as Node | null)) setOpen(false);
      }}
    >
      <div className="relative">
        <input
          ref={inputRef}
          id={inputId}
          data-testid="collab-brand-search"
          role="combobox"
          aria-expanded={showList}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={activeId}
          autoComplete="off"
          value={inputValue}
          onChange={(e) => {
            if (selected) onSelect(null);
            onSearchChange(e.target.value);
            setActive(-1);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          onClick={() => setOpen(true)}
          onKeyDown={onKeyDown}
          placeholder="Gõ tên thương hiệu hoặc thành phố..."
          className={`${inputClassName} ${inputValue ? "pr-10" : ""} ${selected ? "font-semibold" : ""}`}
        />
        {inputValue && (
          <button
            type="button"
            data-testid="collab-brand-clear"
            aria-label={selected ? "Đổi thương hiệu" : "Xóa nội dung tìm kiếm"}
            title={selected ? "Đổi thương hiệu" : "Xóa"}
            onClick={reset}
            className="absolute right-1 top-1/2 -translate-y-1/2 w-8 h-8 flex items-center justify-center rounded-md text-zinc-400 hover:text-zinc-100 hover:bg-zinc-700/60"
          >
            <X className="w-4 h-4" />
          </button>
        )}
      </div>

      {showList && (
        <div
          className="mt-1.5 rounded-lg border border-zinc-700/60 bg-zinc-800 overflow-hidden"
          // Pressing the list (scrollbar, gaps) must not blur the input and close the list under the finger.
          onMouseDown={(e) => e.preventDefault()}
        >
          {loading && (
            <p data-testid="collab-brand-loading" role="status" className="flex items-center gap-2 px-3 py-2 text-xs text-zinc-400">
              <Loader2 className="w-3.5 h-3.5 animate-spin text-green-500" /> Đang tìm…
            </p>
          )}
          {body === "empty" && (
            <p data-testid="collab-brand-empty" role="status" className="px-3 py-3 text-xs text-zinc-400">
              Không tìm thấy thương hiệu phù hợp
            </p>
          )}
          {body === "error" && (
            <p data-testid="collab-brand-error" role="alert" className="px-3 py-3 text-xs text-red-400">
              Không tải được danh sách thương hiệu. Thử gõ lại để tìm.
            </p>
          )}
          <ul
            ref={listRef}
            id={listId}
            role="listbox"
            aria-label="Thương hiệu / phòng gym"
            onScroll={onListScroll}
            className={`max-h-60 overflow-y-auto overscroll-contain divide-y divide-zinc-700/40 ${options.length === 0 ? "hidden" : ""}`}
          >
            {options.map((o, i) => {
              const isBlocked = disabledFlags[i];
              const isActive = i === active;
              const cities = cityLine(o);
              return (
                <li
                  key={o.brandId}
                  id={brandOptionDomId(listId, i)}
                  role="option"
                  data-testid="collab-brand-option"
                  aria-selected={isActive}
                  aria-disabled={isBlocked || undefined}
                  onMouseEnter={() => !isBlocked && setActive(i)}
                  onClick={() => choose(o)}
                  className={`min-h-11 px-3 py-2 text-sm flex items-start gap-2 ${
                    isBlocked
                      ? "text-zinc-500 cursor-not-allowed"
                      : `cursor-pointer text-zinc-200 ${isActive ? "bg-green-500/10" : "hover:bg-zinc-700/40"}`
                  }`}
                >
                  <span className="min-w-0 flex-1">
                    <span className="block break-words">
                      {optionLabel(o)}
                      {isBlocked ? BRAND_BLOCKED_SUFFIX : ""}
                    </span>
                    {cities && <span className="block text-[11px] text-zinc-500 truncate">{cities}</span>}
                  </span>
                  {isActive && !isBlocked && <Check className="w-4 h-4 text-green-400 mt-0.5 shrink-0" />}
                </li>
              );
            })}
            {hasNextPage && (
              <li role="presentation" className="p-0">
                <button
                  type="button"
                  tabIndex={-1}
                  data-testid="collab-brand-load-more"
                  disabled={fetchingNextPage}
                  onClick={onLoadMore}
                  className="w-full min-h-10 px-3 py-2 text-xs font-semibold text-green-400 hover:bg-zinc-700/40 disabled:opacity-60 flex items-center justify-center gap-2"
                >
                  {fetchingNextPage && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  {fetchingNextPage ? "Đang tải thêm…" : "Tải thêm thương hiệu"}
                </button>
              </li>
            )}
          </ul>
        </div>
      )}
    </div>
  );
}
