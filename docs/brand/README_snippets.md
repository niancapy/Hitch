# 快速接入代码片段

## 1. HTML Favicon（自动适配系统浅色 / 深色模式）
```html
<link rel="icon" type="image/png" sizes="32x32" href="/icons/icon-light-32x32.png" media="(prefers-color-scheme: light)">
<link rel="icon" type="image/png" sizes="32x32" href="/icons/icon-dark-32x32.png" media="(prefers-color-scheme: dark)">
<link rel="icon" href="/icons/favicon_light.ico" sizes="any" media="(prefers-color-scheme: light)">
<link rel="icon" href="/icons/favicon_dark.ico" sizes="any" media="(prefers-color-scheme: dark)">
<link rel="apple-touch-icon" sizes="180x180" href="/icons/apple-touch-icon-light.png">
```

## 2. GitHub README 顶部横幅
```html
<p align="center">
  <img src="./assets/hitch_github_readme_banner_light_16x9.jpg" alt="Hitch - 多 Agent 协作工具" width="100%" />
</p>
```
