import { readFileSync } from 'node:fs';
import { estimateTokens } from '../doc/filters.js';
import type { RawSemanticFinding, SemanticJudgeId } from '../schema/semantic.js';
import type {
  SemanticProvider,
  SemanticProviderResponse,
  SemanticRequest,
} from './provider.js';

export interface MockReplayRule {
  judgeId: SemanticJudgeId;
  requireDocPaths?: string[];
  requireChangedFiles?: string[];
  requirePromptSubstrings?: string[];
  findings: RawSemanticFinding[];
}

export interface MockReplayFile {
  version: 1;
  rules: MockReplayRule[];
}

export type MockHandler = (request: SemanticRequest) => RawSemanticFinding[];

export class MockReplayProvider implements SemanticProvider {
  public readonly name = 'mock-replay';
  public readonly calls: SemanticRequest[] = [];
  private readonly rules: MockReplayRule[];
  private readonly customHandler?: MockHandler;

  constructor(options: { rules?: MockReplayRule[]; handler?: MockHandler } = {}) {
    this.rules = options.rules ?? [];
    this.customHandler = options.handler;
  }

  public static fromFile(filePath: string): MockReplayProvider {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as MockReplayFile;
    return new MockReplayProvider({ rules: raw.rules ?? [] });
  }

  public async complete(request: SemanticRequest): Promise<SemanticProviderResponse> {
    this.calls.push(request);

    let findings: RawSemanticFinding[];
    if (this.customHandler) {
      findings = this.customHandler(request);
    } else {
      findings = [];
      const docPaths = new Set(request.metadata?.docPaths ?? []);
      const changedFiles = new Set(request.metadata?.changedFiles ?? []);

      for (const rule of this.rules) {
        if (rule.judgeId !== request.judgeId) continue;

        if (
          rule.requireDocPaths &&
          !rule.requireDocPaths.every((p) => docPaths.has(p))
        ) {
          continue;
        }
        if (
          rule.requireChangedFiles &&
          !rule.requireChangedFiles.every((p) => changedFiles.has(p))
        ) {
          continue;
        }
        if (
          rule.requirePromptSubstrings &&
          !rule.requirePromptSubstrings.every((s) => request.userPrompt.includes(s))
        ) {
          continue;
        }

        findings.push(...rule.findings);
      }
    }

    const rawText = JSON.stringify({ findings });
    const promptTokens = estimateTokens(`${request.systemPrompt}\n${request.userPrompt}`);
    const completionTokens = estimateTokens(rawText);

    return {
      rawText,
      usage: {
        promptTokens,
        completionTokens,
        totalTokens: promptTokens + completionTokens,
      },
    };
  }
}
