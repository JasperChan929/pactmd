import { createHash } from 'node:crypto';
import { resolveService } from './model-service.js';
import type {
  LlmConfig, SemanticProvider, SemanticProviderFactory, SemanticProviderResponse, SemanticRequest,
} from '@pactmd/core';

const DEFAULT_MODEL = 'gpt-4o-mini';

interface OpenAIChatCompletionResponse {
  choices?: Array<{
    message?: {
      content?: string | null;
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
}

export class OpenAICompatibleProvider implements SemanticProvider {
  public readonly name: string;
  private readonly config: LlmConfig;
  private readonly service: ReturnType<typeof resolveService>;

  constructor(config: LlmConfig) {
    this.service = resolveService(config);
    // Separate cache entries when the host changes its endpoint, without
    // serializing a private service address into a report.
    const id = createHash('sha256').update(this.service.endpoint).digest('hex').slice(0, 16);
    this.name = `openai-compatible/${config.model ?? DEFAULT_MODEL}@${id}`;
    this.config = config;
  }

  public async complete(request: SemanticRequest): Promise<SemanticProviderResponse> {
    const { endpoint, keyName } = this.service;
    const apiKey = process.env[keyName];
    if (!apiKey?.trim()) throw new Error(`Missing ${keyName} for --llm. Use --context for local review.`);

    let response: Response;
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: this.config.model ?? DEFAULT_MODEL,
          temperature: this.config.temperature,
          max_tokens: this.config.maxTokens,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: request.systemPrompt },
            { role: 'user', content: request.userPrompt },
          ],
        }),
        signal: AbortSignal.timeout(this.config.timeoutMs),
      });
    } catch {
      throw new Error('Model request failed. Check connectivity, timeout and the trusted endpoint.');
    }

    // HTTP bodies, status text and transport errors may contain credentials,
    // source material or echoed prompts. Never copy them into diagnostics.
    if (!response.ok || response.redirected) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`Model request failed (HTTP ${response.status}).`);
    }
    let payload: OpenAIChatCompletionResponse;
    try {
      payload = await response.json() as OpenAIChatCompletionResponse;
    } catch {
      throw new Error('Model service returned invalid JSON.');
    }
    const rawText = payload?.choices?.[0]?.message?.content;
    if (typeof rawText !== 'string' || !rawText.trim()) throw new Error('LLM provider returned no review content.');
    const metering = payload.usage;
    const usage = metering && [metering.prompt_tokens, metering.completion_tokens, metering.total_tokens]
      .every((n) => n === undefined || (Number.isSafeInteger(n) && n >= 0))
      ? {
          promptTokens: metering.prompt_tokens ?? 0,
          completionTokens: metering.completion_tokens ?? 0,
          totalTokens: metering.total_tokens ?? 0,
        }
      : undefined;

    return { rawText, usage };
  }
}

export const createProvider: SemanticProviderFactory = (config) => new OpenAICompatibleProvider(config);
