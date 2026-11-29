/** Small opt-in live matrix. Importing this module never loads config or sends requests. */
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const MODEL_MATRIX = [
  { provider: 'deepseek', model: 'deepseek-v4-flash' },
  { provider: 'qwen', model: 'qwen-plus' },
  { provider: 'openai', model: 'gpt-5.4-mini' },
];
export const CHECKS = ['text', 'stream', 'tools'];

export function resultExitCode(statuses) {
  if (statuses.includes('FAIL')) return 1;
  return statuses.every(status => status === 'SKIP') ? 77 : 0;
}

export function resolveMatrixModel(core, config, provider, model, env = process.env) {
  if (core.resolveModelProvider(config, model) !== provider) {
    throw new Error('Provider assignment does not match matrix');
  }
  // Batch probes must not forward a generic fallback key to every provider.
  const credential = core.providerEnvVars(provider).map(name => env[name]).find(Boolean)
    || config.providerKeys?.[provider];
  if (!credential) return null;
  return { model, apiKey: credential, baseUrl: core.resolveBaseUrl(config, model), maxTokens: 2048 };
}

async function loadRuntime() {
  const core = await import('../../core/dist/index.js');
  const { runCheck } = await import('./model_compatibility_checks.mjs');
  const config = core.loadConfig(process.cwd());
  return {
    resolveModel(provider, model) {
      return resolveMatrixModel(core, config, provider, model);
    },
    runCheck,
  };
}

export async function runCompatibility(options = {}) {
  const env = options.env ?? process.env;
  const writeLine = options.writeLine ?? console.log;
  const statuses = [];
  function record(row, check, status, reason = '') {
    statuses.push(status);
    writeLine(`${row.provider}/${row.model} ${check}: ${status}${reason ? ` (${reason})` : ''}`);
  }
  let runtime;
  let setupFailed = false;
  if (env.SHENLAN_E2E_LIVE === '1') {
    try {
      runtime = await (options.loadRuntime ?? loadRuntime)();
    } catch {
      setupFailed = true;
    }
  }
  for (const row of MODEL_MATRIX) {
    if (env.SHENLAN_E2E_LIVE !== '1') {
      for (const check of CHECKS) record(row, check, 'SKIP', 'set SHENLAN_E2E_LIVE=1');
      continue;
    }
    let config;
    try {
      if (setupFailed) throw new Error('Runtime setup failed');
      config = runtime.resolveModel(row.provider, row.model);
    } catch {
      for (const check of CHECKS) record(row, check, 'FAIL', 'configuration or build unavailable');
      continue;
    }
    for (const check of CHECKS) {
      if (!config) {
        record(row, check, 'SKIP', 'no provider key configured');
        continue;
      }
      try {
        await runtime.runCheck(config, check);
        record(row, check, 'PASS');
      } catch {
        // Raw provider errors may contain credentials or request/response bodies.
        record(row, check, 'FAIL', 'request or response validation failed');
      }
    }
  }
  const count = status => statuses.filter(value => value === status).length;
  writeLine(`Model compatibility: ${count('PASS')} PASS, ${count('FAIL')} FAIL, ${count('SKIP')} SKIP`);
  const code = resultExitCode(statuses);
  if (code === 77) writeLine('SKIP: no live model checks ran');
  return code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  void runCompatibility().then(
    code => { process.exitCode = code; },
    () => { process.exitCode = 1; },
  );
}
