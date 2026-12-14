import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LlmConfigSchema, runBench, runChallenge, runVerify } from '@pactmd/core';
import { createProvider, OpenAICompatibleProvider } from '../src/openai-compatible.js';

const repoRoot = path.resolve(import.meta.dirname, '../../../fixtures/sample-repo');
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('CLI model adapter', () => {
  it('performs no transport work for a blocked diff and meters only explicit requests', async () => {
    const send = vi.fn(async (_url: string, _request: RequestInit) => new Response(JSON.stringify({
      choices: [{ message: { content: '{"findings":[]}' } }],
      usage: { prompt_tokens: 9, completion_tokens: 2, total_tokens: 11 },
    })));
    vi.stubGlobal('fetch', send);
    const config = LlmConfigSchema.parse({ baseUrl: 'https://models.invalid/v1/', model: 'test-model' });
    vi.stubEnv('PACTMD_LLM_BASE_URL', 'https://models.invalid/v1');
    vi.stubEnv('PACTMD_LLM_API_KEY', 'unit-test');
    const providerFactory = () => new OpenAICompatibleProvider(config);
    await runVerify({ repoRoot, customDiffs: [], persistIndex: false, providerFactory });
    expect(send).not.toHaveBeenCalled();
    const result = await runChallenge({ repoRoot, providerFactory });
    expect(send).toHaveBeenCalledTimes(2);
    for (const [url, req] of send.mock.calls) {
      expect(url).toBe('https://models.invalid/v1/chat/completions');
      expect(JSON.parse(String(req.body))).toMatchObject({ model: 'test-model', response_format: { type: 'json_object' } });
    }
    expect(result.tokenUsage?.totalTokens).toBe(22);
    expect(JSON.stringify(result)).not.toContain('unit-test');
  });
});

describe('Model transport trust boundary', () => {
  const input = { judgeId: 'spec-challenge' as const, systemPrompt: 'local', userPrompt: 'local' };
  const config = (override = {}) => LlmConfigSchema.parse(override);
  const custom = 'https://unit.invalid/gateway/v1';
  function fakeTransport() {
    vi.stubEnv('PACTMD_LLM_BASE_URL', undefined);
    vi.stubEnv('PACTMD_LLM_API_KEY', undefined);
    vi.stubEnv('PACTMD_API_KEY', 'fake-default-only');
    const send = vi.fn(async (_url: string, _req: RequestInit) =>
      new Response(JSON.stringify({ choices: [{ message: { content: '{"findings":[]}' } }] })));
    vi.stubGlobal('fetch', send);
    return send;
  }

  it('does not grant endpoint or credential selection to a project or a fixture', async () => {
    const send = fakeTransport();
    const fixturesDir = mkdtempSync(path.join(os.tmpdir(), 'pactmd-host-'));
    const dir = path.join(fixturesDir, 'sample-repo');
    try {
      mkdirSync(dir);
      writeFileSync(path.join(dir, 'README.md'), '# Review\n\nA local contract.');
      writeFileSync(path.join(dir, 'pactmd.config.yaml'), 'llm:\n  baseUrl: ' + custom);
      writeFileSync(path.join(fixturesDir, 'expected.json'), '{"version":1,"positives":[],"negatives":[]}');
      await expect(runChallenge({ repoRoot: dir, providerFactory: createProvider })).rejects.toThrow(/Untrusted/);
      await expect(runBench({ fixturesDir, providerFactory: createProvider, compare: true })).rejects.toThrow(/Untrusted/);
      expect((await runChallenge({ repoRoot: dir, context: true })).mode).toBe('context');
      writeFileSync(path.join(dir, 'pactmd.config.yaml'), 'llm:\n  apiKeyEnv: UNUSED_TEST_VARIABLE');
      await expect(runVerify({ repoRoot: dir, providerFactory: createProvider, customDiffs: [] }))
        .rejects.toThrow(/credential selection/);
      expect(send).not.toHaveBeenCalled();
    } finally {
      rmSync(fixturesDir, { recursive: true, force: true });
    }
  });

  it('pins a complete custom URL including path and never borrows the default credential', async () => {
    const send = fakeTransport();
    const normal = createProvider(config());
    await normal.complete(input);
    expect(send.mock.calls[0]?.[1].headers).toMatchObject({ Authorization: 'Bearer fake-default-only' });
    vi.stubEnv('PACTMD_LLM_BASE_URL', custom + '/');
    expect(() => createProvider(config({ baseUrl: custom + '/other' }))).toThrow(/Untrusted/);
    expect(() => createProvider(config({ apiKeyEnv: 'PACTMD_API_KEY' }))).toThrow(/credential selection/);
    const provider = createProvider(config({ baseUrl: custom }));
    expect(provider.name).not.toBe(normal.name);
    expect(provider.name).not.toContain('unit.invalid');
    await expect(provider.complete(input)).rejects.toThrow(/PACTMD_LLM_API_KEY/);
    expect(send).toHaveBeenCalledTimes(1);
    vi.stubEnv('PACTMD_LLM_API_KEY', 'fake-custom-only');
    await provider.complete(input);
    expect(send.mock.calls[1]).toMatchObject([
      custom + '/chat/completions', { redirect: 'error', headers: { Authorization: 'Bearer fake-custom-only' } },
    ]);
  });

  it.each(['http://unit.invalid/v1', 'https://user:password@unit.invalid/', 'https://unit.invalid/?value=private',
    'https://unit.invalid/#fragment', 'file:///local/path', 'not-a-url'])('rejects unsafe host configuration %s', (value) => {
    const send = fakeTransport();
    vi.stubEnv('PACTMD_LLM_BASE_URL', value);
    expect(() => createProvider(config())).toThrow();
    expect(send).not.toHaveBeenCalled();
  });

  it('allows an explicitly selected loopback service and never echoes transport text', async () => {
    const send = fakeTransport();
    vi.stubEnv('PACTMD_LLM_BASE_URL', 'http://127.0.0.1:1234/v1');
    vi.stubEnv('PACTMD_LLM_API_KEY', 'fake-local');
    const provider = createProvider(config());
    send.mockResolvedValueOnce(new Response('private body', { status: 401, statusText: 'private status' }));
    await expect(provider.complete(input)).rejects.toThrow(/^Model request failed \(HTTP 401\)\.$/);
    send.mockRejectedValueOnce(new Error('sensitive network details'));
    await expect(provider.complete(input)).rejects.toThrow(/^Model request failed\. Check/);
    send.mockResolvedValueOnce(new Response(JSON.stringify({
      choices: [{ message: { content: '{"findings":[]}' } }], usage: { prompt_tokens: 'private body' },
    })));
    expect((await provider.complete(input)).usage).toBeUndefined();
    send.mockResolvedValueOnce(new Response('private body'));
    await expect(provider.complete(input)).rejects.toThrow(/^Model service returned invalid JSON\.$/);
  });
});
