import { AnthropicProvider } from './anthropic';
import { GeminiProvider } from './gemini';
import { MockProvider } from './mock';
import type { LLMProvider } from './types';

export function createProvider(name = process.env.LLM_PROVIDER ?? 'mock'): LLMProvider {
  switch (name) {
    case 'anthropic': return new AnthropicProvider();
    case 'gemini': return new GeminiProvider();
    case 'mock': return new MockProvider();
    default: throw new Error(`LLM_PROVIDER desconhecido: ${name} (use mock | anthropic | gemini)`);
  }
}

export type { LLMProvider } from './types';
