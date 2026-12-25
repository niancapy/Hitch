<p align="center">
  <img src="./assets/hitch_github_readme_banner_light_16x9.jpg" alt="Hitch - Multi-Agent Workbench" width="100%" />
</p>

<p align="center">
  <strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a>
</p>

# Hitch

Hitch is a workbench for coordinating agents across devices. Version 2 pairs a Rust daemon named `hitchd` with TypeScript clients. This preview includes the shared protocol, generated types and workspace skeletons. CLI subcommands are placeholders.

## Check the workspace

Use Rust 1.85+, Node.js 26+ and pnpm 12.30.1. Run these commands from the repository root.

```sh
pnpm install --frozen-lockfile
pnpm verify
cargo run -p hitchd-bin -- --version
```

## License

Licensed under the [MIT + No Capture License (MITNC-1.1)](./LICENSE) (`LicenseRef-MITNC-1.1`).

[Architecture](ARCHITECTURE.md) · [Development](AGENTS.md) · [Roadmap](ROADMAP.md) · [License](LICENSE)
