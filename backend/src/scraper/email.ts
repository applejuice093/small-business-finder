const EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;

/** File extensions that show up in "name@2x.png"-style asset names. */
const ASSET_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.gif', '.svg', '.webp', '.avif', '.ico', '.css', '.js'];

/** Placeholder / framework domains that are never a real business contact. */
const IGNORED_DOMAINS = ['example.com', 'example.org', 'w3.org', 'sentry.io', 'wixpress.com', 'domain.com'];

/**
 * Finds the first plausible contact email address in an HTML document.
 *
 * Retina asset names (logo@2x.png), placeholder domains and common
 * error-tracking addresses are skipped. Returns the address lower-cased, or
 * null when nothing usable is found.
 */
export function extractContactEmail(html: string): string | null {
  const matches = html.match(EMAIL_RE);
  if (!matches) return null;

  for (const raw of matches) {
    const email = raw.toLowerCase().replace(/\.+$/, '');
    if (ASSET_EXTENSIONS.some((ext) => email.endsWith(ext))) continue;
    const domain = email.split('@')[1] ?? '';
    if (IGNORED_DOMAINS.some((d) => domain === d || domain.endsWith(`.${d}`))) continue;
    return email;
  }
  return null;
}

/** Ensures a scraped website value has a protocol so it can be fetched. */
export function normalizeWebsiteUrl(url: string): string {
  const trimmed = url.trim();
  return /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
}

/** Hostnames that always resolve to the local machine or a private network. */
const PRIVATE_HOST_SUFFIXES = ['localhost', '.localhost', '.local', '.internal', '.lan', '.home.arpa'];

function isPrivateIPv4(host: string): boolean {
  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) || // carrier-grade NAT
    (a === 169 && b === 254) || // link-local / cloud metadata
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

function isPrivateIPv6(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (!h.includes(':')) return false;
  return h === '::' || h === '::1' || /^f[cd]/.test(h) || /^fe[89ab]/.test(h) || h.startsWith('::ffff:');
}

/**
 * Decides whether a scraped website URL is safe to fetch from the server.
 *
 * Website values come from crowd-sourced OSM tags, so a malicious entry such
 * as `http://169.254.169.254/` or `http://localhost:5432` could make the API
 * server probe its own network (SSRF). Only http(s) URLs pointing at public
 * hostnames are allowed. This is a literal-hostname check; it does not
 * resolve DNS, so it is a first line of defence rather than a full guard.
 */
export function isCrawlableUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(normalizeWebsiteUrl(url));
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;
  const host = parsed.hostname.toLowerCase();
  // Single-label names ("intranet") only resolve on local networks.
  if (host === '' || (!host.includes('.') && !host.includes(':'))) return false;
  if (PRIVATE_HOST_SUFFIXES.some((s) => host === s.replace(/^\./, '') || host.endsWith(s))) return false;
  if (isPrivateIPv4(host) || isPrivateIPv6(host)) return false;
  return true;
}
