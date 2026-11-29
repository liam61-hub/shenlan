#!/usr/bin/env node
/**
 * Opt-in image-content acceptance probe for qwen-vl-max.
 * Sends an image_url part containing a 1x1 transparent PNG and requires a
 * successful HTTP response and nonempty text. This does not assess recognition
 * accuracy. Requires SHENLAN_E2E_LIVE=1 and a configured Qwen key.
 * Exit codes: 0=PASS, 77=SKIP, other=FAIL; never label an unrun probe PASS.
 * Usage: SHENLAN_E2E_LIVE=1 node packages/cli/e2e/vision_e2e.mjs
 */
import { loadConfig, resolveApiKey, resolveBaseUrl, detectProvider, chat } from '../../core/dist/index.js';

const SKIP = 77;

// SKIP 原因会被 run_e2e.py 抓进汇总行，所以 `SKIP:` 后面保持一行短语
if (process.env.SHENLAN_E2E_LIVE !== '1') {
  console.log('SKIP: live test not enabled (set SHENLAN_E2E_LIVE=1)');
  console.log('  本脚本打真端点、消耗真实 token，故默认不跑');
  process.exit(SKIP);
}

const model = 'qwen-vl-max';
const config = loadConfig(process.cwd());
const provider = detectProvider(model);
const apiKey = resolveApiKey(config, provider);
if (!apiKey) {
  console.log('SKIP: no qwen key configured');
  console.log('  需 providerKeys.qwen（~/.shenlan/config.json）或 QWEN_API_KEY');
  process.exit(SKIP);
}

// 1x1 透明 PNG（与 view-image.test.ts 同款）
const dataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const messages = [
  { role: 'system', content: 'You are a vision test bot.' },
  {
    role: 'user',
    content: [
      { type: 'text', text: '描述这张图（1x1 透明像素 PNG）' },
      { type: 'image_url', image_url: { url: dataUrl } },
    ],
  },
];

try {
  const resp = await chat(
    { ...config.model, baseUrl: resolveBaseUrl(config, model), model, apiKey, maxTokens: 128 },
    messages,
  );
  const text = resp.choices?.[0]?.message?.content?.trim() || '';
  console.log('HTTP request accepted');
  console.log('response characters:', text.length);
  if (!text) {
    console.error('FAIL: empty response — 模型未返回描述（图片可能未被识别）');
    process.exit(1);
  }
  console.log('PASS: qwen-vl-max accepted image_url input and returned nonempty text');
} catch {
  console.error('FAIL: vision request or response validation failed');
  process.exit(1);
}
