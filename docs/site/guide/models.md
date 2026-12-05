<!-- 本页刻意不含具体模型 ID 与价格，只讲接入机制与路由原则。 -->

# 模型接入

模型连接支持 OpenAI 兼容、Anthropic Messages 和 Gemini API，可接入 DeepSeek、Qwen、OpenAI 以及提供兼容端点的第三方模型服务。

## 接入方式

- 首次运行向导或 `/keys` 面板。
- `shenlan config` 命令。
- 全局或项目配置文件。
- 环境变量和 `.env` 文件。
- `shenlan connections` 命令配置命名 API 连接；CLI 验证工具调用后才允许激活。订阅登录方式暂不支持。

The setup wizard and `/keys` list include **Anthropic (Claude)**, **Google (Gemini)**, and **OpenAI** for GPT. Anthropic and Google use their official APIs to discover available models and verify tool calling before saving the selected model.

配置优先级为：真实环境变量、项目 `.env`、全局 `.env`、项目配置、全局配置。旧版 provider 配置仍可使用；命名连接保存协议、Base URL、API Key 和模型名，可在配置文件 `modelConnections` 中编辑。

## 路由原则

- 普通任务沿内置目录顺序选择；编码、推理和长上下文按能力档位选择模型。
- `quality-first` 优先能力更强的模型；`auto` 使用按任务类型路由。
- 选中的命名 API 连接固定使用其模型和端点。
- 手动锁定模型后保持粘性；遇到图片输入时可升级到视觉模型。
- 目录外的 OpenAI 兼容模型在拥有有效 Key 和端点时可以直接使用。

原生搜索优先使用当前连接支持的搜索能力；其他兼容端点可通过 `shenlan connections add --search` 指定搜索协议。模型目录和连接状态可通过 `/model` 与 `shenlan connections list` 查看。

See the [model compatibility matrix](./model-compatibility) for the bounded verification targets, reproducible commands, and explicit live PASS/FAIL/SKIP evidence. A catalogue entry does not imply a successful live check.
