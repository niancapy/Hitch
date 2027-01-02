import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ChatPaneActions, ContextInspector, OrcaSidebar, Workbench, WorkspaceTabBar,
  chatFontSizeForShortcut, readChatDisplayPreferences, sanitizeOrcaSidebarPreferences, writeChatDisplayPreferences,
} from "../src";

const storage = new Map<string, string>();
beforeEach(() => {
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  storage.clear();
});

function button(name: string) {
  return screen.getByRole("button", { name });
}

const sidebar = {
  projects: [], mounts: [], terminals: [], onlineDevices: [], threads: [],
  activeWorkspaceId: "home", busy: false, shortcutLabel: "⌘K",
  onSelectWorkspace: vi.fn(), onOpenCommandPalette: vi.fn(),
};

describe("OrcaSidebar sections", () => {
  it("keeps only booleans and preserves the shape of legacy preferences", () => {
    const legacy = { pinnedThreadIds: ["t"] };
    expect(sanitizeOrcaSidebarPreferences({
      ...legacy, botsSectionCollapsed: "false", workspacesSectionCollapsed: 1,
    })).toEqual(legacy);
    const both = { ...legacy, botsSectionCollapsed: false, workspacesSectionCollapsed: true };
    expect(sanitizeOrcaSidebarPreferences(both)).toEqual(both);
  });

  it("collapses independently, keeps the create action and restores only the two flags", () => {
    const create = vi.fn();
    const view = <OrcaSidebar {...sidebar} bots={<button>打开 Bot</button>}
      botsActions={<button>搜索 Bots</button>} botsCollapsedPreview={<button>头像</button>}
      onNewProject={() => create("project")} preferences={{ pinnedThreadIds: ["private"] }} />;
    const { unmount } = render(view);
    expect(button("收起 Bots").getAttribute("aria-expanded")).toBe("true");
    expect(button("搜索 Bots")).toBeTruthy();
    expect(within(screen.getByRole("region", { name: "工作区" })).getByLabelText("Home")).toBeTruthy();

    fireEvent.click(button("收起工作区"));
    expect(screen.queryByLabelText("Home")).toBeNull();
    expect(button("展开工作区").getAttribute("aria-expanded")).toBe("false");
    expect(button("打开 Bot")).toBeTruthy();
    fireEvent.click(button("新建项目"));
    expect(create).toHaveBeenCalledWith("project");

    fireEvent.click(button("收起 Bots"));
    expect(screen.queryByText("打开 Bot")).toBeNull();
    expect(screen.queryByText("搜索 Bots")).toBeNull();
    expect(button("头像")).toBeTruthy();
    expect(JSON.parse(storage.get("hitch.sidebar.sections")!)).toEqual({
      botsSectionCollapsed: true, workspacesSectionCollapsed: true,
    });
    unmount();
    render(view);
    expect(button("展开 Bots").getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(button("展开工作区"));
    expect(button("Home")).toBeTruthy();
    expect(button("头像")).toBeTruthy();
    fireEvent.click(button("展开 Bots"));
    expect(screen.queryByText("头像")).toBeNull();
    expect(button("打开 Bot")).toBeTruthy();
  });

  it("reveals filtered sessions temporarily without overwriting the saved fold", () => {
    storage.set("hitch.sidebar.sections", '{"workspacesSectionCollapsed":true}');
    render(<OrcaSidebar {...sidebar} bots="机器人" sessions={new Map([["__home__", [
      { id: "a", kind: "chat", label: "Alpha" }, { id: "b", kind: "chat", label: "Beta" },
    ]]])} />);
    const search = screen.getByLabelText("筛选项目与工作区");
    fireEvent.change(search, { target: { value: "alpha" } });
    expect(button("收起工作区").getAttribute("aria-expanded")).toBe("true");
    expect(button("切换到 Alpha")).toBeTruthy();
    expect(screen.queryByLabelText("切换到 Beta")).toBeNull();
    fireEvent.change(search, { target: { value: "missing" } });
    expect(screen.getByText("无匹配项目或工作区")).toBeTruthy();
    fireEvent.click(button("清空筛选"));
    expect(button("展开工作区").getAttribute("aria-expanded")).toBe("false");
    expect(storage.get("hitch.sidebar.sections")).toBe('{"workspacesSectionCollapsed":true}');
  });

  it("respects initial preferences and never hides Home when Bots are disabled", () => {
    const preferences = { botsSectionCollapsed: true, workspacesSectionCollapsed: true };
    const { rerender } = render(<OrcaSidebar {...sidebar} bots="机器人" botsTitle="助手" preferences={preferences} />);
    expect(button("展开 助手").getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByLabelText("Home")).toBeNull();
    for (const bots of [undefined, <>{undefined}{null}</>]) {
      rerender(<OrcaSidebar {...sidebar} bots={bots} preferences={preferences} />);
      expect(screen.queryByLabelText("展开工作区")).toBeNull();
      expect(button("Home")).toBeTruthy();
    }
  });
});

describe("Workbench inspector", () => {
  function mount(compact = false) {
    vi.stubGlobal("matchMedia", (query: string) =>
      Object.assign(new EventTarget(), { matches: compact && query === "(max-width: 1000px)" }));
    return render(<Workbench rail={null} sidebar={null} topbar={null} inspector="面板"
      inspectorOpen onInspectorChange={vi.fn()}>会话</Workbench>);
  }
  const handle = () => screen.getByRole("separator", { name: "调整检查器宽度" });

  it("saves on pointer release, clamps, and restores keyboard and reset changes independently", () => {
    storage.set("hitch.sidebar.width", "250");
    storage.set("hitch.inspector.width", "999");
    const { unmount } = mount();
    expect(handle().getAttribute("aria-valuenow")).toBe("900");
    fireEvent.pointerDown(handle(), { clientX: 100 });
    fireEvent.pointerMove(window, { clientX: 900 });
    expect(handle().getAttribute("aria-valuenow")).toBe("260");
    expect(storage.get("hitch.inspector.width")).toBe("999");
    fireEvent.pointerUp(window);
    expect(storage.get("hitch.inspector.width")).toBe("260");
    fireEvent.keyDown(handle(), { key: "ArrowLeft" });
    unmount();
    mount();
    expect(screen.getByText("面板").style.width).toBe("272px");
    fireEvent.doubleClick(handle());
    expect(storage.get("hitch.inspector.width")).toBe("360");
    expect(storage.get("hitch.sidebar.width")).toBe("250");
  });

  it("drags from the rendered inspector width and caps the saved width at 55% of the stage", () => {
    storage.set("hitch.inspector.width", "900");
    mount();
    const inspector = screen.getByText("面板");
    const stage = inspector.closest(".orca-stage")!;
    vi.spyOn(stage, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 1100, 700));
    vi.spyOn(inspector, "getBoundingClientRect").mockReturnValue(new DOMRect(500, 0, 600, 700));
    fireEvent.pointerDown(handle(), { clientX: 500 });
    fireEvent.pointerMove(window, { clientX: 501 });
    expect(inspector.style.width).toBe("599px");
    expect(storage.get("hitch.inspector.width")).toBe("900");
    fireEvent.pointerMove(window, { clientX: 400 });
    expect(handle().getAttribute("aria-valuenow")).toBe("605");
    fireEvent.pointerUp(window);
    expect(storage.get("hitch.inspector.width")).toBe("605");
  });

  it("keeps the compact sheet independent of the saved width", () => {
    storage.set("hitch.inspector.width", "750");
    mount(true);
    expect(screen.getByRole("dialog", { name: "检查器" }).textContent).toContain("面板");
    expect(screen.queryByLabelText("调整检查器宽度")).toBeNull();
    expect(storage.get("hitch.inspector.width")).toBe("750");
  });

  it("ignores invalid widths and does not persist cancelled drags", () => {
    storage.set("hitch.inspector.width", "null");
    mount();
    expect(handle().getAttribute("aria-valuenow")).toBe("360");
    fireEvent.pointerDown(handle(), { clientX: 530 });
    fireEvent.pointerMove(window, { clientX: 480 });
    expect(handle().getAttribute("aria-valuenow")).toBe("410");
    fireEvent.pointerCancel(window);
    fireEvent.pointerUp(window);
    expect(storage.get("hitch.inspector.width")).toBe("null");
  });

  it("allows resizing even when storage is unavailable", () => {
    vi.stubGlobal("localStorage", undefined);
    mount();
    expect(handle().getAttribute("aria-valuenow")).toBe("360");
    fireEvent.keyDown(handle(), { key: "ArrowRight" });
    expect(handle().getAttribute("aria-valuenow")).toBe("348");
  });
});

const inspectorTabs = [
  { id: "home", label: "主页", icon: <svg /> }, { id: "files", label: "文件", icon: <svg />, badge: 3 },
];

it.each(["Enter", " "])("ContextInspector selects a focused tab with %j after ArrowRight", key => {
  vi.useFakeTimers();
  const select = vi.fn();
  render(<ContextInspector tabs={inspectorTabs} activeTab="home" onSelectTab={select}>首页</ContextInspector>);
  const home = screen.getByRole("tab", { name: "主页" });
  const files = screen.getByRole("tab", { name: "文件" });
  act(() => home.focus());
  fireEvent.keyDown(home, { key: "ArrowRight" });
  act(() => { vi.advanceTimersByTime(0); });
  expect(document.activeElement).toBe(files);
  expect(select).not.toHaveBeenCalled();
  fireEvent.keyDown(files, { key });
  expect(select.mock.calls).toEqual([["files"]]);
});

it("ContextInspector selects on mouse down without repeating the selection on click", () => {
  const select = vi.fn();
  const view = (id: string) =>
    <ContextInspector tabs={inspectorTabs} activeTab={id} onSelectTab={select}>{id}</ContextInspector>;
  const { rerender } = render(view("home"));
  const files = screen.getByRole("tab", { name: "文件" });
  fireEvent.mouseDown(files);
  expect(select.mock.calls).toEqual([["files"]]);
  rerender(view("files"));
  fireEvent.mouseUp(files);
  fireEvent.click(files);
  expect(select.mock.calls).toEqual([["files"]]);
});

it("ContextInspector labels icon tabs, exposes the current panel and supports back and close", () => {
  const select = vi.fn();
  const actions: string[] = [];
  const props = {
    tabs: inspectorTabs,
    onSelectTab: select, onClose: () => actions.push("close"),
  };
  const { rerender } = render(<ContextInspector {...props} activeTab="home">首页</ContextInspector>);
  const list = within(screen.getByRole("tablist"));
  expect(list.getByRole("tab", { selected: true }).textContent).toBe("主页");
  const files = list.getByRole("tab", { name: "文件", selected: false });
  expect(files.title).toBe("文件");
  expect(files.textContent).toBe("3");
  expect(document.getElementById(files.getAttribute("aria-controls")!)?.hidden).toBe(true);
  expect(screen.queryByLabelText("返回 助手")).toBeNull();
  fireEvent.click(files);
  expect(select).toHaveBeenCalledWith("files");
  rerender(<ContextInspector {...props} activeTab="files"
    subHeader={{ parentLabel: "助手", title: "设置", onBack: () => actions.push("back") }}>
    文件列表
  </ContextInspector>);
  const panel = screen.getByRole("tabpanel", { name: "文件" });
  expect(files.getAttribute("aria-controls")).toBe(panel.id);
  expect(panel.textContent).toBe("文件列表");
  expect(screen.getByText("设置").parentElement?.textContent).toContain("助手 / 设置");
  fireEvent.click(button("返回 助手"));
  fireEvent.click(button("收起侧边栏"));
  expect(actions).toEqual(["back", "close"]);
});

describe("chatFontSizeForShortcut", () => {
  const increase = { key: "=", ctrlKey: true, metaKey: false, altKey: false };

  it("ignores composition in both native and React events", () => {
    expect(chatFontSizeForShortcut({ ...increase, isComposing: true }, 13)).toBeUndefined();
    expect(chatFontSizeForShortcut({ ...increase, nativeEvent: { isComposing: true } }, 13)).toBeUndefined();
    render(<ChatPaneActions />);
    expect(fireEvent.keyDown(button("聊天设置"), { ...increase, isComposing: true })).toBe(true);
    expect(storage.has("hitch.chat.display")).toBe(false);
  });

  it("leaves editable fields, their descendants and the terminal alone", () => {
    const { container } = render(<>
      <input /><textarea /><select />
      <div contentEditable="plaintext-only"><span /></div>
      <div className="xterm"><span /></div>
      <div contentEditable={false} />
    </>);
    for (const target of container.querySelectorAll("input, textarea, select, span")) {
      expect(chatFontSizeForShortcut({ ...increase, target }, 13), target.outerHTML).toBeUndefined();
    }
    expect(chatFontSizeForShortcut({ ...increase, target: container.lastElementChild }, 13)).toBe(14);
  });

  it("requires one primary modifier and allows Shift only for zooming in", () => {
    expect(chatFontSizeForShortcut({ ...increase, metaKey: true }, 15)).toBeUndefined();
    expect(chatFontSizeForShortcut({ ...increase, ctrlKey: false }, 15)).toBeUndefined();
    for (const key of ["-", "0"]) {
      expect(chatFontSizeForShortcut({ ...increase, key, shiftKey: true }, 15)).toBeUndefined();
    }
    for (const key of ["=", "+"]) {
      expect(chatFontSizeForShortcut({ ...increase, key, shiftKey: true }, 15)).toBe(16);
    }
  });
});

describe("ChatPaneActions", () => {
  const item = (name: RegExp) => screen.getByRole("menuitem", { name }) as HTMLButtonElement;
  const width = (name: string) => screen.getByRole("menuitemradio", { name });

  it("renders three hairline icons and toggles the existing right split in compact tab bars", () => {
    const actions: string[] = [];
    const props = {
      workspaceName: "Home", activeTabId: "1", engines: [], recentThreads: [],
      tabs: ["1", "2"].map(id => ({ id, kind: "chat" as const, label: id })),
      onNewChat: vi.fn(), onNewTerminal: vi.fn(), onOpenRecentThread: vi.fn(),
      onSelectTab: vi.fn(), onCloseTab: vi.fn(), onHandoff: () => actions.push("handoff"),
      onLayout: (layout: string) => actions.push(layout),
    };
    const { rerender } = render(<WorkspaceTabBar {...props} />);
    expect(button("交接").textContent).toBe("交接");
    expect(button("Split Down")).toBeTruthy();
    rerender(<WorkspaceTabBar {...props} compactActions />);
    for (const label of ["交接", "向右拆分", "聊天设置"]) {
      expect(button(label).textContent).toBe("");
      expect(button(label).querySelector("svg")?.getAttribute("width")).toBe("16");
    }
    fireEvent.click(button("交接"));
    fireEvent.click(button("向右拆分"));
    rerender(<WorkspaceTabBar {...props} compactActions layout="right" />);
    expect(button("向右拆分").getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(button("向右拆分"));
    expect(actions).toEqual(["handoff", "right", "single"]);
    expect(screen.queryByLabelText("Split Down")).toBeNull();
  });

  it("keeps the menu open while changing size, bounds both ends and saves the selected width", () => {
    const change = vi.fn();
    const { unmount } = render(<ChatPaneActions onPreferencesChange={change} />);
    expect(screen.queryByLabelText("交接")).toBeNull();
    fireEvent.click(button("聊天设置"));
    expect(screen.getByText("13 px")).toBeTruthy();
    expect(item(/重置/).disabled).toBe(true);
    expect(item(/增大字体大小/).textContent).toContain("Ctrl+=");
    expect(width("舒适").getAttribute("aria-checked")).toBe("true");
    for (let i = 0; i < 6; i++) fireEvent.click(item(/增大字体大小/));
    expect(item(/增大字体大小/).disabled).toBe(true);
    expect(screen.getByText("18 px")).toBeTruthy();
    fireEvent.click(item(/重置/));
    expect(item(/重置/).disabled).toBe(true);
    for (let i = 0; i < 3; i++) fireEvent.click(item(/减小字体大小/));
    expect(item(/减小字体大小/).disabled).toBe(true);
    fireEvent.click(width("宽"));
    expect(change).toHaveBeenLastCalledWith({ fontSizePx: 11, readingWidth: "wide" });
    fireEvent.click(width("全宽"));
    expect(width("宽").getAttribute("aria-checked")).toBe("false");
    unmount();
    render(<ChatPaneActions />);
    fireEvent.click(button("聊天设置"));
    expect(screen.getByText("11 px")).toBeTruthy();
    expect(width("全宽").getAttribute("aria-checked")).toBe("true");
  });

  it("uses the shared hairline minus and cancels pending focus restoration on unmount", () => {
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    const { unmount } = render(<ChatPaneActions />);
    fireEvent.click(button("聊天设置"));
    expect.soft(item(/减小字体大小/).querySelector("svg")?.style.strokeWidth).toBe("1.35");
    fireEvent.pointerDown(document.body);
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("handles focused shortcuts, Escape and outside dismissal with focus return", () => {
    vi.stubGlobal("navigator", { platform: "MacIntel" });
    render(<ChatPaneActions />);
    const trigger = button("聊天设置");
    fireEvent.click(trigger);
    const menu = screen.getByRole("menu", { name: "聊天设置" });
    expect(item(/增大字体大小/).textContent).toContain("⌘=");
    fireEvent.keyDown(menu, { key: "=", ctrlKey: true, altKey: true });
    expect(screen.getByText("13 px")).toBeTruthy();
    fireEvent.keyDown(menu, { key: "=", metaKey: true });
    expect(screen.getByText("14 px")).toBeTruthy();
    fireEvent.keyDown(menu, { key: "0", ctrlKey: true });
    expect(item(/重置/).disabled).toBe(true);
    fireEvent.keyDown(menu, { key: "-", ctrlKey: true });
    expect(screen.getByText("12 px")).toBeTruthy();
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);
    fireEvent.click(trigger);
    fireEvent.pointerDown(document.body);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);
  });

  it("restores focus after a background click without stealing focus from an outside field", () => {
    vi.useFakeTimers();
    render(<><ChatPaneActions /><input aria-label="搜索" /></>);
    const trigger = button("聊天设置");
    const field = screen.getByLabelText("搜索");
    for (const target of [document.body, field]) {
      fireEvent.click(trigger);
      fireEvent.pointerDown(target);
      // jsdom does not perform the browser's default mousedown focus change.
      if (fireEvent.mouseDown(target)) {
        if (target === document.body) trigger.blur();
        else target.focus();
      }
      fireEvent.pointerUp(target);
      fireEvent.mouseUp(target);
      fireEvent.click(target);
      vi.advanceTimersToNextFrame();
      expect(document.activeElement).toBe(target === document.body ? trigger : field);
    }
  });

  it("retains keyboard navigation after changing size and selects exactly one reading width", () => {
    render(<ChatPaneActions />);
    fireEvent.click(button("聊天设置"));
    const menu = screen.getByRole("menu", { name: "聊天设置" });
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    fireEvent.keyDown(menu, { key: "Enter" });
    expect(screen.getByText("14 px")).toBeTruthy();
    fireEvent.keyDown(menu, { key: "ArrowUp" });
    fireEvent.keyDown(menu, { key: " " });
    expect(screen.getByRole("menuitemradio", { checked: true }).textContent).toBe("全宽");
    expect(readChatDisplayPreferences()).toEqual({ fontSizePx: 14, readingWidth: "full" });
  });

  it("sanitizes storage and leaves controlled values to the caller", () => {
    storage.set("hitch.chat.display", "{");
    expect(readChatDisplayPreferences()).toEqual({ fontSizePx: 13, readingWidth: "comfortable" });
    storage.set("hitch.chat.display", '{"fontSizePx":42,"readingWidth":"invalid","message":"secret"}');
    expect(readChatDisplayPreferences()).toEqual({ fontSizePx: 18, readingWidth: "comfortable" });
    writeChatDisplayPreferences({ fontSizePx: 5, readingWidth: "wide" });
    expect(JSON.parse(storage.get("hitch.chat.display")!)).toEqual({ fontSizePx: 11, readingWidth: "wide" });
    const change = vi.fn();
    render(<ChatPaneActions preferences={{ fontSizePx: 16, readingWidth: "full" }} onPreferencesChange={change} />);
    fireEvent.click(button("聊天设置"));
    fireEvent.click(item(/减小字体大小/));
    expect(change).toHaveBeenCalledWith({ fontSizePx: 15, readingWidth: "full" });
    expect(screen.getByText("16 px")).toBeTruthy();
    expect(readChatDisplayPreferences()).toEqual({ fontSizePx: 11, readingWidth: "wide" });
  });

  it("keeps both settings usable in memory if localStorage is blocked", () => {
    vi.stubGlobal("localStorage", undefined);
    render(<><OrcaSidebar {...sidebar} bots="机器人" /><ChatPaneActions /></>);
    fireEvent.click(button("收起 Bots"));
    expect(screen.queryByText("机器人")).toBeNull();
    fireEvent.click(button("聊天设置"));
    fireEvent.click(width("宽"));
    expect(width("宽").getAttribute("aria-checked")).toBe("true");
  });
});
