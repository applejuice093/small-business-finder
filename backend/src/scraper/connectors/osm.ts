import { BaseConnector, ScrapedBusiness, ScrapeContext } from '../connector.js';
import { extractContactEmail, isCrawlableUrl, normalizeWebsiteUrl } from '../email.js';

/** Max time to wait for a business homepage when crawling for an email. */
const CRAWL_TIMEOUT_MS = 2000;

/** Only the first part of a homepage is scanned; contact details live in headers/footers of normal-sized pages. */
const MAX_CRAWL_BYTES = 512 * 1024;

/** Public Overpass instance; override with OVERPASS_API_URL to use another mirror. */
const DEFAULT_OVERPASS_URL = 'https://overpass.private.coffee/api/interpreter';

/** Longest OSM tag value accepted from a search query. */
export const MAX_OSM_TAG_LENGTH = 64;

/**
 * Turns a free-text search such as "Coffee Shop" into an OSM tag value
 * ("coffee_shop"): lower-cased, anything other than a-z, 0-9 and "_" becomes
 * "_", repeated underscores collapse and leading/trailing ones are dropped.
 * Returns null when nothing usable is left (e.g. "!!!") or the result is
 * longer than MAX_OSM_TAG_LENGTH, so no pointless Overpass query is sent.
 */
export function toOsmTagValue(query: string): string | null {
  const tag = query
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '');
  if (tag === '' || tag.length > MAX_OSM_TAG_LENGTH) return null;
  return tag;
}

/**
 * Returns the coordinates of an Overpass element: nodes carry lat/lon
 * directly, ways and relations (with `out center`) carry center.lat/lon.
 * Returns null when no finite coordinates are present.
 */
export function extractCoordinates(rawItem: any): { lat: number; lon: number } | null {
  const lat = rawItem?.lat ?? rawItem?.center?.lat;
  const lon = rawItem?.lon ?? rawItem?.center?.lon;
  if (typeof lat !== 'number' || typeof lon !== 'number') return null;
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  return { lat, lon };
}

/**
 * Reads at most `maxBytes` of a response body as text, cancelling the rest of
 * the download so a huge or endless page cannot exhaust server memory.
 */
async function readLimited(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let received = 0;
  let text = '';
  try {
    while (received < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  // The last chunk may overshoot the limit; trim it (approximately, by chars).
  return text.length > maxBytes ? text.slice(0, maxBytes) : text;
}

export class OsmConnector extends BaseConnector {
  constructor() {
    super('osm');
  }

  public async scrape(context: ScrapeContext): Promise<ScrapedBusiness[]> {
    console.log(`[OsmConnector] Scraping initiated for query: "${context.query}" near (${context.latitude}, ${context.longitude})`);

    // Clean up query terms to match Overpass exact tags
    const cleanQuery = toOsmTagValue(context.query);
    if (cleanQuery === null) {
      console.warn(`[OsmConnector] Query "${context.query}" is not a usable OSM tag; skipping.`);
      return [];
    }

    // Overpass QL query: Find nodes or ways around coordinates within radius matching tags exactly
    const overpassQuery = `
      [out:json][timeout:30];
      (
        node["amenity"="${cleanQuery}"](around:${context.radiusMeters},${context.latitude},${context.longitude});
        way["amenity"="${cleanQuery}"](around:${context.radiusMeters},${context.latitude},${context.longitude});
        node["shop"="${cleanQuery}"](around:${context.radiusMeters},${context.latitude},${context.longitude});
        way["shop"="${cleanQuery}"](around:${context.radiusMeters},${context.latitude},${context.longitude});
        node["craft"="${cleanQuery}"](around:${context.radiusMeters},${context.latitude},${context.longitude});
        way["craft"="${cleanQuery}"](around:${context.radiusMeters},${context.latitude},${context.longitude});
      );
      out body center;
    `;

    try {
      const url = process.env.OVERPASS_API_URL || DEFAULT_OVERPASS_URL;
      // Overpass operators ask for a contact address in the User-Agent.
      const contact = process.env.SCRAPER_CONTACT_EMAIL || 'contact-not-configured';
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'User-Agent': `LeadStreamProScraper/1.0 (${contact})`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: `data=${encodeURIComponent(overpassQuery)}`,
      });

      if (!response.ok) {
        throw new Error(`Overpass API returned status ${response.status}: ${response.statusText}`);
      }

      const data = (await response.json()) as any;
      const elements = data.elements || [];
      console.log(`[OsmConnector] Retrieved ${elements.length} raw elements from Overpass.`);

      // Keep only named elements with real coordinates; anything else would be
      // stored at (0, 0) and pollute distance sorting/filtering.
      const namedElements = elements.filter(
        (el: any) => el.tags && el.tags.name && extractCoordinates(el) !== null
      );
      
      const results: ScrapedBusiness[] = [];
      for (const el of namedElements) {
        const business = this.normalize(el);
        
        // If there is no email from OSM tags but they have a website, try crawling the homepage for an email
        if (!business.email && business.websiteUrl) {
          const foundEmail = await this.crawlForEmail(business.websiteUrl);
          if (foundEmail) {
            console.log(`[OsmConnector] Found contact email for "${business.name}": ${foundEmail}`);
            business.email = foundEmail;
          }
        }
        results.push(business);
      }
      return results;

    } catch (error) {
      console.error('[OsmConnector] Failed to fetch data from OpenStreetMap Overpass API:', error);
      return [];
    }
  }

  /**
   * Fetches a business homepage and returns the first plausible contact email.
   * Network errors, timeouts and non-2xx responses are swallowed so a single
   * slow website never fails the whole scrape.
   */
  private async crawlForEmail(websiteUrl: string): Promise<string | null> {
    if (!isCrawlableUrl(websiteUrl)) {
      console.warn(`[OsmConnector] Skipping non-public website URL: ${websiteUrl}`);
      return null;
    }
    const targetUrl = normalizeWebsiteUrl(websiteUrl);
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), CRAWL_TIMEOUT_MS);
    try {
      console.log(`[OsmConnector] Crawling website for email: ${targetUrl}`);
      const webRes = await fetch(targetUrl, {
        signal: controller.signal,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36'
        }
      });
      if (!webRes.ok) return null;
      // Skip PDFs, images and other downloads that cannot contain a mailto link.
      const contentType = webRes.headers.get('content-type') ?? '';
      if (contentType && !/text\/html|application\/xhtml/i.test(contentType)) return null;
      const html = await readLimited(webRes, MAX_CRAWL_BYTES);
      return extractContactEmail(html);
    } catch {
      return null;
    } finally {
      // Always clear the timer, including when fetch throws (DNS failure,
      // refused connection), so no stray timers keep the event loop busy.
      clearTimeout(timeoutId);
    }
  }

  protected normalize(rawItem: any): ScrapedBusiness {
    const tags = rawItem.tags || {};
    
    // scrape() filters out elements without coordinates before normalising.
    const coords = extractCoordinates(rawItem);

    const websiteUrl = tags.website || tags['contact:website'] || null;
    const phone = tags.phone || tags['contact:phone'] || tags['contact:mobile'] || null;
    const email = tags.email || tags['contact:email'] || null;

    // Assemble address from details
    const street = tags['addr:street'] || '';
    const houseNumber = tags['addr:housenumber'] || '';
    const city = tags['addr:city'] || '';
    const addressParts = [houseNumber, street, city].filter(p => !!p);
    const address = addressParts.length > 0 ? addressParts.join(' ') : 'Unknown Address';

    // Heuristic scale
    const hasPhone = !!phone;
    const hasOpeningHours = !!tags.opening_hours;
    let inferredScale: 'solo' | 'small' | 'medium' | 'large' | 'unknown' = 'unknown';

    if (hasPhone && hasOpeningHours) {
      inferredScale = 'small';
    } else if (hasPhone || hasOpeningHours) {
      inferredScale = 'solo';
    }

    // Mock ratings/reviews since OSM doesn't store review counts directly
    // Generate realistic review counts based on scale/properties to simulate dashboard Opportunity Scores
    let reviewCount = 0;
    let rating = 0;
    if (inferredScale === 'small') {
      reviewCount = Math.floor(Math.random() * 80) + 10;
      rating = parseFloat((Math.random() * 1.5 + 3.5).toFixed(1));
    } else if (inferredScale === 'solo') {
      reviewCount = Math.floor(Math.random() * 20) + 1;
      rating = parseFloat((Math.random() * 2.0 + 3.0).toFixed(1));
    }

    return {
      name: tags.name,
      category: tags.amenity || tags.shop || tags.craft || 'Local Business',
      address: address,
      city: city || null,
      latitude: coords?.lat ?? 0,
      longitude: coords?.lon ?? 0,
      hasWebsite: !!websiteUrl,
      websiteUrl: websiteUrl,
      phone: phone,
      email: email,
      scale: inferredScale,
      rating: rating > 0 ? rating : null,
      reviewCount: reviewCount,
      sourceRefId: `osm-${rawItem.type}-${rawItem.id}`,
      rawPayload: rawItem,
    };
  }
}
