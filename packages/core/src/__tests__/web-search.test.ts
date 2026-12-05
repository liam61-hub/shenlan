import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { MockInstance } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { qwenSearch, dashscopeResponsesSearch, setActiveModel, qwenSearchModel, QWEN_CHAT_SEARCH_MODELS, QWEN_RESPONSES_MODELS } from '../tools/web-search.js';
import { getTool } from '../tools/index.js';
import { MODEL_CATALOG } from '../model-catalog.js';

const CONFIG_ENV_NAME = 'SHENLAN_CONFIG_DIR';
const ENV_NAMES = [
  'SHENLAN_API_KEY', 'DEEPSEEK_API_KEY', 'QWEN_API_KEY',
  'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'OPENAI_API_KEY', 'TAVILY_API_KEY',
];
const ALL_ENV_NAMES = [CONFIG_ENV_NAME, ...ENV_NAMES];
const realEnv = new Map(ALL_ENV_NAMES.map(name => [name, process.env[name]]));

describe('web_search — 原生搜索适配器（deepseek / qwen）+ Tavily fallback', () => {
  let tmp: string;
  let globalDir: string;
  let projectDir: string;
  let fetchMock: MockInstance;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'shenlan-websearch-'));
    globalDir = join(tmp, 'global');
    projectDir = join(tmp, 'proj');
    mkdirSync(globalDir, { recursive: true });
    mkdirSync(projectDir, { recursive: true });
    process.env[CONFIG_ENV_NAME] = globalDir;
    // 清除模块级活动模型注入，避免跨用例污染
    setActiveModel(null);
    vi.spyOn(process, 'cwd').mockReturnValue(projectDir);
    for (const name of ENV_NAMES) delete process.env[name];
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    for (const [name, value] of realEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(tmp, { recursive: true, force: true });
  });

  function writeGlobalConfig(patch: Record<string, unknown>): void {
    writeFileSync(join(globalDir, 'config.json'), JSON.stringify({
      model: { baseUrl: '', apiKey: '', model: 'deepseek-v4-flash', maxTokens: 8192 },
      permissions: { mode: 'default', allow: ['read', 'search'], deny: [] },
      skills: [],
      mcpServers: [],
      ...patch,
    }, null, 2), 'utf-8');
  }

  const dashscope = 'https://dashscope.aliyuncs.com/compatible-mode';
  const okJson = (json: unknown) => ({ ok: true, json: async () => json });
  const dashscopeSearchResponse = (text: string) => okJson({
    output: [
      { type: 'web_search_call', status: 'completed', action: { type: 'search', sources: [] } },
      { type: 'message', content: [{ type: 'output_text', text }] },
    ],
  });
  const deepSeekResponse = (text: string, publishedAt = '2026-12-01T12:00:00Z') => okJson({
    output: [
      {
        type: 'web_search_call',
        kind: 'search',
        status: 'completed',
        action: {
          type: 'search',
          queries: ['Jensen Huang hearing'],
          sources: [{ type: 'url', url: 'https://news.example/item', title: 'Current report', snippet: 'Published today', published_at: publishedAt }],
        },
      },
      { type: 'message', content: [{ type: 'output_text', text }] },
    ],
  });
  describe('qwenSearch（原生适配器直接测试）', () => {
    it('requests Responses with a web_search tool and a local date anchor', async () => {
      fetchMock.mockResolvedValue(dashscopeSearchResponse('杭州明天晴，28°C'));

      const result = await qwenSearch('杭州明天天气', 'sk-qwen', 'qwen-plus', dashscope);

      expect(result).toEqual({ text: '杭州明天晴，28°C' });
      expect(fetchMock).toHaveBeenCalledWith(
        `${dashscope}/v1/responses`,
        expect.objectContaining({
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer sk-qwen' },
        }),
      );
      const body = JSON.parse(String((fetchMock.mock.calls[0]![1] as { body: string }).body));
      expect(body).toMatchObject({
        model: 'qwen-plus',
        tools: [{ type: 'web_search' }],
      });
      expect(body.input).toContain('Search query: 杭州明天天气');
      const dateFormatter = new Intl.DateTimeFormat('en', { year: 'numeric', month: '2-digit', day: '2-digit' });
      const dateParts = dateFormatter.formatToParts(new Date());
      const date = ['year', 'month', 'day'].map(type => dateParts.find(part => part.type === type)?.value).join('-');
      expect(body.input).toContain(`Current local date (${dateFormatter.resolvedOptions().timeZone}): ${date}.`);
    });

    it('extracts the completed response text', async () => {
      fetchMock.mockResolvedValue(dashscopeSearchResponse('杭州多云转晴'));

      const result = await qwenSearch('杭州天气', 'sk-qwen', 'qwen-plus', dashscope);

      expect(result).toEqual({ text: '杭州多云转晴' });
    });

    it('HTTP 失败返回 error 而非抛错', async () => {
      fetchMock.mockResolvedValue({ ok: false, status: 500, text: async () => 'boom' });

      const result = await qwenSearch('q', 'sk-qwen', 'qwen-plus', dashscope);

      expect(result).toEqual({ error: 'HTTP 500: boom' });
    });

    it('空内容返回 error', async () => {
      fetchMock.mockResolvedValue(dashscopeSearchResponse(''));

      const result = await qwenSearch('q', 'sk-qwen', 'qwen-plus', dashscope);

      expect('error' in result ? result.error : '').toContain('empty');
    });

    it('超 2000 字符截断', async () => {
      fetchMock.mockResolvedValue(dashscopeSearchResponse('x'.repeat(2500)));

      const result = await qwenSearch('q', 'sk-qwen', 'qwen-plus', dashscope);

      expect(result).toEqual({ text: 'x'.repeat(2000) + '...(truncated)' });
    });
  });

  describe('dashscopeResponsesSearch（Responses API 原生适配器直接测试）', () => {
    it('请求打到 compatible-mode/v1/responses，带 Bearer、web_search 工具与模型', async () => {
      fetchMock.mockResolvedValue(okJson({
        output: [
          { type: 'reasoning', content: [{ type: 'reasoning_text', text: '思考过程' }] },
          { type: 'web_search_call', status: 'completed', action: { type: 'search', queries: ['北京天气'] } },
          { type: 'message', content: [{ type: 'output_text', text: '北京晴' }] },
        ],
      }));

      const result = await dashscopeResponsesSearch('北京天气', 'sk-qwen', 'qwen3.8-max', dashscope);

      expect(result).toEqual({ text: '北京晴' });
      expect(fetchMock).toHaveBeenCalledWith(
        `${dashscope}/v1/responses`,
        expect.objectContaining({
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer sk-qwen' },
        }),
      );
      const body = JSON.parse(String((fetchMock.mock.calls[0]![1] as { body: string }).body));
      expect(body).toMatchObject({ model: 'qwen3.8-max', tools: [{ type: 'web_search' }] });
      expect(body.input).toContain('Search query: 北京天气');
      expect(body.input).toContain('Current local date (');
    });

    it('跳过 reasoning/web_search_call，只拼接 message 文本', async () => {
      fetchMock.mockResolvedValue(okJson({
        output: [
          { type: 'reasoning', content: [{ type: 'reasoning_text', text: '不该出现' }] },
          { type: 'web_search_call', status: 'completed', action: { type: 'search', queries: ['x'] } },
          { type: 'message', content: [{ type: 'output_text', text: '杭州多云' }] },
        ],
      }));

      const result = await dashscopeResponsesSearch('q', 'sk-qwen', 'qwen3.8-max', dashscope);

      expect(result).toEqual({ text: '杭州多云' });
    });

    it('HTTP 失败返回 error 而非抛错', async () => {
      fetchMock.mockResolvedValue({ ok: false, status: 400, text: async () => 'bad model' });

      const result = await dashscopeResponsesSearch('q', 'sk-qwen', 'qwen3.8-max', dashscope);

      expect(result).toEqual({ error: 'HTTP 400: bad model' });
    });

    it('超时返回 timeout 标记（供适配器回退）', async () => {
      const timeoutErr = new Error('The operation was aborted due to timeout');
      timeoutErr.name = 'TimeoutError';
      fetchMock.mockRejectedValue(timeoutErr);

      const result = await dashscopeResponsesSearch('q', 'sk-qwen', 'qwen3.8-max', dashscope);

      expect(result).toEqual({ error: 'The operation was aborted due to timeout', timeout: true });
    });

    it('无文本内容返回 error', async () => {
      fetchMock.mockResolvedValue(okJson({ output: [{ type: 'web_search_call', status: 'completed', action: { type: 'search', queries: ['x'] } }] }));

      const result = await dashscopeResponsesSearch('q', 'sk-qwen', 'qwen3.8-max', dashscope);

      expect('error' in result ? result.error : '').toContain('no text content');
    });

    it('requires a native search call before accepting a Responses answer', async () => {
      fetchMock.mockResolvedValue(okJson({
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'Unverified answer' }] }],
      }));

      const result = await dashscopeResponsesSearch('q', 'sk-qwen', 'qwen3.8-max', dashscope);

      expect(result).toEqual({ error: 'The model did not complete a native web search.' });
    });

    it('超 2000 字符截断', async () => {
      fetchMock.mockResolvedValue(dashscopeSearchResponse('x'.repeat(2500)));

      const result = await dashscopeResponsesSearch('q', 'sk-qwen', 'qwen3.8-max', dashscope);

      expect(result).toEqual({ text: 'x'.repeat(2000) + '...(truncated)' });
    });
  });

  describe('execute 路由', () => {
    it('active Anthropic connection uses the native web search tool and formats verified source results', async () => {
      writeGlobalConfig({
        modelConnections: [{
          id: 'claude-work', name: 'Claude Work', protocol: 'anthropic',
          baseUrl: 'https://api.anthropic.com', apiKey: 'profile-secret',
          model: 'claude-sonnet-latest', maxTokens: 8192, supportsTools: true, verified: true,
          nativeSearch: 'anthropic',
        }],
        activeModelConnectionId: 'claude-work',
      });
      fetchMock.mockResolvedValue(okJson({
        content: [
          { type: 'server_tool_use', name: 'web_search', input: { query: 'recent report' } },
          { type: 'web_search_tool_result', content: [{ type: 'web_search_result', title: 'Current report', url: 'https://news.example/item' }] },
          { type: 'text', text: 'The report was published yesterday.' },
        ],
      }));

      const result = await getTool('web_search')!.execute({ query: 'recent report' });

      expect(result.isError).toBeUndefined();
      expect(result.content).toContain('The report was published yesterday.');
      expect(result.content).toContain('https://news.example/item');
      expect(String(fetchMock.mock.calls[0]![0])).toBe('https://api.anthropic.com/v1/messages');
      expect(fetchMock.mock.calls[0]![1]).toMatchObject({
        headers: { 'x-api-key': 'profile-secret', 'anthropic-version': expect.any(String) },
      });
      const body = JSON.parse(String((fetchMock.mock.calls[0]![1] as { body: string }).body));
      expect(body.model).toBe('claude-sonnet-latest');
      expect(body.tools).toEqual([{ type: 'web_search_20250305', name: 'web_search', max_uses: 5 }]);
      expect(body.messages[0].content).toContain('Resolve relative dates');
    });

    it('active Gemini connection uses native Google Search grounding', async () => {
      writeGlobalConfig({
        modelConnections: [{
          id: 'gemini', name: 'Gemini API', protocol: 'gemini',
          baseUrl: 'https://generativelanguage.googleapis.com', apiKey: 'profile-secret',
          model: 'gemini-2.5-flash', maxTokens: 8192, supportsTools: true, verified: true,
          nativeSearch: 'gemini',
        }],
        activeModelConnectionId: 'gemini',
      });
      fetchMock.mockResolvedValue(okJson({
        candidates: [{
          content: { parts: [{ text: 'The event happened yesterday.' }] },
          groundingMetadata: {
            webSearchQueries: ['recent report'],
            groundingChunks: [{ web: { uri: 'https://news.example/item', title: 'Current report' } }],
          },
        }],
      }));

      const result = await getTool('web_search')!.execute({ query: 'recent report' });

      expect(result.isError).toBeUndefined();
      expect(result.content).toContain('The event happened yesterday.');
      expect(result.content).toContain('https://news.example/item');
      expect(String(fetchMock.mock.calls[0]![0])).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent');
      expect(fetchMock.mock.calls[0]![1]).toMatchObject({ headers: { 'x-goog-api-key': 'profile-secret' } });
      const body = JSON.parse(String((fetchMock.mock.calls[0]![1] as { body: string }).body));
      expect(body.tools).toEqual([{ google_search: {} }]);
      expect(body.contents[0].parts[0].text).toContain('Current local date (');
    });

    it('active Gemini connection without grounding evidence falls back to Tavily', async () => {
      writeGlobalConfig({
        modelConnections: [{
          id: 'gemini', name: 'Gemini API', protocol: 'gemini',
          baseUrl: 'https://generativelanguage.googleapis.com', apiKey: 'profile-secret',
          model: 'gemini-2.5-flash', maxTokens: 8192, supportsTools: true, verified: true,
          nativeSearch: 'gemini',
        }],
        activeModelConnectionId: 'gemini',
        providerKeys: { tavily: 'tavily-secret' },
      });
      fetchMock
        .mockResolvedValueOnce(okJson({ candidates: [{ content: { parts: [{ text: 'Unverified model answer.' }] } }] }))
        .mockResolvedValueOnce(okJson({ results: [{ title: 'Verified report', url: 'https://news.example/item', content: 'Published yesterday.' }] }));

      const result = await getTool('web_search')!.execute({ query: 'recent report' });

      expect(result.content).toContain('Verified report');
      expect(result.content).not.toContain('Unverified model answer');
      expect(String(fetchMock.mock.calls[0]![0])).toContain('generateContent');
      expect(String(fetchMock.mock.calls[1]![0])).toBe('https://api.tavily.com/search');
      const tavilyBody = JSON.parse(String((fetchMock.mock.calls[1]![1] as { body: string }).body));
      expect(tavilyBody.api_key).toBe('tavily-secret');
    });

    it('active OpenAI Responses connection uses native web search and requires a completed search call', async () => {
      writeGlobalConfig({
        modelConnections: [{
          id: 'openai-work', name: 'OpenAI Work', protocol: 'openai-compatible',
          baseUrl: 'https://api.openai.com/v1', apiKey: 'profile-secret',
          model: 'gpt-5.1', maxTokens: 8192, supportsTools: true, verified: true,
          nativeSearch: 'openai-responses',
        }],
        activeModelConnectionId: 'openai-work',
      });
      fetchMock.mockResolvedValue(okJson({
        output: [
          { type: 'web_search_call', status: 'completed', action: { type: 'search', sources: [{ url: 'https://news.example/item', title: 'Current report' }] } },
          { type: 'message', content: [{ type: 'output_text', text: 'The event happened yesterday.' }] },
        ],
      }));

      const result = await getTool('web_search')!.execute({ query: 'recent report' });

      expect(result.content).toContain('https://news.example/item');
      expect(String(fetchMock.mock.calls[0]![0])).toBe('https://api.openai.com/v1/responses');
      const body = JSON.parse(String((fetchMock.mock.calls[0]![1] as { body: string }).body));
      expect(body.tools).toEqual([{ type: 'web_search' }]);
      expect(body.model).toBe('gpt-5.1');
    });

    it('active OpenAI model derives native search from the selected model, not the saved DeepSeek model', async () => {
      writeGlobalConfig({
        model: { baseUrl: 'https://api.deepseek.com', apiKey: '', model: 'deepseek-v4-flash', maxTokens: 8192 },
        providerKeys: { deepseek: 'deepseek-secret', openai: 'openai-secret' },
      });
      setActiveModel('gpt-5.1');
      fetchMock.mockResolvedValue(okJson({
        output: [
          { type: 'web_search_call', status: 'completed', action: { type: 'search', sources: [{ url: 'https://news.example/item', title: 'Current report' }] } },
          { type: 'message', content: [{ type: 'output_text', text: 'The event happened yesterday.' }] },
        ],
      }));

      const result = await getTool('web_search')!.execute({ query: 'recent report' });

      expect(result.content).toContain('https://news.example/item');
      expect(String(fetchMock.mock.calls[0]![0])).toBe('https://api.openai.com/v1/responses');
      expect((fetchMock.mock.calls[0]![1] as { headers: Record<string, string> }).headers.Authorization).toBe('Bearer openai-secret');
    });

    it('active Qwen Max connection uses Responses native search with the system-local date anchor', async () => {
      writeGlobalConfig({
        modelConnections: [{
          id: 'qwen-work', name: 'Qwen Work', protocol: 'openai-compatible',
          baseUrl: dashscope, apiKey: 'profile-secret', model: 'qwen3.8-max',
          maxTokens: 8192, supportsTools: true, verified: true, nativeSearch: 'qwen',
        }],
        activeModelConnectionId: 'qwen-work',
      });
      fetchMock.mockResolvedValue(dashscopeSearchResponse('The report was published yesterday.'));

      const result = await getTool('web_search')!.execute({ query: 'recent report' });

      expect(result.content).toContain('published yesterday');
      expect(String(fetchMock.mock.calls[0]![0])).toBe(`${dashscope}/v1/responses`);
      const body = JSON.parse(String((fetchMock.mock.calls[0]![1] as { body: string }).body));
      expect(body.model).toBe('qwen3.8-max');
      expect(body.tools).toEqual([{ type: 'web_search' }]);
      expect(body.input).toContain('Current local date (');
    });

    it('qwen 模型原生搜索失败时优先降级到 Tavily', async () => {
      writeGlobalConfig({
        model: { baseUrl: '', apiKey: '', model: 'qwen-plus', maxTokens: 8192 },
        providerKeys: { qwen: 'sk-qwen' },
      });
      process.env.TAVILY_API_KEY = 'tv-key';
      fetchMock
        .mockResolvedValueOnce({ ok: false, status: 500, text: async () => 'x' })
        .mockResolvedValueOnce(okJson({ results: [{ title: 'Current report', url: 'https://news.example/item', content: 'Published today' }] }));

      const tool = getTool('web_search')!;
      const result = await tool.execute({ query: '测试' });

      expect(result.isError).toBeUndefined();
      expect(result.content).toContain('Current report');
      expect(result.content).toContain('_(via Tavily fallback)_');
      const tavilyCalls = fetchMock.mock.calls.filter((c) => String(c[0]).includes('tavily'));
      expect(tavilyCalls).toHaveLength(1);
    });

    it('qwen 模型 + qwen key → 原生成功返回回答文本（qwen-max 不在搜索白名单，映射 qwen-plus）', async () => {
      writeGlobalConfig({
        model: { baseUrl: '', apiKey: '', model: 'qwen-max', maxTokens: 8192 },
        providerKeys: { qwen: 'sk-qwen' },
      });
      fetchMock.mockResolvedValue(dashscopeSearchResponse('北京今天晴'));

      const tool = getTool('web_search')!;
      const result = await tool.execute({ query: '北京天气' });

      expect(result.content).toBe('北京今天晴');
      // 端点经 resolveBaseUrl 解析为 dashscope compatible-mode，且带 /v1
      expect(String(fetchMock.mock.calls[0]![0])).toBe(`${dashscope}/v1/responses`);
      const body = JSON.parse(String((fetchMock.mock.calls[0]![1] as { body: string }).body));
      expect(body.model).toBe('qwen-plus');
    });

    it('注入 deepseek 活动模型 → 走 deepseek 适配器（配置是 qwen 也不影响）', async () => {
      writeGlobalConfig({
        model: { baseUrl: '', apiKey: '', model: 'qwen3.8-max', maxTokens: 8192 },
        providerKeys: { deepseek: 'sk-ds' },
      });
      setActiveModel('deepseek-v4-flash');
      fetchMock.mockResolvedValue(deepSeekResponse('北京晴'));

      const tool = getTool('web_search')!;
      const result = await tool.execute({ query: '北京天气' });

      expect(result.content).toContain('北京晴');
      expect(result.content).toContain('https://news.example/item');
      expect(String(fetchMock.mock.calls[0]![0])).toBe('https://api.deepseek.com/responses');
    });

    it('routes Qwen models without verified Responses search support through qwen-plus Responses', async () => {
      writeGlobalConfig({
        model: { baseUrl: '', apiKey: '', model: 'qwen3.8-max', maxTokens: 8192 },
        providerKeys: { qwen: 'sk-qwen' },
      });
      setActiveModel('qwen3.7-plus');
      fetchMock.mockResolvedValue(dashscopeSearchResponse('杭州多云'));

      const tool = getTool('web_search')!;
      const result = await tool.execute({ query: '杭州天气' });

      expect(result.content).toBe('杭州多云');
      const body = JSON.parse(String((fetchMock.mock.calls[0]![1] as { body: string }).body));
      expect(body.model).toBe('qwen-plus');
    });

    it('活动模型 qwen-turbo（实测不触发真实搜索）→ 映射 qwen-plus 执行搜索', async () => {
      writeGlobalConfig({
        model: { baseUrl: '', apiKey: '', model: 'qwen3.8-max', maxTokens: 8192 },
        providerKeys: { qwen: 'sk-qwen' },
      });
      setActiveModel('qwen-turbo');
      fetchMock.mockResolvedValue(dashscopeSearchResponse('杭州多云'));

      const tool = getTool('web_search')!;
      const result = await tool.execute({ query: '杭州天气' });

      expect(result.content).toBe('杭州多云');
      const body = JSON.parse(String((fetchMock.mock.calls[0]![1] as { body: string }).body));
      expect(body.model).toBe('qwen-plus');
    });

    it('活动模型 qwen3.8-max → 走 Responses API 用原模型搜索', async () => {
      writeGlobalConfig({
        model: { baseUrl: '', apiKey: '', model: 'qwen3.8-max', maxTokens: 8192 },
        providerKeys: { qwen: 'sk-qwen' },
      });
      setActiveModel('qwen3.8-max');
      fetchMock.mockResolvedValue(dashscopeSearchResponse('上海晴'));

      const tool = getTool('web_search')!;
      const result = await tool.execute({ query: '上海天气' });

      expect(result.content).toBe('上海晴');
      expect(String(fetchMock.mock.calls[0]![0])).toBe(`${dashscope}/v1/responses`);
      const body = JSON.parse(String((fetchMock.mock.calls[0]![1] as { body: string }).body));
      expect(body.model).toBe('qwen3.8-max');
      expect(body.tools).toEqual([{ type: 'web_search' }]);
    });

    it('未注入活动模型 + 配置 qwen3.8-max → 走 Responses API 用配置模型', async () => {
      writeGlobalConfig({
        model: { baseUrl: '', apiKey: '', model: 'qwen3.8-max', maxTokens: 8192 },
        providerKeys: { qwen: 'sk-qwen' },
      });
      fetchMock.mockResolvedValue(dashscopeSearchResponse('广州晴'));

      const tool = getTool('web_search')!;
      const result = await tool.execute({ query: '广州天气' });

      expect(result.content).toBe('广州晴');
      const body = JSON.parse(String((fetchMock.mock.calls[0]![1] as { body: string }).body));
      expect(body.model).toBe('qwen3.8-max');
    });

    it('活动模型 qwen3.7-max → 走 Responses API 用原模型搜索', async () => {
      writeGlobalConfig({
        model: { baseUrl: '', apiKey: '', model: 'qwen3.8-max', maxTokens: 8192 },
        providerKeys: { qwen: 'sk-qwen' },
      });
      setActiveModel('qwen3.7-max');
      fetchMock.mockResolvedValue(dashscopeSearchResponse('深圳晴'));

      const tool = getTool('web_search')!;
      const result = await tool.execute({ query: '深圳天气' });

      expect(result.content).toBe('深圳晴');
      const body = JSON.parse(String((fetchMock.mock.calls[0]![1] as { body: string }).body));
      expect(body.model).toBe('qwen3.7-max');
    });

    it('活动模型 deepseek-v4-pro-0813（百炼托管）→ 走 DashScope Responses API 用原模型', async () => {
      writeGlobalConfig({
        model: { baseUrl: '', apiKey: '', model: 'qwen3.8-max', maxTokens: 8192 },
        providerKeys: { bailian: 'sk-bailian', qwen: 'sk-qwen' },
      });
      setActiveModel('deepseek-v4-pro-0813');
      fetchMock.mockResolvedValue(dashscopeSearchResponse('深圳晴'));

      const tool = getTool('web_search')!;
      const result = await tool.execute({ query: '深圳天气' });

      expect(result.content).toBe('深圳晴');
      expect(String(fetchMock.mock.calls[0]![0])).toBe(`${dashscope}/v1/responses`);
      const body = JSON.parse(String((fetchMock.mock.calls[0]![1] as { body: string }).body));
      expect(body.model).toBe('deepseek-v4-pro-0813');
      expect(body.tools).toEqual([{ type: 'web_search' }]);
    });

    it('qwen3.8-max Responses API 超时 → 回退 qwen-plus Responses API 成功', async () => {
      writeGlobalConfig({
        model: { baseUrl: '', apiKey: '', model: 'qwen3.8-max', maxTokens: 8192 },
        providerKeys: { qwen: 'sk-qwen' },
      });
      setActiveModel('qwen3.8-max');
      const timeoutErr = new Error('The operation was aborted due to timeout');
      timeoutErr.name = 'TimeoutError';
      fetchMock
        .mockRejectedValueOnce(timeoutErr)
        .mockResolvedValueOnce(dashscopeSearchResponse('深圳案件已开庭'));

      const tool = getTool('web_search')!;
      const result = await tool.execute({ query: '深圳保险纠纷' });

      expect(result.content).toBe('深圳案件已开庭');
      expect(String(fetchMock.mock.calls[0]![0])).toBe(`${dashscope}/v1/responses`);
      expect(String(fetchMock.mock.calls[1]![0])).toBe(`${dashscope}/v1/responses`);
      const body = JSON.parse(String((fetchMock.mock.calls[1]![1] as { body: string }).body));
      expect(body.model).toBe('qwen-plus');
    });

    it('qwen3.8-max Responses API 非超时错误（HTTP 500）→ 不回退', async () => {
      writeGlobalConfig({
        model: { baseUrl: '', apiKey: '', model: 'qwen3.8-max', maxTokens: 8192 },
        providerKeys: { qwen: 'sk-qwen' },
      });
      setActiveModel('qwen3.8-max');
      fetchMock.mockResolvedValue({ ok: false, status: 500, text: async () => 'boom' });

      const tool = getTool('web_search')!;
      const result = await tool.execute({ query: 'q' });

      expect(result.isError).toBe(true);
      expect(result.content).toContain('qwen search error: HTTP 500');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('外部 abort → 超时不回退 qwen-plus', async () => {
      writeGlobalConfig({
        model: { baseUrl: '', apiKey: '', model: 'qwen3.8-max', maxTokens: 8192 },
        providerKeys: { qwen: 'sk-qwen' },
      });
      setActiveModel('qwen3.8-max');
      const controller = new AbortController();
      controller.abort();
      const timeoutErr = new Error('The operation was aborted due to timeout');
      timeoutErr.name = 'TimeoutError';
      fetchMock.mockRejectedValue(timeoutErr);

      const tool = getTool('web_search')!;
      const result = await tool.execute({ query: 'q' }, controller.signal);

      expect(result.isError).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('qwen 模型但无 qwen key → 走 Tavily', async () => {
      writeGlobalConfig({ model: { baseUrl: '', apiKey: '', model: 'qwen-plus', maxTokens: 8192 } });
      process.env.TAVILY_API_KEY = 'tv-key';
      fetchMock.mockResolvedValue(okJson({ results: [{ title: 'T', url: 'http://x', content: 'c' }] }));

      const tool = getTool('web_search')!;
      const result = await tool.execute({ query: '测试' });

      expect(result.isError).toBeUndefined();
      expect(result.content).toContain('_(via Tavily)_');
      const tavilyCalls = fetchMock.mock.calls.filter((c) => String(c[0]).includes('tavily'));
      expect(tavilyCalls).toHaveLength(1);
    });

    it('无原生适配器（glm）→ 走 Tavily', async () => {
      writeGlobalConfig({ model: { baseUrl: '', apiKey: '', model: 'glm-4-flash', maxTokens: 8192 } });
      process.env.TAVILY_API_KEY = 'tv-key';
      fetchMock.mockResolvedValue(okJson({ results: [{ title: 'T', url: 'http://x', content: 'c' }] }));

      const tool = getTool('web_search')!;
      const result = await tool.execute({ query: '测试' });

      expect(result.content).toContain('_(via Tavily)_');
    });

    it('openai（gpt-5.4）无 key → 文案按 provider 提示 Tavily 且不出现 DEEPSEEK_API_KEY', async () => {
      writeGlobalConfig({ model: { baseUrl: '', apiKey: '', model: 'gpt-5.4', maxTokens: 8192 } });

      const tool = getTool('web_search')!;
      const result = await tool.execute({ query: '测试' });

      expect(result.isError).toBe(true);
      expect(result.content).toContain('no native search adapter for OpenAI (gpt-5.4)');
      expect(result.content).toContain('TAVILY_API_KEY');
      expect(result.content).not.toContain('DEEPSEEK_API_KEY');
    });

    it('deepseek 模型无 key 且无 tavily → 文案含 DEEPSEEK_API_KEY（末段回归锁定）', async () => {
      writeGlobalConfig({ model: { baseUrl: '', apiKey: '', model: 'deepseek-v4-flash', maxTokens: 8192 } });

      const tool = getTool('web_search')!;
      const result = await tool.execute({ query: '测试' });

      expect(result.isError).toBe(true);
      expect(result.content).toContain('DEEPSEEK_API_KEY');
      expect(result.content).toContain('TAVILY_API_KEY');
    });

    it('无环境变量时兜底读取 providerKeys.tavily（key 统一解析）', async () => {
      writeGlobalConfig({
        model: { baseUrl: '', apiKey: '', model: 'glm-4-flash', maxTokens: 8192 },
        providerKeys: { tavily: 'tvly-cfg-key-1234' },
      });
      fetchMock.mockResolvedValue(okJson({ results: [{ title: 'T', url: 'http://x', content: 'c' }] }));

      const tool = getTool('web_search')!;
      const result = await tool.execute({ query: '测试' });

      expect(result.content).toContain('_(via Tavily)_');
      const tavilyCalls = fetchMock.mock.calls.filter((c) => String(c[0]).includes('tavily'));
      expect(tavilyCalls).toHaveLength(1);
      const body = JSON.parse(String(tavilyCalls[0]![1]!.body));
      expect(body.api_key).toBe('tvly-cfg-key-1234');
    });

    it('deepseek 原生分支回归：成功返回文本', async () => {
      writeGlobalConfig({
        model: { baseUrl: '', apiKey: '', model: 'deepseek-v4-flash', maxTokens: 8192 },
        providerKeys: { deepseek: 'sk-ds' },
      });
      fetchMock.mockResolvedValue(deepSeekResponse('北京晴'));

      const tool = getTool('web_search')!;
      const result = await tool.execute({ query: '北京天气' });

      expect(result.content).toContain('北京晴');
      expect(String(fetchMock.mock.calls[0]![0])).toBe('https://api.deepseek.com/responses');
    });

    it('active deepseek-v4-flash keeps native search first and anchors current date', async () => {
      writeGlobalConfig({
        model: { baseUrl: '', apiKey: '', model: 'deepseek-v4-flash', maxTokens: 8192 },
        providerKeys: { deepseek: 'sk-ds', tavily: 'tv-key' },
      });
      setActiveModel('deepseek-v4-flash');
      fetchMock.mockResolvedValue(deepSeekResponse('Current report'));

      const tool = getTool('web_search')!;
      const result = await tool.execute({ query: 'Jensen Huang hearing' });

      expect(result.content).toContain('Current report');
      expect(String(fetchMock.mock.calls[0]![0])).toBe('https://api.deepseek.com/responses');
      expect(fetchMock).toHaveBeenCalledOnce();
      const body = JSON.parse(String((fetchMock.mock.calls[0]![1] as { body: string }).body));
      expect(body.model).toBe('deepseek-flash');
      expect(body.tools).toEqual([{ type: 'deepseek_web_search' }]);
      expect(body.input).toContain('Jensen Huang hearing');
      const localDateFormatter = new Intl.DateTimeFormat('en', { year: 'numeric', month: '2-digit', day: '2-digit' });
      const dateParts = localDateFormatter.formatToParts(new Date());
      const currentDate = ['year', 'month', 'day'].map(type => dateParts.find(part => part.type === type)?.value).join('-');
      expect(body.input).toContain(`Current local date (${localDateFormatter.resolvedOptions().timeZone}): ${currentDate}.`);
      expect(body.input).toContain('Resolve relative dates');
    });

    it('falls back to Tavily when native DeepSeek search reports a knowledge cutoff', async () => {
      writeGlobalConfig({
        model: { baseUrl: '', apiKey: '', model: 'deepseek-v4-flash', maxTokens: 8192 },
        providerKeys: { deepseek: 'sk-ds', tavily: 'tv-key' },
      });
      setActiveModel('deepseek-v4-flash');
      fetchMock
        .mockResolvedValueOnce(deepSeekResponse('截至我的知识截止（2024年6月），没有公开确认。'))
        .mockResolvedValueOnce(okJson({ results: [{ title: 'Current report', url: 'https://news.example/item', content: 'Published today' }] }));

      const tool = getTool('web_search')!;
      const result = await tool.execute({ query: 'Jensen Huang hearing' });

      expect(String(fetchMock.mock.calls[0]![0])).toBe('https://api.deepseek.com/responses');
      expect(String(fetchMock.mock.calls[1]![0])).toBe('https://api.tavily.com/search');
      expect(result.content).toContain('Current report');
      expect(result.content).toContain('_(via Tavily fallback)_');
      expect(result.content).not.toContain('知识截止');
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('falls back to Tavily when native DeepSeek search fails', async () => {
      writeGlobalConfig({
        model: { baseUrl: '', apiKey: '', model: 'deepseek-v4-flash', maxTokens: 8192 },
        providerKeys: { deepseek: 'sk-ds', tavily: 'tv-key' },
      });
      setActiveModel('deepseek-v4-flash');
      fetchMock
        .mockResolvedValueOnce({ ok: false, status: 503, text: async () => 'temporarily unavailable' })
        .mockResolvedValueOnce(okJson({ results: [{ title: 'Current report', url: 'https://news.example/item', content: 'Published today' }] }));

      const tool = getTool('web_search')!;
      const result = await tool.execute({ query: 'Jensen Huang hearing' });

      expect(String(fetchMock.mock.calls[0]![0])).toBe('https://api.deepseek.com/responses');
      expect(String(fetchMock.mock.calls[1]![0])).toBe('https://api.tavily.com/search');
      expect(result.content).toContain('Current report');
      expect(result.content).toContain('_(via Tavily fallback)_');
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('does not return a stale native answer when the Tavily fallback fails', async () => {
      writeGlobalConfig({
        model: { baseUrl: '', apiKey: '', model: 'deepseek-v4-flash', maxTokens: 8192 },
        providerKeys: { deepseek: 'sk-ds', tavily: 'tv-key' },
      });
      setActiveModel('deepseek-v4-flash');
      fetchMock
        .mockResolvedValueOnce(deepSeekResponse('As of my knowledge cutoff, the event has not happened.'))
        .mockResolvedValueOnce({ ok: false, status: 503, text: async () => 'temporarily unavailable' });

      const result = await getTool('web_search')!.execute({ query: 'Jensen Huang hearing' });

      expect(result.isError).toBe(true);
      expect(result.content).toContain('Tavily fallback failed');
      expect(result.content).not.toContain('the event has not happened');
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('deepseek 原生失败：无 Tavily 配置时保留原错误', async () => {
      writeGlobalConfig({
        model: { baseUrl: '', apiKey: '', model: 'deepseek-v4-flash', maxTokens: 8192 },
        providerKeys: { deepseek: 'sk-ds' },
      });
      fetchMock.mockResolvedValue({ ok: false, status: 500, text: async () => 'x' });

      const tool = getTool('web_search')!;
      const result = await tool.execute({ query: '北京天气' });

      expect(result.isError).toBe(true);
      expect(result.content).toContain('DeepSeek search error: HTTP 500');
      const tavilyCalls = fetchMock.mock.calls.filter((c) => String(c[0]).includes('tavily'));
      expect(tavilyCalls).toHaveLength(0);
    });

    it('deepseek 超时后对同 query 重试一次成功', async () => {
      writeGlobalConfig({
        model: { baseUrl: '', apiKey: '', model: 'deepseek-v4-flash', maxTokens: 8192 },
        providerKeys: { deepseek: 'sk-ds' },
      });
      const timeoutErr = new Error('The operation was aborted due to timeout');
      timeoutErr.name = 'TimeoutError';
      fetchMock
        .mockRejectedValueOnce(timeoutErr)
        .mockResolvedValueOnce(deepSeekResponse('北京晴'));

      const tool = getTool('web_search')!;
      const result = await tool.execute({ query: '北京天气' });

      expect(result.content).toContain('北京晴');
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('deepseek 超时重试仍失败且无 Tavily 配置 → 报错', async () => {
      writeGlobalConfig({
        model: { baseUrl: '', apiKey: '', model: 'deepseek-v4-flash', maxTokens: 8192 },
        providerKeys: { deepseek: 'sk-ds' },
      });
      const timeoutErr = new Error('The operation was aborted due to timeout');
      timeoutErr.name = 'TimeoutError';
      fetchMock.mockRejectedValue(timeoutErr);

      const tool = getTool('web_search')!;
      const result = await tool.execute({ query: '北京天气' });

      expect(result.isError).toBe(true);
      expect(result.content).toContain('DeepSeek search error');
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const tavilyCalls = fetchMock.mock.calls.filter((c) => String(c[0]).includes('tavily'));
      expect(tavilyCalls).toHaveLength(0);
    });

    it('falls back when DeepSeek returns text without executing its native search tool', async () => {
      writeGlobalConfig({
        model: { baseUrl: '', apiKey: '', model: 'deepseek-v4-flash', maxTokens: 8192 },
        providerKeys: { deepseek: 'sk-ds', tavily: 'tv-key' },
      });
      fetchMock
        .mockResolvedValueOnce(okJson({ output: [{ type: 'message', content: [{ type: 'output_text', text: 'An unsupported unverified answer.' }] }] }))
        .mockResolvedValueOnce(okJson({ results: [{ title: 'Current report', url: 'https://news.example/item', content: 'Published today' }] }));

      const result = await getTool('web_search')!.execute({ query: 'recent event' });

      expect(result.content).toContain('Current report');
      expect(result.content).not.toContain('unsupported unverified answer');
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('无任何 key → unavailable 错误', async () => {
      writeGlobalConfig({ model: { baseUrl: '', apiKey: '', model: 'qwen-plus', maxTokens: 8192 } });

      const tool = getTool('web_search')!;
      const result = await tool.execute({ query: '测试' });

      expect(result.isError).toBe(true);
      expect(result.content).toContain('Web search unavailable');
    });
  });
});

describe('qwen 搜索白名单漂移守卫（#12）', () => {
  it('Responses search models are a subset of the qwen catalog', () => {
    const qwenCatalog = MODEL_CATALOG.filter(c => c.provider === 'qwen').map(c => c.model);
    for (const m of QWEN_RESPONSES_MODELS) {
      expect(qwenCatalog, `白名单模型 ${m} 不在目录`).toContain(m);
    }
    expect(QWEN_CHAT_SEARCH_MODELS.size).toBe(0);
  });

  it('qwenSearchModel routes every supported model through Responses', () => {
    expect(qwenSearchModel('qwen-plus')).toEqual({ model: 'qwen-plus', viaResponses: true });
    expect(qwenSearchModel('qwen3.7-plus')).toEqual({ model: 'qwen-plus', viaResponses: true });
    expect(qwenSearchModel('qwen3.8-max')).toEqual({ model: 'qwen3.8-max', viaResponses: true });
    expect(qwenSearchModel('qwen3.7-flash')).toEqual({ model: 'qwen-plus', viaResponses: true });
    expect(qwenSearchModel('qwen-vl-max')).toEqual({ model: 'qwen-plus', viaResponses: true });
  });
});
