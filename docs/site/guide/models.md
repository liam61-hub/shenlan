<!-- Intentionally excludes specific model IDs and pricing; documents connection mechanics and routing principles. -->

# Models & Routing

Shenlan supports OpenAI-compatible Responses API, Anthropic Messages API, and Gemini API — covering DeepSeek, Qwen, OpenAI, and custom compatible gateways.

## Connection Methods

- First-run setup wizard (`shenlan --setup`) or interactive `/keys` panel.
- `shenlan config` command (`set` / `get` / `unset`).
- Global (`~/.shenlan/config.json`) or project (`.shenlan/config.json`) config files.
- Environment variables and `.env` files.
- Named API connections via `shenlan connections`, verified with a live tool-calling probe before activation.

Precedence order: OS environment variables > project `.env` > global `.env` > project config > global config.

## Routing Principles

- General tasks follow the built-in catalog order; coding, reasoning, and long-context turns select higher-capability tiers.
- `quality-first` always prefers the strongest available tier; `auto` routes dynamically per turn.
- A selected named connection pins both endpoint and model.
- Manually locked models stay sticky; image inputs automatically upgrade to a confirmed vision candidate when needed.

Check live catalog entries and connection status with `/model` and `shenlan connections list`.

See the [model compatibility matrix](./model-compatibility) for bounded verification targets, reproducible commands, and explicit live PASS/FAIL/SKIP evidence.
