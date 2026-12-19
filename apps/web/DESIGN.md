---
name: Hitch
description: 雾绿侧栏按项目收纳会话，白色工作面留给对话与代码。
colors:
  primary: "#10684e"
  primary-foreground: "#fff"
  background: "#fff"
  foreground: "#182823"
  sidebar: "#f3f7f5"
  card: "#fff"
  secondary: "#eaf3ee"
  accent: "#deeee6"
  muted: "#f2f5f4"
  muted-foreground: "#596c65"
  border: "#d8e3dd"
  ring: "#23775c"
  destructive: "#b53326"
typography:
  title:
    fontSize: "18px"
    fontWeight: 600
    lineHeight: 1.55
  body:
    fontFamily: "system-ui, -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Segoe UI', 'Microsoft YaHei UI', sans-serif"
    fontSize: "14px"
    lineHeight: 1.55
  message:
    fontSize: "15px"
    lineHeight: 1.8
  control:
    fontSize: "13px"
    fontWeight: 500
  mono:
    fontFamily: "ui-monospace, Menlo, monospace"
    fontSize: "12px"
    lineHeight: 1.55
rounded:
  md: "0.375rem"
  lg: "0.5rem"
  rail: "9px"
  composer: "20px"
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
    backgroundColor: "{colors.background}"
    rounded: "{rounded.md}"
  button-ghost:
    rounded: "{rounded.md}"
    typography: "{typography.control}"
  button-ghost-hover:
    backgroundColor: "{colors.accent}"
    textColor: "{colors.foreground}"
  button-destructive:
    backgroundColor: "{colors.destructive}"
  input:
    backgroundColor: "{colors.background}"
    rounded: "{rounded.md}"
    padding: "0.375rem 0.625rem"
    height: "2.25rem"
  navigation-current:
    backgroundColor: "{colors.accent}"
    textColor: "{colors.primary}"
    rounded: "{rounded.rail}"
    height: "38px"
    padding: "0 10px"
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
    padding: "10px 12px 12px"
---
# Design System: Hitch

## Overview

**Creative North Star: "纸飞机工作台"**

折纸飞机从侧栏标记飞到开场提问，再缩成发送键。第一条消息发出后，插画和建议让位给正文，输入区留在对话底部。

左边按项目找会话，中间读写代码，右边按需查角色、工具与关联任务。项目是索引，不是开始聊天的门槛。

**Key Characteristics:**
- 雾绿侧栏与白色工作面并排。
- 用户消息靠右，助手回复直接排在工作面上。
- 待处理会话排在项目列表前面。

## Colors

浅色以偏绿的纸白衬墨字，深色沿用同一套语义变量。

### Primary
- **松绿**（primary）：发送、确认、当前导航文字与飞机主折面。深色换成薄荷绿（#86dab4），主按钮文字换深墨（#0f2920）。
- **焦点绿**（ring）：键盘轮廓；深色跟随主色。

### Secondary
- **浅叶绿**（secondary）标出我的消息与排队操作；**选中绿**（accent）标出导航悬停和选中。深色分别为 #21382e、#244336。
- **朱红**（destructive）用于错误、待审批计数和危险操作；深色为 #ff9087，危险按钮文字用 #30100e。

### Neutral
- **雾绿**（sidebar）分开历史与正文。深色侧栏（#101613）比工作面（#141a18）暗，输入区和浮层（#1b2420）略亮。
- **墨色**（foreground）排正文，灰绿（muted-foreground）排时间与提示。代码块用 muted 铺底；边界用 border，列表分隔线取其 60%。

**The 选中加重 Rule.** 侧栏悬停只换底色，当前页还用松绿文字和 600 字重区分。

## Typography

界面与对话沿用系统无衬线栈，中文回退到苹方或微软雅黑。时间、代码和属性值使用等宽栈与等宽数字。

### Hierarchy
- **标题**：面板标题 18px，顶栏标题 15px，分组标题 14px，均为 600。开场提问单独放大，行高 1.35。
- **正文**：界面 14px，消息 15px，输入 16px。长回复保留换行，行高 1.8。
- **控件**：操作文字 13px，辅助信息与等宽数据 12px。常规线性图标 16px，导航和发送图标 18px。

## Layout

工作区占 100dvh。可收起的侧栏宽 262px，品牌行与顶栏同高 62px。对话居中，最大宽度 784px，左右各留 28px；横排间距 8px，纵向分组 14px。任务与审批采用列表和详情分栏，列表占 36%，最窄 290px。

宽度达到 1200px 时，会话上下文可并排显示，宽度取 32vw 与 396px 中较小值；否则用抽屉。宽度不超过 1023px 时，导航改为左抽屉，顶栏降至 56px，对话两侧各留 14px，主要操作最小高度 44px。窄屏优先显示引擎和角色名称。宽度不超过 560px 时压缩输入区；高度不超过 540px 时收起插画和建议。

## Elevation & Depth

**The 输入区浮起 Rule.** 在对话主列中只抬高输入区；正文、列表和设置卡片靠底色与细线分层。

**Shadow Vocabulary**
- 输入区：`0 3px 8px #0f3e2707, 0 10px 32px #1337290a`。聚焦时加 3px、6% 主色的外圈和 `0 8px 28px #1337290d`。
- 快速对话：`0 4px 24px #05191020`。模态框与抽屉另有 35% 黑色遮罩。

## Shapes

普通控件用 6px 圆角，卡片 8px，侧栏行 9px。用户消息的右下角收至 4px，其余三角 16px。输入区用 20px 圆角包住圆形发送键，窄屏收至 16px。

## Components

- **导航**：项目行可折叠，会话缩进 27px。当前项用 `aria-current`，搜索框聚焦时整行描边。
- **按钮**：通常高 36px，左右各留 12px。悬停时主色与次色底分别降至 90% 和 80%；描边和透明按钮换选中绿底。键盘焦点用 2px 轮廓，外偏 2px。普通按钮禁用时不透明度为 50%。
- **输入**：表单输入有细边框；消息框无内边线，焦点落在整个输入区。目录与角色放在文字下方，空草稿禁用发送键并保留 65% 不透明度。错误文字就近显示在输入区上方。
- **消息**：用户气泡最多占 86%，内边距 10px 16px。助手回复中的代码另铺底色，复制按钮和语言名同排。
- **状态与卡片**：状态标签用圆点和文字说明含义。设置卡片留 18px 内边距，工具结果用更紧凑的 8px 内边距。

## Do's and Don'ts

### Do:
- **Do** 让输入框直接可用，目录和角色留作可选项。
- **Do** 用 140ms 切换按钮颜色、160ms 切换输入区边框和阴影，减少动态时关闭过渡与动画。

### Don't:
- **Don't** 给每条助手回复加卡片或投影。
- **Don't** 在高度不超过 540px 的窗口里让插画挤占输入空间。
