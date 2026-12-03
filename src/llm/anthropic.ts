import Anthropic from '@anthropic-ai/sdk';
import { ANSWER_SYSTEM, answerUser, INTERPRET_SYSTEM, interpretUser, RENDER_SYSTEM, renderUser } from './prompts';
import { fromProviderJson, interpretationJsonSchema } from './schemas';
import type { AnswerRequest, InterpretRequest, LLMProvider, RenderRequest } from './types';

export class AnthropicProvider implements LLMProvider {
  readonly name = 'anthropic';
  private client = new Anthropic();
  constructor(private model = process.env.LLM_MODEL || 'claude-opus-5-5') {}

  private async text(system: string, user: string, extra: Record<string, unknown> = {}): Promise<string> {
    const res = await this.client.messages.create({
      model: this.model,
      max_tokens: 4000,
      system,
      messages: [{ role: 'user', content: user }],
      ...extra,
    } as Anthropic.MessageCreateParamsNonStreaming);
    if (res.stop_reason === 'refusal') throw new Error('refusal');
    return res.content.map((b) => (b.type === 'text' ? b.text : '')).join('').trim();
  }

  async interpretTurn(req: InterpretRequest): Promise<string> {
    // Structured outputs instead of forced tool_choice (not supported on current models).
    const raw = await this.text(INTERPRET_SYSTEM, interpretUser(req), {
      output_config: { effort: 'low', format: { type: 'json_schema', schema: interpretationJsonSchema } },
    });
    return fromProviderJson(raw);
  }

  renderQuestion(req: RenderRequest) {
    return this.text(RENDER_SYSTEM, renderUser(req), { output_config: { effort: 'low' } });
  }

  answerQuestion(req: AnswerRequest) {
    return this.text(ANSWER_SYSTEM, answerUser(req), { output_config: { effort: 'low' } });
  }
}
