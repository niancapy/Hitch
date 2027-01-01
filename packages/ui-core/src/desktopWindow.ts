import { useCallback, useEffect, useMemo, useRef, useState } from "react";

export const DESKTOP_CHROME_PROTOCOL_VERSION = 1;

export type DesktopPlatform = "macos" | "windows" | "linux" | "web";

export interface HitchDesktopChromeCapability {
  version: number;
  platform: Exclude<DesktopPlatform, "web">;
}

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

export type DesktopWindowStatePatch = Partial<DesktopWindowState>;

export interface DesktopWindowController {
  readonly platform: DesktopPlatform;
  readonly isDesktop: boolean;
  getSnapshot?(): DesktopWindowState;
  enableCustomTitlebar?(): Promise<boolean>;
  minimize(): Promise<void>;
  toggleMaximize(): Promise<boolean>;
  close(): Promise<void>;
  startDragging(): Promise<void>;
  isMaximized(): Promise<boolean>;
  isFullscreen(): Promise<boolean>;
  subscribeWindowState(listener: (patch: DesktopWindowStatePatch) => void): () => void;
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
  __HITCH_DESKTOP_CHROME__?: unknown;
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

const DESKTOP_CHROME_PLATFORMS = new Set<Exclude<DesktopPlatform, "web">>([
  "macos",
  "windows",
  "linux",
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

export function readDesktopChromeCapability(
  globalObj?: unknown,
): HitchDesktopChromeCapability | null {
  if (!isTauriRuntime(globalObj)) {
    return null;
  }
  const host = asTauriGlobal(globalObj);
  const raw = host.__HITCH_DESKTOP_CHROME__;
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const candidate = raw as { version?: unknown; platform?: unknown };
  if (candidate.version !== DESKTOP_CHROME_PROTOCOL_VERSION) {
    return null;
  }
  if (
    typeof candidate.platform !== "string" ||
    !DESKTOP_CHROME_PLATFORMS.has(candidate.platform as Exclude<DesktopPlatform, "web">)
  ) {
    return null;
  }
  return {
    version: DESKTOP_CHROME_PROTOCOL_VERSION,
    platform: candidate.platform as Exclude<DesktopPlatform, "web">,
  };
}

export function detectDesktopPlatform(env?: DesktopPlatformEnv): DesktopPlatform {
  const capability = readDesktopChromeCapability(env?.globalObj);
  return capability ? capability.platform : "web";
}

export function usesMacShortcuts(platform: DesktopPlatform) {
  return platform === "macos" || (platform === "web" && /^Mac/.test(globalThis.navigator?.platform ?? ""));
}

export function isWorkspaceModeShortcut(event: KeyboardEvent, platform = detectDesktopPlatform()) {
  return !event.isComposing && event.code === "Backslash" && event.shiftKey && !event.altKey &&
    (usesMacShortcuts(platform) ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey);
}

export function formatShortcut(key: string, platform: DesktopPlatform): string {
  return platform === "macos" ? `⌘${key}` : `Ctrl ${key}`;
}

export function formatControlShortcut(key: string, platform: DesktopPlatform): string {
  return platform === "macos" ? `⌃${key}` : `Ctrl ${key}`;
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
  const capability = readDesktopChromeCapability(host);
  const detectedPlatform: DesktopPlatform = capability ? capability.platform : "web";
  const isDesktopDetected = detectedPlatform !== "web";
  const needsHandshake = detectedPlatform === "windows" || detectedPlatform === "linux";

  let currentState: DesktopWindowState = isDesktopDetected
    ? { platform: detectedPlatform, isDesktop: true, isMaximized: false, isFullscreen: false }
    : { platform: "web", isDesktop: false, isMaximized: false, isFullscreen: false };

  let handshakeStatus: "idle" | "pending" | "ready" | "failed" =
    !isDesktopDetected ? "failed" : needsHandshake ? "idle" : "ready";
  let handshakePromise: Promise<boolean> | null = null;

  const stateListeners = new Set<(patch: DesktopWindowStatePatch) => void>();
  let listening = false;
  let listenGen = 0;
  let refreshSeq = 0;
  let scheduledRefreshGen = 0;
  let initialQueried = false;
  let unlistenResize: TauriUnlisten | undefined;

  function notifyListeners(patch: DesktopWindowStatePatch) {
    for (const listener of Array.from(stateListeners)) {
      listener(patch);
    }
  }

  async function safeInvokeWindow<T>(
    method: keyof Pick<
      TauriWindowHandle,
      "minimize" | "toggleMaximize" | "close" | "startDragging" | "isMaximized" | "isFullscreen"
    >,
    pluginCmd: string,
    fallback: T,
  ): Promise<T> {
    if (!currentState.isDesktop) return fallback;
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
    if (!currentState.isDesktop) return false;
    await safeInvokeWindow("toggleMaximize", "toggle_maximize", undefined);
    const next = await isMaximized();
    currentState = { ...currentState, isMaximized: next };
    notifyListeners({ isMaximized: next });
    return next;
  }

  async function close(): Promise<void> {
    await safeInvokeWindow("close", "close", undefined);
  }

  async function startDragging(): Promise<void> {
    await safeInvokeWindow("startDragging", "start_dragging", undefined);
  }

  const refreshWindowMetrics = () => {
    if (!currentState.isDesktop) return;
    const seq = ++refreshSeq;
    void Promise.all([isMaximized(), isFullscreen()]).then(([max, full]) => {
      if (!listening || seq !== refreshSeq || !currentState.isDesktop) return;
      const changed = currentState.isMaximized !== max || currentState.isFullscreen !== full;
      currentState = { ...currentState, isMaximized: max, isFullscreen: full };
      if (changed || !initialQueried) {
        initialQueried = true;
        notifyListeners({ isMaximized: max, isFullscreen: full });
      }
    });
  };

  const scheduleRefreshWindowMetrics = () => {
    if (!listening || !currentState.isDesktop) return;
    const gen = listenGen;
    if (scheduledRefreshGen === gen) return;
    scheduledRefreshGen = gen;
    queueMicrotask(() => {
      if (scheduledRefreshGen !== gen) return;
      scheduledRefreshGen = 0;
      if (!listening || gen !== listenGen || !currentState.isDesktop) return;
      refreshWindowMetrics();
    });
  };

  function attachSharedWindowListeners() {
    if (listening || !currentState.isDesktop || stateListeners.size === 0) return;
    listening = true;
    const gen = ++listenGen;

    refreshWindowMetrics();

    const browserWin = typeof window !== "undefined" ? window : undefined;
    const browserDoc = typeof document !== "undefined" ? document : undefined;
    const attachBrowserResizeFallback = () => {
      if (listening && gen === listenGen) {
        browserWin?.addEventListener("resize", scheduleRefreshWindowMetrics);
      }
    };

    const win = resolveTauriWindow(host);
    if (typeof win?.onResized === "function") {
      try {
        void Promise.resolve(
          win.onResized(() => {
            if (listening && gen === listenGen) scheduleRefreshWindowMetrics();
          }),
        )
          .then(unlisten => {
            if (!listening || gen !== listenGen) {
              try {
                unlisten();
              } catch {
                // Ignore teardown errors.
              }
            } else {
              unlistenResize = unlisten;
            }
          })
          .catch(attachBrowserResizeFallback);
      } catch {
        attachBrowserResizeFallback();
      }
    } else {
      attachBrowserResizeFallback();
    }

    browserDoc?.addEventListener("fullscreenchange", scheduleRefreshWindowMetrics);
    browserWin?.addEventListener("focus", scheduleRefreshWindowMetrics);
  }

  function detachSharedWindowListeners() {
    if (!listening) return;
    listening = false;
    listenGen += 1;
    scheduledRefreshGen = 0;
    const browserWin = typeof window !== "undefined" ? window : undefined;
    const browserDoc = typeof document !== "undefined" ? document : undefined;
    browserWin?.removeEventListener("resize", scheduleRefreshWindowMetrics);
    browserWin?.removeEventListener("focus", scheduleRefreshWindowMetrics);
    browserDoc?.removeEventListener("fullscreenchange", scheduleRefreshWindowMetrics);
    if (unlistenResize) {
      const fn = unlistenResize;
      unlistenResize = undefined;
      try {
        fn();
      } catch {
        // Ignore teardown errors.
      }
    }
  }

  async function enableCustomTitlebar(): Promise<boolean> {
    if (!isDesktopDetected) return false;
    if (!needsHandshake) return true;
    if (handshakeStatus === "ready") return true;
    if (handshakeStatus === "failed") return false;
    if (handshakePromise) return handshakePromise;

    handshakeStatus = "pending";
    handshakePromise = (async () => {
      try {
        const invoke = resolveTauriInvoke(host);
        if (typeof invoke !== "function") {
          handshakeStatus = "failed";
          return false;
        }
        const accepted = await invoke("enable_custom_titlebar");
        if (accepted === true) {
          handshakeStatus = "ready";
          return true;
        }
        handshakeStatus = "failed";
        return false;
      } catch {
        handshakeStatus = "failed";
        return false;
      } finally {
        handshakePromise = null;
      }
    })();

    return handshakePromise;
  }

  function subscribeWindowState(listener: (patch: DesktopWindowStatePatch) => void): () => void {
    if (!currentState.isDesktop) return () => {};
    stateListeners.add(listener);

    if (needsHandshake && handshakeStatus === "idle") {
      void enableCustomTitlebar();
    }

    if (listening) {
      if (initialQueried) {
        listener({ ...currentState });
      }
    } else {
      attachSharedWindowListeners();
    }

    return () => {
      stateListeners.delete(listener);
      if (stateListeners.size === 0) {
        detachSharedWindowListeners();
      }
    };
  }

  function subscribeMenuAction(listener: (action: DesktopMenuAction) => void): () => void {
    if (!currentState.isDesktop) return () => {};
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
    get platform() {
      return currentState.platform;
    },
    get isDesktop() {
      return currentState.isDesktop;
    },
    getSnapshot() {
      return { ...currentState };
    },
    enableCustomTitlebar,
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
  options?: { enabled?: boolean },
): DesktopWindowHookState {
  const enabled = options?.enabled ?? true;
  const controller = useMemo(
    () => providedController ?? createDesktopWindowController(),
    [providedController],
  );
  const [state, setState] = useState<DesktopWindowState>(() =>
    controller.getSnapshot
      ? controller.getSnapshot()
      : {
          platform: controller.platform,
          isDesktop: controller.isDesktop,
          isMaximized: false,
          isFullscreen: false,
        },
  );
  const stateEpochRef = useRef(0);

  useEffect(() => {
    if (!enabled) return;
    const epoch = ++stateEpochRef.current;
    const snap: DesktopWindowState = controller.getSnapshot
      ? controller.getSnapshot()
      : {
          platform: controller.platform,
          isDesktop: controller.isDesktop,
          isMaximized: false,
          isFullscreen: false,
        };
    setState(snap);

    let active = true;
    const unsubscribe = controller.subscribeWindowState(patch => {
      if (!active) return;
      stateEpochRef.current += 1;
      setState(prev => ({
        platform: patch.platform ?? prev.platform,
        isDesktop: patch.isDesktop ?? prev.isDesktop,
        isMaximized: patch.isMaximized ?? prev.isMaximized,
        isFullscreen: patch.isFullscreen ?? prev.isFullscreen,
      }));
    });

    if (!controller.getSnapshot && snap.isDesktop) {
      void Promise.all([controller.isMaximized(), controller.isFullscreen()]).then(([max, full]) => {
        if (!active || stateEpochRef.current !== epoch) return;
        setState(prev => ({ ...prev, isMaximized: max, isFullscreen: full }));
      });
    }

    return () => {
      active = false;
      unsubscribe();
    };
  }, [controller, enabled]);

  const minimize = useCallback(() => controller.minimize(), [controller]);
  const toggleMaximize = useCallback(async () => {
    const myEpoch = ++stateEpochRef.current;
    const next = await controller.toggleMaximize();
    if (stateEpochRef.current <= myEpoch) {
      setState(prev => ({ ...prev, isMaximized: next }));
    }
    return next;
  }, [controller]);
  const close = useCallback(() => controller.close(), [controller]);
  const startDragging = useCallback(() => controller.startDragging(), [controller]);

  return {
    platform: state.platform,
    isDesktop: state.isDesktop,
    isMaximized: state.isMaximized,
    isFullscreen: state.isFullscreen,
    controller,
    minimize,
    toggleMaximize,
    close,
    startDragging,
  };
}
