import { readFileSync } from 'node:fs';
import { norm } from '../validators/types';

export interface FaqEntry { id: string; question: string; answer: string; keywords: string[] }

export class Faq {
  constructor(private entries: FaqEntry[]) {}

  static fromFile(file: string): Faq {
    return new Faq(JSON.parse(readFileSync(file, 'utf8')) as FaqEntry[]);
  }

  /** Keyword lookup: best entry with at least one keyword hit, or undefined. */
  lookup(query: string): FaqEntry | undefined {
    const q = ` ${norm(query).replace(/[^a-z0-9 ]+/g, ' ')} `;
    let best: { e: FaqEntry; score: number } | undefined;
    for (const e of this.entries) {
      const score = e.keywords.filter((k) => q.includes(` ${norm(k)} `) || q.includes(` ${norm(k)}`)).length;
      if (score > 0 && (!best || score > best.score)) best = { e, score };
    }
    return best?.e;
  }
}
