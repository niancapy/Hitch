import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NodeAgentSlotConfig, NodeSettingsSnapshot } from "@hitch/protocol";
import { App } from "../src/App";

const codex: NodeAgentSlotConfig = {
  adapter: { slot: "codex" },
  label: "Codex",
  enabled: true,
  binary_path: null,
  default_model: null,
  default_effort: null,
  default_provider: null,
  args: [],
  extra_env: {},
  opens_as: "follow_default",
  tui_command: null,
  tui_extra_args: [],
};

const settings: NodeSettingsSnapshot = {
  external_skill_sync: { enabled: false, targets: ["shared"] },
  node_id: "local",
  display_name: "Local",
  os_arch: "test",
  daemon_version: "2",
  config_revision: 1,
  worktree_root: "/test",
  enable_os_sandbox: false,
  auto_allow_command_prefixes: [],
  today_api_spent_usd: 0,
  daily_api_cap_usd: 10,
  builtin_pi_providers: [],
  agent_configs: [codex],
  agent_probes: [],
};

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete (globalThis as Record<string, unknown>).__TAURI__;
  delete (globalThis as Record<string, unknown>).__TAURI_INTERNALS__;
  delete (globalThis as Record<string, unknown>).__HITCH_DESKTOP_CHROME__;
  document.head.innerHTML = "";
});

async function mountApp() {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: storage.get.bind(storage), setItem: storage.set.bind(storage) });
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({ ok: true, json: async () => ({ node_id: "local", display_name: "Local" }) }),
  );
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () =>
    Object.assign(new EventTarget(), { matches: false, addListener: vi.fn(), removeListener: vi.fn() }),
  );

  const replies: Record<string, unknown> = {
    "prefs.ui_surface_get": {
      default_worker_surface: "chat",
      auto_open_project_shell: false,
      remember_last_launch_choice_per_project: true,
      terminal_font_family: "monospace",
      terminal_font_size: 13,
      terminal_line_height: 1.25,
      terminal_copy_on_select: false,
    },
    "pty.list": [],
    "profile.list": [],
    "project.list": [],
    "mount.list": [],
    "board.issue_list": [],
    "board.comment_list": [],
    "mesh.list_artifacts": [],
    "group.list": [],
    "bot.list": [],
    "takeover.list": [],
    "turn.continuation_list": { continuations: [] },
    "thread.queue_list": ({ thread_id }: { thread_id: string }) => ({ thread_id, items: [] }),
    "quota.status_get": ({ target_node_id }: { target_node_id: string }) => ({
      node_id: target_node_id,
      cooldowns: [],
      budget: {
        node_id: target_node_id,
        utc_date: "2026-12-27",
        today_spent_usd: 0,
        daily_cap_usd: 10,
        budget_reached: false,
        entries: [],
      },
    }),
    "hosts.list": { local_node_id: "local", local_display_name: "Local", servers: [], ssh_targets: [] },
    "node.settings_get": settings,
    "node.builtin_pi_providers_get": { node_id: "local", config_revision: 1, providers: [] },
    "thread.list": [],
    "inbox.list": [],
    "inbox.list_proposals": [],
  };

  const socket = {
    onmessage: null as null | ((message: { data: string }) => void),
    onopen: null as null | (() => void),
    onclose: null as null | (() => void),
    close: vi.fn(),
    send(data: string | Uint8Array) {
      if (typeof data !== "string") return;
      const { id, method, params } = JSON.parse(data);
      const reply = replies[method];
      const result = typeof reply === "function" ? reply(params) : reply ?? null;
      socket.onmessage!({ data: JSON.stringify({ jsonrpc: "2.0", id, result }) });
    },
  };

  const view = render(<App socketFactory={() => socket as unknown as WebSocket} />);
  await act(async () => socket.onopen!());
  return view;
}

describe("App desktop titlebar integration", () => {
  it("renders Windows custom titlebar controls inside App when running under Tauri on Windows", async () => {
    let maximized = false;
    const mockWin = {
      minimize: vi.fn(async () => {}),
      toggleMaximize: vi.fn(async () => {
        maximized = !maximized;
      }),
      close: vi.fn(async () => {}),
      startDragging: vi.fn(async () => {}),
      isMaximized: vi.fn(async () => maximized),
      isFullscreen: vi.fn(async () => false),
      onResized: vi.fn(async () => () => {}),
    };
    const invoke = vi.fn(async (cmd: string) => {
      if (cmd === "enable_custom_titlebar") return true;
      return false;
    });
    vi.stubGlobal("__HITCH_DESKTOP_CHROME__", { version: 1, platform: "windows" });
    vi.stubGlobal("__TAURI__", {
      core: { invoke },
      window: { getCurrentWindow: () => mockWin },
      event: { listen: vi.fn(async () => () => {}) },
    });
    vi.spyOn(window.navigator, "platform", "get").mockReturnValue("Win32");

    const { container } = await mountApp();

    expect(invoke).toHaveBeenCalledWith("enable_custom_titlebar");
    expect(mockWin.onResized).toHaveBeenCalledTimes(1);
    expect(mockWin.isMaximized).toHaveBeenCalledTimes(1);
    expect(mockWin.isFullscreen).toHaveBeenCalledTimes(1);

    const header = container.querySelector("header.desktop-titlebar") as HTMLElement;
    expect(header).toBeTruthy();
    expect(header.dataset.platform).toBe("windows");
    expect(container.querySelectorAll("header").length).toBe(1);
    expect(header.querySelector('button[aria-label="搜索或命令"]')).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "最小化" }));
    expect(mockWin.minimize).toHaveBeenCalledTimes(1);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "最大化" }));
      await Promise.resolve();
    });
    expect(mockWin.toggleMaximize).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "还原窗口" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "关闭窗口" }));
    expect(mockWin.close).toHaveBeenCalledTimes(1);
  });

  it("renders macOS unified toolbar without window buttons and responds to native macOS menu events", async () => {
    let menuListener: ((event: { payload: unknown }) => void) | undefined;
    const mockWin = {
      minimize: vi.fn(async () => {}),
      toggleMaximize: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
      startDragging: vi.fn(async () => {}),
      isMaximized: vi.fn(async () => false),
      isFullscreen: vi.fn(async () => false),
      onResized: vi.fn(async () => () => {}),
    };
    vi.stubGlobal("__HITCH_DESKTOP_CHROME__", { version: 1, platform: "macos" });
    vi.stubGlobal("__TAURI__", {
      window: { getCurrentWindow: () => mockWin },
      event: {
        listen: vi.fn(async (name: string, cb: (event: { payload: unknown }) => void) => {
          if (name === "hitch://menu-action") menuListener = cb;
          return () => {};
        }),
      },
    });
    vi.spyOn(window.navigator, "platform", "get").mockReturnValue("MacIntel");

    const { container } = await mountApp();

    const header = container.querySelector("header.desktop-titlebar") as HTMLElement;
    expect(header).toBeTruthy();
    expect(header.dataset.platform).toBe("macos");
    expect(header.querySelector('button[aria-label="搜索或命令"]')).toBeTruthy();
    expect(screen.queryByRole("button", { name: "最小化" })).toBeNull();
    expect(screen.queryByRole("button", { name: "关闭窗口" })).toBeNull();
    expect(screen.getAllByText("⌘K").length).toBeGreaterThanOrEqual(1);

    // Native macOS menu bar -> open command palette
    act(() => {
      menuListener?.({ payload: "command-palette" });
    });
    expect(screen.getByRole("dialog", { name: "命令面板" })).toBeTruthy();

    // Native macOS menu bar -> close command palette & switch to Settings
    act(() => {
      menuListener?.({ payload: "command-palette" });
      menuListener?.({ payload: "settings" });
    });
    expect(screen.getByRole("navigation", { name: "设置分组" })).toBeTruthy();
  });

  it("renders clean Web topbar with zero desktop window buttons in a regular browser", async () => {
    const { container } = await mountApp();

    expect(container.querySelector("header.topbar")).toBeTruthy();
    expect(container.querySelector("header.desktop-titlebar")).toBeNull();
    expect(screen.queryByRole("button", { name: "最小化" })).toBeNull();
    expect(screen.queryByRole("button", { name: "最大化" })).toBeNull();
    expect(screen.queryByRole("button", { name: "关闭窗口" })).toBeNull();
  });

  it("P1-1: degrades safely to Web topbar on old Tauri hosts without __HITCH_DESKTOP_CHROME__", async () => {
    const invoke = vi.fn(async () => true);
    vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
    vi.spyOn(window.navigator, "platform", "get").mockReturnValue("Win32");

    const { container } = await mountApp();

    expect(container.querySelector("header.topbar")).toBeTruthy();
    expect(container.querySelector("header.desktop-titlebar")).toBeNull();
    expect(screen.queryByRole("button", { name: "最小化" })).toBeNull();
    expect(invoke).not.toHaveBeenCalledWith("enable_custom_titlebar");
  });

  it("P1-1: keeps Windows desktop custom titlebar from frame 0 without degrading when enable_custom_titlebar handshake rejects", async () => {
    const invoke = vi.fn(async (cmd: string) => {
      if (cmd === "enable_custom_titlebar") throw new Error("handshake failed");
      return false;
    });
    const mockWin = {
      minimize: vi.fn(async () => {}),
      toggleMaximize: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
      startDragging: vi.fn(async () => {}),
      isMaximized: vi.fn(async () => false),
      isFullscreen: vi.fn(async () => false),
      onResized: vi.fn(async () => () => {}),
    };
    vi.stubGlobal("__HITCH_DESKTOP_CHROME__", { version: 1, platform: "windows" });
    vi.stubGlobal("__TAURI__", {
      core: { invoke },
      window: { getCurrentWindow: () => mockWin },
      event: { listen: vi.fn(async () => () => {}) },
    });

    const { container } = await mountApp();

    expect(invoke).toHaveBeenCalledWith("enable_custom_titlebar");
    const header = container.querySelector("header.desktop-titlebar") as HTMLElement;
    expect(header).toBeTruthy();
    expect(header.dataset.platform).toBe("windows");
    expect(header.querySelector('button[aria-label="搜索或命令"]')).toBeTruthy();
    expect(container.querySelector("header.topbar")).toBeNull();
    expect(screen.getByRole("button", { name: "最小化" })).toBeTruthy();
  });

  it("P1-2: synchronizes narrow-window (980px) sidebar drawer across button, Cmd/Ctrl+B, and macOS menu event", async () => {
    let menuListener: ((event: { payload: unknown }) => void) | undefined;
    const mockWin = {
      minimize: vi.fn(async () => {}),
      toggleMaximize: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
      startDragging: vi.fn(async () => {}),
      isMaximized: vi.fn(async () => false),
      isFullscreen: vi.fn(async () => false),
      onResized: vi.fn(async () => () => {}),
    };
    vi.stubGlobal("__HITCH_DESKTOP_CHROME__", { version: 1, platform: "macos" });
    vi.stubGlobal("__HITCH_DESKTOP_CHROME__", { version: 1, platform: "macos" });
    vi.stubGlobal("__TAURI__", {
      window: { getCurrentWindow: () => mockWin },
      event: {
        listen: vi.fn(async (name: string, cb: (event: { payload: unknown }) => void) => {
          if (name === "hitch://menu-action") menuListener = cb;
          return () => {};
        }),
      },
    });
    vi.spyOn(window.navigator, "platform", "get").mockReturnValue("MacIntel");

    // Mount with narrow 980px viewport (max-width: 1000px matches = true)
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: storage.get.bind(storage), setItem: storage.set.bind(storage) });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: true, json: async () => ({ node_id: "local", display_name: "Local" }) }),
    );
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal("matchMedia", (query: string) =>
      Object.assign(new EventTarget(), {
        matches: query.includes("1000px"),
        addListener: vi.fn(),
        removeListener: vi.fn(),
      }),
    );

    const replies: Record<string, unknown> = {
      "prefs.ui_surface_get": {
        default_worker_surface: "chat",
        auto_open_project_shell: false,
        remember_last_launch_choice_per_project: true,
        terminal_font_family: "monospace",
        terminal_font_size: 13,
        terminal_line_height: 1.25,
        terminal_copy_on_select: false,
      },
      "pty.list": [],
      "profile.list": [],
      "project.list": [],
      "mount.list": [],
      "board.issue_list": [],
      "board.comment_list": [],
      "mesh.list_artifacts": [],
      "group.list": [],
      "bot.list": [],
      "takeover.list": [],
      "turn.continuation_list": { continuations: [] },
      "thread.queue_list": ({ thread_id }: { thread_id: string }) => ({ thread_id, items: [] }),
      "quota.status_get": ({ target_node_id }: { target_node_id: string }) => ({
        node_id: target_node_id,
        cooldowns: [],
        budget: {
          node_id: target_node_id,
          utc_date: "2026-12-27",
          today_spent_usd: 0,
          daily_cap_usd: 10,
          budget_reached: false,
          entries: [],
        },
      }),
      "hosts.list": { local_node_id: "local", local_display_name: "Local", servers: [], ssh_targets: [] },
      "node.settings_get": settings,
      "node.builtin_pi_providers_get": { node_id: "local", config_revision: 1, providers: [] },
      "thread.list": [],
      "inbox.list": [],
      "inbox.list_proposals": [],
    };
    const socket = {
      onmessage: null as null | ((message: { data: string }) => void),
      onopen: null as null | (() => void),
      onclose: null as null | (() => void),
      close: vi.fn(),
      send(data: string | Uint8Array) {
        if (typeof data !== "string") return;
        const { id, method, params } = JSON.parse(data);
        const reply = replies[method];
        const result = typeof reply === "function" ? reply(params) : reply ?? null;
        socket.onmessage!({ data: JSON.stringify({ jsonrpc: "2.0", id, result }) });
      },
    };

    render(<App socketFactory={() => socket as unknown as WebSocket} />);
    await act(async () => socket.onopen!());

    const toggleBtn = screen.getByRole("button", { name: "切换侧栏" });
    // Initially closed in narrow 980px drawer mode
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("dialog", { name: "工作区列表" })).toBeNull();

    // 1. macOS menu toggle-sidebar opens drawer and flips aria-expanded to true
    act(() => {
      menuListener?.({ payload: "toggle-sidebar" });
    });
    expect(screen.getByRole("dialog", { name: "工作区列表" })).toBeTruthy();
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");

    // 2. Cmd+B closes drawer and flips aria-expanded to false
    fireEvent.keyDown(window, { key: "b", metaKey: true });
    expect(screen.queryByRole("dialog", { name: "工作区列表" })).toBeNull();
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");

    // 3. Ctrl+B opens drawer again and flips aria-expanded to true
    fireEvent.keyDown(window, { key: "b", ctrlKey: true });
    expect(screen.getByRole("dialog", { name: "工作区列表" })).toBeTruthy();
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");

    // 4. Button click closes drawer and flips aria-expanded to false
    fireEvent.click(toggleBtn);
    expect(screen.queryByRole("dialog", { name: "工作区列表" })).toBeNull();
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");

    // Optimization check: single shared resize listener and single initial state query in App
    expect(mockWin.onResized).toHaveBeenCalledTimes(1);
    expect(mockWin.isMaximized).toHaveBeenCalledTimes(1);
    expect(mockWin.isFullscreen).toHaveBeenCalledTimes(1);
  });
});
