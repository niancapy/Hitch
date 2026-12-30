---
title: Hitch 测试规范
paths:
  - "crates/**/*.rs"
  - "packages/protocol/**"
  - "**/tests/**"
  - "*.test.*"
  - "**/*.spec.*"
  - "**/Cargo.toml"
  - "**/package.json"
  - "**/tsconfig*.json"
---

# Hitch 测试规范

> **读取时机**：新增或修改测试、协议类型、生成文件及验证命令前

## 准入

在能证明行为的最低成本层先写回归用例。只撤回实现时，新测试须因目标行为失败。预期值独立写明，断言实际字段、错误或副作用。禁止用生产逻辑反算预期、空断言、只看调用次数、模拟被测实现、特判、跳过或弱化断言。性能按操作数验证，时间逻辑用可控时钟。

禁止重测语言或框架内置行为，避免用整页快照或仅判断值存在代替关键行为断言。缺集成/E2E 环境时直接说明未测范围，不用失真 Stub 凑数；序列化往返、幂等性等逻辑优先用仓库已有工具做属性测试或 Fuzzing 测边界（新增依赖先确认）。

## 并发与多工作区隔离

- 用例必须能单独运行、乱序运行，并允许多个 worktree 同时验证。监听回环地址的端口 `0`，从已绑定的监听器获取实际地址，禁止抢固定端口或先探测空闲端口再重绑。
- 使用随机临时目录，隔离 `HITCH_HOME`、Git 工作树、数据库和进程。环境变量和工作目录按子进程设置，禁止污染全局 Git 配置、用户目录或其他用例的进程状态。
- 成功与失败路径都须清理本用例的资源，分别验证任务状态与进程树退出。测试使用本机替身，禁止依赖真实凭证、生产数据、在线模型或 SSH 主机。

## 协议导出

`cargo test -p hitchd-protocol` 在临时目录用 ts-rs 生成依赖闭包，按路径排序构造 `index.ts`，初次生成到 `packages/protocol/src/generated/`，已有目录按文件名与内容校验。额外文件也会失败。修改 Rust 契约后核对并移除已废弃的生成文件，运行以下 PowerShell 命令更新，再以默认环境复查。

```powershell
$env:HITCH_UPDATE_BINDINGS = '1'
try { cargo test -p hitchd-protocol --test export } finally { Remove-Item Env:HITCH_UPDATE_BINDINGS }
cargo test -p hitchd-protocol
pnpm --filter @hitch/protocol typecheck
```

## 提交前

从根目录运行 [AGENTS.md](../../AGENTS.md) 中的 `pnpm verify`。协议变更核对生成目录差异、请求和响应 JSON，跨平台改动记录实测目标和未覆盖平台。规则头变更执行 `node scripts/rule-index.mjs write` 后重新检查。
