import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Terminal } from "@xterm/xterm";
import {
  DEFAULT_TERMINAL_FONT_FAMILY,
  HitchTerminalPane,
  resolveTerminalFontFamily,
  type PtySessionId,
  type PtySessionSummary,
  type TerminalCanvasContextMenuEvent,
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

it("P0-4 & P1-7: re-exports PtySessionId/PtySessionSummary and preserves CJK + monospace fallback for recommended Nerd Font preset", () => {
  const sampleId: PtySessionId = "pty-compat-1";
  const sampleSummary: Pick<PtySessionSummary, "pty_id"> = { pty_id: sampleId };
  expect(sampleSummary.pty_id).toBe("pty-compat-1");

  const recommendedPreset = '"MesloLGS NF", "JetBrainsMono Nerd Font", "Symbols Nerd Font Mono", monospace';
  const resolved = resolveTerminalFontFamily(recommendedPreset);
  expect(resolved).toContain('"PingFang SC"');
  expect(resolved).toContain('"Microsoft YaHei Mono"');
  expect(resolved.endsWith("monospace")).toBe(true);
  expect(resolved.indexOf('"PingFang SC"')).toBeLessThan(resolved.lastIndexOf("monospace"));
});

it("P1-3: allows native context menu on regular inputs, uses term.paste for pasteClipboard, and blocks writes when exited", async () => {
  const captured: Terminal[] = [];
  vi.spyOn(Terminal.prototype, "open").mockImplementation(function (this: Terminal, el: HTMLElement) {
    captured.push(this);
    const fake = document.createElement("div");
    fake.className = "xterm";
    const helper = document.createElement("textarea");
    helper.className = "xterm-helper-textarea";
    fake.appendChild(helper);
    const regularInput = document.createElement("input");
    regularInput.className = "external-input";
    fake.appendChild(regularInput);
    el.appendChild(fake);
  });
  const readText = vi.fn().mockResolvedValue("hello\nworld");
  vi.stubGlobal("navigator", { clipboard: { readText, writeText: vi.fn().mockResolvedValue(undefined) } });

  const onInput = vi.fn();
  const onCanvasContextMenu = vi.fn<(event: TerminalCanvasContextMenuEvent) => void>();

  const view = render(
    <HitchTerminalPane
      cols={100}
      rows={30}
      subscribe={() => () => {}}
      onInput={onInput}
      onResize={vi.fn()}
      onRestart={vi.fn()}
      onClose={vi.fn()}
      onOpenFilePath={vi.fn()}
      onCanvasContextMenu={onCanvasContextMenu}
    />,
  );

  const term = captured[0]!;
  const pasteSpy = vi.spyOn(term, "paste").mockImplementation(() => {});
  const clearSpy = vi.spyOn(term, "clear").mockImplementation(() => {});

  // Regular input inside container -> let native context menu through
  const regularInput = view.container.querySelector(".external-input") as HTMLElement;
  const nativeEvent = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 20 });
  regularInput.dispatchEvent(nativeEvent);
  expect(nativeEvent.defaultPrevented).toBe(false);
  expect(onCanvasContextMenu).not.toHaveBeenCalled();

  // xterm internal helper textarea -> custom terminal menu still opens
  const helperTextarea = view.container.querySelector(".xterm-helper-textarea") as HTMLElement;
  fireEvent.contextMenu(helperTextarea, { clientX: 50, clientY: 60 });
  expect(onCanvasContextMenu).toHaveBeenCalledTimes(1);
  const runningCtx = onCanvasContextMenu.mock.calls[0]![0];
  expect(runningCtx.exited).toBe(false);

  // Paste uses term.paste(text), not direct onInput
  await runningCtx.pasteClipboard();
  expect(pasteSpy).toHaveBeenCalledWith("hello\nworld");
  expect(onInput).not.toHaveBeenCalled();

  // Rerender as exited -> paste/clear/write must be disabled
  view.rerender(
    <HitchTerminalPane
      cols={100}
      rows={30}
      exitCode={0}
      subscribe={() => () => {}}
      onInput={onInput}
      onResize={vi.fn()}
      onRestart={vi.fn()}
      onClose={vi.fn()}
      onOpenFilePath={vi.fn()}
      onCanvasContextMenu={onCanvasContextMenu}
    />,
  );

  pasteSpy.mockClear();
  clearSpy.mockClear();
  fireEvent.contextMenu(helperTextarea, { clientX: 70, clientY: 80 });
  const exitedCtx = onCanvasContextMenu.mock.calls[1]![0];
  expect(exitedCtx.exited).toBe(true);
  await exitedCtx.pasteClipboard();
  exitedCtx.clearScreen();
  expect(pasteSpy).not.toHaveBeenCalled();
  expect(clearSpy).not.toHaveBeenCalled();
  expect(onInput).not.toHaveBeenCalled();
});
