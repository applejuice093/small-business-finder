import express, { NextFunction, Request, Response } from 'express';
import dotenv from 'dotenv';
import { db } from './config/database.js';
import { MAX_OSM_TAG_LENGTH, OsmConnector, toOsmTagValue } from './scraper/connectors/osm.js';
import { processOutreachQueue } from './outreach/worker.js';
import { saveScrapedLead } from './scraper/persist.js';
import {
  parseSortOrder,
  parsePagination,
  parseLatitude,
  parseLongitude,
  parseFiniteNumber,
  isBusinessScale,
  isContactStatus,
  isUuid,
  escapeLikePattern,
  parseBooleanParam,
  parseLeadSortField,
  LEAD_SORT_FIELDS,
  MAX_BULK_IDS,
  MAX_NOTE_LENGTH,
} from './lib/validation.js';
import { parseCorsOrigins, parsePort } from './lib/env.js';

dotenv.config();

const app = express();
const PORT = parsePort(process.env.PORT, 3001);

const DEFAULT_SCRAPE_RADIUS_METERS = 5000;
const MAX_SCRAPE_RADIUS_METERS = 50000;

// Allowed browser origins, e.g. CORS_ORIGIN=http://localhost:5173. Accepts a
// comma-separated list; unset or "*" keeps the permissive dev default.
const { allowAny: allowAnyOrigin, origins: corsOrigins } = parseCorsOrigins(process.env.CORS_ORIGIN);

// Native CORS headers middleware
app.use((req, res, next) => {
  if (allowAnyOrigin) {
    res.header('Access-Control-Allow-Origin', '*');
  } else {
    const origin = req.headers.origin;
    if (origin && corsOrigins.includes(origin)) {
      res.header('Access-Control-Allow-Origin', origin);
    }
    res.header('Vary', 'Origin');
  }
  res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Authorization');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  if (req.method === 'OPTIONS') {
    res.sendStatus(200);
  } else {
    next();
  }
});

app.use(express.json());

/**
 * GET /api/v1/health
 * Liveness/readiness probe: reports whether the API can reach PostgreSQL.
 */
app.get('/api/v1/health', async (_req: Request, res: Response): Promise<void> => {
  try {
    await db.query('SELECT 1');
    res.json({ status: 'ok', database: 'up' });
  } catch (error) {
    console.error('Health check failed:', error);
    res.status(503).json({ status: 'error', database: 'down' });
  }
});

/**
 * GET /api/v1/leads
 * Retrieves leads with filters, sorting, and dynamic Opportunity Score calculation.
 */
app.get('/api/v1/leads', async (req: Request, res: Response): Promise<void> => {
  try {
    const {
      has_website,
      scale,
      contact_status,
      category,
      ref_lat,
      ref_lng,
      radius_meters,
      limit,
      page,
      sort_by,
      order,
    } = req.query;

    // `order` is interpolated into ORDER BY (it cannot be a bind parameter), so
    // it must be whitelisted to 'asc' | 'desc' to prevent SQL injection.
    const sortOrder = parseSortOrder(order);

    // sort_by picks a column for ORDER BY, so it is whitelisted as well.
    const sortField = parseLeadSortField(sort_by);
    if (sortField === null) {
      res.status(400).json({ error: `sort_by must be one of: ${LEAD_SORT_FIELDS.join(', ')}` });
      return;
    }

    // Clamp pagination to positive integers (limit capped at MAX_PAGE_SIZE) so
    // ?limit=abc or ?page=-1 no longer produce NaN / negative OFFSET errors.
    const { limit: limitVal, page: pageVal, offset: offsetVal } = parsePagination(limit, page);

    let queryParts = ['SELECT id, name, category, address, location, has_website, website_url, scale, review_count, review_rating, opportunity_score, contact_status, confidence_score, created_at'];
    let countQueryParts = ['SELECT COUNT(*) FROM businesses'];
    const whereClauses: string[] = [];
    const queryParams: any[] = [];

    // Filter by has_website. Anything that is not a recognisable boolean is
    // rejected; previously e.g. ?has_website=yes silently meant "false".
    const hasWebsite = parseBooleanParam(has_website);
    if (hasWebsite === null) {
      res.status(400).json({ error: 'has_website must be true or false' });
      return;
    }
    if (hasWebsite !== undefined) {
      queryParams.push(hasWebsite);
      whereClauses.push(`has_website = $${queryParams.length}`);
    }

    // Reject unknown enum values up front; otherwise PostgreSQL throws
    // "invalid input value for enum" and the client gets an opaque 500.
    if (scale && !isBusinessScale(scale)) {
      res.status(400).json({ error: `Invalid scale "${String(scale)}"` });
      return;
    }
    if (contact_status && !isContactStatus(contact_status)) {
      res.status(400).json({ error: `Invalid contact_status "${String(contact_status)}"` });
      return;
    }

    // Filter by business scale
    if (scale) {
      queryParams.push(scale);
      whereClauses.push(`scale = $${queryParams.length}`);
    }

    // Filter by contact status
    if (contact_status) {
      queryParams.push(contact_status);
      whereClauses.push(`contact_status = $${queryParams.length}`);
    }

    // Filter by category (substring match). Wildcards in the input are
    // escaped so "?category=%" does not match everything.
    if (typeof category === 'string' && category.trim() !== '') {
      queryParams.push(`%${escapeLikePattern(category.trim())}%`);
      whereClauses.push(`category ILIKE $${queryParams.length}`);
    }

    // Reference point used for distance calculation / sorting (null if absent or invalid).
    const refLat = parseLatitude(ref_lat);
    const refLng = parseLongitude(ref_lng);
    const hasRefPoint = refLat !== null && refLng !== null;

    // radius_meters only makes sense around a valid reference point; reject
    // junk instead of silently returning unfiltered results.
    let radiusMeters: number | null = null;
    if (radius_meters !== undefined && radius_meters !== '') {
      radiusMeters = parseFiniteNumber(radius_meters);
      if (radiusMeters === null || radiusMeters <= 0) {
        res.status(400).json({ error: 'radius_meters must be a positive number' });
        return;
      }
      if (!hasRefPoint) {
        res.status(400).json({ error: 'radius_meters requires valid ref_lat and ref_lng' });
        return;
      }
    }

    // Calculate distance if coordinates provided (PostgreSQL POINT type distance operator <->).
    // refLat/refLng are validated finite numbers, so interpolating them is safe.
    if (hasRefPoint) {
      // location <-> point(lng, lat) gives Euclidean distance in degrees.
      // 1 degree ~ 111 km, or ~ 111000 meters (an approximation that ignores
      // longitude shrinking towards the poles).
      const distanceCalc = `(location <-> point(${refLng}, ${refLat})) * 111.0`;

      queryParts[0] += `, ${distanceCalc} AS distance_km`;

      if (radiusMeters !== null) {
        whereClauses.push(`${distanceCalc} <= ${radiusMeters / 1000.0}`);
      }
    }

    queryParts.push('FROM businesses');

    // Append WHERE clauses to query strings
    if (whereClauses.length > 0) {
      const whereStr = ' WHERE ' + whereClauses.join(' AND ');
      queryParts.push(whereStr);
      countQueryParts.push(whereStr);
    }

    // Sorting
    // `distance` without a valid reference point falls back to newest first,
    // so the dashboard keeps working while the coordinate inputs are empty.
    let orderBy = 'ORDER BY ';
    if (sortField === 'distance' && hasRefPoint) {
      // refLat/refLng are validated finite numbers, so interpolation is safe.
      orderBy += `(location <-> point(${refLng}, ${refLat})) ${sortOrder}`;
    } else if (sortField === 'opportunity_score') {
      orderBy += `opportunity_score ${sortOrder}`;
    } else if (sortField === 'review_count') {
      orderBy += `review_count ${sortOrder}`;
    } else {
      orderBy += `created_at ${sortOrder}`;
    }
    queryParts.push(orderBy);

    // Pagination
    queryParams.push(limitVal);
    queryParts.push(`LIMIT $${queryParams.length}`);
    queryParams.push(offsetVal);
    queryParts.push(`OFFSET $${queryParams.length}`);

    const finalQuery = queryParts.join(' ');
    const finalCountQuery = countQueryParts.join(' ');

    // The page and the total count are independent, so run them in parallel.
    const [dataResult, countResult] = await Promise.all([
      db.query(finalQuery, queryParams),
      db.query(finalCountQuery, queryParams.slice(0, -2)), // omit limit & offset params
    ]);

    const totalLeads = parseInt(countResult.rows[0].count, 10);

    res.json({
      data: dataResult.rows,
      pagination: {
        total: totalLeads,
        page: pageVal,
        limit: limitVal,
        pages: Math.ceil(totalLeads / limitVal),
      },
    });
  } catch (error) {
    console.error('API Error in GET /leads:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

/**
 * POST /api/v1/leads/bulk-action
 * Perform actions (enrollment, tagging, status update) on multiple leads.
 */
app.post('/api/v1/leads/bulk-action', async (req: Request, res: Response): Promise<void> => {
  const { business_ids, action } = req.body ?? {};
  // `params` is optional for approve/reject; default to {} so destructuring
  // below cannot throw "Cannot destructure property of undefined".
  const params = req.body?.params ?? {};

  if (!business_ids || !Array.isArray(business_ids) || business_ids.length === 0) {
    res.status(400).json({ error: 'business_ids array is required' });
    return;
  }

  if (business_ids.length > MAX_BULK_IDS) {
    res.status(400).json({ error: `At most ${MAX_BULK_IDS} business_ids can be processed per request` });
    return;
  }

  const invalidIds = business_ids.filter((id: unknown) => !isUuid(id));
  if (invalidIds.length > 0) {
    res.status(400).json({ error: `business_ids must be UUIDs (invalid: ${invalidIds.slice(0, 5).join(', ')})` });
    return;
  }

  // De-duplicate so a repeated id is neither processed nor counted twice.
  const ids = [...new Set<string>(business_ids)];

  try {
    if (action === 'update_status') {
      const { contact_status } = params;
      if (!isContactStatus(contact_status)) {
        res.status(400).json({ error: `params.contact_status must be a valid contact status` });
        return;
      }
      // Report rowCount (leads that actually exist) rather than the number of
      // ids sent, so stale or deleted ids do not inflate the message.
      const result = await db.query(
        'UPDATE businesses SET contact_status = $1 WHERE id = ANY($2)',
        [contact_status, ids]
      );
      res.json({ success: true, message: `Updated contact status to "${contact_status}" for ${result.rowCount ?? 0} leads` });
    } else if (action === 'approve') {
      const result = await db.query(
        "UPDATE businesses SET approval_status = 'approved' WHERE id = ANY($1)",
        [ids]
      );
      res.json({ success: true, message: `Approved ${result.rowCount ?? 0} leads for outreach` });
    } else if (action === 'reject') {
      const result = await db.query(
        "UPDATE businesses SET approval_status = 'rejected' WHERE id = ANY($1)",
        [ids]
      );
      res.json({ success: true, message: `Rejected ${result.rowCount ?? 0} leads` });
    } else if (action === 'enroll_sequence') {
      const { sequence_id, enrolled_by } = params;
      if (!isUuid(sequence_id)) {
        res.status(400).json({ error: 'params.sequence_id (UUID) is required for enroll_sequence' });
        return;
      }
      if (enrolled_by !== undefined && !isUuid(enrolled_by)) {
        res.status(400).json({ error: 'params.enrolled_by must be a UUID when provided' });
        return;
      }

      // First retrieve/create default user if no uuid was provided
      let userId = enrolled_by;
      if (!userId) {
        const userQuery = await db.query("SELECT id FROM users LIMIT 1");
        if (userQuery.rows.length > 0) {
          userId = userQuery.rows[0].id;
        } else {
          // Create dummy operator
          const newUser = await db.query(
            "INSERT INTO users (email, name, role) VALUES ($1, $2, $3) RETURNING id",
            ['operator@example.com', 'Dashboard Operator', 'operator']
          );
          userId = newUser.rows[0].id;
        }
      }

      // Bulk enroll approved businesses (enforcement trigger prevents enrolling unapproved ones)
      let enrolledCount = 0;
      let skippedCount = 0;
      const errors: string[] = [];

      for (const bizId of ids) {
        try {
          // Skip leads already active in this sequence; enrolling them again
          // would make the worker send every step twice.
          const insert = await db.query(
            `INSERT INTO outreach_enrollments (business_id, sequence_id, enrolled_by)
             SELECT $1::uuid, $2::uuid, $3::uuid
             WHERE NOT EXISTS (
               SELECT 1 FROM outreach_enrollments
               WHERE business_id = $1 AND sequence_id = $2 AND completed_at IS NULL
             )`,
            [bizId, sequence_id, userId]
          );
          if (insert.rowCount === 0) {
            skippedCount++;
            continue;
          }
          enrolledCount++;
        } catch (e: any) {
          errors.push(`Lead ${bizId}: ${e.message}`);
        }
      }

      res.json({
        success: true,
        message: `Successfully enrolled ${enrolledCount} of ${ids.length} leads in sequence` +
          (skippedCount > 0 ? ` (${skippedCount} already enrolled)` : ''),
        errors: errors.length > 0 ? errors : undefined
      });
    } else {
      res.status(400).json({ error: `Unsupported action "${action}"` });
    }
  } catch (error) {
    console.error('API Error in POST /leads/bulk-action:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

/**
 * POST /api/v1/leads/:id/notes
 * Add manual annotation note.
 */
app.post('/api/v1/leads/:id/notes', async (req: Request, res: Response): Promise<void> => {
  const { id } = req.params;
  const { note, author_id } = req.body ?? {};

  if (!isUuid(id)) {
    res.status(400).json({ error: 'Lead id must be a UUID' });
    return;
  }
  if (typeof note !== 'string' || note.trim() === '') {
    res.status(400).json({ error: 'note content is required' });
    return;
  }
  if (note.trim().length > MAX_NOTE_LENGTH) {
    res.status(400).json({ error: `note must be at most ${MAX_NOTE_LENGTH} characters` });
    return;
  }
  if (author_id !== undefined && author_id !== null && !isUuid(author_id)) {
    res.status(400).json({ error: 'author_id must be a UUID when provided' });
    return;
  }

  try {
    let authorId = author_id;
    if (!authorId) {
      const userQuery = await db.query("SELECT id FROM users LIMIT 1");
      authorId = userQuery.rows[0]?.id || null;
    }

    await db.query(
      'INSERT INTO business_notes (business_id, author_id, note) VALUES ($1, $2, $3)',
      [id, authorId, note.trim()]
    );

    res.json({ success: true, message: 'Note added successfully' });
  } catch (error: any) {
    // 23503 = foreign_key_violation: the lead (or author) does not exist.
    if (error?.code === '23503') {
      res.status(404).json({ error: 'Lead not found' });
      return;
    }
    console.error('API Error in POST /leads/:id/notes:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

/**
 * POST /api/v1/scrape
 * Manually trigger scraping for a location/query.
 */
app.post('/api/v1/scrape', async (req: Request, res: Response): Promise<void> => {
  const { query, latitude, longitude, radius_meters } = req.body ?? {};

  if (typeof query !== 'string' || query.trim() === '' || latitude === undefined || longitude === undefined) {
    res.status(400).json({ error: 'query, latitude, and longitude are required' });
    return;
  }

  if (toOsmTagValue(query) === null) {
    res.status(400).json({
      error: `query must contain letters or digits and be at most ${MAX_OSM_TAG_LENGTH} characters (e.g. "bakery")`,
    });
    return;
  }

  const lat = parseLatitude(latitude);
  const lng = parseLongitude(longitude);
  if (lat === null || lng === null) {
    res.status(400).json({ error: 'latitude must be within [-90, 90] and longitude within [-180, 180]' });
    return;
  }

  // Default 5 km; cap at 50 km to keep Overpass queries (and email crawling) bounded.
  const radiusMeters = radius_meters === undefined || radius_meters === null || radius_meters === ''
    ? DEFAULT_SCRAPE_RADIUS_METERS
    : parseFiniteNumber(radius_meters);
  if (radiusMeters === null || radiusMeters <= 0 || radiusMeters > MAX_SCRAPE_RADIUS_METERS) {
    res.status(400).json({ error: `radius_meters must be a number between 1 and ${MAX_SCRAPE_RADIUS_METERS}` });
    return;
  }

  try {
    const connector = new OsmConnector();
    const scrapedLeads = await connector.scrape({
      query: query.trim(),
      latitude: lat,
      longitude: lng,
      radiusMeters,
    });

    let savedCount = 0;
    for (const lead of scrapedLeads) {
      if (await saveScrapedLead(connector.sourceName, lead)) savedCount++;
    }

    res.json({ success: true, message: `Scrape finished. Saved ${savedCount} leads.` });
  } catch (error) {
    console.error('API Error in POST /scrape:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

/**
 * GET /api/v1/outreach/sequences
 * Retrieve all sequences with steps and templates.
 */
app.get('/api/v1/outreach/sequences', async (req: Request, res: Response): Promise<void> => {
  try {
    // One query instead of one per sequence: steps are aggregated into a
    // JSON array ordered by step_order (empty array when a sequence has none).
    const sequences = await db.query(`
      SELECT
        seq.id, seq.name, seq.description, seq.created_at,
        COALESCE(
          json_agg(
            json_build_object(
              'id', s.id,
              'step_order', s.step_order,
              'wait_days', s.wait_days,
              'template_name', t.name,
              'channel', t.channel,
              'subject', t.subject,
              'body', t.body
            ) ORDER BY s.step_order
          ) FILTER (WHERE s.id IS NOT NULL),
          '[]'::json
        ) AS steps
      FROM outreach_sequences seq
      LEFT JOIN outreach_sequence_steps s ON s.sequence_id = seq.id
      LEFT JOIN outreach_templates t ON s.template_id = t.id
      GROUP BY seq.id
      ORDER BY seq.created_at ASC
    `);
    res.json(sequences.rows);
  } catch (error) {
    console.error('API Error in GET /outreach/sequences:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

/**
 * GET /api/v1/outreach/templates
 * Retrieve all templates.
 */
app.get('/api/v1/outreach/templates', async (req: Request, res: Response): Promise<void> => {
  try {
    const templates = await db.query('SELECT id, name, channel, subject, body, created_at FROM outreach_templates ORDER BY created_at DESC');
    res.json(templates.rows);
  } catch (error) {
    console.error('API Error in GET /outreach/templates:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

/**
 * GET /api/v1/outreach/enrollments
 * Retrieve all enrollments with business, sequence details and last message status.
 */
app.get('/api/v1/outreach/enrollments', async (req: Request, res: Response): Promise<void> => {
  try {
    // One LATERAL lookup fetches both fields of the latest message instead of
    // two correlated subqueries that each scanned outreach_messages.
    const enrollments = await db.query(`
      SELECT
        e.id,
        e.current_step,
        e.is_paused,
        e.enrolled_at,
        e.completed_at,
        b.name AS business_name,
        b.category AS business_category,
        s.name AS sequence_name,
        last_msg.sent_at AS last_sent_at,
        last_msg.status AS last_status
      FROM outreach_enrollments e
      JOIN businesses b ON e.business_id = b.id
      JOIN outreach_sequences s ON e.sequence_id = s.id
      LEFT JOIN LATERAL (
        SELECT m.sent_at, m.status
        FROM outreach_messages m
        WHERE m.enrollment_id = e.id
        ORDER BY m.sent_at DESC
        LIMIT 1
      ) last_msg ON true
      ORDER BY e.enrolled_at DESC
    `);
    res.json(enrollments.rows);
  } catch (error) {
    console.error('API Error in GET /outreach/enrollments:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

/**
 * POST /api/v1/outreach/enrollments/:id/toggle-pause
 * Toggle paused state for an enrollment.
 */
app.post('/api/v1/outreach/enrollments/:id/toggle-pause', async (req: Request, res: Response): Promise<void> => {
  const { id } = req.params;
  if (!isUuid(id)) {
    res.status(400).json({ error: 'Enrollment id must be a UUID' });
    return;
  }
  try {
    const result = await db.query(
      'UPDATE outreach_enrollments SET is_paused = NOT is_paused WHERE id = $1 RETURNING is_paused',
      [id]
    );
    if (result.rows.length === 0) {
      res.status(404).json({ error: 'Enrollment not found' });
      return;
    }
    res.json({ success: true, is_paused: result.rows[0].is_paused });
  } catch (error) {
    console.error('API Error in POST /outreach/enrollments/:id/toggle-pause:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

/**
 * POST /api/v1/outreach/process
 * Manually trigger sequence queue check run.
 */
app.post('/api/v1/outreach/process', async (req: Request, res: Response): Promise<void> => {
  try {
    await processOutreachQueue();
    res.json({ success: true, message: 'Outreach queue processing complete' });
  } catch (error) {
    console.error('API Error in POST /outreach/process:', error);
    res.status(500).json({ error: 'Worker failed to run' });
  }
});

// Unknown API routes get a JSON 404 instead of Express's default HTML page.
app.use('/api', (req: Request, res: Response) => {
  res.status(404).json({ error: `No route for ${req.method} ${req.originalUrl}` });
});

// Final error handler: turn malformed or oversized JSON bodies into a 400
// with a JSON body (the dashboard reads `error`), and anything else into a
// generic 500 without leaking a stack trace.
app.use((err: any, _req: Request, res: Response, next: NextFunction) => {
  if (res.headersSent) {
    next(err);
    return;
  }
  if (err?.type === 'entity.parse.failed') {
    res.status(400).json({ error: 'Request body is not valid JSON' });
    return;
  }
  if (err?.type === 'entity.too.large') {
    res.status(413).json({ error: 'Request body is too large' });
    return;
  }
  console.error('Unhandled API error:', err);
  res.status(500).json({ error: 'Internal Server Error' });
});

const server = app.listen(PORT, () => {
  console.log(`[Server] API running at http://localhost:${PORT}`);
});

// Graceful shutdown: stop accepting connections, let in-flight requests
// finish, then close the PostgreSQL pool so Ctrl+C / `docker stop` exit cleanly.
let shuttingDown = false;
function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[Server] ${signal} received, shutting down...`);
  // Force-exit if something keeps the process alive for too long.
  setTimeout(() => process.exit(1), 10_000).unref();
  server.close(() => {
    db.pool
      .end()
      .catch((err) => console.error('[Server] Error closing database pool:', err))
      .finally(() => process.exit(0));
  });
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
