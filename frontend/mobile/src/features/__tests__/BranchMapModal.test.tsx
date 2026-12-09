import { act, fireEvent, render, screen } from "@testing-library/react-native";
import { Linking } from "react-native";
import * as Location from "expo-location";

import { BranchMap } from "../services/BranchMap";
import type { BranchPin } from "../services/gymDirectory";

/**
 * Full-screen branch map (Lucian #262): the native list ⇄ WebView sync.
 * Evidence label: TEST FIXTURE (jest-expo component test; the WebView is a stub that records props and
 * injected JavaScript) — not a device run and not the real Leaflet map.
 */

const webViews: { props: any; inject: jest.Mock }[] = [];
jest.mock("react-native-webview", () => {
  const React = require("react");
  const { View } = require("react-native");
  return {
    WebView: React.forwardRef((props: any, ref: any) => {
      const inject = jest.fn();
      React.useImperativeHandle(ref, () => ({ injectJavaScript: inject }));
      webViews.push({ props, inject });
      return <View testID="webview" />;
    }),
  };
});

jest.mock("expo-location", () => ({
  getForegroundPermissionsAsync: jest.fn(),
  getLastKnownPositionAsync: jest.fn(),
  getCurrentPositionAsync: jest.fn(),
  requestForegroundPermissionsAsync: jest.fn(),
  Accuracy: { Balanced: 3 },
}));
const loc = Location as unknown as Record<string, jest.Mock>;

const hours = ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SATURDAY", "SUNDAY"].map((day) => ({
  day,
  type: "OPEN",
  openMinute: 360,
  closeMinute: 1320,
}));
const BRANCHES: BranchPin[] = [
  { id: "a", name: "Gymini Quận 1", address: "1 Lê Lợi", latitude: 10.77, longitude: 106.7, operatingHours: hours as any },
  { id: "b", name: "Gymini Quận 7", address: "7 Nguyễn Văn Linh", latitude: 10.73, longitude: 106.72, isTemporarilyClosed: true },
  { id: "c", name: "Gymini Chưa có toạ độ", address: "—", latitude: null, longitude: null },
];

const modalWebView = () => webViews[webViews.length - 1];
const send = (data: unknown) => act(async () => modalWebView().props.onMessage({ nativeEvent: { data: JSON.stringify(data) } }));

async function openModal() {
  await render(<BranchMap branches={BRANCHES} currentId="a" />);
  await fireEvent.press(screen.getByLabelText("Mở bản đồ chi nhánh"));
  await act(async () => {});
  await send({ type: "ready" });
}

beforeEach(() => {
  webViews.length = 0;
  jest.clearAllMocks();
  loc.getForegroundPermissionsAsync.mockResolvedValue({ granted: false });
});

describe("BranchMap full-screen modal", () => {
  it("lists every branch (including one without coordinates) and labels the current one", async () => {
    await openModal();
    expect(screen.getByText("Gymini Quận 1")).toBeTruthy();
    expect(screen.getByText("Gymini Quận 7")).toBeTruthy();
    expect(screen.getByText("Gymini Chưa có toạ độ")).toBeTruthy();
    expect(screen.getByText("Đang xem")).toBeTruthy();
    expect(screen.getByText("Chưa có vị trí trên bản đồ")).toBeTruthy();
    expect(screen.getByText("Tạm đóng cửa")).toBeTruthy();
  });

  it("the current branch row is selected, the no-coordinates row is disabled", async () => {
    await openModal();
    const rows = screen.getAllByRole("button", { selected: true });
    expect(rows.length).toBe(1);
    const disabled = screen.getByText("Gymini Chưa có toạ độ");
    // walk up to the pressable and read its a11y state
    let node: any = disabled;
    while (node && !node.props.accessibilityState) node = node.parent;
    expect(node.props.accessibilityState).toMatchObject({ disabled: true, selected: false });
  });

  it("tapping a row selects it and injects select(id) into the WebView", async () => {
    await openModal();
    const wv = modalWebView();
    await fireEvent.press(screen.getByText("Gymini Quận 7"));
    expect(wv.inject).toHaveBeenCalledWith('window.__sel&&window.__sel("b",{"fly":true,"silent":false});true;');
    expect(screen.getAllByRole("button", { selected: true }).length).toBe(1);
  });

  it("tapping the row of a branch without coordinates does nothing", async () => {
    await openModal();
    const wv = modalWebView();
    await fireEvent.press(screen.getByText("Gymini Chưa có toạ độ"));
    expect(wv.inject).not.toHaveBeenCalled();
  });

  it("a pin pick from the WebView selects the matching row", async () => {
    await openModal();
    await send({ type: "pick", id: "b" });
    const selected = screen.getAllByRole("button", { selected: true });
    expect(selected.length).toBe(1);
    expect(selected[0]).toHaveTextContent(/Gymini Quận 7/);
  });

  it("'Chỉ đường' from the bubble opens Google Maps directions to that branch's coordinates", async () => {
    const open = jest.spyOn(Linking, "openURL").mockResolvedValue(true);
    await openModal();
    await send({ type: "directions", id: "b" });
    expect(open).toHaveBeenCalledWith("https://www.google.com/maps/dir/?api=1&destination=10.73,106.72");
    open.mockClear();
    await send({ type: "directions", id: "c" }); // no coordinates → nothing to open
    expect(open).not.toHaveBeenCalled();
  });

  it("no permission → no distance column, no me-dot, and the permission is never requested", async () => {
    await openModal();
    expect(screen.queryByText(/ km$/)).toBeNull();
    expect(modalWebView().inject).not.toHaveBeenCalled();
    expect(loc.requestForegroundPermissionsAsync).not.toHaveBeenCalled();
    expect(loc.getCurrentPositionAsync).not.toHaveBeenCalled();
  });

  it("permission already granted → distances appear and the me-dot is injected", async () => {
    loc.getForegroundPermissionsAsync.mockResolvedValue({ granted: true });
    loc.getLastKnownPositionAsync.mockResolvedValue({ coords: { latitude: 10.7725, longitude: 106.698 } });
    await render(<BranchMap branches={BRANCHES} currentId="a" />);
    await fireEvent.press(screen.getByLabelText("Mở bản đồ chi nhánh"));
    await act(async () => {});
    await send({ type: "ready" });
    await act(async () => {});
    expect(screen.getAllByText(/^\d+,\d km$/).length).toBe(2); // the two pinned branches
    expect(modalWebView().inject).toHaveBeenCalledWith("window.__me&&window.__me(10.773,106.698);true;");
    expect(loc.requestForegroundPermissionsAsync).not.toHaveBeenCalled();
  });

  it("the WebView receives the pins as data and keeps a loading state until 'ready'", async () => {
    await render(<BranchMap branches={BRANCHES} currentId="a" />);
    await fireEvent.press(screen.getByLabelText("Mở bản đồ chi nhánh"));
    await act(async () => {});
    const html: string = modalWebView().props.source.html;
    expect(html).toContain('"currentId":"a"');
    expect(html).toContain('"full":true');
    expect(html).not.toContain("Gymini Chưa có toạ độ"); // no pin for it
  });
});
