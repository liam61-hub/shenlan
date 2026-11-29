# Model compatibility evidence

This is a deliberately small verification target for the public preview. Model catalogue entries and OpenAI-compatible request formats do not establish live compatibility. Each provider/model/endpoint combination needs its own recorded run.

## Declared matrix

| Provider | Representative model | Non-streaming text | Streaming text | Tool call and result roundtrip | Live evidence, 2026-10-30 |
| --- | --- | --- | --- | --- | --- |
| DeepSeek | `deepseek-v4-flash` | Probe implemented | Probe implemented | Probe implemented | SKIP — live run not enabled |
| Qwen | `qwen-plus` | Probe implemented | Probe implemented | Probe implemented | SKIP — live run not enabled |
| OpenAI | `gpt-5.4-mini` | Probe implemented | Probe implemented | Probe implemented | SKIP — live run not enabled |
| Qwen vision | `qwen-vl-max` | Separate image-content probe | Outside this probe | Outside this probe | SKIP — live run not enabled |

The text probe requires an exact marker reply. The streaming probe requires the same marker in both token callbacks and the completed message. The tool probe requests one `compat_echo` call, validates its arguments, supplies an in-memory result with the matching call ID, and requires that result in the final reply. It never executes shell commands or edits files.

The separate vision probe sends an `image_url` part and requires a nonempty response. It verifies request acceptance and a response, not the accuracy of image recognition. Other models, native provider protocols, web search, transcription, and image-generation APIs are outside this matrix. Custom compatible endpoints remain individually unverified until tested; a gateway result does not validate the corresponding direct provider endpoint.

## Reproduce the checks

From the source checkout, build and run the live scripts without enabling network calls:

```bash
npm run build
node packages/cli/e2e/model_compatibility.mjs
node packages/cli/e2e/vision_e2e.mjs
```

Each command intentionally exits **77** and reports **SKIP** when live checks are disabled. Set `SHENLAN_E2E_LIVE` to exactly `1` only when you intend to use your configured API keys and pay for provider requests. Values such as `0` or `false` keep live checks disabled.

```bash
# macOS/Linux
SHENLAN_E2E_LIVE=1 node packages/cli/e2e/model_compatibility.mjs

# Windows PowerShell
$env:SHENLAN_E2E_LIVE = '1'
node packages/cli/e2e/model_compatibility.mjs
Remove-Item Env:SHENLAN_E2E_LIVE
```

The matrix loads normal configuration and endpoint settings, then selects provider-scoped keys: `DEEPSEEK_API_KEY`, `QWEN_API_KEY`, `OPENAI_API_KEY` (or `GPT_API_KEY`), or the corresponding `providerKeys` entry. A generic fallback is not forwarded across the whole matrix; the config loader can associate a legacy/generic key with the configured default model's provider. A model reassigned to a different provider fails configuration validation. Missing provider keys produce per-check SKIP rows; configured requests that fail produce FAIL rows. The script makes at most four requests per model (twelve total), with an output limit of 2048 tokens per request, no retries, and no fallback model. These diagnostics call the core provider directly; they do not reserve or record spend in the interactive session ledger. Stream requests time out after 30 seconds; non-streaming calls use the core's 120-second timeout. The full E2E runner also caps each script at 420 seconds.

The script prints fixed model/check names and status metadata. It omits keys, endpoints, raw errors, prompts, tool argument bodies, and model reply text. Preserve the run date, source commit, endpoint identity (without credentials), and individual rows when recording live evidence. Replace a matrix SKIP only after the corresponding live check actually passes.

## Exit codes and local evidence

| Code | Meaning |
| --- | --- |
| `0` | At least one check passed, none failed; inspect remaining SKIP rows |
| `77` | Every check skipped; no live compatibility evidence |
| `1` | At least one configured check failed, including build/configuration failures |

`npm test -- packages/cli/src/__tests__/model-compatibility.test.ts` runs the real core HTTP provider against a local mock endpoint and verifies opt-in, failure handling, fragmented tool arguments, and result aggregation. Its PASS results are local protocol evidence. They do not change any live SKIP in the table.

On macOS/Linux, `npm run test:e2e` includes these two scripts after the mock PTY drivers. Its summary retains SKIP independently from PASS. The standalone Node scripts also run on Windows.
