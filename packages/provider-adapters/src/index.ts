import { claudeCodeAdapter } from "./claude-code";
import { codexAdapter } from "./codex";
import { anthropicApiAdapter, geminiApiAdapter, ollamaAdapter, openaiApiAdapter } from "./http-apis";
import { manualAdapter, testAdapter } from "./manual-and-test";
import type { ProviderAdapter } from "./types";

export * from "./types";
export { runProcess, killTree, which } from "./process";
export { buildClaudeArgs, claudeToolList, claudeAllowedTools, classifyClaudeError, rateLimitRejectedUntil } from "./claude-code";
export { resolveCodex, classifyCodexError } from "./codex";
export { toStrictJsonSchema, strictSchemaIssues, normalizeStrictOutput } from "./strict-schema";

export function providerRegistry(opts: { enableTestProvider?: boolean } = {}): Map<string, ProviderAdapter> {
  const list: ProviderAdapter[] = [claudeCodeAdapter, codexAdapter, anthropicApiAdapter, openaiApiAdapter, geminiApiAdapter, ollamaAdapter, manualAdapter];
  if (opts.enableTestProvider) list.push(testAdapter);
  return new Map(list.map((a) => [a.key, a]));
}

export { claudeCodeAdapter, codexAdapter, anthropicApiAdapter, openaiApiAdapter, geminiApiAdapter, ollamaAdapter, manualAdapter, testAdapter };
