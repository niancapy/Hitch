import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { HitchTerminalPane } from "../src";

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
