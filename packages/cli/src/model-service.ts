import type { LlmConfig } from '@pactmd/core';

const DEFAULT_BASE = 'https://api.openai.com/v1';

function normalizeBase(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Invalid model service URL. Check the trusted base URL.');
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) ||
      url.username || url.password || /[?#\\\s]/.test(value)) {
    throw new Error('Use HTTPS or loopback HTTP for the model service. Omit credentials, query and fragment.');
  }
  return url.href.replace(/\/+$/, '');
}

/** Project and fixture files may assert a destination, never grant trust or
 * choose an arbitrary environment variable. Do not look up secrets here. */
export function resolveService(config: LlmConfig) {
  const base = normalizeBase(process.env.PACTMD_LLM_BASE_URL ?? DEFAULT_BASE);
  if (config.baseUrl !== undefined && normalizeBase(config.baseUrl) !== base) {
    throw new Error('Untrusted project model service. Check PACTMD_LLM_BASE_URL or use --context.');
  }
  const custom = base !== DEFAULT_BASE;
  const keyName = custom ? 'PACTMD_LLM_API_KEY' : 'PACTMD_API_KEY';
  if (config.apiKeyEnv !== undefined && config.apiKeyEnv !== keyName) {
    throw new Error('Project credential selection is not allowed. Omit llm.apiKeyEnv or use ' + keyName + '.');
  }
  return { endpoint: base + '/chat/completions', custom, keyName } as const;
}
