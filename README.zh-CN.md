<p align="center">
  <img src="./assets/hitch_github_readme_banner_light_16x9.jpg" alt="Hitch - 多 Agent 协作工具" width="100%" />
</p>

<p align="center">
  <a href="./README.md">English</a> · <strong>简体中文</strong>
</p>

# Hitch

Hitch 是跨设备 Agent 工作台。v2 由 Rust 守护进程 `hitchd` 和 TypeScript 客户端组成。当前预览包含共享协议、类型导出和工作区骨架，CLI 子命令暂为占位。

## 验证源码

使用 Rust 1.85+、Node.js 26+ 和 pnpm 12.30.1，在仓库根目录运行以下命令。

```sh
pnpm install --frozen-lockfile
pnpm verify
cargo run -p hitchd-bin -- --version
```

## 许可协议

本项目采用 [MIT + No Capture License (MITNC-1.1)](./LICENSE)（`LicenseRef-MITNC-1.1`）。

[架构概览](ARCHITECTURE.md) · [工程入口](AGENTS.md) · [路线图](ROADMAP.md) · [许可协议](LICENSE)
