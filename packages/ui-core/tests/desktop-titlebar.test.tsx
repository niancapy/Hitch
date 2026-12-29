import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createDesktopWindowController,
  DesktopTitleBar,
  detectDesktopPlatform,
  formatShortcut,
  isTauriRuntime,
  Workbench,
  type DesktopMenuAction,
  type DesktopWindowController,
} from "../src";

const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{FE0F}]/u;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function createMockController(
  platform: "windows" | "linux" | "macos" | "web",
  initial: { maximized?: boolean; fullscreen?: boolean } = {},
) {
  let maximized = initial.maximized ?? false;
  let fullscreen = initial.fullscreen ?? false;
  const stateListeners = new Set<(patch: { isMaximized?: boolean; isFullscreen?: boolean }) => void>();
  const menuListeners = new Set<(action: DesktopMenuAction) => void>();

  const minimize = vi.fn(async () => {});
  const toggleMaximize = vi.fn(async () => {
    maximized = !maximized;
    stateListeners.forEach(fn => fn({ isMaximized: maximized }));
    return maximized;
  });
  const close = vi.fn(async () => {});
  const startDragging = vi.fn(async () => {});

  const controller: DesktopWindowController = {
    platform,
    isDesktop: platform !== "web",
    minimize,
    toggleMaximize,
    close,
    startDragging,
    isMaximized: vi.fn(async () => maximized),
    isFullscreen: vi.fn(async () => fullscreen),
    subscribeWindowState: listener => {
      stateListeners.add(listener);
      return () => stateListeners.delete(listener);
    },
    subscribeMenuAction: listener => {
      menuListeners.add(listener);
      return () => menuListeners.delete(listener);
    },
  };

  return {
    controller,
    minimize,
    toggleMaximize,
    close,
    startDragging,
    emitState(patch: { isMaximized?: boolean; isFullscreen?: boolean }) {
      if (patch.isMaximized !== undefined) maximized = patch.isMaximized;
      if (patch.isFullscreen !== undefined) fullscreen = patch.isFullscreen;
      stateListeners.forEach(fn => fn(patch));
    },
    emitMenu(action: DesktopMenuAction) {
      menuListeners.forEach(fn => fn(action));
    },
  };
}

describe("desktopWindow runtime detection & bridge", () => {
  it("safely detects web, windows, macos, and linux platforms via __HITCH_DESKTOP_CHROME__ without crashing in browsers", () => {
    expect(isTauriRuntime({})).toBe(false);
    expect(detectDesktopPlatform({ globalObj: {}, navigatorObj: { platform: "Win32", userAgent: "Windows" } })).toBe("web");

    const tauriBase = { __TAURI__: { core: { invoke: vi.fn() } } };
    expect(isTauriRuntime(tauriBase)).toBe(true);
    // Without __HITCH_DESKTOP_CHROME__, even Tauri hosts degrade to web
    expect(detectDesktopPlatform({ globalObj: tauriBase })).toBe("web");

    expect(
      detectDesktopPlatform({
        globalObj: { ...tauriBase, __HITCH_DESKTOP_CHROME__: { version: 1, platform: "windows" } },
      }),
    ).toBe("windows");
    expect(
      detectDesktopPlatform({
        globalObj: { ...tauriBase, __HITCH_DESKTOP_CHROME__: { version: 1, platform: "macos" } },
      }),
    ).toBe("macos");
    expect(
      detectDesktopPlatform({
        globalObj: { ...tauriBase, __HITCH_DESKTOP_CHROME__: { version: 1, platform: "linux" } },
      }),
    ).toBe("linux");
  });

  it("formats shortcuts with ⌘ on macOS and Ctrl on Windows/Linux/Web", () => {
    expect(formatShortcut("K", "macos")).toBe("⌘K");
    expect(formatShortcut("B", "macos")).toBe("⌘B");
    expect(formatShortcut(",", "macos")).toBe("⌘,");
    expect(formatShortcut("K", "windows")).toBe("Ctrl K");
    expect(formatShortcut("K", "linux")).toBe("Ctrl K");
    expect(formatShortcut("K", "web")).toBe("Ctrl K");
  });

  it("degrades to safe no-ops in plain web browsers with zero errors", async () => {
    const controller = createDesktopWindowController({
      globalObj: {},
      navigatorObj: { platform: "Win32", userAgent: "Chrome" },
    });
    expect(controller.platform).toBe("web");
    expect(controller.isDesktop).toBe(false);
    await expect(controller.minimize()).resolves.toBeUndefined();
    await expect(controller.toggleMaximize()).resolves.toBe(false);
    await expect(controller.close()).resolves.toBeUndefined();
    await expect(controller.startDragging()).resolves.toBeUndefined();
    await expect(controller.isMaximized()).resolves.toBe(false);
    await expect(controller.isFullscreen()).resolves.toBe(false);
    const unsubState = controller.subscribeWindowState(vi.fn());
    const unsubMenu = controller.subscribeMenuAction(vi.fn());
    unsubState();
    unsubMenu();
  });

  it("bridges Tauri window commands, resize state sync, and macOS menu action events", async () => {
    let maximized = false;
    let fullscreen = false;
    let resizeHandler: (() => void) | undefined;
    let menuHandler: ((event: { payload: unknown }) => void) | undefined;
    const unlistenResize = vi.fn();
    const unlistenMenu = vi.fn();

    const mockWindow = {
      minimize: vi.fn(async () => {}),
      toggleMaximize: vi.fn(async () => {
        maximized = !maximized;
      }),
      close: vi.fn(async () => {}),
      startDragging: vi.fn(async () => {}),
      isMaximized: vi.fn(async () => maximized),
      isFullscreen: vi.fn(async () => fullscreen),
      onResized: vi.fn(async (cb: () => void) => {
        resizeHandler = cb;
        return unlistenResize;
      }),
    };
    const mockTauri = {
      __HITCH_DESKTOP_CHROME__: { version: 1, platform: "macos" },
      __TAURI__: {
        window: { getCurrentWindow: () => mockWindow },
        event: {
          listen: vi.fn(async (eventName: string, cb: (event: { payload: unknown }) => void) => {
            if (eventName === "hitch://menu-action") menuHandler = cb;
            return unlistenMenu;
          }),
        },
      },
    };

    const controller = createDesktopWindowController({
      globalObj: mockTauri,
      navigatorObj: { platform: "MacIntel", userAgent: "Macintosh" },
    });
    expect(controller.platform).toBe("macos");
    expect(controller.isDesktop).toBe(true);

    await controller.minimize();
    expect(mockWindow.minimize).toHaveBeenCalledTimes(1);

    expect(await controller.toggleMaximize()).toBe(true);
    expect(mockWindow.toggleMaximize).toHaveBeenCalledTimes(1);

    await controller.startDragging();
    expect(mockWindow.startDragging).toHaveBeenCalledTimes(1);

    await controller.close();
    expect(mockWindow.close).toHaveBeenCalledTimes(1);

    const onState = vi.fn();
    const unsubState = controller.subscribeWindowState(onState);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    fullscreen = true;
    resizeHandler?.();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onState).toHaveBeenLastCalledWith({ isMaximized: true, isFullscreen: true });
    unsubState();
    expect(unlistenResize).toHaveBeenCalledTimes(1);

    const onMenu = vi.fn();
    const unsubMenu = controller.subscribeMenuAction(onMenu);
    await act(async () => {
      await Promise.resolve();
    });
    menuHandler?.({ payload: "command-palette" });
    menuHandler?.({ payload: "unknown-ignored" });
    expect(onMenu).toHaveBeenCalledTimes(1);
    expect(onMenu).toHaveBeenCalledWith("command-palette");
    unsubMenu();
    expect(unlistenMenu).toHaveBeenCalledTimes(1);
  });
});

describe("DesktopTitleBar platform rendering & interactions", () => {
  it("renders Windows custom titlebar controls, updates maximize/restore state, and preserves drag regions", async () => {
    const mock = createMockController("windows");
    const onToggleSidebar = vi.fn();
    const onOpenCommandPalette = vi.fn();

    const { container } = render(
      <DesktopTitleBar
        controller={mock.controller}
        title="Hitch Workspace"
        sidebarOpen
        sidebarColumnWidth={304}
        onToggleSidebar={onToggleSidebar}
        onOpenCommandPalette={onOpenCommandPalette}
        commandPaletteVisible
      />,
    );

    const header = container.querySelector("header.desktop-titlebar") as HTMLElement;
    expect(header).toBeTruthy();
    expect(header.dataset.platform).toBe("windows");
    expect(header.hasAttribute("data-tauri-drag-region")).toBe(true);
    expect(EMOJI_RE.test(header.textContent ?? "")).toBe(false);

    // Drag region on title/blank zone, disabled on buttons
    const dragZone = header.querySelector(".desktop-titlebar-drag-zone") as HTMLElement;
    expect(dragZone.getAttribute("data-tauri-drag-region")).toBe("deep");

    const minBtn = screen.getByRole("button", { name: "最小化" });
    const maxBtn = screen.getByRole("button", { name: "最大化" });
    const closeBtn = screen.getByRole("button", { name: "关闭窗口" });

    expect(minBtn.getAttribute("data-tauri-drag-region")).toBe("false");
    expect(maxBtn.getAttribute("data-tauri-drag-region")).toBe("false");
    expect(closeBtn.getAttribute("data-tauri-drag-region")).toBe("false");
    expect(closeBtn.className).toContain("desktop-win-btn-close");
    expect(within(header).getByText("Ctrl K")).toBeTruthy();

    // Every icon uses 1.5px stroke crisp SVG (except hitch-logo)
    for (const svg of Array.from(header.querySelectorAll("svg"))) {
      if (svg.classList.contains("hitch-logo")) continue;
      expect(svg.classList.contains("hitch-icon")).toBe(true);
      expect(svg.getAttribute("stroke-width")).toBe("1.5");
    }

    fireEvent.click(screen.getByRole("button", { name: "切换侧栏" }));
    expect(onToggleSidebar).toHaveBeenCalledTimes(1);

    fireEvent.click(minBtn);
    expect(mock.minimize).toHaveBeenCalledTimes(1);

    await act(async () => {
      fireEvent.click(maxBtn);
      await Promise.resolve();
    });
    expect(mock.toggleMaximize).toHaveBeenCalledTimes(1);
    const restoreBtn = screen.getByRole("button", { name: "还原窗口" });
    expect(restoreBtn.getAttribute("aria-pressed")).toBe("true");
    expect(header.dataset.maximized).toBe("true");

    fireEvent.click(closeBtn);
    expect(mock.close).toHaveBeenCalledTimes(1);
  });

  it("renders macOS unified toolbar without fake window buttons, collapses traffic light inset in fullscreen, and uses ⌘ shortcuts", () => {
    const mock = createMockController("macos", { fullscreen: false });
    const { container } = render(
      <DesktopTitleBar
        controller={mock.controller}
        title="对话 · Refactor"
        sidebarOpen
        sidebarColumnWidth={304}
        onToggleSidebar={vi.fn()}
        onOpenCommandPalette={vi.fn()}
        commandPaletteVisible
      />,
    );

    const header = container.querySelector("header.desktop-titlebar") as HTMLElement;
    expect(header.dataset.platform).toBe("macos");
    expect(header.dataset.fullscreen).toBe("false");
    expect(header.hasAttribute("data-tauri-drag-region")).toBe(true);

    // Zero fake traffic lights or Windows window buttons
    expect(screen.queryByRole("button", { name: "最小化" })).toBeNull();
    expect(screen.queryByRole("button", { name: "最大化" })).toBeNull();
    expect(screen.queryByRole("button", { name: "还原窗口" })).toBeNull();
    expect(screen.queryByRole("button", { name: "关闭窗口" })).toBeNull();
    expect(header.querySelector(".desktop-window-controls")).toBeNull();

    // macOS traffic-light safe inset spacer present and aligned with sidebar width
    const leftSegment = header.querySelector(".desktop-titlebar-left") as HTMLElement;
    expect(leftSegment).toBeTruthy();
    expect(leftSegment.style.width).toBe("304px");
    expect(within(header).getByText("⌘K")).toBeTruthy();
    expect(screen.getByRole("button", { name: "切换侧栏" }).getAttribute("title")).toContain("⌘B");

    // Enter fullscreen -> traffic light safe inset collapses cleanly
    act(() => {
      mock.emitState({ isFullscreen: true });
    });
    expect(header.dataset.fullscreen).toBe("true");
  });

  it("renders clean Web topbar with zero desktop window controls, zero drag attributes, and zero macOS inset", () => {
    const mock = createMockController("web");
    const { container } = render(
      <DesktopTitleBar
        controller={mock.controller}
        title="Web Studio"
        onToggleSidebar={vi.fn()}
        onOpenCommandPalette={vi.fn()}
        commandPaletteVisible
      />,
    );

    const header = container.querySelector("header.desktop-titlebar") as HTMLElement;
    expect(header.dataset.platform).toBe("web");
    expect(header.hasAttribute("data-tauri-drag-region")).toBe(false);
    expect(screen.queryByRole("button", { name: "最小化" })).toBeNull();
    expect(screen.queryByRole("button", { name: "最大化" })).toBeNull();
    expect(screen.queryByRole("button", { name: "关闭窗口" })).toBeNull();
    expect(header.querySelector(".desktop-window-controls")).toBeNull();
    expect(within(header).getByText("Ctrl K")).toBeTruthy();
  });

  it("unifies Workbench chrome into a single top bar in desktop mode without double-bar stacking", () => {
    vi.stubGlobal("matchMedia", () => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    const mock = createMockController("windows");

    const { container, rerender } = render(
      <Workbench
        desktopController={mock.controller}
        title="统一顶栏测试"
        rail={<div>rail</div>}
        sidebar={<div>sidebar</div>}
        topbar={<button type="button">新建 Worker</button>}
        inspector={<div>inspector</div>}
        inspectorOpen={false}
        onInspectorChange={vi.fn()}
      >
        <div>content</div>
      </Workbench>,
    );

    // Single unified header: DesktopTitleBar only, no duplicate .topbar
    expect(container.querySelectorAll("header").length).toBe(1);
    expect(container.querySelector("header.desktop-titlebar")).toBeTruthy();
    expect(container.querySelector("header.topbar")).toBeNull();
    expect(screen.getByRole("button", { name: "最小化" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "新建 Worker" })).toBeTruthy();

    // In Web mode: standard .topbar, no desktop window buttons
    const webMock = createMockController("web");
    rerender(
      <Workbench
        desktopController={webMock.controller}
        title="Web 模式"
        rail={<div>rail</div>}
        sidebar={<div>sidebar</div>}
        topbar={<button type="button">新建 Worker</button>}
        inspector={<div>inspector</div>}
        inspectorOpen={false}
        onInspectorChange={vi.fn()}
      >
        <div>content</div>
      </Workbench>,
    );
    expect(container.querySelectorAll("header").length).toBe(1);
    expect(container.querySelector("header.topbar")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "最小化" })).toBeNull();
  });

  it("P1-1: degrades to plain Web topbar on old Tauri hosts lacking __HITCH_DESKTOP_CHROME__ capability", () => {
    vi.stubGlobal("matchMedia", () => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    const invoke = vi.fn(async () => true);
    const oldHostGlobal = {
      __TAURI_INTERNALS__: { invoke },
      __TAURI__: { core: { invoke } },
    };
    expect(isTauriRuntime(oldHostGlobal)).toBe(true);
    expect(
      detectDesktopPlatform({
        globalObj: oldHostGlobal,
        navigatorObj: { platform: "Win32", userAgent: "Windows" },
      }),
    ).toBe("web");

    const incompatibleVersionGlobal = {
      ...oldHostGlobal,
      __HITCH_DESKTOP_CHROME__: { version: 99, platform: "windows" },
    };
    expect(detectDesktopPlatform({ globalObj: incompatibleVersionGlobal })).toBe("web");

    const controller = createDesktopWindowController({ globalObj: oldHostGlobal });
    const { container } = render(
      <Workbench
        desktopController={controller}
        title="旧宿主降级"
        rail={<div>rail</div>}
        sidebar={<div>sidebar</div>}
        topbar={<button type="button">新建 Worker</button>}
        inspector={<div>inspector</div>}
        inspectorOpen={false}
        onInspectorChange={vi.fn()}
      >
        <div>content</div>
      </Workbench>,
    );
    expect(container.querySelector("header.topbar")).toBeTruthy();
    expect(container.querySelector("header.desktop-titlebar")).toBeNull();
    expect(screen.queryByRole("button", { name: "最小化" })).toBeNull();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("renders identical left DOM order [Brand, SidebarToggle] on macOS and Windows regardless of sidebarOpen", () => {
    for (const platform of ["macos", "windows"] as const) {
      for (const sidebarOpen of [true, false]) {
        const mock = createMockController(platform);
        const { container, unmount } = render(
          <DesktopTitleBar
            controller={mock.controller}
            title="Unified Chrome"
            sidebarOpen={sidebarOpen}
            sidebarColumnWidth={sidebarOpen ? 304 : undefined}
            onToggleSidebar={vi.fn()}
            onOpenCommandPalette={vi.fn()}
            commandPaletteVisible
          />,
        );

        const left = container.querySelector(".desktop-titlebar-left") as HTMLElement;
        expect(left).toBeTruthy();
        const children = Array.from(left.children);
        expect(children.length).toBe(2);
        const [brandEl, sidebarBtn] = children;
        expect(brandEl?.classList.contains("desktop-titlebar-brand")).toBe(true);
        expect(brandEl?.querySelector(".hitch-logo")).toBeTruthy();
        expect(brandEl?.querySelector(".desktop-titlebar-brand-name")?.textContent).toBe("Hitch");
        expect(sidebarBtn?.getAttribute("aria-label")).toBe("切换侧栏");

        const winControls = container.querySelector(".desktop-window-controls");
        if (platform === "windows") {
          expect(winControls).toBeTruthy();
          expect(winControls?.querySelectorAll("button").length).toBe(3);
        } else {
          expect(winControls).toBeNull();
        }
        unmount();
      }
    }
  });

  it("initializes Windows/Linux synchronously as desktop on frame 1 and never downgrades if enable_custom_titlebar rejects or returns non-true", async () => {
    vi.stubGlobal("matchMedia", () => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));

    const cases: Array<{
      label: string;
      platform: "windows" | "linux";
      impl: (cmd: string) => Promise<unknown>;
    }> = [
      {
        label: "throws ACL error",
        platform: "windows",
        impl: async cmd => {
          if (cmd === "enable_custom_titlebar") throw new Error("ACL denied");
          return false;
        },
      },
      {
        label: "returns false",
        platform: "windows",
        impl: async cmd => {
          if (cmd === "enable_custom_titlebar") return false;
          return false;
        },
      },
      {
        label: "returns undefined",
        platform: "linux",
        impl: async cmd => {
          if (cmd === "enable_custom_titlebar") return undefined;
          return false;
        },
      },
    ];

    for (const testCase of cases) {
      const invoke = vi.fn(testCase.impl);
      const unlistenResize = vi.fn();
      const mockWin = {
        minimize: vi.fn(async () => {}),
        toggleMaximize: vi.fn(async () => {}),
        close: vi.fn(async () => {}),
        startDragging: vi.fn(async () => {}),
        isMaximized: vi.fn(async () => false),
        isFullscreen: vi.fn(async () => false),
        onResized: vi.fn(async () => unlistenResize),
      };
      const hostGlobal = {
        __HITCH_DESKTOP_CHROME__: { version: 1, platform: testCase.platform },
        __TAURI__: {
          core: { invoke },
          window: { getCurrentWindow: () => mockWin },
        },
      };

      // Frame 1 synchronous state before any async handshake resolves
      const controller = createDesktopWindowController({ globalObj: hostGlobal });
      expect(controller.platform).toBe(testCase.platform);
      expect(controller.isDesktop).toBe(true);
      expect(controller.getSnapshot?.()).toEqual({
        platform: testCase.platform,
        isDesktop: true,
        isMaximized: false,
        isFullscreen: false,
      });

      const { container, unmount } = render(
        <Workbench
          desktopController={controller}
          title={`首帧同步 ${testCase.label}`}
          rail={<div>rail</div>}
          sidebar={<div>sidebar</div>}
          topbar={<button type="button">新建 Worker</button>}
          inspector={<div>inspector</div>}
          inspectorOpen={false}
          onInspectorChange={vi.fn()}
        >
          <div>content</div>
        </Workbench>,
      );

      // Immediately renders DesktopTitleBar on first synchronous render (zero Web .topbar flash)
      expect(container.querySelector("header.desktop-titlebar")).toBeTruthy();
      expect(container.querySelector("header.topbar")).toBeNull();
      expect(screen.getByRole("button", { name: "最小化" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "最大化" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "关闭窗口" })).toBeTruthy();

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      // Background enable_custom_titlebar was called idempotently and failure never downgrades state
      expect(invoke).toHaveBeenCalledWith("enable_custom_titlebar");
      expect(invoke).toHaveBeenCalledTimes(1);
      await controller.enableCustomTitlebar?.();
      expect(invoke).toHaveBeenCalledTimes(1);

      expect(controller.platform).toBe(testCase.platform);
      expect(controller.isDesktop).toBe(true);
      expect(container.querySelector("header.desktop-titlebar")).toBeTruthy();
      expect(container.querySelector("header.topbar")).toBeNull();
      expect(mockWin.onResized).toHaveBeenCalledTimes(1);

      unmount();
      expect(unlistenResize).toHaveBeenCalledTimes(1);
    }
  });

  it("shares a single resize listener and single initial state query across Workbench and DesktopTitleBar", async () => {
    vi.stubGlobal("matchMedia", () => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    const unlistenResize = vi.fn();
    const mockWin = {
      minimize: vi.fn(async () => {}),
      toggleMaximize: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
      startDragging: vi.fn(async () => {}),
      isMaximized: vi.fn(async () => false),
      isFullscreen: vi.fn(async () => false),
      onResized: vi.fn(async () => unlistenResize),
    };
    const hostGlobal = {
      __HITCH_DESKTOP_CHROME__: { version: 1, platform: "macos" as const },
      __TAURI__: {
        window: { getCurrentWindow: () => mockWin },
        event: { listen: vi.fn(async () => () => {}) },
      },
    };
    const controller = createDesktopWindowController({ globalObj: hostGlobal });
    const { unmount } = render(
      <Workbench
        desktopController={controller}
        title="共享订阅"
        rail={<div>rail</div>}
        sidebar={<div>sidebar</div>}
        topbar={<button type="button">新建 Worker</button>}
        inspector={<div>inspector</div>}
        inspectorOpen={false}
        onInspectorChange={vi.fn()}
      >
        <div>content</div>
      </Workbench>,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockWin.onResized).toHaveBeenCalledTimes(1);
    expect(mockWin.isMaximized).toHaveBeenCalledTimes(1);
    expect(mockWin.isFullscreen).toHaveBeenCalledTimes(1);
    unmount();
    expect(unlistenResize).toHaveBeenCalledTimes(1);
  });

  it("refreshes window metrics on focus changes and coalesces with resize events", async () => {
    let maximized = false;
    const mockWin = {
      minimize: vi.fn(async () => {}),
      toggleMaximize: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
      startDragging: vi.fn(async () => {}),
      isMaximized: vi.fn(async () => maximized),
      isFullscreen: vi.fn(async () => false),
      onResized: vi.fn(async () => () => {}),
    };
    const hostGlobal = {
      __HITCH_DESKTOP_CHROME__: { version: 1, platform: "windows" as const },
      __TAURI__: {
        core: { invoke: vi.fn(async () => true) },
        window: { getCurrentWindow: () => mockWin },
      },
    };

    const controller = createDesktopWindowController({ globalObj: hostGlobal });
    const onState = vi.fn();
    const unsub = controller.subscribeWindowState(onState);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    mockWin.isMaximized.mockClear();
    mockWin.isFullscreen.mockClear();

    maximized = true;
    window.dispatchEvent(new Event("focus"));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockWin.isMaximized).toHaveBeenCalledTimes(1);
    expect(mockWin.isFullscreen).toHaveBeenCalledTimes(1);
    expect(onState).toHaveBeenLastCalledWith({ isMaximized: true, isFullscreen: false });
    unsub();
  });

  it("coalesces dual-source Tauri and DOM resize events into a single window metrics IPC query", async () => {
    let maximized = false;
    let fullscreen = false;
    let resizeHandler: (() => void) | undefined;
    const unlistenResize = vi.fn();

    const mockWin = {
      minimize: vi.fn(async () => {}),
      toggleMaximize: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
      startDragging: vi.fn(async () => {}),
      isMaximized: vi.fn(async () => maximized),
      isFullscreen: vi.fn(async () => fullscreen),
      onResized: vi.fn(async (cb: () => void) => {
        resizeHandler = cb;
        return unlistenResize;
      }),
    };
    const hostGlobal = {
      __HITCH_DESKTOP_CHROME__: { version: 1, platform: "macos" as const },
      __TAURI__: {
        window: { getCurrentWindow: () => mockWin },
        event: { listen: vi.fn(async () => () => {}) },
      },
    };

    const controller = createDesktopWindowController({ globalObj: hostGlobal });
    const onState = vi.fn();
    const unsub = controller.subscribeWindowState(onState);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockWin.isMaximized).toHaveBeenCalledTimes(1);
    expect(mockWin.isFullscreen).toHaveBeenCalledTimes(1);

    mockWin.isMaximized.mockClear();
    mockWin.isFullscreen.mockClear();
    maximized = true;
    fullscreen = true;

    // Fire Tauri resize + DOM resize + fullscreenchange back-to-back
    resizeHandler?.();
    window.dispatchEvent(new Event("resize"));
    document.dispatchEvent(new Event("fullscreenchange"));

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockWin.isMaximized).toHaveBeenCalledTimes(1);
    expect(mockWin.isFullscreen).toHaveBeenCalledTimes(1);
    expect(onState).toHaveBeenLastCalledWith({ isMaximized: true, isFullscreen: true });

    // A trailing DOM resize event alone must not trigger a duplicate query when Tauri onResized is active
    window.dispatchEvent(new Event("resize"));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockWin.isMaximized).toHaveBeenCalledTimes(1);
    expect(mockWin.isFullscreen).toHaveBeenCalledTimes(1);

    unsub();
    expect(unlistenResize).toHaveBeenCalledTimes(1);
  });

  it("falls back to coalesced DOM resize listener when Tauri onResized is unavailable", async () => {
    let maximized = false;
    const mockWin = {
      minimize: vi.fn(async () => {}),
      toggleMaximize: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
      startDragging: vi.fn(async () => {}),
      isMaximized: vi.fn(async () => maximized),
      isFullscreen: vi.fn(async () => false),
    };
    const hostGlobal = {
      __HITCH_DESKTOP_CHROME__: { version: 1, platform: "macos" as const },
      __TAURI__: {
        window: { getCurrentWindow: () => mockWin },
      },
    };

    const controller = createDesktopWindowController({ globalObj: hostGlobal });
    const onState = vi.fn();
    const unsub = controller.subscribeWindowState(onState);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    mockWin.isMaximized.mockClear();
    mockWin.isFullscreen.mockClear();

    maximized = true;
    window.dispatchEvent(new Event("resize"));
    document.dispatchEvent(new Event("fullscreenchange"));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockWin.isMaximized).toHaveBeenCalledTimes(1);
    expect(mockWin.isFullscreen).toHaveBeenCalledTimes(1);
    expect(onState).toHaveBeenLastCalledWith({ isMaximized: true, isFullscreen: false });
    unsub();
  });
});
