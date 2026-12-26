import { useCallback, useEffect, useMemo, useRef, useState } from "react";

export type DesktopPlatform = "macos" | "windows" | "linux" | "web";

export type DesktopMenuAction =
  | "new-chat"
  | "settings"
  | "toggle-sidebar"
  | "command-palette";

export interface DesktopWindowState {
  platform: DesktopPlatform;
  isDesktop: boolean;
  isMaximized: boolean;
  isFullscreen: boolean;
}

export interface DesktopWindowController {
  platform: DesktopPlatform;
  isDesktop: boolean;
  minimize(): Promise<void>;
  toggleMaximize(): Promise<boolean>;
  close(): Promise<void>;
  startDragging(): Promise<void>;
  isMaximized(): Promise<boolean>;
  isFullscreen(): Promise<boolean>;
  subscribeWindowState(
    listener: (patch: Partial<Pick<DesktopWindowState, "isMaximized" | "isFullscreen">>) => void,
  ): () => void;
  subscribeMenuAction(listener: (action: DesktopMenuAction) => void): () => void;
}

type TauriUnlisten = () => void;

interface TauriWindowHandle {
  minimize?: () => Promise<void>;
  toggleMaximize?: () => Promise<void>;
  close?: () => Promise<void>;
  startDragging?: () => Promise<void>;
  isMaximized?: () => Promise<boolean>;
  isFullscreen?: () => Promise<boolean>;
  onResized?: (handler: () => void) => Promise<TauriUnlisten>;
  listen?: (event: string, handler: (event: { payload: unknown }) => void) => Promise<TauriUnlisten>;
}

interface TauriGlobal {
  isTauri?: boolean;
  __TAURI_INTERNALS__?: {
    invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  __TAURI__?: {
    core?: {
      invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
    };
    window?: {
      getCurrentWindow?: () => TauriWindowHandle;
    };
    webviewWindow?: {
      getCurrentWebviewWindow?: () => TauriWindowHandle;
    };
    event?: {
      listen?: (event: string, handler: (event: { payload: unknown }) => void) => Promise<TauriUnlisten>;
    };
  };
}

export interface DesktopPlatformEnv {
  globalObj?: unknown;
  navigatorObj?: {
    platform?: string;
    userAgent?: string;
    userAgentData?: { platform?: string };
  };
}

const MENU_ACTION_SET = new Set<DesktopMenuAction>([
  "new-chat",
  "settings",
  "toggle-sidebar",
  "command-palette",
]);

function asTauriGlobal(globalObj?: unknown): TauriGlobal {
  if (globalObj && typeof globalObj === "object") {
    return globalObj as TauriGlobal;
  }
  return (typeof globalThis !== "undefined" ? globalThis : {}) as TauriGlobal;
}

export function isTauriRuntime(globalObj?: unknown): boolean {
  const host = asTauriGlobal(globalObj);
  return Boolean(host.__TAURI__ || host.__TAURI_INTERNALS__ || host.isTauri === true);
}

export function detectDesktopPlatform(env?: DesktopPlatformEnv): DesktopPlatform {
  if (!isTauriRuntime(env?.globalObj)) {
    return "web";
  }
  const nav =
    env?.navigatorObj ??
    (typeof navigator !== "undefined"
      ? (navigator as DesktopPlatformEnv["navigatorObj"])
      : undefined);
  const hint = [nav?.userAgentData?.platform, nav?.platform, nav?.userAgent]
    .filter((part): part is string => typeof part === "string" && part.length > 0)
    .join(" ");

  if (/mac|darwin/i.test(hint)) return "macos";
  if (/win/i.test(hint)) return "windows";
  if (/linux|x11|cros/i.test(hint)) return "linux";
  return "linux";
}

export function formatShortcut(key: string, platform: DesktopPlatform): string {
  return platform === "macos" ? `⌘${key}` : `Ctrl ${key}`;
}

function resolveTauriWindow(host: TauriGlobal): TauriWindowHandle | undefined {
  try {
    return (
      host.__TAURI__?.window?.getCurrentWindow?.() ??
      host.__TAURI__?.webviewWindow?.getCurrentWebviewWindow?.()
    );
  } catch {
    return undefined;
  }
}

function resolveTauriInvoke(
  host: TauriGlobal,
): ((cmd: string, args?: Record<string, unknown>) => Promise<unknown>) | undefined {
  return host.__TAURI__?.core?.invoke ?? host.__TAURI_INTERNALS__?.invoke;
}

export function createDesktopWindowController(env?: DesktopPlatformEnv): DesktopWindowController {
  const host = asTauriGlobal(env?.globalObj);
  const platform = detectDesktopPlatform(env);
  const isDesktop = platform !== "web";

  async function safeInvokeWindow<T>(
    method: keyof Pick<
      TauriWindowHandle,
      "minimize" | "toggleMaximize" | "close" | "startDragging" | "isMaximized" | "isFullscreen"
    >,
    pluginCmd: string,
    fallback: T,
  ): Promise<T> {
    if (!isDesktop) return fallback;
    try {
      const win = resolveTauriWindow(host);
      const fn = win?.[method];
      if (typeof fn === "function") {
        const value = await (fn as () => Promise<T>).call(win);
        return value === undefined ? fallback : value;
      }
      const invoke = resolveTauriInvoke(host);
      if (typeof invoke === "function") {
        const value = (await invoke(`plugin:window|${pluginCmd}`)) as T | undefined;
        return value === undefined ? fallback : value;
      }
    } catch {
      // Never crash UI chrome on transient window IPC errors.
    }
    return fallback;
  }

  async function isMaximized(): Promise<boolean> {
    return Boolean(await safeInvokeWindow("isMaximized", "is_maximized", false));
  }

  async function isFullscreen(): Promise<boolean> {
    return Boolean(await safeInvokeWindow("isFullscreen", "is_fullscreen", false));
  }

  async function minimize(): Promise<void> {
    await safeInvokeWindow("minimize", "minimize", undefined);
  }

  async function toggleMaximize(): Promise<boolean> {
    if (!isDesktop) return false;
    await safeInvokeWindow("toggleMaximize", "toggle_maximize", undefined);
    return isMaximized();
  }

  async function close(): Promise<void> {
    await safeInvokeWindow("close", "close", undefined);
  }

  async function startDragging(): Promise<void> {
    await safeInvokeWindow("startDragging", "start_dragging", undefined);
  }

  function subscribeWindowState(
    listener: (patch: Partial<Pick<DesktopWindowState, "isMaximized" | "isFullscreen">>) => void,
  ): () => void {
    if (!isDesktop) return () => {};
    let active = true;
    let refreshSeq = 0;
    let unlistenResize: TauriUnlisten | undefined;

    const refresh = () => {
      const seq = ++refreshSeq;
      void Promise.all([isMaximized(), isFullscreen()]).then(([max, full]) => {
        if (!active || seq !== refreshSeq) return;
        listener({ isMaximized: max, isFullscreen: full });
      });
    };

    refresh();

    const win = resolveTauriWindow(host);
    if (typeof win?.onResized === "function") {
      void win
        .onResized(() => {
          if (active) refresh();
        })
        .then(unlisten => {
          if (!active) {
            try {
              unlisten();
            } catch {
              // Ignore teardown errors.
            }
          } else {
            unlistenResize = unlisten;
          }
        })
        .catch(() => {});
    }

    const browserWin = typeof window !== "undefined" ? window : undefined;
    const browserDoc = typeof document !== "undefined" ? document : undefined;
    browserWin?.addEventListener("resize", refresh);
    browserDoc?.addEventListener("fullscreenchange", refresh);

    return () => {
      active = false;
      browserWin?.removeEventListener("resize", refresh);
      browserDoc?.removeEventListener("fullscreenchange", refresh);
      if (unlistenResize) {
        try {
          unlistenResize();
        } catch {
          // Ignore teardown errors.
        }
      }
    };
  }

  function subscribeMenuAction(listener: (action: DesktopMenuAction) => void): () => void {
    if (!isDesktop) return () => {};
    let active = true;
    let unlistenMenu: TauriUnlisten | undefined;

    const listenFn =
      host.__TAURI__?.event?.listen ??
      (() => {
        const win = resolveTauriWindow(host);
        return win?.listen ? win.listen.bind(win) : undefined;
      })();

    if (typeof listenFn === "function") {
      void listenFn("hitch://menu-action", event => {
        if (!active) return;
        const payload = event?.payload;
        if (typeof payload === "string" && MENU_ACTION_SET.has(payload as DesktopMenuAction)) {
          listener(payload as DesktopMenuAction);
        }
      })
        .then(unlisten => {
          if (!active) {
            try {
              unlisten();
            } catch {
              // Ignore teardown errors.
            }
          } else {
            unlistenMenu = unlisten;
          }
        })
        .catch(() => {});
    }

    return () => {
      active = false;
      if (unlistenMenu) {
        try {
          unlistenMenu();
        } catch {
          // Ignore teardown errors.
        }
      }
    };
  }

  return {
    platform,
    isDesktop,
    minimize,
    toggleMaximize,
    close,
    startDragging,
    isMaximized,
    isFullscreen,
    subscribeWindowState,
    subscribeMenuAction,
  };
}

export interface DesktopWindowHookState extends DesktopWindowState {
  controller: DesktopWindowController;
  minimize: () => Promise<void>;
  toggleMaximize: () => Promise<boolean>;
  close: () => Promise<void>;
  startDragging: () => Promise<void>;
}

export function useDesktopWindowState(
  providedController?: DesktopWindowController,
): DesktopWindowHookState {
  const controller = useMemo(
    () => providedController ?? createDesktopWindowController(),
    [providedController],
  );
  const [isMaximized, setIsMaximized] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const stateEpochRef = useRef(0);

  useEffect(() => {
    const epoch = ++stateEpochRef.current;
    setIsMaximized(false);
    setIsFullscreen(false);
    if (!controller.isDesktop) return;
    let active = true;
    const unsubscribe = controller.subscribeWindowState(patch => {
      if (!active) return;
      stateEpochRef.current += 1;
      if (patch.isMaximized !== undefined) setIsMaximized(patch.isMaximized);
      if (patch.isFullscreen !== undefined) setIsFullscreen(patch.isFullscreen);
    });
    void Promise.all([controller.isMaximized(), controller.isFullscreen()]).then(([max, full]) => {
      if (!active || stateEpochRef.current !== epoch) return;
      setIsMaximized(max);
      setIsFullscreen(full);
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [controller]);

  const minimize = useCallback(() => controller.minimize(), [controller]);
  const toggleMaximize = useCallback(async () => {
    const myEpoch = ++stateEpochRef.current;
    const next = await controller.toggleMaximize();
    if (stateEpochRef.current <= myEpoch) {
      setIsMaximized(next);
    }
    return next;
  }, [controller]);
  const close = useCallback(() => controller.close(), [controller]);
  const startDragging = useCallback(() => controller.startDragging(), [controller]);

  return {
    platform: controller.platform,
    isDesktop: controller.isDesktop,
    isMaximized,
    isFullscreen,
    controller,
    minimize,
    toggleMaximize,
    close,
    startDragging,
  };
}
