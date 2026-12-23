import { useEffect, useRef, useState, type ReactNode } from "react";
import { Columns2, PanelLeft, PanelRight, Rows2, Square, X } from "lucide-react";
import { Badge, Button, Sheet } from "./primitives";

export type Layout = "single" | "right" | "down";
export type SessionTab = { id: string; label: string; status: string };

export function SessionTabs({ tabs, selected, layout, onLayout, onSelect, onClose }: {
  tabs: SessionTab[];
  selected: string;
  layout: Layout;
  onLayout: (layout: Layout) => void;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
}) {
  const active = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const reveal = () => active.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    reveal();
    window.addEventListener("resize", reveal);
    return () => window.removeEventListener("resize", reveal);
  }, [selected]);
  return <div className="row session-tabs">
    <nav className="row grow" aria-label="会话标签">
      {tabs.map(({ id, label, status }) => <div className="row session-tab" key={id} ref={selected === id ? active : null}>
        <Button title={label} aria-pressed={selected === id} onClick={() => onSelect(id)}>
          <span className="truncate">{label}</span><Badge>{status}</Badge>
        </Button>
        <Button aria-label={"关闭 " + label} onClick={() => onClose(id)}><X /></Button>
      </div>)}
    </nav>
    {([["single", "Single", Square], ["right", "Split Right", Columns2], ["down", "Split Down", Rows2]] as const)
      .map(([mode, label, Icon]) => <Button key={mode} title={label} aria-label={label}
        aria-pressed={layout === mode} onClick={() => onLayout(mode)}><Icon /></Button>)}
  </div>;
}

type WorkbenchProps = {
  rail: ReactNode;
  sidebar: ReactNode;
  topbar: ReactNode;
  children: ReactNode;
  inspector: ReactNode;
  inspectorOpen: boolean;
  onInspectorChange: (open: boolean) => void;
};

export function Workbench(props: WorkbenchProps) {
  const [compact, setCompact] = useState(() => window.matchMedia("(max-width: 1000px)").matches);
  const [collapsed, setCollapsed] = useState(false);
  const [drawer, setDrawer] = useState(false);
  useEffect(() => {
    const media = window.matchMedia("(max-width: 1000px)");
    function resize() {
      setCompact(media.matches);
      setDrawer(false);
      props.onInspectorChange(false);
    }
    media.addEventListener("change", resize);
    return () => media.removeEventListener("change", resize);
  }, [props.onInspectorChange]);

  return <div className="workbench">
    <nav className="rail" aria-label="工作台">{props.rail}</nav>
    {compact
      ? <Sheet side="left" title="对话列表" open={drawer} onOpenChange={setDrawer}>
          <nav onClick={event => {
            if ((event.target as Element).closest("button")) setDrawer(false);
          }}>{props.sidebar}</nav>
        </Sheet>
      : !collapsed && <aside className="sidebar">{props.sidebar}</aside>}
    <main>
      <header className="topbar">
        <Button aria-label="切换侧栏" aria-expanded={compact ? drawer : !collapsed}
          onClick={() => compact ? setDrawer(!drawer) : setCollapsed(!collapsed)}><PanelLeft /></Button>
        {props.topbar}
        <Button aria-label="切换检查器" aria-expanded={props.inspectorOpen}
          onClick={() => props.onInspectorChange(!props.inspectorOpen)}><PanelRight /></Button>
      </header>
      {props.children}
    </main>
    {compact
      ? <Sheet side="right" title="检查器" open={props.inspectorOpen} onOpenChange={props.onInspectorChange}>
          {props.inspector}
        </Sheet>
      : props.inspectorOpen && <aside className="inspector">{props.inspector}</aside>}
  </div>;
}
