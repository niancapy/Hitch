import type { ReactNode } from "react";
import {
  formatShortcut,
  useDesktopWindowState,
  type DesktopPlatform,
  type DesktopWindowController,
} from "../desktopWindow";
import {
  HitchLogo,
  IconClose,
  IconInspectorToggle,
  IconSearch,
  IconSidebarToggle,
  IconWindowMaximize,
  IconWindowMinimize,
  IconWindowRestore,
} from "../icons";
import { Button } from "../primitives";

export type DesktopTitleBarProps = {
  controller?: DesktopWindowController;
  platform?: DesktopPlatform;
  isMaximized?: boolean;
  isFullscreen?: boolean;
  title?: ReactNode;
  sidebarOpen?: boolean;
  sidebarColumnWidth?: number;
  onToggleSidebar?: () => void;
  inspectorOpen?: boolean;
  onToggleInspector?: () => void;
  onOpenCommandPalette?: () => void;
  commandPaletteVisible?: boolean;
  actions?: ReactNode;
  scrolled?: boolean;
  onMinimize?: () => void | Promise<void>;
  onToggleMaximize?: () => void | Promise<void | boolean>;
  onClose?: () => void | Promise<void>;
};

export function DesktopTitleBar(props: DesktopTitleBarProps) {
  const fullyControlled =
    props.platform !== undefined &&
    props.isMaximized !== undefined &&
    props.isFullscreen !== undefined &&
    Boolean(props.onMinimize && props.onToggleMaximize && props.onClose);
  const winState = useDesktopWindowState(props.controller, { enabled: !fullyControlled });
  const platform = props.platform ?? winState.platform;
  const isDesktop = platform !== "web";
  const isMac = platform === "macos";
  const showWindowControls = platform === "windows" || platform === "linux";
  const isMaximized = props.isMaximized ?? winState.isMaximized;
  const isFullscreen = props.isFullscreen ?? winState.isFullscreen;

  const sidebarShortcut = formatShortcut("B", platform);
  const commandShortcut = formatShortcut("K", platform);

  const dragRootAttr = isDesktop ? { "data-tauri-drag-region": "" } : {};
  const dragDeepAttr = isDesktop ? { "data-tauri-drag-region": "deep" } : {};
  const noDragAttr = isDesktop ? { "data-tauri-drag-region": "false" } : {};

  const alignLeftColumn = Boolean(props.sidebarOpen && props.sidebarColumnWidth);

  const handleMinimize = () => {
    if (props.onMinimize) void props.onMinimize();
    else void winState.minimize();
  };

  const handleToggleMaximize = () => {
    if (props.onToggleMaximize) void props.onToggleMaximize();
    else void winState.toggleMaximize();
  };

  const handleClose = () => {
    if (props.onClose) void props.onClose();
    else void winState.close();
  };

  return (
    <header
      className={
        isMac
          ? "desktop-titlebar desktop-titlebar-macos"
          : isDesktop
            ? "desktop-titlebar desktop-titlebar-framed"
            : "desktop-titlebar desktop-titlebar-web"
      }
      data-platform={platform}
      data-maximized={isMaximized ? "true" : "false"}
      data-fullscreen={isFullscreen ? "true" : "false"}
      data-scrolled={props.scrolled ? "true" : "false"}
      {...dragRootAttr}
    >
      <div
        className={
          alignLeftColumn
            ? "desktop-titlebar-left desktop-titlebar-left-aligned"
            : "desktop-titlebar-left"
        }
        style={alignLeftColumn ? { width: `${props.sidebarColumnWidth}px` } : undefined}
        {...dragDeepAttr}
      >
        {isMac ? (
          <>
            {props.onToggleSidebar && (
              <Button
                className="desktop-titlebar-icon-btn"
                aria-label="切换侧栏"
                title={`切换侧栏 (${sidebarShortcut})`}
                aria-expanded={props.sidebarOpen}
                onClick={props.onToggleSidebar}
                {...noDragAttr}
              >
                <IconSidebarToggle size={15} />
              </Button>
            )}
            <span className="desktop-titlebar-brand" {...dragDeepAttr}>
              <HitchLogo size={16} />
              {props.sidebarOpen && <span className="desktop-titlebar-brand-name">Hitch</span>}
            </span>
          </>
        ) : (
          <>
            {isDesktop && (
              <span className="desktop-titlebar-brand" {...dragDeepAttr}>
                <HitchLogo size={17} />
                <span className="desktop-titlebar-brand-name">Hitch</span>
              </span>
            )}
            {props.onToggleSidebar && (
              <Button
                className="desktop-titlebar-icon-btn"
                aria-label="切换侧栏"
                title={`切换侧栏 (${sidebarShortcut})`}
                aria-expanded={props.sidebarOpen}
                onClick={props.onToggleSidebar}
                {...noDragAttr}
              >
                <IconSidebarToggle size={15} />
              </Button>
            )}
          </>
        )}
      </div>

      <div className="desktop-titlebar-main" {...dragRootAttr}>
        <div className="desktop-titlebar-drag-zone" {...dragDeepAttr}>
          {props.title && <h2 className="desktop-titlebar-title truncate">{props.title}</h2>}
        </div>

        <div className="desktop-titlebar-actions" {...noDragAttr}>
          {props.commandPaletteVisible && props.onOpenCommandPalette && (
            <Button
              className="topbar-command-pill desktop-titlebar-cmd"
              aria-label="搜索或命令"
              title={`打开命令面板 (${commandShortcut})`}
              onClick={props.onOpenCommandPalette}
              {...noDragAttr}
            >
              <IconSearch size={13.5} />
              <span>搜索或命令</span>
              <kbd>{commandShortcut}</kbd>
            </Button>
          )}
          {props.actions}
          {props.onToggleInspector && (
            <Button
              className="desktop-titlebar-icon-btn"
              aria-label="切换检查器"
              title="切换检查器"
              aria-expanded={props.inspectorOpen}
              onClick={props.onToggleInspector}
              {...noDragAttr}
            >
              <IconInspectorToggle size={15} />
            </Button>
          )}
        </div>

        {showWindowControls && (
          <div
            className="desktop-window-controls"
            role="group"
            aria-label="窗口控制"
            {...noDragAttr}
          >
            <button
              type="button"
              className="desktop-win-btn desktop-win-btn-minimize"
              aria-label="最小化"
              title="最小化"
              data-tauri-drag-region="false"
              onClick={handleMinimize}
            >
              <IconWindowMinimize size={14} />
            </button>
            <button
              type="button"
              className="desktop-win-btn desktop-win-btn-maximize"
              aria-label={isMaximized ? "还原窗口" : "最大化"}
              title={isMaximized ? "还原窗口" : "最大化"}
              aria-pressed={isMaximized}
              data-tauri-drag-region="false"
              onClick={handleToggleMaximize}
            >
              {isMaximized ? <IconWindowRestore size={14} /> : <IconWindowMaximize size={14} />}
            </button>
            <button
              type="button"
              className="desktop-win-btn desktop-win-btn-close"
              aria-label="关闭窗口"
              title="关闭窗口"
              data-tauri-drag-region="false"
              onClick={handleClose}
            >
              <IconClose size={14} />
            </button>
          </div>
        )}
      </div>
    </header>
  );
}
