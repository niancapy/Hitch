import { act, fireEvent, screen, within } from "@testing-library/react";

/**
 * Ensures an Agent chat draft tab is open in the active workspace so Composer is mounted.
 */
export function openNewChatDraft(force = false) {
  if (!force && screen.queryByLabelText("消息")) return;
  const emptyCta = screen.queryByRole("button", { name: "新建 Agent 对话" });
  if (emptyCta) {
    fireEvent.click(emptyCta);
    return;
  }
  fireEvent.click(screen.getByRole("button", { name: "新建标签页" }));
  const menu = screen.getByRole("menu", { name: "新建标签页菜单" });
  fireEvent.click(within(menu).getByRole("menuitem", { name: /新建 Agent 对话/ }));
}

/**
 * Opens or focuses a thread in the active workspace, whether it is already an open tab,
 * listed in WorkspaceEmptyState's recent threads, or available in the '+' New Tab menu.
 */
export function openThreadInWorkspace(name: string | RegExp) {
  const direct = screen.queryByRole("button", { name });
  if (direct) {
    fireEvent.click(direct);
    return;
  }
  fireEvent.click(screen.getByRole("button", { name: "新建标签页" }));
  const menu = screen.getByRole("menu", { name: "新建标签页菜单" });
  fireEvent.click(within(menu).getByRole("menuitem", { name }));
}

export async function openTabHandoff() {
  fireEvent.contextMenu(document.querySelector(".ws-tab.is-active")!);
  await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "换引擎接力" })));
}
