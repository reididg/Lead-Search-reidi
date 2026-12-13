import { createHash } from 'node:crypto';

export type WebState = 'none' | 'social' | 'site';

/** Площадки, которые не являются собственным сайтом: соцсети и «ссылки в профиле». */
const SOCIAL_HOSTS = [
  'facebook.com', 'fb.com', 'fb.me', 'm.facebook.com', 'instagram.com', 'tiktok.com', 'linktr.ee', 'linktree.com',
  'taplink.cc', 'taplink.at', 'beacons.ai', 'bio.link', 'lnk.bio', 'campsite.bio', 'vk.com', 'ok.ru', 't.me',
  'wa.me', 'twitter.com', 'x.com', 'youtube.com', 'youtu.be', 'draugiem.lv', 'linkedin.com', 'pinterest.com',
  'goo.gl', 'g.page', 'maps.app.goo.gl', 'business.site',
];

export function normalizeUrl(raw: string | undefined | null): URL | null {
  if (!raw) return null;
  let s = raw.trim();
  if (!s || /^(none|no|-|n\/a)$/i.test(s)) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `https://${s}`;
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (!u.hostname.includes('.')) return null;
    return u;
  } catch {
    return null;
  }
}

export function registrableDomain(host: string): string {
  const parts = host.toLowerCase().replace(/^www\./, '').split('.');
  if (parts.length <= 2) return parts.join('.');
  const twoPartTld = new Set(['co.uk', 'com.lv', 'org.lv', 'com.ua']);
  const last2 = parts.slice(-2).join('.');
  return twoPartTld.has(last2) ? parts.slice(-3).join('.') : last2;
}

export function classifyWebsite(raw: string | undefined | null): { state: WebState; url: string | null; domain: string | null; platform: string | null } {
  const u = normalizeUrl(raw);
  if (!u) return { state: 'none', url: null, domain: null, platform: null };
  const domain = registrableDomain(u.hostname);
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  const social = SOCIAL_HOSTS.find((h) => host === h || host.endsWith(`.${h}`));
  if (social) return { state: 'social', url: u.toString(), domain, platform: registrableDomain(social) };
  return { state: 'site', url: u.toString(), domain, platform: null };
}

const LEGAL_FORMS = /\b(sia|as|ik|zs|sabiedrība ar ierobežotu atbildību|ooo|llc|ltd|gmbh)\b/g;

/** Имя для сравнения: без регистра, диакритики, юридической формы и знаков. */
export function normalizeName(name: string): string {
  return name
    .normalize('NFD').replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/["'«»„“”‚‘’`]/g, ' ')
    .replace(LEGAL_FORMS, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** Отпечаток для поиска дублей. Хеш, из которого нельзя восстановить данные источника. */
export const fingerprint = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 32);
