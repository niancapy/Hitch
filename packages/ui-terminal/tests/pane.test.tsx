import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Terminal } from "@xterm/xterm";
import {
  DEFAULT_TERMINAL_FONT_FAMILY,
  HitchTerminalPane,
  resolveTerminalFontFamily,
} from "../src";

vi.hoisted(() => vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null));

beforeEach(() => {
  vi.stubGlobal("matchMedia", () => Object.assign(new EventTarget(), {
    matches: false, addListener: vi.fn(), removeListener: vi.fn(),
  }));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("keeps a passive mobile viewport until requested, sends ANSI and preserves the screen on restyle and exit", () => {
  const unsubscribe = vi.fn();
  const subscribe = vi.fn(() => unsubscribe);
  const props = {
    mobile: true, cols: 110, rows: 31, subscribe, onInput: vi.fn(), onResize: vi.fn(),
    onRestart: vi.fn(), onClose: vi.fn(), onOpenFilePath: vi.fn(),
  };
  const view = render(<HitchTerminalPane {...props} />);
  const terminal = view.container.querySelector(".xterm");
  expect(terminal).toBeTruthy();
  expect(props.onResize).not.toHaveBeenCalled();
  const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
  for (const key of ["ESC", "Tab", "Shift+Tab", "Ctrl+C", "Ctrl+D", "↑", "↓", "←", "→", "Enter"]) click(key);
  expect(props.onInput.mock.calls.flat()).toEqual(["\x1b", "\t", "\x1b[Z", "\x03", "\x04", "\x1b[A", "\x1b[B", "\x1b[D", "\x1b[C", "\r"]);
  click("适配本机宽度");
  expect(props.onResize).toHaveBeenCalledWith(110, 31, true);
  view.rerender(<HitchTerminalPane {...props} dark fontSize={16} lineHeight={1.5} exitCode={7} />);
  expect(view.container.querySelector(".xterm")).toBe(terminal);
  expect(screen.getByRole("status").textContent).toContain("Exited (7)");
  expect(screen.queryByRole("button", { name: "ESC" })).toBeNull();
  click("重新启动");
  click("关闭");
  expect(props.onRestart).toHaveBeenCalledOnce();
  expect(props.onClose).toHaveBeenCalledOnce();
  view.unmount();
  expect(unsubscribe).toHaveBeenCalledOnce();
});

it("enables customGlyphs, allowProposedApi, and full Nerd Font fallback chain and exposes canvas context menu actions", () => {
  const captured: Terminal[] = [];
  const openSpy = vi.spyOn(Terminal.prototype, "open").mockImplementation(function (this: Terminal, el: HTMLElement) {
    captured.push(this);
    const fake = document.createElement("div");
    fake.className = "xterm";
    el.appendChild(fake);
  });
  const onCanvasContextMenu = vi.fn();

  expect(DEFAULT_TERMINAL_FONT_FAMILY).toContain('"MesloLGS NF"');
  expect(DEFAULT_TERMINAL_FONT_FAMILY).toContain('"JetBrainsMono Nerd Font"');
  expect(DEFAULT_TERMINAL_FONT_FAMILY).toContain('"Symbols Nerd Font Mono"');
  expect(DEFAULT_TERMINAL_FONT_FAMILY).toContain('"PingFang SC"');
  expect(resolveTerminalFontFamily("monospace")).toBe(DEFAULT_TERMINAL_FONT_FAMILY);
  expect(resolveTerminalFontFamily("Test Mono")).toContain("Test Mono");
  expect(resolveTerminalFontFamily("Test Mono")).toContain('"MesloLGS NF"');

  const view = render(
    <HitchTerminalPane
      cols={100}
      rows={30}
      fontFamily="monospace"
      subscribe={() => () => {}}
      onInput={vi.fn()}
      onResize={vi.fn()}
      onRestart={vi.fn()}
      onClose={vi.fn()}
      onOpenFilePath={vi.fn()}
      onCanvasContextMenu={onCanvasContextMenu}
    />,
  );

  expect(openSpy).toHaveBeenCalledOnce();
  const term = captured[0]!;
  expect(term.options.customGlyphs).toBe(true);
  expect(term.options.allowProposedApi).toBe(true);
  expect(term.options.fontFamily).toBe(DEFAULT_TERMINAL_FONT_FAMILY);

  const screenEl = view.container.querySelector(".terminal-screen") as HTMLElement;
  fireEvent.contextMenu(screenEl, { clientX: 120, clientY: 160 });
  expect(onCanvasContextMenu).toHaveBeenCalledWith(
    expect.objectContaining({
      clientX: 120,
      clientY: 160,
      hasSelection: false,
    }),
  );
});
