import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import { ANSWER_SYSTEM, answerUser, INTERPRET_SYSTEM, interpretUser, RENDER_SYSTEM, renderUser } from './prompts';
import { fromProviderJson, interpretationJsonSchema } from './schemas';
import type { AnswerRequest, InterpretRequest, LLMProvider, RenderRequest } from './types';

export class GeminiProvider implements LLMProvider {
  readonly name = 'gemini';
  private ai: GoogleGenAI;
  // Rewriting is a light task: a faster model keeps the per-turn latency down.
  private renderModel = process.env.LLM_RENDER_MODEL || 'gemini-3.5-flash';
  constructor(private model = process.env.LLM_MODEL || 'gemini-3.8-flash') {
    this.ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  }

  private async text(system: string, user: string, json = false): Promise<string> {
    const res = await this.ai.models.generateContent({
      model: json ? this.model : this.renderModel,
      contents: user,
      config: {
        systemInstruction: system,
        // Chat latency matters more than deep reasoning here: low thinking for both calls.
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        ...(json ? { responseMimeType: 'application/json', responseJsonSchema: interpretationJsonSchema } : {}),
      },
    });
    return (res.text ?? '').trim();
  }

  async interpretTurn(req: InterpretRequest) {
    return fromProviderJson(await this.text(INTERPRET_SYSTEM, interpretUser(req), true));
  }

  renderQuestion(req: RenderRequest) {
    return this.text(RENDER_SYSTEM, renderUser(req));
  }

  answerQuestion(req: AnswerRequest) {
    return this.text(ANSWER_SYSTEM, answerUser(req));
  }
}
