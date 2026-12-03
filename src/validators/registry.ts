import type { FieldNode } from '../schema/types';
import { checkHttpsUrl, hostMatches } from './url';

type Obj = Record<string, unknown>;

export interface CrossContext { container: Obj; root: Obj; field: FieldNode; args: Record<string, unknown> }
export type CrossResult = { ok: true; value?: unknown; derived?: Obj } | { ok: false; error: string };
export type CrossValidator = (value: unknown, ctx: CrossContext) => CrossResult;

export const PLATFORM_HOSTS: Record<string, string[]> = {
  instagram: ['instagram.com'],
  tiktok: ['tiktok.com'],
  youtube: ['youtube.com', 'youtu.be'],
  x: ['x.com', 'twitter.com'],
  twitch: ['twitch.tv'],
  kwai: ['kwai.com'],
};

function extractHandle(platform: string, url: URL): string | null {
  const segs = url.pathname.split('/').filter(Boolean);
  if (!segs.length) return null;
  let h = segs[0];
  if (platform === 'youtube' && ['c', 'user', 'channel'].includes(h)) h = segs[1] ?? '';
  if (['p', 'reel', 'watch', 'video', 'status', 'shorts'].includes(h.toLowerCase())) return null;
  h = h.replace(/^@/, '').toLowerCase();
  return /^[a-z0-9._-]{1,60}$/.test(h) ? `@${h}` : null;
}

export const crossValidators: Record<string, CrossValidator> = {
  /** URL must belong to the platform chosen in a sibling field; derives a normalized handle. */
  host_by_platform: (value, { container, args }) => {
    const platformField = String(args.platform_field ?? 'plataforma');
    const handleField = args.handle_field ? String(args.handle_field) : 'handle';
    const check = checkHttpsUrl(value);
    if (!check.ok) return check;
    const platform = container[platformField];
    if (typeof platform !== 'string') return { ok: true, value: check.url.toString() };
    const hosts = PLATFORM_HOSTS[platform];
    if (!hosts) return { ok: false, error: `plataforma desconhecida: ${platform}` };
    if (!hostMatches(check.url.hostname, hosts)) {
      return { ok: false, error: `esse link não é do ${platform} (use ${hosts.join(' ou ')})` };
    }
    const handle = extractHandle(platform, check.url);
    if (!handle) return { ok: false, error: `use o link do perfil, não de um post` };
    return { ok: true, value: check.url.toString(), derived: { [handleField]: handle } };
  },
  /** General https URL, optionally restricted to a host allowlist. */
  https_url: (value, { args }) => {
    const check = checkHttpsUrl(value);
    if (!check.ok) return check;
    const allowed = args.allowed_hosts as string[] | undefined;
    if (allowed?.length && !hostMatches(check.url.hostname, allowed)) {
      return { ok: false, error: `domínio não permitido; use: ${allowed.join(', ')}` };
    }
    return { ok: true, value: check.url.toString() };
  },
};

export interface CustomRuleContext { args: Record<string, unknown>; root: Obj; container: Obj }
/** Returns null when the rule holds, or the indexes of offending items ([] = the group as a whole). */
export type CustomGroupRule = (items: Obj[], ctx: CustomRuleContext) => null | { items: number[]; detail?: string };

export const customGroupRules: Record<string, CustomGroupRule> = {
  sum_equals: (items, { args }) => {
    const field = String(args.field);
    const total = Number(args.total ?? 100);
    const tol = Number(args.tolerance ?? 0.01);
    const sum = items.reduce((acc, it) => acc + (typeof it[field] === 'number' ? (it[field] as number) : 0), 0);
    return Math.abs(sum - total) <= tol ? null : { items: [], detail: `soma atual: ${Math.round(sum * 100) / 100}` };
  },
};
