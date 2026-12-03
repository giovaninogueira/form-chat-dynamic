export type UrlCheck = { ok: true; url: URL } | { ok: false; error: string };

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

/** https only; rejects IPs, localhost and single-label hosts. Bare "dominio.com/x" gets https:// prefixed. */
export function checkHttpsUrl(raw: unknown): UrlCheck {
  if (typeof raw !== 'string' || !raw.trim()) return { ok: false, error: 'URL vazia' };
  let s = raw.trim();
  if (/^http:\/\//i.test(s)) return { ok: false, error: 'a URL precisa usar https' };
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `https://${s}`;
  let url: URL;
  try {
    url = new URL(s);
  } catch {
    return { ok: false, error: 'URL inválida' };
  }
  if (url.protocol !== 'https:') return { ok: false, error: 'a URL precisa usar https' };
  const host = url.hostname.toLowerCase();
  if (IPV4.test(host) || host.startsWith('[') || host.includes(':')) return { ok: false, error: 'a URL não pode usar endereço IP' };
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || !host.includes('.')) {
    return { ok: false, error: 'a URL precisa ser um domínio público' };
  }
  if (url.username || url.password) return { ok: false, error: 'a URL não pode conter credenciais' };
  return { ok: true, url };
}

export function hostMatches(host: string, allowed: string[]): boolean {
  const h = host.toLowerCase().replace(/^www\.|^m\./, '');
  return allowed.some((a) => h === a || h.endsWith(`.${a}`));
}
