# 模型接入

模型连接支持 OpenAI 兼容 Responses API、Anthropic Messages API 和 Gemini API，可接入 DeepSeek、Qwen、OpenAI 以及提供兼容端点的第三方模型服务。

## 接入方式

- 首次运行向导（`shenlan --setup`）或交互式 `/keys` 面板。
- `shenlan config` 命令（`set` / `get` / `unset`）。
- 全局（`~/.shenlan/config.json`）或项目（`.shenlan/config.json`）配置文件。
- 环境变量和 `.env` 文件。
- `shenlan connections` 命令配置命名 API 连接；CLI 会在验证工具调用能力后才允许启用。

配置优先级为：系统环境变量 > 项目 `.env` > 全局 `.env` > 项目配置 > 全局配置。

## 模型与端点范围

`/model` 通常展示提供方接口返回的模型。若 API Key 只允许访问其中一部分，可通过 `providerModelAllow` 设置白名单：

例如，可运行 `shenlan config set providerModelAllow.bailian model-alpha,model-beta`，用逗号分隔允许的模型名。

自动路由（包括 `quality-first`）也会遵守白名单。留空或删除该项会恢复显示全部模型。

`/keys` 保存 API Key 后可以接着设置端点，列表中按 `e` 可再次编辑。百炼业务空间专属域名可配置到 `providerBaseUrls.qwen` 或 `providerBaseUrls.bailian`，例如 `https://<WorkspaceId>.cn-beijing.maas.aliyuncs.com/compatible-mode`。该 Key 需要归属于对应业务空间。

## 路由原则

- 普通任务沿内置目录顺序选择；编码、推理和长上下文按能力档位选择模型。
- `quality-first` 优先能力更强的模型；`auto` 按任务类型动态路由。
- 选中的命名 API 连接固定使用其模型和端点。
- 手动锁定模型后保持粘性；遇到图片输入时自动升级到已验证的视觉模型。

模型目录与命名连接状态可通过 `/model` 和 `shenlan connections list` 实时查看。

查看 [模型兼容性矩阵](/zh/guide/model-compatibility) 了解验证范围与复现命令。
