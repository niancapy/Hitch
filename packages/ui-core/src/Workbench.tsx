import { useEffect, useState, type ReactNode } from "react";
import { PanelLeft, PanelRight } from "lucide-react";
import { Button, Sheet } from "./primitives";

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
