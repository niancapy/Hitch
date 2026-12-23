import { useEffect, useRef, useState } from "react";
import { Terminal, type ILink } from "@xterm/xterm";
import type { PtyResizeResult } from "@hitch/protocol";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { WebLinksAddon } from "@xterm/addon-web-links";
import "@xterm/xterm/css/xterm.css";
import "./terminal.css";

const keys = [
  ["ESC", "\x1b"], ["Tab", "\t"], ["Shift+Tab", "\x1b[Z"], ["Ctrl+C", "\x03"], ["Ctrl+D", "\x04"],
  ["↑", "\x1b[A"], ["↓", "\x1b[B"], ["←", "\x1b[D"], ["→", "\x1b[C"], ["Enter", "\r"],
] as const;

export type HitchTerminalPaneProps = {
  cols: number;
  rows: number;
  dark?: boolean;
  mobile?: boolean;
  fontFamily?: string;
  fontSize?: number;
  lineHeight?: number;
  copyOnSelect?: boolean;
  exitCode?: number | null;
  subscribe: (write: (bytes: Uint8Array) => void, size: (cols: number, rows: number) => void) => () => void;
  onInput: (data: string) => void;
  onResize: (cols: number, rows: number, takeControl: boolean) => void | Promise<PtyResizeResult | void>;
  onOpenFilePath: (path: string) => void;
  onRestart: () => void;
  onClose: () => void;
};

const light = { background: "#FFFFFF", foreground: "#1A1B1E", cursor: "#1E4FD6", selectionBackground: "#1E4FD64D" };
const dark = { background: "#1E2024", foreground: "#F1F3F5", cursor: "#3B6EF5", selectionBackground: "#3B6EF566" };

function fileLinks(term: Terminal, y: number, open: (path: string) => void) {
  const line = term.buffer.active.getLine(y - 1);
  if (!line) return [];
  // Link ranges use terminal cells, including double-width characters.
  const columns: number[] = [];
  let text = "";
  for (let x = 0; x < line.length; x++) {
    const cell = line.getCell(x)!;
    if (!cell.getWidth()) continue;
    const chars = cell.getChars() || " ";
    for (let i = 0; i < chars.length; i++) columns.push(x + 1);
    text += chars;
  }
  const links: ILink[] = [];
  const paths = /(?:^|[\s("'[])(?<path>(?:[a-z]:)?[.\p{L}\d_/@\\-]+\.[a-z\d_]+)(?=[:\s)"'\],]|$)/giu;
  for (const match of text.matchAll(paths)) {
    const path = match.groups!.path!;
    const end = match.index + match[0].length;
    links.push({
      text: path, activate: () => open(path),
      range: { start: { x: columns[end - path.length]!, y }, end: { x: columns[end - 1]!, y } },
    });
  }
  return links;
}

export function HitchTerminalPane(props: HitchTerminalPaneProps) {
  const host = useRef<HTMLDivElement>(null);
  const current = useRef(props);
  const terminal = useRef<Terminal>(null);
  const resize = useRef<(take: boolean) => void>(undefined);
  const [narrow, setNarrow] = useState(() => window.matchMedia("(max-width: 650px)").matches);
  const [copyError, setCopyError] = useState("");
  const exited = props.exitCode !== undefined;
  useEffect(() => { current.current = props; });

  useEffect(() => {
    const element = host.current!;
    const initial = current.current;
    const term = new Terminal({ cols: initial.cols, rows: initial.rows, cursorBlink: true });
    terminal.current = term;
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon());
    term.open(element);
    if (typeof WebGL2RenderingContext !== "undefined") {
      try {
        const gl = new WebglAddon();
        term.loadAddon(gl);
        gl.onContextLoss(() => gl.dispose());
      } catch (error) {
        console.warn("WebGL 不可用，使用 DOM 终端渲染", error);
      }
    }
    term.registerLinkProvider({
      provideLinks: (y, done) => done(fileLinks(term, y, path => current.current.onOpenFilePath(path))),
    });
    term.onData(data => current.current.onInput(data));
    term.onSelectionChange(async () => {
      if (!current.current.copyOnSelect || !term.hasSelection()) return;
      try {
        await navigator.clipboard.writeText(term.getSelection());
        setCopyError("");
      } catch (error) {
        setCopyError("复制失败 · " + String(error));
      }
    });

    const media = window.matchMedia("(max-width: 650px)");
    let controller = false;
    let attached = false;
    let revision = 0;
    const measure = (take: boolean) => {
      const passive = current.current.mobile || media.matches || (element.clientWidth > 0 && element.clientWidth <= 480);
      setNarrow(passive);
      if (current.current.exitCode !== undefined || (!take && (!attached || !element.clientWidth || !element.clientHeight))) return;
      if (take) controller = true;
      if (passive && !controller) return;
      const { cols, rows } = term;
      fit.fit();
      if (!take && cols === term.cols && rows === term.rows) return;
      const request = ++revision;
      current.current.onResize(term.cols, term.rows, take)?.then(result => {
        if (result && request === revision && !result.is_controller) {
          controller = false;
          term.resize(result.cols, result.rows);
        }
      });
    };
    resize.current = measure;
    const changed = () => measure(false);
    const observer = new ResizeObserver(changed);
    observer.observe(element);
    media.addEventListener("change", changed);
    const unsubscribe = initial.subscribe(bytes => term.write(bytes), (cols, rows) => {
      attached = true;
      term.resize(cols, rows);
      changed();
    });
    return () => {
      revision++;
      unsubscribe();
      observer.disconnect();
      media.removeEventListener("change", changed);
      term.dispose();
    };
  }, []);

  useEffect(() => {
    terminal.current!.options = {
      theme: props.dark ? dark : light, disableStdin: exited,
      fontFamily: props.fontFamily ?? "'JetBrains Mono', 'Cascadia Code', monospace",
      fontSize: props.fontSize ?? 13, lineHeight: props.lineHeight ?? 1.25,
    };
    resize.current!(false);
  }, [props.dark, props.fontFamily, props.fontSize, props.lineHeight, props.mobile, exited]);

  return <section className="terminal-pane" style={{ background: (props.dark ? dark : light).background }}>
    {exited ? <div className="terminal-bar" role="status">
      Exited ({props.exitCode ?? "未知"})
      <button type="button" onClick={props.onRestart}>重新启动</button>
      <button type="button" onClick={props.onClose}>关闭</button>
    </div> : <div className="terminal-bar">
      <button type="button" title="Take Viewport Control" onClick={() => resize.current!(true)}>适配本机宽度</button>
    </div>}
    {copyError && <div role="alert">{copyError}</div>}
    <div ref={host} className="terminal-screen" />
    {!exited && (props.mobile || narrow) && <div className="terminal-bar keys" aria-label="终端辅助键">
      {keys.map(([label, data]) => <button key={label} type="button"
        onMouseDown={e => e.preventDefault()} onClick={() => props.onInput(data)}>{label}</button>)}
    </div>}
  </section>;
}
