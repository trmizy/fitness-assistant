/* Lucian UX/UI Prompt #262 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#262 */
import { useEffect, useMemo, useRef, useState } from "react";
import { CircleNotchIcon as Loader2, MapPinIcon as MapPin } from "@phosphor-icons/react";
import { addBaseTiles } from "./mapTiles";
import { branchBadge, directionsUrl, formatDistanceKm, haversineKm } from "./branchLocator";
import "./BranchMap.css";

export interface BranchPin {
  id: string;
  name: string;
  address: string;
  latitude: number | null;
  longitude: number | null;
  /** Cờ trạng thái do máy chủ trả (có thể vắng ở API cũ → không có huy hiệu). */
  isOpen?: boolean;
  isTemporarilyClosed?: boolean;
  operatingHours?: { day: string; type: string; openMinute: number | null; closeMinute: number | null }[];
}

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);

const hasPos = (b: BranchPin) => b.latitude != null && b.longitude != null;

const pinHtml = (name: string, off: boolean) =>
  `<button type="button" class="lx-loc-pn${off ? " is-off" : ""}" aria-label="${escapeHtml(name)}" aria-pressed="false">` +
  `<svg viewBox="0 0 30 38" aria-hidden="true"><path d="M15 37C15 37 3 23 3 14a12 12 0 0 1 24 0c0 9-12 23-12 23z"/><circle cx="15" cy="14" r="4.5"/></svg></button>`;

const reducedMotion = () => typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

type LocatorApi = {
  select: (id: string, fromMap: boolean) => void;
  hl: (id: string, on: boolean) => void;
  setMe: (p: { lat: number; lng: number } | null) => void;
};

/**
 * Bộ định vị chi nhánh (Lucian #262 "Store locator map synced with a list") trên bản đồ Leaflet + OpenStreetMap THẬT
 * (nạp động như MapLocationPicker): bản đồ ở trên, danh sách chi nhánh bên dưới, hai bên đồng bộ — rê/bấm một dòng thì ghim
 * tương ứng nảy lên, bản đồ lướt tới và mở bong bóng thông tin (tên, mở/đóng, "Chỉ đường"); bấm ghim thì danh sách cuộn tới dòng đó và nháy.
 * Chi nhánh chưa có toạ độ vẫn nằm trong danh sách nhưng không có ghim — không bao giờ đoán vị trí.
 * Chi nhánh đang xem được chọn sẵn (không nảy). Khoảng cách + chấm "bạn ở đây" chỉ hiện khi trình duyệt ĐÃ cấp quyền vị trí (không bao giờ hỏi quyền).
 */
export function BranchMap({ branches, currentId, onSelect }: { branches: BranchPin[]; currentId: string; onSelect?: (id: string) => void }) {
  const mapEl = useRef<HTMLDivElement | null>(null);
  const listEl = useRef<HTMLUListElement | null>(null);
  const rowRefs = useRef(new Map<string, HTMLButtonElement>());
  const api = useRef<LocatorApi | null>(null);
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  const [sel, setSel] = useState(currentId);
  const selRef = useRef(sel);
  const [me, setMe] = useState<{ lat: number; lng: number } | null>(null);

  // Chi nhánh đang xem đứng đầu ("Đang xem"), các chi nhánh khác giữ thứ tự máy chủ.
  const ordered = useMemo(() => {
    const cur = branches.filter((b) => b.id === currentId);
    return [...cur, ...branches.filter((b) => b.id !== currentId)];
  }, [branches, currentId]);
  const orderedRef = useRef(ordered);
  orderedRef.current = ordered;
  const pins = ordered.filter(hasPos);
  const key = pins.map((p) => `${p.id}:${p.latitude},${p.longitude}`).join("|") + `#${currentId}`;

  // Đổi chi nhánh đang xem (modal mở sang phòng khác) → chọn lại chi nhánh đó.
  useEffect(() => {
    selRef.current = currentId;
    setSel(currentId);
  }, [currentId]);

  // Vị trí người dùng: CHỈ khi quyền đã được cấp từ trước. Không bao giờ gọi thứ có thể bật hộp thoại xin quyền.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        if (typeof navigator === "undefined" || !navigator.permissions || !navigator.geolocation) return;
        const st = await navigator.permissions.query({ name: "geolocation" as PermissionName });
        if (cancelled || st.state !== "granted") return;
        navigator.geolocation.getCurrentPosition(
          (pos) => {
            if (!cancelled) setMe({ lat: pos.coords.latitude, lng: pos.coords.longitude });
          },
          () => {},
          { maximumAge: 300_000, timeout: 8000 },
        );
      } catch {
        /* trình duyệt không hỗ trợ Permissions API cho geolocation → không có khoảng cách */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (state === "ready") api.current?.setMe(me);
  }, [me, state]);

  useEffect(() => {
    if (pins.length === 0) return;
    setState("loading");
    let cancelled = false;
    let map: any = null;
    let ro: ResizeObserver | null = null;
    let raf = 0;
    const timers = new Set<number>();
    const later = (fn: () => void, ms: number) => {
      const t = window.setTimeout(() => {
        timers.delete(t);
        fn();
      }, ms);
      timers.add(t);
    };

    (async () => {
      try {
        const [L] = await Promise.all([import("leaflet"), import("leaflet/dist/leaflet.css")]);
        if (cancelled || !mapEl.current) return;
        const Lf: any = (L as any).default ?? L;
        map = Lf.map(mapEl.current, { zoomControl: true, attributionControl: true, scrollWheelZoom: false });
        addBaseTiles(Lf, map);

        // ── Khung nhìn ban đầu (phải đặt TRƯỚC khi thêm marker — Leaflet chỉ dựng marker khi bản đồ đã có tâm/zoom).
        //    Chừa phía trên cho bong bóng của chi nhánh đang xem. ──
        const latlngs: [number, number][] = orderedRef.current.filter(hasPos).map((b) => [b.latitude!, b.longitude!]);
        // Đặt tâm bản đồ sao cho ghim nằm ~66% chiều cao (chừa chỗ cho bong bóng phía trên), như bản gốc (112/178).
        const centerFor = (ll: [number, number], zoom: number) => {
          const size = map.getSize();
          return map.unproject(map.project(ll, zoom).subtract([0, size.y * 0.16]), zoom);
        };
        if (latlngs.length > 1) map.fitBounds(latlngs, { paddingTopLeft: [28, 100], paddingBottomRight: [28, 28], maxZoom: 16 });
        else map.setView(centerFor(latlngs[0], 16), 16, { animate: false });

        const byId = new Map(orderedRef.current.map((b) => [b.id, b]));
        const marks = new Map<string, { marker: any; btn: HTMLButtonElement; ll: [number, number] }>();
        let curId: string | null = null;

        // ── Bong bóng thông tin: một marker Leaflet cỡ 0 đặt đúng mũi ghim, thẻ .lx-loc-bb dịch lên trên như bản gốc ──
        const bb = document.createElement("div");
        bb.className = "lx-loc-bb";
        bb.setAttribute("role", "status");
        const bbName = document.createElement("b");
        const bbState = document.createElement("small");
        const bbActs = document.createElement("div");
        bbActs.className = "lx-loc-acts";
        const bbDir = document.createElement("a");
        bbDir.target = "_blank";
        bbDir.rel = "noopener noreferrer";
        bbDir.textContent = "Chỉ đường";
        const bbGo = document.createElement("button");
        bbGo.type = "button";
        bbGo.textContent = "Xem chi nhánh";
        bbGo.hidden = true;
        bbActs.append(bbDir, bbGo);
        bb.append(bbName, bbState, bbActs);
        Lf.DomEvent.disableClickPropagation(bb);
        const bbMarker = Lf.marker([0, 0], {
          icon: Lf.divIcon({ className: "lx-loc-bbw", html: "", iconSize: [0, 0], iconAnchor: [0, 0] }),
          interactive: false,
          keyboard: false,
          zIndexOffset: 2000,
        });
        bbGo.addEventListener("click", () => {
          if (curId) onSelectRef.current?.(curId);
        });
        const setActsFocusable = (on: boolean) => {
          bbDir.tabIndex = on ? 0 : -1;
          bbGo.tabIndex = on ? 0 : -1;
        };
        setActsFocusable(false);

        // ── Ghim ──
        for (const b of orderedRef.current.filter(hasPos)) {
          const ll: [number, number] = [b.latitude!, b.longitude!];
          const badge = branchBadge({ hours: b.operatingHours, isTemporarilyClosed: b.isTemporarilyClosed, isOpen: b.isOpen });
          const marker = Lf.marker(ll, {
            icon: Lf.divIcon({ className: "lx-loc-mk", html: pinHtml(b.name, badge?.state === "closed"), iconSize: [30, 38], iconAnchor: [15, 38] }),
            keyboard: false,
          }).addTo(map);
          const btn = marker.getElement()?.querySelector("button") as HTMLButtonElement;
          marker.on("click", () => select(b.id, true));
          marks.set(b.id, { marker, btn, ll });
        }
        bbMarker.addTo(map);
        const bbHost = bbMarker.getElement() as HTMLElement;
        bbHost.appendChild(bb);

        const glide = (ll: [number, number]) => {
          const z = map.getZoom();
          const c = centerFor(ll, z);
          if (reducedMotion()) {
            map.setView(c, z, { animate: false });
            return;
          }
          const size = map.getSize();
          const p = map.latLngToContainerPoint(c);
          // Gần: lướt phẳng (easeLinearity .2 = đường cong ease-out gắt nhất Leaflet cho phép, gần cubic-bezier(.3,1,.3,1)).
          // Xa hơn một khung nhìn: Leaflet panTo sẽ nhảy thẳng, nên dùng flyTo (zoom ra rồi vào).
          if (Math.abs(p.x - size.x / 2) > size.x || Math.abs(p.y - size.y / 2) > size.y) map.flyTo(c, z, { duration: 0.7 });
          else map.panTo(c, { animate: true, duration: 0.7, easeLinearity: 0.2 });
        };
        // Bong bóng không được tràn ra ngoài khung bản đồ: đẩy nhẹ bản đồ nếu cần.
        const nudge = (ll: [number, number], animate: boolean) => {
          const p = map.latLngToContainerPoint(ll);
          const size = map.getSize();
          const w = bb.offsetWidth;
          const h = bb.offsetHeight;
          const m = 8;
          const left = p.x - w / 2;
          const right = p.x + w / 2;
          const top = p.y - 48 - h;
          const dx = left < m ? left - m : right > size.x - m ? right - (size.x - m) : 0;
          const dy = top < m ? top - m : 0;
          if (dx || dy) map.panBy([dx, dy], { animate, duration: 0.5 });
        };

        const scrollList = (id: string) => {
          const ul = listEl.current;
          const row = rowRefs.current.get(id);
          if (!ul || !row) return;
          const top = (row.parentElement as HTMLElement).offsetTop - 8;
          const y0 = ul.scrollTop;
          const t0 = performance.now();
          cancelAnimationFrame(raf);
          const f = (now: number) => {
            const k = reducedMotion() ? 1 : Math.min(1, (now - t0) / 450);
            const e = 1 - Math.pow(1 - k, 3);
            ul.scrollTop = y0 + (top - y0) * e;
            if (k < 1) raf = requestAnimationFrame(f);
          };
          f(t0);
        };
        const flash = (id: string) => {
          const row = rowRefs.current.get(id);
          if (!row || reducedMotion()) return;
          row.removeAttribute("data-flash");
          void row.offsetWidth;
          row.setAttribute("data-flash", "1");
        };

        function select(id: string, fromMap: boolean, initial = false) {
          const m = marks.get(id);
          const b = byId.get(id);
          if (!m || !b) return; // chi nhánh chưa có toạ độ: không có gì để làm trên bản đồ
          curId = id;
          selRef.current = id;
          setSel(id);
          marks.forEach((e, k) => {
            e.btn.classList.toggle("is-on", k === id);
            e.btn.setAttribute("aria-pressed", String(k === id));
            e.marker.setZIndexOffset(k === id ? 1000 : 0);
          });
          if (!initial && !reducedMotion()) {
            m.btn.classList.remove("is-bop");
            void m.btn.offsetWidth;
            m.btn.classList.add("is-bop");
          }
          // Bong bóng: ẩn → đổi nội dung + vị trí → hiện sau 380ms (ngay khi chọn sẵn lúc mở / giảm chuyển động).
          bb.classList.remove("is-on");
          setActsFocusable(false);
          bbMarker.setLatLng(m.ll);
          bbName.textContent = b.name;
          const badge = branchBadge({ hours: b.operatingHours, isTemporarilyClosed: b.isTemporarilyClosed, isOpen: b.isOpen });
          bbState.hidden = !badge;
          bbState.textContent = badge?.label ?? "";
          bbState.classList.toggle("is-off", badge?.state !== "open");
          bbDir.href = directionsUrl(m.ll[0], m.ll[1]);
          bbGo.hidden = !(onSelectRef.current && id !== currentId);
          later(() => {
            if (curId !== id) return;
            bb.classList.add("is-on");
            setActsFocusable(true);
            if (initial) nudge(m.ll, false);
          }, reducedMotion() || initial ? 0 : 380);
          if (!initial) glide(m.ll);
          if (fromMap) {
            scrollList(id);
            flash(id);
          }
        }

        api.current = {
          select: (id, fromMap) => select(id, fromMap),
          hl: (id, on) => {
            const e = marks.get(id);
            if (!e) return;
            e.btn.classList.toggle("is-hl", on);
            e.marker.setZIndexOffset(on || id === curId ? 500 + (id === curId ? 500 : 0) : 0);
          },
          setMe: (() => {
            let meMarker: any = null;
            return (p) => {
              if (!map) return;
              if (!p) {
                meMarker?.remove();
                meMarker = null;
                return;
              }
              if (!meMarker) {
                meMarker = Lf.marker([p.lat, p.lng], {
                  icon: Lf.divIcon({ className: "lx-loc-me", html: "<i></i>", iconSize: [14, 14], iconAnchor: [7, 7] }),
                  interactive: false,
                  keyboard: false,
                  zIndexOffset: -100,
                }).addTo(map);
              } else meMarker.setLatLng([p.lat, p.lng]);
            };
          })(),
        };

        const startId = marks.has(selRef.current) ? selRef.current : marks.has(currentId) ? currentId : null;
        if (startId) select(startId, false, true);

        ro = new ResizeObserver(() => map?.invalidateSize());
        ro.observe(mapEl.current);
        later(() => map?.invalidateSize(), 120);
        setState("ready");
        api.current.setMe(me);
      } catch {
        if (!cancelled) setState("error");
      }
    })();

    return () => {
      cancelled = true;
      timers.forEach((t) => window.clearTimeout(t));
      timers.clear();
      cancelAnimationFrame(raf);
      ro?.disconnect();
      api.current = null;
      map?.remove();
      map = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const pick = (b: BranchPin) => {
    if (!hasPos(b)) return;
    selRef.current = b.id;
    setSel(b.id);
    api.current?.select(b.id, false);
  };

  return (
    <div className="lx-loc">
      {pins.length === 0 ? (
        <div className="p-4 text-center text-xs text-zinc-500">Chi nhánh chưa cập nhật vị trí trên bản đồ.</div>
      ) : (
        <div className="lx-loc-mp" role="group" aria-label="Bản đồ chi nhánh">
          <div ref={mapEl} className="lx-loc-map" />
          {state === "loading" && (
            <div className="absolute inset-0 z-[1000] flex items-center justify-center bg-zinc-900">
              <Loader2 className="w-6 h-6 text-green-500 animate-spin" />
            </div>
          )}
          {state === "error" && (
            <div className="absolute inset-0 z-[1000] flex flex-col items-center justify-center gap-2 bg-zinc-900 p-4 text-center">
              <MapPin className="w-6 h-6 text-zinc-500" />
              <p className="text-xs text-zinc-400">Không tải được bản đồ lúc này.</p>
            </div>
          )}
        </div>
      )}
      {ordered.length > 1 && (
        <ul ref={listEl} className="lx-loc-ls" aria-label="Danh sách chi nhánh">
          {ordered.map((b, i) => {
            const locatable = hasPos(b);
            const on = locatable && sel === b.id;
            const km = locatable && me ? haversineKm(me, { lat: b.latitude!, lng: b.longitude! }) : null;
            return (
              <li key={b.id}>
                <button
                  type="button"
                  ref={(el) => {
                    if (el) rowRefs.current.set(b.id, el);
                    else rowRefs.current.delete(b.id);
                  }}
                  className={`lx-loc-it${on ? " is-on" : ""}${locatable ? "" : " is-nopin"}`}
                  aria-current={on ? "true" : undefined}
                  aria-disabled={locatable ? undefined : true}
                  onClick={() => pick(b)}
                  onPointerEnter={() => api.current?.hl(b.id, true)}
                  onPointerLeave={() => api.current?.hl(b.id, false)}
                  onFocus={() => api.current?.hl(b.id, true)}
                  onBlur={() => api.current?.hl(b.id, false)}
                >
                  <i>{i + 1}</i>
                  <div className="lx-loc-tx">
                    <b>
                      <span>{b.name}</span>
                      {b.id === currentId && <span className="lx-loc-tag">Đang xem</span>}
                    </b>
                    <small>{b.address}</small>
                  </div>
                  {!locatable ? <em>Chưa có vị trí</em> : km != null ? <em>{formatDistanceKm(km)}</em> : null}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
