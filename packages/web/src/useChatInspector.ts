import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";

export function useEditorMounted() {
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  return mounted;
}

export function useChatInspector(active: boolean, initial: string) {
  const [tab, setTab] = useState(initial);
  const [visible, setVisible] = useState(false);
  const trigger = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!active) {
      trigger.current = null;
      setVisible(false);
    } else if (!visible) trigger.current?.focus();
  }, [active, visible]);

  function show(next: string, source?: HTMLElement) {
    trigger.current = source ?? null;
    setTab(next);
    setVisible(true);
  }
  function close() { setVisible(false); }
  function onKeyDown(event: KeyboardEvent) {
    if (event.key === "Escape" && !event.defaultPrevented && !event.nativeEvent.isComposing) {
      event.preventDefault();
      close();
    }
  }
  return { tab, setTab, visible, setVisible, show, close, onKeyDown };
}
