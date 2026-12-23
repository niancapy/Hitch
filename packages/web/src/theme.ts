import { useLayoutEffect, useState } from "react";

export function useTheme() {
  const [dark, setDark] = useState(() => {
    const saved = localStorage.getItem("hitch.theme");
    return saved ? saved === "dark" : window.matchMedia("(prefers-color-scheme: dark)").matches;
  });
  useLayoutEffect(() => {
    const theme = dark ? "dark" : "light";
    document.documentElement.dataset.theme = theme;
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", dark ? "#1B1C1F" : "#F5F5F5");
    document.querySelectorAll<HTMLLinkElement>('link[rel="icon"]').forEach(icon => {
      icon.media = icon.href.endsWith("_" + theme + ".ico") ? "all" : "not all";
    });
    document.querySelector('link[rel="apple-touch-icon"]')?.setAttribute("href", "/icons/apple-touch-icon-" + theme + ".png");
  }, [dark]);
  return { dark, toggleTheme() {
    localStorage.setItem("hitch.theme", dark ? "light" : "dark");
    setDark(!dark);
  } };
}
