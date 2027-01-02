import type { ReactNode } from "react";
import { IconChevronLeft, IconInspectorToggle } from "../icons";
import { Tabs } from "../primitives";

export type ContextInspectorProps = {
  tabs: readonly { id: string; label: string; icon: ReactNode; badge?: number | string }[];
  activeTab: string;
  onSelectTab: (id: string) => void;
  onClose?: () => void;
  subHeader?: { parentLabel: string; title: string; onBack: () => void };
  children: ReactNode;
};

export function ContextInspector({ tabs, activeTab, onSelectTab, onClose, subHeader, children }: ContextInspectorProps) {
  return <Tabs.Root className="context-inspector" value={activeTab} activationMode="manual" onValueChange={onSelectTab}>
    <div className="context-inspector-header">
      <Tabs.List aria-label="侧边栏">
        {tabs.map(({ id, label, icon, badge }) => (
          <Tabs.Trigger key={id} value={id} aria-label={label} title={label}
            onClick={() => { if (id !== activeTab) onSelectTab(id); }}>
            <span aria-hidden="true">{icon}</span>
            {id === activeTab && <span className="truncate">{label}</span>}
            {badge != null && <span className="context-inspector-badge">{badge}</span>}
          </Tabs.Trigger>
        ))}
      </Tabs.List>
      {onClose && <button type="button" aria-label="收起侧边栏" title="收起侧边栏" onClick={onClose}>
        <IconInspectorToggle />
      </button>}
    </div>
    {subHeader && <div className="context-inspector-back">
      <button type="button" aria-label={"返回 " + subHeader.parentLabel} onClick={subHeader.onBack}>
        <IconChevronLeft />
      </button>
      <span className="truncate">{subHeader.parentLabel}</span> / <strong>{subHeader.title}</strong>
    </div>}
    {tabs.map(({ id }) => <Tabs.Content key={id} className="context-inspector-content" value={id}>
      {id === activeTab && children}
    </Tabs.Content>)}
  </Tabs.Root>;
}
