import type { Orchestrator } from '../orchestrator';
import type { BotReply } from '../orchestrator/reply';

/** Normalized input from any channel (Slack, WhatsApp, web, CLI...). */
export interface InboundMessage {
  channel: string;
  /** Stable conversation key inside the channel (e.g. Slack channel + thread). */
  conversationId: string;
  userId?: string;
  text: string;
}

/**
 * Maps channel conversations to orchestrator sessions. Channels only translate I/O;
 * nothing here knows about forms. "/novo <schema>" starts a new form in the same conversation.
 */
export class ConversationRouter {
  private sessions = new Map<string, string>();

  constructor(private orchestrator: Orchestrator, private defaultSchema: string) {}

  private key(m: InboundMessage) {
    return `${m.channel}:${m.conversationId}`;
  }

  async receive(m: InboundMessage): Promise<BotReply> {
    const cmd = m.text.trim().match(/^\/novo(?:\s+(\S+))?$/);
    const existing = this.sessions.get(this.key(m));
    if (cmd || !existing) {
      const reply = await this.orchestrator.start(cmd?.[1] ?? this.defaultSchema);
      this.sessions.set(this.key(m), reply.sessionId);
      return reply;
    }
    return this.orchestrator.handle(existing, m.text);
  }

  sessionFor(channel: string, conversationId: string) {
    return this.sessions.get(`${channel}:${conversationId}`);
  }
}
