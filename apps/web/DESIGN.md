---
name: Hitch
description: Multica + Orca 工作台，几何 H 导航栏、项目侧栏与可停靠详情，使用 Hitch Brand Kit 双主题。
colors:
  primary: "#1E4FD6"
  primary-foreground: "#FFFFFF"
  background: "#FFFFFF"
  foreground: "#2B2D30"
  rail: "#F5F5F5"
  sidebar: "#F5F5F5"
  card: "#FFFFFF"
  secondary: "#F0F0F0"
  accent: "#EEF3FD"
  hover: "#EBEBEB"
  selected: "#E6E6E6"
  muted: "#F5F5F5"
  muted-foreground: "#73757A"
  border: "#E5E5E5"
  ring: "#1E4FD6"
  destructive: "#C0392B"
typography:
  title:
    fontSize: "14px"
    fontWeight: 600
    lineHeight: 1.55
  body:
    fontFamily: "'Plus Jakarta Sans', 'Noto Sans SC', 'Inter', system-ui, -apple-system, 'PingFang SC', 'Segoe UI', 'Microsoft YaHei UI', sans-serif"
    fontSize: "13.5px"
    lineHeight: 1.5
  message:
    fontSize: "14px"
    lineHeight: 1.8
  control:
    fontSize: "13px"
    fontWeight: 500
  mono:
    fontFamily: "'JetBrains Mono', ui-monospace, 'Cascadia Code', Consolas, monospace"
    fontSize: "12px"
    lineHeight: 1.55
rounded:
  md: "0.375rem"
  lg: "0.5rem"
  rail: "8px"
  composer: "8px"
spacing:
  row: "8px"
  stack: "14px"
  panel: "24px"
  conversation: "28px"
components:
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.primary-foreground}"
    typography: "{typography.control}"
    rounded: "{rounded.md}"
    height: "2.25rem"
    padding: "0 0.75rem"
  button-secondary:
    backgroundColor: "{colors.secondary}"
    textColor: "{colors.foreground}"
  button-outline:
    backgroundColor: "{colors.card}"
    rounded: "{rounded.md}"
  button-ghost:
    rounded: "{rounded.md}"
    typography: "{typography.control}"
  button-ghost-hover:
    backgroundColor: "{colors.hover}"
    textColor: "{colors.foreground}"
  button-destructive:
    backgroundColor: "{colors.destructive}"
  input:
    backgroundColor: "{colors.background}"
    rounded: "{rounded.md}"
    padding: "0.375rem 0.625rem"
    height: "2.25rem"
  navigation-current:
    backgroundColor: "{colors.selected}"
    textColor: "{colors.foreground}"
    rounded: "{rounded.rail}"
    height: "36px"
  badge:
    rounded: "{rounded.md}"
    padding: "0 0.375rem"
  card:
    backgroundColor: "{colors.card}"
    rounded: "{rounded.lg}"
    padding: "1.125rem"
  composer:
    backgroundColor: "{colors.card}"
    rounded: "{rounded.composer}"
    padding: "6px 8px"
---
# Design System: Hitch

## Overview

Multica + Orca 布局以几何 H 标记所在的导航栏切换工作区。对话按项目收纳，右侧可查看会话上下文或任务详情。看板与审批队列共用顶栏和状态色。

## Colors

浅色工作台以纯白为画布，导航栏与侧栏共用中性浅灰，用 1px 细线分隔。正文与强调色沿用 [Hitch Brand Kit](../../docs/brand/BRAND_GUIDELINES.md) 的炭灰和钴蓝。双主题语义变量见 [index.css](src/index.css)。

| 用途 | 浅色 | 深色 |
| --- | --- | --- |
| 导航栏 / 桌面标题栏 | `#F5F5F5` | `#1B1C1F` |
| 项目侧栏 | `#F5F5F5` | `#222427` |
| 工作面 | `#FFFFFF` | `#27292C` |
| 卡片与输入区 | `#FFFFFF` | `#2B2D30` |
| 分隔线 | `#E5E5E5` | `#3A3D42` |
| 正文与 H 主体 | `#2B2D30` | `#FAF8F3` |
| 钴蓝强调色 | `#1E4FD6` | `#3B6EF5` |

H 的斜桥、主按钮和当前项指示条使用钴蓝。悬停用 `hover`，选中用 `selected`。焦点环跟随 `running`，完成状态与 Diff 新增行用 `done`，错误与删除行用 `destructive`。

## Typography

英文优先使用 Plus Jakarta Sans，中文优先使用 Noto Sans SC，代码和时间优先使用 JetBrains Mono。缺少字体时沿用系统回退栈。

### Hierarchy
- **标题**：顶栏和会话上下文标题 14px。
- **正文**：界面 13.5px，消息 14px。长回复保留换行。
- **控件**：操作文字 13px，辅助信息与等宽数据 12px。常规线性图标 16px，导航图标 19px。

## Layout

工作区占 100dvh。导航栏宽 48px，可收起的项目侧栏宽 248px，顶栏高 44px。对话主列最大宽度 860px。对话工作区宽度达到 1000px 时，会话上下文停靠在右侧，占 360px；更窄时改用抽屉。看板详情停靠宽度也是 360px。屏幕宽度不超过 1023px 时，导航移入左抽屉。

## Elevation & Depth

工作面、侧栏和输入区用底色与细线分层。输入区聚焦时边框切换到 `ring`。快速对话展开时使用 `0 6px 24px #0002` 阴影。

## Shapes

普通控件、用户消息与代码块用 6px 圆角，卡片、导航按钮与输入区用 8px 圆角。

## Components

- **导航**：项目行可折叠，会话缩进 28px。当前项用 `aria-current`，搜索框聚焦时显示底部焦点线。
- **按钮**：通常高 36px，左右各留 12px。悬停时主按钮底色降至 90% 不透明度，次按钮使用选中底色，描边和透明按钮使用悬停底色。键盘焦点用 2px 轮廓，外偏 2px。普通按钮禁用时不透明度为 50%。
- **输入**：表单输入有细边框；消息框无内边线，焦点落在整个输入区。目录与角色放在文字下方，空草稿禁用发送键并保留 65% 不透明度。错误文字就近显示在输入区上方。
- **消息**：用户气泡最多占 86%，内边距 8px 12px。助手回复中的代码另铺底色，复制按钮和语言名同排。
- **状态与卡片**：状态标签用圆点和文字说明含义。会话工具结果使用 3px 6px 内边距。

## Do's and Don'ts

### Do:
- **Do** 让输入框直接可用，目录和角色留作可选项。
- **Do** 在用户偏好减少动态效果时关闭过渡与动画。

### Don't:
- **Don't** 给每条助手回复加卡片或投影。
