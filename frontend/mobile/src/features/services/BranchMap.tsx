/* Lucian UX/UI Prompt #262 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#262 */
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import {
  AccessibilityInfo,
  ActivityIndicator,
  Linking,
  Modal,
  Pressable,
  ScrollView,
  Text,
  View,
  type LayoutChangeEvent,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { WebView } from "react-native-webview";
import * as Location from "expo-location";
import Animated, {
  interpolateColor,
  useAnimatedStyle,
  useSharedValue,
  withSequence,
  withTiming,
} from "react-native-reanimated";
import { Expand, MapPin, X } from "lucide-react-native";

import { Tappable } from "../../components/ui";
import { useWorkspaceAccent } from "../../theme/workspace";

import type { BranchPin } from "./gymDirectory";
import { directionsUrl } from "./gymDirectory";
import { readGpsOnce } from "./discoverySearch";
import { buildBranchMapHtml } from "./branchMapHtml";
import {
  buildBranchRows,
  meCommand,
  parseMapMessage,
  pinsFromRows,
  selectCommand,
  type BranchRow,
  type MapMessage,
  type OpenBadge,
} from "./branchMapModel";
import { APP_SCHEME, mapTokens, withAlpha, type UxTokens } from "./branchMapTheme";

/**
 * Bản đồ CHỈ XEM các chi nhánh của một thương hiệu — Leaflet + tile OpenStreetMap trong WebView
 * (quyết định 21/9: WebView + Leaflet — miễn phí, không khoá API).
 *
 * Hai chế độ (kiểm trên emulator 21/9): WebView nuốt cử chỉ vuốt nên bản đồ trong trang cuộn KHÔNG tương
 * tác — chỉ là ô xem trước, vuốt qua thì trang cuộn bình thường; chạm vào thì mở toàn màn hình.
 *
 * Toàn màn hình theo Lucian #262 "store locator đồng bộ với danh sách": bản đồ ở trên, danh sách chi nhánh
 * (native) ở dưới. Chạm một dòng → bản đồ bay tới ghim, ghim phóng to, bong bóng mở ra (tên, đang mở/đóng,
 * "Chỉ đường"). Chạm một ghim → danh sách cuộn tới dòng đó và dòng nháy lên. Chi nhánh chưa có toạ độ hợp lệ
 * vẫn nằm trong danh sách nhưng không có ghim (không đoán vị trí). Khoảng cách + chấm "bạn ở đây" chỉ có khi
 * quyền vị trí ĐÃ được cấp từ trước — màn này không bao giờ xin quyền.
 *
 * Leaflet nạp từ cdnjs — bản đồ vốn đã cần Internet để tải tile.
 */

type LoadState = "loading" | "ready" | "error";

function MapWebView({
  html,
  baseUrl = "https://gymini.app/",
  webRef,
  onMessage,
  onReady,
}: {
  html: string;
  baseUrl?: string;
  webRef?: RefObject<WebView | null>;
  onMessage?: (m: MapMessage) => void;
  onReady?: () => void;
}) {
  const [state, setState] = useState<LoadState>("loading");
  const source = useMemo(() => ({ html, baseUrl }), [html, baseUrl]);
  return (
    <View className="flex-1">
      <WebView
        ref={webRef}
        source={source}
        originWhitelist={["*"]}
        javaScriptEnabled
        setSupportMultipleWindows={false}
        // Link trong bản đồ (vd ghi công OpenStreetMap) mở ra trình duyệt ngoài, không kéo WebView đi mất.
        onShouldStartLoadWithRequest={(req) => {
          if (req.url.startsWith("https://gymini.app") || req.url.startsWith("about:") || req.url.startsWith("data:")) return true;
          void Linking.openURL(req.url);
          return false;
        }}
        onMessage={(e) => {
          const m = parseMapMessage(e.nativeEvent.data);
          if (!m) return;
          if (m.type === "ready") {
            setState("ready");
            onReady?.();
          } else if (m.type === "error") {
            setState("error");
          } else {
            onMessage?.(m);
          }
        }}
        onError={() => setState("error")}
        onHttpError={() => setState("error")}
        style={{ backgroundColor: "transparent" }}
      />
      {state !== "ready" ? (
        <View className="absolute inset-0 items-center justify-center gap-2 bg-card">
          {state === "loading" ? (
            <ActivityIndicator />
          ) : (
            <>
              <MapPin size={20} color="#8b9299" />
              <Text className="font-body text-xs text-muted-foreground">Không tải được bản đồ lúc này.</Text>
            </>
          )}
        </View>
      ) : null}
    </View>
  );
}

function useReduceMotion(): boolean {
  const [reduce, setReduce] = useState(false);
  useEffect(() => {
    let alive = true;
    void AccessibilityInfo.isReduceMotionEnabled()
      .then((v) => alive && setReduce(!!v))
      .catch(() => undefined);
    const sub = AccessibilityInfo.addEventListener("reduceMotionChanged", (v) => setReduce(!!v));
    return () => {
      alive = false;
      sub?.remove?.();
    };
  }, []);
  return reduce;
}

/**
 * The viewer's position, ONLY if location permission was already granted (never asks). Used for the
 * distance column and the blue "me" dot; null = no permission / no fix / outside Vietnam → show neither.
 */
function useGrantedPosition(): { lat: number; lng: number } | null {
  const [me, setMe] = useState<{ lat: number; lng: number } | null>(null);
  useEffect(() => {
    let alive = true;
    void readGpsOnce({
      requestPermission: async () => (await Location.getForegroundPermissionsAsync()).granted === true,
      getPosition: async () => {
        const last = await Location.getLastKnownPositionAsync();
        const p = last ?? (await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced }));
        return { latitude: p.coords.latitude, longitude: p.coords.longitude };
      },
    })
      .then((r) => {
        if (alive && r.status === "granted") setMe({ lat: r.coords.lat, lng: r.coords.lng });
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);
  return me;
}

function BadgeLine({ badge, tokens }: { badge: OpenBadge; tokens: UxTokens }) {
  const color = badge.state === "open" ? tokens.open : tokens.ink3;
  return (
    <View className="mt-0.5 flex-row items-center gap-1">
      <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: color }} />
      <Text className="font-body-medium text-[11px]" style={{ color }} numberOfLines={1}>
        {badge.text}
      </Text>
    </View>
  );
}

function BranchListRow({
  row,
  selected,
  flashKey,
  reduceMotion,
  accent,
  tokens,
  onPress,
  onLayout,
}: {
  row: BranchRow;
  selected: boolean;
  flashKey: number;
  reduceMotion: boolean;
  accent: string;
  tokens: UxTokens;
  onPress: () => void;
  onLayout: (e: LayoutChangeEvent) => void;
}) {
  // Flash on a pin pick: accent at ~16% for 1 s (the original keyframe peaks at 25%). Skipped under reduce motion.
  const flash = useSharedValue(0);
  useEffect(() => {
    if (flashKey > 0 && !reduceMotion) {
      flash.value = withSequence(withTiming(1, { duration: 250 }), withTiming(0, { duration: 750 }));
    }
  }, [flashKey, reduceMotion, flash]);
  const from = withAlpha(accent, 0);
  const to = withAlpha(accent, 0.16);
  const flashStyle = useAnimatedStyle(() => ({ backgroundColor: interpolateColor(flash.value, [0, 1], [from, to]) }));

  const disabled = !row.hasPin;
  return (
    <Pressable
      onPress={onPress}
      onLayout={onLayout}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityState={{ selected, disabled }}
      accessibilityHint={disabled ? "Chi nhánh chưa có vị trí trên bản đồ" : "Xem chi nhánh này trên bản đồ"}
      style={{ borderRadius: 12, overflow: "hidden", backgroundColor: selected ? tokens.surface2 : "transparent", opacity: disabled ? 0.55 : 1 }}
    >
      <Animated.View pointerEvents="none" style={[{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0 }, flashStyle]} />
      <View className="flex-row items-center gap-2.5 px-2 py-2">
        <View
          style={{
            width: 26,
            height: 26,
            borderRadius: 8,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: selected ? tokens.accent : tokens.surface2,
          }}
        >
          <Text className="font-display text-[11px]" style={{ color: selected ? tokens.accentInk : tokens.ink2 }}>
            {row.number}
          </Text>
        </View>
        <View className="min-w-0 flex-1">
          <View className="flex-row items-center gap-1.5">
            <Text className="shrink font-body-medium text-[13px] text-foreground" numberOfLines={1}>
              {row.name}
            </Text>
            {row.isCurrent ? (
              <View style={{ borderRadius: 6, backgroundColor: tokens.surface2, paddingHorizontal: 6, paddingVertical: 1 }}>
                <Text className="font-body-medium text-[10px]" style={{ color: tokens.ink2 }}>
                  Đang xem
                </Text>
              </View>
            ) : null}
          </View>
          {row.address ? (
            <Text className="font-body text-[11px]" style={{ color: tokens.ink3 }} numberOfLines={1}>
              {row.address}
            </Text>
          ) : null}
          {row.badge ? <BadgeLine badge={row.badge} tokens={tokens} /> : null}
          {disabled ? (
            <Text className="mt-0.5 font-body text-[11px]" style={{ color: tokens.ink3 }} numberOfLines={1}>
              Chưa có vị trí trên bản đồ
            </Text>
          ) : null}
        </View>
        {row.distanceLabel ? (
          <Text className="font-body-medium text-[11px]" style={{ color: tokens.ink2, fontVariant: ["tabular-nums"] }}>
            {row.distanceLabel}
          </Text>
        ) : null}
      </View>
    </Pressable>
  );
}

/** Nội dung modal toàn màn hình: bản đồ (trên) + danh sách (dưới), đồng bộ hai chiều. */
function BranchMapSheet({
  branches,
  currentId,
  reduceMotion,
}: {
  branches: BranchPin[];
  currentId: string;
  reduceMotion: boolean;
}) {
  const accent = useWorkspaceAccent();
  const tokens = useMemo(() => mapTokens(APP_SCHEME, accent), [accent]);
  const me = useGrantedPosition();
  // "Now" is read once when the sheet opens, so the badges (and the HTML) stay stable while it is open.
  const [openedAt] = useState(() => new Date());
  const rows = useMemo(() => buildBranchRows(branches, { currentId, now: openedAt, me }), [branches, currentId, openedAt, me]);
  // The HTML must not depend on `me` (a late GPS fix would reload the map): the pins carry no distance.
  const pinRows = useMemo(() => buildBranchRows(branches, { currentId, now: openedAt }), [branches, currentId, openedAt]);
  const html = useMemo(
    () => buildBranchMapHtml({ pins: pinsFromRows(pinRows), currentId, interactive: true, tokens, reduceMotion }),
    [pinRows, currentId, tokens, reduceMotion],
  );

  const webRef = useRef<WebView | null>(null);
  const scrollRef = useRef<ScrollView | null>(null);
  const ys = useRef<Record<string, number>>({});
  const [ready, setReady] = useState(false);
  // The current branch is preselected inside the WebView itself (no bounce); mirror that here.
  const initialId = rows.find((r) => r.id === currentId && r.hasPin) ? currentId : null;
  const [selectedId, setSelectedId] = useState<string | null>(initialId);
  const selectedRef = useRef(selectedId);
  selectedRef.current = selectedId;
  const [flash, setFlash] = useState<{ id: string; n: number }>({ id: "", n: 0 });

  const inject = useCallback((js: string) => webRef.current?.injectJavaScript(js), []);

  // A row tapped before the WebView finished loading is replayed once it is ready.
  const onReady = useCallback(() => {
    setReady(true);
    const id = selectedRef.current;
    if (id && id !== initialId) inject(selectCommand(id, { fly: true, silent: true }));
  }, [initialId, inject]);

  useEffect(() => {
    if (ready && me) inject(meCommand(me.lat, me.lng));
  }, [ready, me, inject]);

  const pickRow = (row: BranchRow) => {
    if (!row.hasPin) return;
    setSelectedId(row.id);
    if (ready) inject(selectCommand(row.id, { fly: true }));
  };

  const onMessage = (m: MapMessage) => {
    if (m.type === "pick") {
      setSelectedId(m.id);
      const y = ys.current[m.id];
      if (y != null) scrollRef.current?.scrollTo({ y: Math.max(0, y - 8), animated: !reduceMotion });
      setFlash((f) => ({ id: m.id, n: f.n + 1 }));
    } else if (m.type === "directions") {
      const b = branches.find((x) => x.id === m.id);
      const url = b ? directionsUrl({ latitude: b.latitude, longitude: b.longitude }) : null;
      if (url) void Linking.openURL(url);
    }
  };

  return (
    <View className="flex-1">
      <View style={{ flex: 46 }}>
        <MapWebView html={html} webRef={webRef} onMessage={onMessage} onReady={onReady} />
      </View>
      <ScrollView
        ref={scrollRef}
        style={{ flex: 54, borderTopWidth: 1, borderTopColor: tokens.line }}
        contentContainerStyle={{ paddingHorizontal: 10, paddingTop: 6, paddingBottom: 12 }}
        accessibilityLabel="Danh sách chi nhánh"
      >
        {rows.map((row) => (
          <BranchListRow
            key={row.id}
            row={row}
            selected={row.id === selectedId}
            flashKey={flash.id === row.id ? flash.n : 0}
            reduceMotion={reduceMotion}
            accent={tokens.accent}
            tokens={tokens}
            onPress={() => pickRow(row)}
            onLayout={(e) => {
              ys.current[row.id] = e.nativeEvent.layout.y;
            }}
          />
        ))}
      </ScrollView>
    </View>
  );
}

export function BranchMap({ branches, currentId }: { branches: BranchPin[]; currentId: string }) {
  const insets = useSafeAreaInsets();
  const accent = useWorkspaceAccent();
  const reduceMotion = useReduceMotion();
  // N15M-13: a branch with coordinates outside Vietnam gets no marker (and never decides where the map is centred).
  const previewRows = useMemo(() => buildBranchRows(branches, { currentId }), [branches, currentId]);
  const pins = useMemo(() => pinsFromRows(previewRows), [previewRows]);
  const previewHtml = useMemo(
    () =>
      buildBranchMapHtml({
        pins,
        currentId,
        interactive: false,
        tokens: mapTokens(APP_SCHEME, accent),
        reduceMotion: false, // the preview has no animations, and a flag change would reload it
      }),
    [pins, currentId, accent],
  );
  const [open, setOpen] = useState(false);

  if (pins.length === 0) {
    return (
      <View className="items-center rounded-xl border border-border p-4">
        <Text className="font-body text-xs text-muted-foreground">Chi nhánh chưa cập nhật vị trí trên bản đồ.</Text>
      </View>
    );
  }

  return (
    <>
      <View className="h-56 overflow-hidden rounded-xl border border-border bg-card">
        {/* Ô xem trước: WebView không nhận chạm, lớp phủ bắt chạm để mở toàn màn hình, vuốt thì trang cuộn. */}
        <View className="flex-1" pointerEvents="none">
          <MapWebView html={previewHtml} />
        </View>
        <Tappable className="absolute inset-0" onPress={() => setOpen(true)} accessibilityLabel="Mở bản đồ chi nhánh">
          <View className="absolute right-2 top-2 flex-row items-center gap-1 rounded-md bg-black/60 px-2 py-1">
            <Expand size={12} color="#ffffff" />
            <Text className="font-body text-[11px] text-white">Chạm để mở bản đồ</Text>
          </View>
        </Tappable>
      </View>

      <Modal visible={open} animationType="slide" onRequestClose={() => setOpen(false)}>
        <View className="flex-1 bg-background" style={{ paddingTop: insets.top, paddingBottom: insets.bottom }}>
          <View className="flex-row items-center justify-between px-4 py-3">
            <Text className="font-display text-base text-foreground">Bản đồ chi nhánh</Text>
            <Tappable
              onPress={() => setOpen(false)}
              accessibilityLabel="Đóng bản đồ"
              className="h-9 w-9 items-center justify-center rounded-full border border-border bg-card"
            >
              <X size={18} color="#8b9299" />
            </Tappable>
          </View>
          <BranchMapSheet branches={branches} currentId={currentId} reduceMotion={reduceMotion} />
        </View>
      </Modal>
    </>
  );
}
