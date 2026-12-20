# 快速开始

## 分发方式与环境要求

公开预览版通过 [GitHub 源码仓库](https://github.com/liam61-hub/shenlan) 分发（暂未发布公共 npm 包）。需要安装 Git、Node.js 22+ 与 npm，并准备自己的模型 API Key。

## 从源码安装

在 macOS、Linux 或 Windows PowerShell 中执行：

```bash
git clone https://github.com/liam61-hub/shenlan.git
cd shenlan
npm ci
npm run build
npm link --workspace @shenlan/cli
shenlan --version
shenlan --help
```

`npm link` 会将全局 `shenlan` 命令链接到当前源码目录，请保留该目录及 `node_modules`。

## 升级

源码版在原目录运行 `git pull --ff-only`、`npm ci`、`npm run build` 和 `npm link --workspace @shenlan/cli`。会话中的 `/update` 用于查询 npm 更新。

通过授权私有 npm 源全局安装的深蓝，可以运行 `shenlan update`，有新版时自动安装并核对版本。命令使用 npm 的全局配置和认证。旧版本可在配置私有源后运行 `npm install -g @shenlan/cli@latest`。

## 首次运行

1. 进入你要工作的本地项目目录并运行 `shenlan`。
2. 根据引导或执行 `shenlan --setup` 选择模型提供方并填入你的 API Key。
3. 直接输入任务即可开始协作；按 `Shift+Tab` 可切换权限模式，默认模式会在写文件或执行命令前请求确认。
4. 只读巡检可使用：`shenlan run --readonly "读取 README.md 并总结项目功能"`；若需按 `/plan save` 落盘的计划文件执行，可运行 `shenlan run --plan .shenlan/plans/<file>.md`。
5. 工作区维护命令：运行 `shenlan cleanup` 清理编辑快照、超期回收站（默认保留 30 天）与临时引用，或使用 `shenlan trash [list|restore <id>|empty]` 列出、恢复和清空项目回收站。
