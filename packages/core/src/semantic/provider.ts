import type { LlmConfig } from '../schema/config.js';
import type { SemanticJudgeId } from '../schema/semantic.js';

export interface SemanticRequest {
  judgeId: SemanticJudgeId;
  systemPrompt: string;
  userPrompt: string;
  metadata?: {
    docPaths: string[];
    changedFiles: string[];
  };
}

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface SemanticProviderResponse {
  rawText: string;
  usage?: TokenUsage;
}

export interface SemanticProvider {
  readonly name: string;
  complete(request: SemanticRequest): Promise<SemanticProviderResponse>;
}

/** Created from the selected workspace (including a staged snapshot) by the host. */
export type SemanticProviderFactory = (config: LlmConfig) => SemanticProvider;
