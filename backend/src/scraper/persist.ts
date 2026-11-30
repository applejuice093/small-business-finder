import { db } from '../config/database.js';
import { calculateOpportunityScore } from '../lib/scoring.js';
import { ScrapedBusiness } from './connector.js';

/**
 * Saves one scraped lead (business row, source metadata and primary
 * phone/email contacts) in a single transaction, so a failure part-way
 * through never leaves a business without its source record — which would
 * also defeat de-duplication on the next scrape.
 *
 * Returns true when a new business was inserted, false when the source
 * record already existed (the lead was scraped before).
 */
export async function saveScrapedLead(sourceName: string, lead: ScrapedBusiness): Promise<boolean> {
  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');

    // Deduplicate: skip businesses this source has already produced.
    const existingSource = await client.query(
      'SELECT business_id FROM business_sources WHERE source_name = $1 AND source_ref_id = $2',
      [sourceName, lead.sourceRefId]
    );
    if (existingSource.rows.length > 0) {
      await client.query('ROLLBACK');
      return false;
    }

    // See src/lib/scoring.ts for the weighting.
    const oppScore = calculateOpportunityScore(lead);

    const bizInsert = await client.query(
      `INSERT INTO businesses (name, category, address, city, location, has_website, website_url, scale, review_count, review_rating, opportunity_score)
       VALUES ($1, $2, $3, $4, point($5, $6), $7, $8, $9, $10, $11, $12)
       RETURNING id`,
      [
        lead.name,
        lead.category,
        lead.address,
        lead.city ?? null,
        lead.longitude, // location Point (x=lng, y=lat)
        lead.latitude,
        lead.hasWebsite,
        lead.websiteUrl,
        lead.scale,
        lead.reviewCount,
        lead.rating,
        oppScore,
      ]
    );
    const businessId = bizInsert.rows[0].id;

    await client.query(
      `INSERT INTO business_sources (business_id, source_name, source_ref_id, raw_payload)
       VALUES ($1, $2, $3, $4)`,
      [businessId, sourceName, lead.sourceRefId, JSON.stringify(lead.rawPayload)]
    );

    // Contact values are globally unique (idx_contacts_unique_value); another
    // business may already own this phone/email, so ignore conflicts. ON
    // CONFLICT is required here because a failed INSERT would abort the
    // whole transaction.
    const contacts: Array<[string, string | null | undefined]> = [
      ['phone', lead.phone],
      ['email', lead.email],
    ];
    for (const [contactType, value] of contacts) {
      if (!value) continue;
      await client.query(
        `INSERT INTO contacts (business_id, contact_type, value, is_primary)
         VALUES ($1, $2, $3, true)
         ON CONFLICT (contact_type, value) DO NOTHING`,
        [businessId, contactType, value]
      );
    }

    await client.query('COMMIT');
    return true;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
