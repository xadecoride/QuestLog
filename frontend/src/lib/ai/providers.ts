import type { AiProvider } from "./settings";

// Declared, not runtime-verified. Structured-output probing belongs to the
// adapter/validation atoms; the UI must not present these flags as tested.
export type AiCapabilities = {
  native_json_schema: boolean;
  tool_use: boolean;
  json_mode: boolean;
};

export const AI_MODEL_SUGGESTIONS: Record<AiProvider, readonly string[]> = {
  openai: ["gpt-4.1-mini", "gpt-4.1", "gpt-4o-mini", "o4-mini"],
  anthropic: ["claude-sonnet-4-5", "claude-opus-4-1", "claude-haiku-4-5", "claude-3-5-haiku-latest"],
  openrouter: ["openai/gpt-4.1-mini", "anthropic/claude-sonnet-4.5", "google/gemini-2.5-flash", "deepseek/deepseek-chat"],
  deepseek: ["deepseek-chat", "deepseek-reasoner"],
  moonshot: ["moonshot-v1-8k", "moonshot-v1-32k", "kimi-latest"],
  ollama: ["llama3.2", "qwen2.5", "mistral", "gemma3"],
  custom: [],
};

export function declaredCapabilities(provider: AiProvider): AiCapabilities {
  switch (provider) {
    case "openai": return { native_json_schema: true, tool_use: true, json_mode: true };
    case "anthropic": return { native_json_schema: false, tool_use: true, json_mode: false };
    case "openrouter": return { native_json_schema: false, tool_use: true, json_mode: true };
    case "deepseek": return { native_json_schema: false, tool_use: true, json_mode: true };
    case "moonshot": return { native_json_schema: false, tool_use: true, json_mode: true };
    case "ollama": return { native_json_schema: true, tool_use: true, json_mode: true };
    // Custom OpenAI-compatible endpoints: conservative profile — JSON mode only,
    // so the transport stays compatible with plain Chat Completions gateways.
    case "custom": return { native_json_schema: false, tool_use: false, json_mode: true };
  }
}
