import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  GroupChatPanel,
  type AvailableGroupBot,
  type GroupMessage,
  type GroupSummary,
} from "../src/components/GroupChatPanel";

afterEach(cleanup);

const groupsFixture: GroupSummary[] = [
  {
    group_id: "grp_oss",
    name: "开源项目群",
    description: "跨设备开源仓库维护协作",
    members: [
      { member_kind: "human", member_id: "owner", display_name: "主人" },
      {
        member_kind: "bot",
        member_id: "bot_hitch",
        display_name: "Hitch-Bot",
        bot_host_node_id: "node-win",
        muted: false,
      },
      {
        member_kind: "bot",
        member_id: "bot_cli",
        display_name: "CLI-Bot",
        bot_host_node_id: "node-linux",
        muted: false,
      },
      {
        member_kind: "bot",
        member_id: "bot_muted",
        display_name: "Muted-Bot",
        bot_host_node_id: "node-mac",
        muted: true,
      },
    ],
  },
  {
    group_id: "grp_scaffold",
    name: "脚手架维护群",
    description: "反馈与升级同步",
    members: [
      { member_kind: "human", member_id: "owner", display_name: "主人" },
      {
        member_kind: "bot",
        member_id: "bot_miya",
        display_name: "Miya",
        bot_host_node_id: "node-mac",
        muted: false,
      },
    ],
  },
];

const messagesFixture: GroupMessage[] = [
  {
    message_id: "m1",
    group_id: "grp_oss",
    sender_kind: "human",
    sender_id: "owner",
    sender_name: "主人",
    body_md: "@all 把开源仓库统一换为 Apache-2.0",
    mentions: ["all"],
    chain_depth: 0,
    origin_node_id: "node-win",
    created_at_ms: 1700000001000,
  },
  {
    message_id: "m2",
    group_id: "grp_oss",
    sender_kind: "bot",
    sender_id: "bot_cli",
    sender_name: "CLI-Bot",
    body_md: "收到，@Hitch-Bot 已开始在 Linux 节点检查依赖",
    mentions: ["bot_hitch"],
    chain_depth: 1,
    origin_node_id: "node-linux",
    created_at_ms: 1700000002000,
  },
  {
    message_id: "m3",
    group_id: "grp_oss",
    sender_kind: "system",
    sender_id: "system",
    sender_name: "系统",
    body_md: "CLI-Bot 已加入群聊",
    mentions: [],
    chain_depth: 0,
    origin_node_id: "node-linux",
    created_at_ms: 1700000003000,
  },
];

const availableBotsFixture: AvailableGroupBot[] = [
  { bot_id: "bot_hitch", name: "Hitch-Bot", host_node_id: "node-win" },
  { bot_id: "bot_cli", name: "CLI-Bot", host_node_id: "node-linux" },
  { bot_id: "bot_docs", name: "Docs-Bot", host_node_id: "node-mac" },
];

describe("GroupChatPanel", () => {
  it("renders group list, member capsules with host nodes, messages, and zero emoji", () => {
    const onSelectGroup = vi.fn();
    const { container } = render(
      <GroupChatPanel
        groups={groupsFixture}
        activeGroupId="grp_oss"
        messages={messagesFixture}
        availableBots={availableBotsFixture}
        onSelectGroup={onSelectGroup}
        onSendMessage={vi.fn()}
      />,
    );

    expect(container.textContent).toContain("开源项目群");
    expect(container.textContent).toContain("脚手架维护群");
    expect(container.textContent).toContain("Hitch-Bot");
    expect(container.textContent).toContain("node-win");
    expect(container.textContent).toContain("CLI-Bot");
    expect(container.textContent).toContain("node-linux");
    expect(container.textContent).toContain("Muted-Bot");
    expect(container.textContent).toContain("已静音");
    expect(container.textContent).toContain("把开源仓库统一换为 Apache-2.0");
    expect(container.textContent).toContain("CLI-Bot 已加入群聊");
    expect(container.textContent).toContain("接力 1");
    expect(container.textContent).not.toMatch(/\p{Extended_Pictographic}/u);

    fireEvent.click(screen.getByRole("button", { name: /脚手架维护群/ }));
    expect(onSelectGroup).toHaveBeenCalledWith("grp_scaffold");
  });

  it("opens @ mention autocomplete with @all and unmuted bots only, filters, and submits exact mentions", async () => {
    const onSendMessage = vi.fn().mockResolvedValue(undefined);
    render(
      <GroupChatPanel
        groups={groupsFixture}
        activeGroupId="grp_oss"
        messages={messagesFixture}
        onSendMessage={onSendMessage}
      />,
    );

    const textarea = screen.getByRole("textbox", { name: "群聊消息输入" }) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "@", selectionStart: 1 } });

    const menu = screen.getByRole("listbox", { name: "提及候选" });
    expect(within(menu).getByText("全体成员")).toBeTruthy();
    expect(within(menu).getByText("Hitch-Bot")).toBeTruthy();
    expect(within(menu).getByText("CLI-Bot")).toBeTruthy();
    expect(within(menu).queryByText("Muted-Bot")).toBeNull();

    // Filter to CLI-Bot and choose with keyboard Enter
    fireEvent.change(textarea, { target: { value: "@cli", selectionStart: 4 } });
    const filteredOptions = within(screen.getByRole("listbox", { name: "提及候选" })).getAllByRole("option");
    expect(filteredOptions).toHaveLength(1);
    expect(filteredOptions[0]?.textContent).toContain("CLI-Bot");

    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(textarea.value).toBe("@CLI-Bot ");
    expect(screen.queryByRole("listbox", { name: "提及候选" })).toBeNull();

    // Add @all via click selection as well
    const nextVal = `${textarea.value}和 @al`;
    fireEvent.change(textarea, { target: { value: nextVal, selectionStart: nextVal.length } });
    const allOption = within(screen.getByRole("listbox", { name: "提及候选" })).getByRole("option", {
      name: /全体成员/,
    });
    fireEvent.click(allOption);
    expect(textarea.value).toBe("@CLI-Bot 和 @all ");

    // Append message text and submit via Enter
    const finalText = `${textarea.value}请同步检查结果`;
    fireEvent.change(textarea, { target: { value: finalText, selectionStart: finalText.length } });
    await act(async () => {
      fireEvent.keyDown(textarea, { key: "Enter" });
    });

    expect(onSendMessage).toHaveBeenCalledTimes(1);
    expect(onSendMessage).toHaveBeenCalledWith({
      group_id: "grp_oss",
      body_md: "@CLI-Bot 和 @all 请同步检查结果",
      mentions: ["bot_cli", "all"],
    });
    expect(textarea.value).toBe("");
  });

  it("prevents duplicate submissions while sending and preserves draft on failure", async () => {
    let rejectSend!: (err: Error) => void;
    const pending = new Promise<void>((_, reject) => {
      rejectSend = reject;
    });
    const onSendMessage = vi.fn(() => pending);

    render(
      <GroupChatPanel
        groups={groupsFixture}
        activeGroupId="grp_oss"
        messages={[]}
        onSendMessage={onSendMessage}
      />,
    );

    const textarea = screen.getByRole("textbox", { name: "群聊消息输入" }) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "@Hitch-Bot 请跑门禁", selectionStart: 14 } });
    const sendButton = screen.getByRole("button", { name: "发送" });

    fireEvent.click(sendButton);
    fireEvent.click(sendButton);
    fireEvent.keyDown(textarea, { key: "Enter" });

    expect(onSendMessage).toHaveBeenCalledTimes(1);
    expect(sendButton.hasAttribute("disabled")).toBe(true);

    await act(async () => {
      rejectSend(new Error("mesh relay timeout"));
      try {
        await pending;
      } catch {
        // expected rejection handled by component
      }
    });

    expect(screen.getByRole("alert").textContent).toContain("mesh relay timeout");
    expect(textarea.value).toBe("@Hitch-Bot 请跑门禁");
    expect(sendButton.hasAttribute("disabled")).toBe(false);
  });

  it("supports creating a group and adding an unjoined bot member", async () => {
    const onCreateGroup = vi.fn().mockResolvedValue(undefined);
    const onAddMember = vi.fn().mockResolvedValue(undefined);

    render(
      <GroupChatPanel
        groups={groupsFixture}
        activeGroupId="grp_oss"
        messages={[]}
        availableBots={availableBotsFixture}
        onCreateGroup={onCreateGroup}
        onAddMember={onAddMember}
        onSendMessage={vi.fn()}
      />,
    );

    // Add unjoined bot (Docs-Bot)
    fireEvent.click(screen.getByRole("button", { name: /添加成员/ }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Docs-Bot/ }));
    });
    expect(onAddMember).toHaveBeenCalledWith("grp_oss", "bot_docs");

    // Create a new group
    fireEvent.click(screen.getByRole("button", { name: /新建群聊/ }));
    fireEvent.change(screen.getByLabelText("群名称"), { target: { value: "文档发布群" } });
    fireEvent.change(screen.getByLabelText("群简介"), { target: { value: "统一发布说明" } });
    fireEvent.click(screen.getByLabelText(/Docs-Bot/));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "创建群聊" }));
    });
    expect(onCreateGroup).toHaveBeenCalledWith({
      name: "文档发布群",
      description: "统一发布说明",
      bot_ids: ["bot_docs"],
    });
  });

  it("handles malformed or missing groups, members, and messages without crashing", () => {
    const { container } = render(
      <GroupChatPanel
        groups={
          [
            null,
            { group_id: "", name: "" },
            {
              group_id: "grp_bad",
              name: "容错测试群",
              members: {} as unknown as GroupSummary["members"],
            },
          ] as unknown as GroupSummary[]
        }
        activeGroupId="grp_bad"
        messages={
          [
            null,
            {
              message_id: "bad-1",
              group_id: "grp_bad",
              sender_kind: "bot",
              sender_id: "b1",
              sender_name: null,
              body_md: "安全渲染文本",
              mentions: "invalid",
            },
          ] as unknown as GroupMessage[]
        }
        availableBots={{} as unknown as AvailableGroupBot[]}
        onSendMessage={vi.fn()}
      />,
    );

    expect(container.textContent).toContain("容错测试群");
    expect(container.textContent).toContain("安全渲染文本");
    expect(container.textContent).not.toMatch(/\p{Extended_Pictographic}/u);
  });
});
