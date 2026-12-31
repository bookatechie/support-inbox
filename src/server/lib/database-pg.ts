/**
 * PostgreSQL database setup and typed query helpers
 * Replacement for SQLite database (database.ts)
 */

import { AsyncLocalStorage } from 'async_hooks';
import pg from 'pg';
import bcrypt from 'bcryptjs';
import { config } from './config.js';

// Logger interface for Pino/Fastify logger compatibility
interface Logger {
  info: (objOrMsg: object | string, msg?: string) => void;
  error: (objOrMsg: object | string, msg?: string) => void;
  warn: (objOrMsg: object | string, msg?: string) => void;
}

// Module-level logger (will be set by index.ts)
let logger: Logger | null = null;

/**
 * Set the logger for this module
 */
export function setDatabaseLogger(log: Logger): void {
  logger = log;
}

// Configure pg to parse TIMESTAMP WITHOUT TIME ZONE as UTC
// By default, pg parses timestamps in the server's local timezone
// This ensures all timestamps are treated as UTC
pg.types.setTypeParser(1114, (str) => new Date(str + 'Z'));

import type {
  Ticket,
  Message,
  Attachment,
  User,
  CannedResponse,
  ApiToken,
  Draft,
  Tag,
  TicketStatus,
  TicketPriority,
  UserRole,
  TicketHistoryEntry,
  TicketHistoryCreateRequest,
  RoutingRule,
  RuleConditionGroup,
  RuleActions,
} from './types.js';

// ============================================================================
// PostgreSQL Pool Configuration
// ============================================================================

export const PG_CONFIG: pg.PoolConfig = {
  user: process.env.POSTGRES_USER || 'doadmin',
  password: process.env.POSTGRES_PASSWORD,
  host: process.env.POSTGRES_HOST || 'localhost',
  port: parseInt(process.env.POSTGRES_PORT || '5432'),
  database: process.env.POSTGRES_DB || 'defaultdb',
  ssl: process.env.POSTGRES_SSL === 'require' ? { rejectUnauthorized: false } : false,
  max: 3, // Reduced from 5 to conserve memory on low-RAM server
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 30000, // 30 seconds (increased from 2 seconds)
  query_timeout: 30000, // Reduced to 30 seconds - fail fast on slow queries
  statement_timeout: 30000, // PostgreSQL statement timeout
};

// Create connection pool
export const pool = new pg.Pool(PG_CONFIG);

// Set timezone to UTC for all connections
pool.on('connect', (client) => {
  client.query('SET timezone = "UTC"').catch((err) => {
    logger?.error({ err }, 'Failed to set timezone to UTC');
  });
});

// Log pool errors
pool.on('error', (err) => {
  logger?.error({ err }, 'Unexpected PostgreSQL pool error');
});

/**
 * Test database connection and log result
 * Called after logger is set
 */
export function testDatabaseConnection(): void {
  pool.query('SELECT NOW()', (err, res) => {
    if (err) {
      logger?.error({ err }, 'Failed to connect to PostgreSQL');
    } else {
      logger?.info({ timestamp: res.rows[0].now }, 'Connected to PostgreSQL');
    }
  });
}

// ============================================================================
// Helper: Execute Query
// ============================================================================

// Inside withTransaction(), queries run on the transaction's client instead of the pool
const transactionClient = new AsyncLocalStorage<pg.PoolClient>();

function db(): pg.Pool | pg.PoolClient {
  return transactionClient.getStore() ?? pool;
}

/**
 * Run fn in a transaction: every query helper called inside it (directly or via
 * ticketQueries etc.) uses the same client. Commits if fn resolves, rolls back if it throws.
 */
export async function withTransaction<T>(fn: () => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query('BEGIN');
    const result = await transactionClient.run(client, fn);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {
      broken = true; // don't return a connection in an unknown state to the pool
    });
    throw error;
  } finally {
    client.release(broken);
  }
}

// Explicit column lists: everything except search_vector (a tsvector as large as the text it
// indexes, never used outside SQL), so it isn't shipped to the app and on to the browser.
const TICKET_COLUMNS = `tickets.id, tickets.subject, tickets.customer_email, tickets.customer_name,
  tickets.reply_to_email, tickets.status, tickets.priority, tickets.assignee_id, tickets.message_id,
  tickets.last_message_at, tickets.created_at, tickets.updated_at, tickets.follow_up_at`;
const MESSAGE_COLUMNS = `messages.id, messages.ticket_id, messages.sender_email, messages.sender_name,
  messages.body, messages.body_html, messages.body_html_stripped, messages.email_metadata, messages.type,
  messages.tracking_token, messages.message_id, messages.created_at, messages.scheduled_at,
  messages.sent_at, messages.to_emails, messages.cc_emails`;

async function query<T = any>(text: string, params?: any[]): Promise<T[]> {
  const result = await db().query(text, params);
  return result.rows as T[];
}

async function queryOne<T = any>(text: string, params?: any[]): Promise<T | undefined> {
  const result = await db().query(text, params);
  return result.rows[0] as T | undefined;
}

async function execute(text: string, params?: any[]): Promise<void> {
  await db().query(text, params);
}

// ============================================================================
// Typed Query Helpers (matching SQLite interface)
// ============================================================================

/**
 * A single named filter set for {@link ticketQueries.aggregateByCustomer}.
 * Every field is a generic ticket attribute supplied by the caller, so this
 * stays tenant-agnostic — no domain-specific logic lives in the inbox.
 */
export interface CustomerAggregateFacet {
  /** Ticket status is one of these values (e.g. ['open','new']). */
  status?: string[];
  /** The ticket's most recent message was sent by this address (ILIKE match). */
  last_sender_email?: string;
  /** The ticket has at least this many messages. */
  min_message_count?: number;
  /** The ticket carries this tag (by name). */
  tag?: string;
  /** The ticket does NOT carry this tag (by name). */
  exclude_tag?: string;
}

// Search: at this many raw matches a term counts as common and is walked newest-first
const SEARCH_EXACT_CAP = 1000;

/** One page of the ticket list; totalCapped means total is only a lower bound */
export interface TicketListPage {
  tickets: (Ticket & { message_count: number; last_message_preview: string | null; attachment_count: number; last_message_sender_email: string | null; last_message_sender_name: string | null; last_message_at: string | null })[];
  total: number;
  totalCapped: boolean;
  hasMore: boolean;
}

/**
 * The outer SELECT shared by the ticket list queries (inbox filters and search): takes a
 * `paginated_tickets` CTE (one page of tickets) and adds message count, last message
 * preview/sender/time and attachment count, joining only that page's messages.
 */
function ticketListStatsSql(sortDirection: 'ASC' | 'DESC'): string {
  return `
    SELECT
      paginated_tickets.*,
      COALESCE(msg_count.message_count, 0) as message_count,
      last_msg.last_message_preview,
      COALESCE(att_stats.attachment_count, 0) as attachment_count,
      last_msg.last_message_sender_email,
      last_msg.last_message_sender_name,
      last_msg.last_message_at
    FROM paginated_tickets
    LEFT JOIN (
      SELECT messages.ticket_id, COUNT(*) as message_count
      FROM messages
      INNER JOIN paginated_tickets ON messages.ticket_id = paginated_tickets.id
      GROUP BY messages.ticket_id
    ) msg_count ON msg_count.ticket_id = paginated_tickets.id
    LEFT JOIN (
      SELECT DISTINCT ON (messages.ticket_id)
        messages.ticket_id,
        SUBSTR(messages.body, 1, 250) as last_message_preview,
        messages.sender_email as last_message_sender_email,
        messages.sender_name as last_message_sender_name,
        messages.created_at as last_message_at
      FROM messages
      INNER JOIN paginated_tickets ON messages.ticket_id = paginated_tickets.id
      ORDER BY messages.ticket_id, messages.created_at DESC
    ) last_msg ON last_msg.ticket_id = paginated_tickets.id
    LEFT JOIN (
      SELECT messages.ticket_id, COUNT(*) as attachment_count
      FROM attachments
      INNER JOIN messages ON attachments.message_id = messages.id
      INNER JOIN paginated_tickets ON messages.ticket_id = paginated_tickets.id
      GROUP BY messages.ticket_id
    ) att_stats ON att_stats.ticket_id = paginated_tickets.id
    ORDER BY COALESCE(paginated_tickets.last_message_at, paginated_tickets.created_at) ${sortDirection}, paginated_tickets.id ${sortDirection}`;
}

export const ticketQueries = {

  async getById(id: number): Promise<Ticket | undefined> {
    return queryOne<Ticket>(`SELECT ${TICKET_COLUMNS} FROM tickets WHERE id = $1`, [id]);
  },

  async getByMessageId(messageId: string): Promise<Ticket | undefined> {
    return queryOne<Ticket>(`SELECT ${TICKET_COLUMNS} FROM tickets WHERE message_id = $1`, [messageId]);
  },

  async create(subject: string, customerEmail: string, customerName: string | null, replyToEmail: string | null, messageId: string | null, status: TicketStatus, priority: TicketPriority, assigneeId: number | null, followUpAt: string | null = null): Promise<number> {
    const result = await queryOne<{ id: number }>(
      `INSERT INTO tickets (subject, customer_email, customer_name, reply_to_email, message_id, status, priority, assignee_id, follow_up_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING id`,
      [subject, customerEmail, customerName, replyToEmail, messageId, status, priority, assigneeId, followUpAt]
    );
    return result!.id;
  },

  async countByStatus(): Promise<Array<{ status: TicketStatus; count: number }>> {
    return query<{ status: TicketStatus; count: number }>(
      'SELECT status, COUNT(*)::integer AS count FROM tickets GROUP BY status'
    );
  },

  async updateStatus(status: TicketStatus, id: number): Promise<void> {
    await execute('UPDATE tickets SET status = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2', [status, id]);
  },

  async updatePriority(priority: TicketPriority, id: number): Promise<void> {
    await execute('UPDATE tickets SET priority = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2', [priority, id]);
  },

  async updateAssignee(assigneeId: number | null, id: number): Promise<void> {
    await execute('UPDATE tickets SET assignee_id = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2', [assigneeId, id]);
  },

  async updateCustomerEmail(email: string, id: number): Promise<void> {
    await execute('UPDATE tickets SET customer_email = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2', [email, id]);
  },

  async updateCustomerName(name: string | null, id: number): Promise<void> {
    await execute('UPDATE tickets SET customer_name = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2', [name, id]);
  },

  async unassignTicketsByUser(userId: number): Promise<void> {
    await execute('UPDATE tickets SET assignee_id = NULL, updated_at = CURRENT_TIMESTAMP WHERE assignee_id = $1', [userId]);
  },

  async updateMessageId(messageId: string, id: number): Promise<void> {
    await execute('UPDATE tickets SET message_id = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2', [messageId, id]);
  },

  async updateFollowUp(followUpAt: string | null, id: number): Promise<void> {
    await execute('UPDATE tickets SET follow_up_at = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2', [followUpAt, id]);
  },

  async getByFollowUpDateRange(startDate: string, endDate: string): Promise<Ticket[]> {
    return query<Ticket>(
      `SELECT ${TICKET_COLUMNS} FROM tickets
       WHERE follow_up_at >= $1 AND follow_up_at < $2
       ORDER BY follow_up_at ASC`,
      [startDate, endDate]
    );
  },

  async getWithFollowUps(): Promise<Ticket[]> {
    return query<Ticket>(
      `SELECT ${TICKET_COLUMNS} FROM tickets
       WHERE follow_up_at IS NOT NULL
       ORDER BY follow_up_at ASC`
    );
  },





  async countByCustomerEmail(email: string): Promise<number> {
    const result = await queryOne<{ count: string }>('SELECT COUNT(*) as count FROM tickets WHERE customer_email = $1', [email]);
    // COUNT(*) is bigint, which pg returns as a string
    return Number(result?.count ?? 0);
  },

  async delete(id: number): Promise<void> {
    await execute('DELETE FROM tickets WHERE id = $1', [id]);
  },

  async getDistinctCustomerEmails(search?: string): Promise<{ email: string }[]> {
    if (search && search.length > 0) {
      // Filter by search term with ILIKE for case-insensitive matching
      return query<{ email: string }>(
        'SELECT DISTINCT customer_email as email FROM tickets WHERE customer_email IS NOT NULL AND customer_email ILIKE $1 ORDER BY customer_email LIMIT 50',
        [`%${search}%`]
      );
    }
    // Return empty array when no search term (don't fetch all emails)
    return [];
  },

  /**
   * Ticket list for the inbox (no search term) and search, newest activity first.
   *
   * Search picks a strategy by how common the term is (measured on production, 2026-10-07):
   * - A cheap probe collects up to SEARCH_EXACT_CAP raw matches. Under the cap the term is rare:
   *   collect every match, sort, and return an exact total (an email address: ~0.1 s).
   * - At the cap the term is common: walk tickets newest-first and stop once the page is full
   *   ("refund", 15k tickets: 25 s -> 0.8 s; "gmail.com", 170k: timeout -> 0.4 s). The total is
   *   then only known to be at least the cap (totalCapped).
   * - Matching uses the full-text indexes, addresses, subject, ticket id, Message-ID and tag names.
   *   A substring match on message bodies (the slowest part: 11-16 s for a common word, and it
   *   added 0.2% more tickets) runs only when nothing else matched.
   */
  async searchWithFilters(
    searchTerm: string,
    options: {
      status?: string[];
      assigneeId?: number | null;
      customerEmail?: string;
      tagId?: number;
      followUp?: 'all' | 'due' | 'overdue' | 'scheduled';
      limit?: number;
      offset?: number;
      sortOrder?: 'asc' | 'desc';
    }
  ): Promise<TicketListPage> {
    const { status, assigneeId, customerEmail, tagId, limit = 50, offset = 0, sortOrder = 'desc' } = options;

    // No search term: plain filtered list
    if (!searchTerm) {
      const tickets = await getTicketsFiltered(options);
      const total = tickets.length > 0 ? Number(tickets[0].total_count) : 0;
      return { tickets, total, totalCapped: false, hasMore: offset + limit < total };
    }

    // Values by name; each query is written with {{name}} and numbered by bind(), which passes
    // only the values that query uses (Postgres rejects parameters a query never references)
    const ticketIdNum = parseInt(searchTerm, 10);
    const isNumericSearch = !isNaN(ticketIdNum) && ticketIdNum.toString() === searchTerm && ticketIdNum <= 2147483647;
    const values: Record<string, unknown> = {
      term: searchTerm,
      pattern: `%${searchTerm}%`,
      ticketId: isNumericSearch ? ticketIdNum : 0, // 0 = not a ticket id
      limit,
      walkLimit: limit + 1,
      offset,
    };

    // Filters over tickets (+ tag join)
    const filters: string[] = [];
    let tagJoin = '';
    if (tagId !== undefined) {
      tagJoin = 'INNER JOIN ticket_tags ON tickets.id = ticket_tags.ticket_id';
      filters.push('ticket_tags.tag_id = {{tagId}}');
      values.tagId = tagId;
    }
    if (status && status.length > 0) {
      filters.push('tickets.status = ANY({{status}})');
      values.status = status;
    }
    if (assigneeId !== undefined) {
      if (assigneeId === null) {
        filters.push('tickets.assignee_id IS NULL');
      } else {
        filters.push('tickets.assignee_id = {{assigneeId}}');
        values.assigneeId = assigneeId;
      }
    }
    if (customerEmail) {
      filters.push('tickets.customer_email = {{customerEmail}}');
      values.customerEmail = customerEmail;
    }
    const filterWhere = filters.map((f) => `AND ${f}`).join(' ');
    const sortDirection = sortOrder === 'asc' ? 'ASC' : 'DESC';

    const bind = (sql: string): [string, unknown[]] => {
      const names: string[] = [];
      const text = sql.replace(/\{\{(\w+)\}\}/g, (_, name: string) => {
        if (!names.includes(name)) names.push(name);
        return `$${names.indexOf(name) + 1}`;
      });
      return [text, names.map((name) => values[name])];
    };
    const tsq = "plainto_tsquery('english', {{term}})";

    // Every way a ticket can match, each a list of ticket ids (the body substring match is separate)
    const matchSources = [
      'SELECT id FROM tickets WHERE id = {{ticketId}} AND {{ticketId}} != 0',
      `SELECT id FROM tickets WHERE search_vector @@ ${tsq}`,
      `SELECT ticket_id FROM messages WHERE search_vector @@ ${tsq}`,
      'SELECT id FROM tickets WHERE customer_email ILIKE {{pattern}} OR subject ILIKE {{pattern}}',
      // Message-ID: exact match (with or without <>) via its btree index
      "SELECT id FROM tickets WHERE message_id = {{term}} OR message_id = '<' || {{term}} || '>'",
      'SELECT ticket_id FROM messages WHERE sender_email ILIKE {{pattern}} OR to_emails ILIKE {{pattern}} OR cc_emails ILIKE {{pattern}}',
      'SELECT ticket_tags.ticket_id FROM tags JOIN ticket_tags ON tags.id = ticket_tags.tag_id WHERE tags.name ILIKE {{pattern}}',
    ];
    const bodySource = 'SELECT ticket_id AS id FROM messages WHERE body ILIKE {{pattern}}';

    // Probe: UNION ALL streams, so LIMIT stops it early for a common term (15-330 ms on prod).
    // Duplicates count too, which at worst sends a borderline term down the walk.
    const probe = await queryOne<{ hits: number }>(...bind(`
      SELECT COUNT(*)::int AS hits FROM (
        SELECT 1 FROM (${matchSources.join('\n UNION ALL ')}) s LIMIT ${SEARCH_EXACT_CAP}
      ) capped
    `));

    if ((probe?.hits ?? 0) >= SEARCH_EXACT_CAP) {
      // Common term: walk newest-first and stop at the page (+1 row to know whether there is more)
      const rows = await query<any>(...bind(`
        WITH paginated_tickets AS (
          SELECT ${TICKET_COLUMNS}
          FROM tickets
          ${tagJoin}
          WHERE (
            tickets.id = {{ticketId}}
            OR tickets.search_vector @@ ${tsq}
            OR tickets.customer_email ILIKE {{pattern}} OR tickets.subject ILIKE {{pattern}}
            OR tickets.message_id = {{term}} OR tickets.message_id = '<' || {{term}} || '>'
            -- Postgres runs these as one up-front lookup of matching ids, not per ticket: per-ticket
            -- checks (forced with OFFSET 0) won for the commonest words but timed out on mid-frequency
            -- ones like "paypal", whose matches go back months
            OR EXISTS (
              SELECT 1 FROM messages
              WHERE messages.ticket_id = tickets.id
                AND (messages.search_vector @@ ${tsq} OR messages.sender_email ILIKE {{pattern}}
                     OR messages.to_emails ILIKE {{pattern}} OR messages.cc_emails ILIKE {{pattern}})
            )
            OR EXISTS (
              SELECT 1 FROM ticket_tags tt JOIN tags ON tags.id = tt.tag_id
              WHERE tt.ticket_id = tickets.id AND tags.name ILIKE {{pattern}}
            )
          ) ${filterWhere}
          ORDER BY COALESCE(tickets.last_message_at, tickets.created_at) ${sortDirection}, tickets.id ${sortDirection}
          LIMIT {{walkLimit}} OFFSET {{offset}}
        )
        ${ticketListStatsSql(sortDirection)}
      `));
      const tickets = rows.slice(0, limit);
      const hasMore = rows.length > limit;
      // Reached the end (e.g. filters narrowed it down): the count is exact after all
      if (!hasMore) return { tickets, total: offset + tickets.length, totalCapped: false, hasMore };
      return { tickets, total: Math.max(SEARCH_EXACT_CAP, offset + tickets.length), totalCapped: true, hasMore };
    }

    // Rare term: collect every match, sort, exact total
    const exact = (sources: string[]) => query<any>(...bind(`
      WITH search_tickets AS (
        ${sources.join('\n UNION ')}
      ),
      filtered_tickets AS (
        SELECT ${TICKET_COLUMNS}
        FROM tickets
        INNER JOIN search_tickets ON tickets.id = search_tickets.id
        ${tagJoin}
        WHERE TRUE ${filterWhere}
      ),
      paginated_tickets AS (
        SELECT filtered_tickets.*, (SELECT COUNT(*) FROM filtered_tickets) AS total_count
        FROM filtered_tickets
        ORDER BY COALESCE(filtered_tickets.last_message_at, filtered_tickets.created_at) ${sortDirection}, filtered_tickets.id ${sortDirection}
        LIMIT {{limit}} OFFSET {{offset}}
      )
      ${ticketListStatsSql(sortDirection)}
    `));

    // Nothing else matched: try a substring of message bodies ("refun", "cancel/refund"), on
    // every page. Needs 3+ characters, the shortest pattern the body's trigram index can serve.
    const bodyOnly = (probe?.hits ?? 0) === 0 && searchTerm.length >= 3;
    // A long number (a ticket or order number) is rare in bodies, so also find the tickets that
    // mention it, e.g. "re: ticket #623950" in a later thread
    const withBody = isNumericSearch && searchTerm.length >= 5;
    const tickets = await exact(bodyOnly ? [bodySource] : withBody ? [...matchSources, bodySource] : matchSources);
    const total = tickets.length > 0 ? Number(tickets[0].total_count) : 0;
    return { tickets, total, totalCapped: false, hasMore: offset + limit < total };
  },


  /**
   * Generic per-customer aggregation.
   *
   * Given a set of customer emails and one or more named "facets" (each a
   * combination of generic ticket filters), returns, for every requested
   * email, the count of that customer's tickets matching each facet plus the
   * most recent matching message timestamp.
   *
   * This is a tenant-agnostic reporting primitive: the caller supplies all
   * filter values (statuses, sender address, tag names, ...), so no
   * domain-specific behaviour lives here. Emails are matched case-insensitively.
   *
   * Returns a complete shape — every requested email has an entry for every
   * facet, defaulting to { count: 0, last_message_at: null }. Timestamps are
   * raw PostgreSQL strings; callers normalize them to ISO 8601.
   */
  async aggregateByCustomer(
    emails: string[],
    facets: Record<string, CustomerAggregateFacet>
  ): Promise<Record<string, Record<string, { count: number; last_message_at: string | null }>>> {
    const normalizedEmails = [...new Set(emails.map(e => e.trim().toLowerCase()).filter(Boolean))];
    const facetNames = Object.keys(facets);

    // Seed a complete, predictable result shape.
    const results: Record<string, Record<string, { count: number; last_message_at: string | null }>> = {};
    for (const email of normalizedEmails) {
      results[email] = {};
      for (const name of facetNames) {
        results[email][name] = { count: 0, last_message_at: null };
      }
    }

    if (normalizedEmails.length === 0 || facetNames.length === 0) {
      return results;
    }

    // Run one grouped aggregate per facet, then merge into the seeded shape.
    for (const name of facetNames) {
      const facet = facets[name] || {};
      const params: any[] = [normalizedEmails];
      let p = 2; // $1 is the email array

      const cohortClauses: string[] = ['LOWER(t.customer_email) = ANY($1::text[])'];
      if (facet.status && facet.status.length > 0) {
        cohortClauses.push(`t.status = ANY($${p++}::text[])`);
        params.push(facet.status);
      }

      const havingClauses: string[] = [];
      if (facet.last_sender_email) {
        havingClauses.push(`stats.last_sender ILIKE $${p++}`);
        params.push(facet.last_sender_email);
      }
      if (typeof facet.min_message_count === 'number') {
        havingClauses.push(`stats.msg_count >= $${p++}`);
        params.push(facet.min_message_count);
      }
      if (facet.tag) {
        havingClauses.push(
          `EXISTS (SELECT 1 FROM ticket_tags tt JOIN tags tg ON tg.id = tt.tag_id WHERE tt.ticket_id = stats.id AND tg.name = $${p++})`
        );
        params.push(facet.tag);
      }
      if (facet.exclude_tag) {
        havingClauses.push(
          `NOT EXISTS (SELECT 1 FROM ticket_tags tt JOIN tags tg ON tg.id = tt.tag_id WHERE tt.ticket_id = stats.id AND tg.name = $${p++})`
        );
        params.push(facet.exclude_tag);
      }

      const cohortWhere = cohortClauses.join(' AND ');
      const havingWhere = havingClauses.length > 0 ? `WHERE ${havingClauses.join(' AND ')}` : '';

      const sql = `
        WITH cohort AS (
          SELECT t.id, LOWER(t.customer_email) AS email
          FROM tickets t
          WHERE ${cohortWhere}
        ),
        msg AS (
          SELECT ticket_id, COUNT(*) AS msg_count, MAX(created_at) AS last_at
          FROM messages
          WHERE ticket_id IN (SELECT id FROM cohort)
          GROUP BY ticket_id
        ),
        last_sender AS (
          SELECT DISTINCT ON (ticket_id) ticket_id, sender_email
          FROM messages
          WHERE ticket_id IN (SELECT id FROM cohort)
          ORDER BY ticket_id, created_at DESC
        ),
        stats AS (
          SELECT c.id, c.email,
                 COALESCE(msg.msg_count, 0) AS msg_count,
                 last_sender.sender_email AS last_sender,
                 msg.last_at
          FROM cohort c
          LEFT JOIN msg ON msg.ticket_id = c.id
          LEFT JOIN last_sender ON last_sender.ticket_id = c.id
        )
        SELECT email, COUNT(*)::int AS count, MAX(last_at)::text AS last_message_at
        FROM stats
        ${havingWhere}
        GROUP BY email
      `;

      const rows = await query<{ email: string; count: number; last_message_at: string | null }>(sql, params);
      for (const row of rows) {
        if (!results[row.email]) results[row.email] = {};
        results[row.email][name] = {
          count: Number(row.count) || 0,
          last_message_at: row.last_message_at,
        };
      }
    }

    return results;
  },
};

/** SQL for a sender's bare, lowercased address ("Name <a@b.c>" -> "a@b.c") */
const ADDRESS_OF = (col: string) => `lower(trim(COALESCE(substring(${col} from '<([^>]+)>'), ${col})))`;

export const teamActivityQueries = {
  /**
   * Emails and notes written by signed-in users in the range (excluding the API-key user).
   * customer_at: for an email that answers a customer, the customer email it answers - the
   * latest one before it, provided no email from us went out in between (otherwise NULL:
   * a follow-up, still work but not a reply to time).
   */
  async getAuthoredMessages(startDate: string, endDate: string, ourAddresses: string[], excludeUserId: number): Promise<{
    user_id: number; type: string; at: string; delivered_at: string; scheduled: boolean; customer_at: string | null;
  }[]> {
    return query(
      `SELECT m.author_user_id AS user_id,
              m.type,
              (EXTRACT(EPOCH FROM m.created_at) * 1000)::bigint AS at,
              (EXTRACT(EPOCH FROM COALESCE(m.sent_at, m.scheduled_at, m.created_at)) * 1000)::bigint AS delivered_at,
              (m.scheduled_at IS NOT NULL) AS scheduled,
              CASE WHEN NOT EXISTS (
                     SELECT 1 FROM messages o
                     WHERE o.ticket_id = m.ticket_id
                       AND o.type = 'email'
                       AND o.created_at > cust.created_at AND o.created_at < m.created_at
                       AND ${ADDRESS_OF('o.sender_email')} = ANY($3::text[]))
                   THEN (EXTRACT(EPOCH FROM cust.created_at) * 1000)::bigint
              END AS customer_at
       FROM messages m
       LEFT JOIN LATERAL (
         SELECT c.created_at
         FROM messages c
         WHERE m.type = 'email'
           AND c.ticket_id = m.ticket_id
           AND c.type = 'email'
           AND c.created_at < m.created_at
           AND ${ADDRESS_OF('c.sender_email')} <> ALL($3::text[])
         ORDER BY c.created_at DESC
         LIMIT 1
       ) cust ON true
       WHERE m.author_user_id IS NOT NULL
         AND m.author_user_id <> $4
         AND m.type IN ('email', 'note')
         AND m.created_at >= $1 AND m.created_at < $2::date + interval '1 day'`,
      [startDate, endDate, ourAddresses.map(a => a.toLowerCase()), excludeUserId]
    );
  },

  /** Ticket changes users made by hand in the range (status, assignee, priority, ...) */
  async getManualChanges(startDate: string, endDate: string, excludeUserId: number): Promise<{
    user_id: number; field_name: string; new_value: string | null; at: string;
  }[]> {
    return query(
      `SELECT changed_by_user_id AS user_id, field_name, new_value,
              (EXTRACT(EPOCH FROM changed_at) * 1000)::bigint AS at
       FROM ticket_history
       WHERE change_source = 'manual'
         AND changed_by_user_id IS NOT NULL
         AND changed_by_user_id <> $3
         AND changed_at >= $1 AND changed_at < $2::date + interval '1 day'`,
      [startDate, endDate, excludeUserId]
    );
  },

  /**
   * Tickets waiting on us right now (new/open), per assignee, by how long the customer has
   * been waiting: since their latest email, or since the ticket was created if it has none.
   */
  async getOpenBacklog(ourAddresses: string[]): Promise<{
    user_id: number | null; name: string; bucket: string; count: number;
  }[]> {
    return query(
      `SELECT t.assignee_id AS user_id,
              COALESCE(u.name, 'Unassigned') AS name,
              CASE
                WHEN now() AT TIME ZONE 'UTC' - COALESCE(cust.created_at, t.created_at) < interval '1 day' THEN 'under_1d'
                WHEN now() AT TIME ZONE 'UTC' - COALESCE(cust.created_at, t.created_at) < interval '3 days' THEN '1_3d'
                WHEN now() AT TIME ZONE 'UTC' - COALESCE(cust.created_at, t.created_at) < interval '7 days' THEN '3_7d'
                ELSE 'over_7d'
              END AS bucket,
              COUNT(*)::integer AS count
       FROM tickets t
       LEFT JOIN users u ON u.id = t.assignee_id
       LEFT JOIN LATERAL (
         SELECT c.created_at FROM messages c
         WHERE c.ticket_id = t.id AND c.type = 'email'
           AND ${ADDRESS_OF('c.sender_email')} <> ALL($1::text[])
         ORDER BY c.created_at DESC
         LIMIT 1
       ) cust ON true
       WHERE t.status IN ('new', 'open')
       GROUP BY 1, 2, 3`,
      [ourAddresses.map(a => a.toLowerCase())]
    );
  },

  /**
   * Open (new/open) tickets per assignee, and how many are waiting on us: the last email on
   * the ticket came from outside (notes don't count), not from an automated no-reply sender.
   * wait_days is measured from that last outside email.
   */
  async getOpenByAssignee(ourAddresses: string[]): Promise<{
    user_id: number | null; name: string; open: number; waiting: number; waiting_over_7d: number; oldest_wait_days: number | null;
  }[]> {
    return query(
      `SELECT t.assignee_id AS user_id,
              COALESCE(u.name, 'Unassigned') AS name,
              COUNT(*)::integer AS open,
              COUNT(*) FILTER (WHERE w.waiting)::integer AS waiting,
              COUNT(*) FILTER (WHERE w.waiting AND w.wait_days > 7)::integer AS waiting_over_7d,
              FLOOR(MAX(w.wait_days) FILTER (WHERE w.waiting))::integer AS oldest_wait_days
       FROM tickets t
       LEFT JOIN users u ON u.id = t.assignee_id
       LEFT JOIN LATERAL (
         SELECT m.sender_email, m.created_at FROM messages m
         WHERE m.ticket_id = t.id AND m.type = 'email'
         ORDER BY m.created_at DESC
         LIMIT 1
       ) last ON true
       CROSS JOIN LATERAL (
         SELECT last.sender_email IS NOT NULL
                  AND ${ADDRESS_OF('last.sender_email')} <> ALL($1::text[])
                  AND ${ADDRESS_OF('last.sender_email')} !~ '^(no-?reply|do-?not-?reply|mailer-daemon|postmaster|notifications?|vmnotify)@' AS waiting,
                EXTRACT(EPOCH FROM (now() AT TIME ZONE 'UTC' - last.created_at)) / 86400 AS wait_days
       ) w
       WHERE t.status IN ('new', 'open')
       GROUP BY 1, 2
       ORDER BY waiting DESC, open DESC`,
      [ourAddresses.map(a => a.toLowerCase())]
    );
  },

  /**
   * Emails per local day: from customers, written by the team, and sent by automations
   * (from one of our addresses but not written by a signed-in agent).
   * userId narrows to that person: their tickets' customer emails and automated sends, and
   * the emails they wrote.
   */
  async getDailyEmails(startDate: string, endDate: string, timeZone: string, ourAddresses: string[], apiUserId: number, userId?: number): Promise<{
    date: string; received: number; team: number; automated: number;
  }[]> {
    return query(
      `SELECT to_char((m.created_at AT TIME ZONE 'UTC') AT TIME ZONE $3, 'YYYY-MM-DD') AS date,
              COUNT(*) FILTER (WHERE NOT ours AND ($5::int IS NULL OR t.assignee_id = $5))::integer AS received,
              COUNT(*) FILTER (WHERE ours AND m.author_user_id IS NOT NULL AND m.author_user_id <> $4
                               AND ($5::int IS NULL OR m.author_user_id = $5))::integer AS team,
              COUNT(*) FILTER (WHERE ours AND (m.author_user_id IS NULL OR m.author_user_id = $4)
                               AND ($5::int IS NULL OR t.assignee_id = $5))::integer AS automated
       FROM (
         SELECT m.*, ${ADDRESS_OF('m.sender_email')} = ANY($6::text[]) AS ours
         FROM messages m
         WHERE m.type = 'email'
           AND m.created_at >= $1 AND m.created_at < $2::date + interval '1 day'
       ) m
       JOIN tickets t ON t.id = m.ticket_id
       GROUP BY 1
       ORDER BY 1`,
      [startDate, endDate, timeZone, apiUserId, userId ?? null, ourAddresses.map(a => a.toLowerCase())]
    );
  },

  /** Customer emails received in the range, by the ticket's current assignee */
  async getCustomerEmailsByAssignee(startDate: string, endDate: string, ourAddresses: string[]): Promise<{
    user_id: number | null; count: number;
  }[]> {
    return query(
      `SELECT t.assignee_id AS user_id, COUNT(*)::integer AS count
       FROM messages c
       JOIN tickets t ON t.id = c.ticket_id
       WHERE c.type = 'email'
         AND c.created_at >= $1 AND c.created_at < $2::date + interval '1 day'
         AND ${ADDRESS_OF('c.sender_email')} <> ALL($3::text[])
       GROUP BY 1`,
      [startDate, endDate, ourAddresses.map(a => a.toLowerCase())]
    );
  },
};

export const messageQueries = {

  async getById(id: number): Promise<Message | undefined> {
    return queryOne<Message>('SELECT * FROM messages WHERE id = $1', [id]);
  },

  async countByTicketId(ticketId: number): Promise<number> {
    const result = await queryOne<{ count: string }>('SELECT COUNT(*) as count FROM messages WHERE ticket_id = $1', [ticketId]);
    return parseInt(result?.count || '0', 10);
  },

  async getByTicketId(ticketId: number): Promise<Message[]> {
    return query<Message>(`SELECT ${MESSAGE_COLUMNS} FROM messages WHERE ticket_id = $1 ORDER BY created_at ASC`, [ticketId]);
  },

  /** authorUserId: the signed-in user who wrote it (NULL for inbound email) - see migration 009 */
  async create(ticketId: number, senderEmail: string, senderName: string | null, body: string, type: string, messageId: string | null, bodyHtml: string | null, bodyHtmlStripped: string | null, emailMetadata: string | null, scheduledAt: string | null = null, toEmails: string[] | null = null, ccEmails: string[] | null = null, authorUserId: number | null = null): Promise<number> {
    const result = await queryOne<{ id: number }>(
      `INSERT INTO messages (ticket_id, sender_email, sender_name, body, type, message_id, body_html, body_html_stripped, email_metadata, scheduled_at, to_emails, cc_emails, author_user_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
       RETURNING id`,
      [ticketId, senderEmail, senderName, body, type, messageId, bodyHtml, bodyHtmlStripped, emailMetadata, scheduledAt, toEmails ? JSON.stringify(toEmails) : null, ccEmails ? JSON.stringify(ccEmails) : null, authorUserId]
    );
    return result!.id;
  },

  async getByEmailMessageId(messageId: string): Promise<Message | undefined> {
    return queryOne<Message>('SELECT * FROM messages WHERE message_id = $1 LIMIT 1', [messageId]);
  },

  async getLatestByTicket(ticketId: number): Promise<Message | undefined> {
    return queryOne<Message>('SELECT * FROM messages WHERE ticket_id = $1 ORDER BY created_at DESC LIMIT 1', [ticketId]);
  },

  async deleteByTicketId(ticketId: number): Promise<void> {
    await execute('DELETE FROM messages WHERE ticket_id = $1', [ticketId]);
  },

  async deleteById(id: number): Promise<void> {
    await execute('DELETE FROM messages WHERE id = $1', [id]);
  },

  async updateBodyHtml(id: number, bodyHtml: string): Promise<void> {
    await execute('UPDATE messages SET body_html = $1 WHERE id = $2', [bodyHtml, id]);
  },

  async updateTrackingToken(token: string, id: number): Promise<void> {
    await execute('UPDATE messages SET tracking_token = $1 WHERE id = $2', [token, id]);
  },

  async getByTrackingToken(token: string): Promise<Message | undefined> {
    return queryOne<Message>('SELECT * FROM messages WHERE tracking_token = $1 LIMIT 1', [token]);
  },

  async updateMessageId(messageId: string, id: number): Promise<void> {
    await execute('UPDATE messages SET message_id = $1 WHERE id = $2', [messageId, id]);
  },

  /** Stamp an immediately sent reply; scheduled replies get sent_at via claimScheduledForSending */
  async markSent(id: number): Promise<void> {
    await execute('UPDATE messages SET sent_at = CURRENT_TIMESTAMP WHERE id = $1', [id]);
  },

  /**
   * Atomically claim a scheduled message for sending by setting sent_at. Returns false if it
   * was already sent/claimed or cancelled (deleted), so it's sent at most once.
   */
  async claimScheduledForSending(id: number): Promise<boolean> {
    const result = await queryOne<{ id: number }>(
      'UPDATE messages SET sent_at = CURRENT_TIMESTAMP WHERE id = $1 AND sent_at IS NULL RETURNING id',
      [id]
    );
    return result !== undefined;
  },

  /** Undo claimScheduledForSending after a failed send, so the next poll retries it */
  async releaseScheduledClaim(id: number): Promise<void> {
    await execute('UPDATE messages SET sent_at = NULL WHERE id = $1', [id]);
  },

  async getScheduledDue(): Promise<Message[]> {
    return query<Message>(
      `SELECT * FROM messages
       WHERE scheduled_at IS NOT NULL
       AND sent_at IS NULL
       AND scheduled_at <= CURRENT_TIMESTAMP
       ORDER BY scheduled_at ASC`
    );
  },

  async getScheduledDueIds(): Promise<Array<{ id: number }>> {
    return query<{ id: number }>(
      `SELECT id FROM messages
       WHERE scheduled_at IS NOT NULL
       AND sent_at IS NULL
       AND scheduled_at <= CURRENT_TIMESTAMP
       ORDER BY scheduled_at ASC`
    );
  },

  async getRecentEmailsByTicketId(ticketId: number, excludeMessageId: number, limit: number = 5): Promise<Message[]> {
    return query<Message>(
      `SELECT id, ticket_id, sender_email, sender_name, body, type, message_id,
              CASE WHEN LENGTH(body_html) > 1000000 THEN NULL ELSE body_html END as body_html,
              body_html_stripped, email_metadata, created_at,
              tracking_token, sent_at, scheduled_at, to_emails, cc_emails
       FROM messages
       WHERE ticket_id = $1 AND type = 'email' AND id != $2
       ORDER BY created_at DESC
       LIMIT $3`,
      [ticketId, excludeMessageId, limit]
    );
  },

  /** Get all message_id/email_metadata for threading headers (no body content) */
  async getThreadingInfoByTicketId(ticketId: number): Promise<Array<{ sender_email: string; message_id: string; email_metadata: string | null }>> {
    return query<{ sender_email: string; message_id: string; email_metadata: string | null }>(
      `SELECT sender_email, message_id, email_metadata
       FROM messages
       WHERE ticket_id = $1 AND type = 'email' AND message_id IS NOT NULL
       ORDER BY created_at DESC`,
      [ticketId]
    );
  },

  async getScheduledByTicketId(ticketId: number): Promise<Message[]> {
    return query<Message>(
      `SELECT * FROM messages
       WHERE ticket_id = $1
       AND scheduled_at IS NOT NULL
       AND sent_at IS NULL
       ORDER BY scheduled_at ASC`,
      [ticketId]
    );
  },

  async cancelScheduled(id: number): Promise<boolean> {
    const result = await queryOne<{ id: number }>(
      `DELETE FROM messages
       WHERE id = $1
       AND scheduled_at IS NOT NULL
       AND sent_at IS NULL
       RETURNING id`,
      [id]
    );
    return result !== undefined;
  },
};

export const emailOpenQueries = {
  async create(messageId: number, trackingToken: string, userAgent: string | null, ipAddress: string | null): Promise<number> {
    const result = await queryOne<{ id: number }>(
      'INSERT INTO email_opens (message_id, tracking_token, user_agent, ip_address) VALUES ($1, $2, $3, $4) RETURNING id',
      [messageId, trackingToken, userAgent, ipAddress]
    );
    return result!.id;
  },

  async getByMessageId(messageId: number): Promise<any[]> {
    return query('SELECT * FROM email_opens WHERE message_id = $1 ORDER BY opened_at ASC', [messageId]);
  },

  /** Opens for several messages in one query (ordered by opened_at) */
  async getByMessageIds(messageIds: number[]): Promise<any[]> {
    return query('SELECT * FROM email_opens WHERE message_id = ANY($1) ORDER BY opened_at ASC', [messageIds]);
  },

  async getByTrackingToken(token: string): Promise<any[]> {
    return query('SELECT * FROM email_opens WHERE tracking_token = $1 ORDER BY opened_at ASC', [token]);
  },

  async getFirstOpenByMessageId(messageId: number): Promise<any | undefined> {
    return queryOne('SELECT * FROM email_opens WHERE message_id = $1 ORDER BY opened_at ASC LIMIT 1', [messageId]);
  },
};

export const attachmentQueries = {
  async getByMessageId(messageId: number): Promise<Attachment[]> {
    return query<Attachment>('SELECT * FROM attachments WHERE message_id = $1 ORDER BY created_at ASC', [messageId]);
  },

  /** Attachments for several messages in one query (ordered by created_at) */
  async getByMessageIds(messageIds: number[]): Promise<Attachment[]> {
    return query<Attachment>('SELECT * FROM attachments WHERE message_id = ANY($1) ORDER BY created_at ASC, id ASC', [messageIds]);
  },

  async create(messageId: number, filename: string, filePath: string, sizeBytes: number | null, mimeType: string | null): Promise<number> {
    const result = await queryOne<{ id: number }>(
      'INSERT INTO attachments (message_id, filename, file_path, size_bytes, mime_type) VALUES ($1, $2, $3, $4, $5) RETURNING id',
      [messageId, filename, filePath, sizeBytes, mimeType]
    );
    return result!.id;
  },

  async getById(id: number): Promise<Attachment | undefined> {
    return queryOne<Attachment>('SELECT * FROM attachments WHERE id = $1', [id]);
  },
};

export const userQueries = {
  async getAll(): Promise<User[]> {
    return query<User>('SELECT * FROM users ORDER BY created_at DESC');
  },

  async getActive(): Promise<User[]> {
    return query<User>('SELECT * FROM users WHERE active = TRUE ORDER BY name ASC');
  },

  async getById(id: number): Promise<User | undefined> {
    return queryOne<User>('SELECT * FROM users WHERE id = $1', [id]);
  },

  async getByEmail(email: string): Promise<User | undefined> {
    return queryOne<User>('SELECT * FROM users WHERE email = $1', [email]);
  },

  async getByAgentEmail(agentEmail: string): Promise<User | undefined> {
    return queryOne<User>('SELECT * FROM users WHERE agent_email = $1', [agentEmail]);
  },

  async create(email: string, passwordHash: string, name: string, role: UserRole): Promise<number> {
    const result = await queryOne<{ id: number }>(
      'INSERT INTO users (email, password_hash, name, role) VALUES ($1, $2, $3, $4) RETURNING id',
      [email, passwordHash, name, role]
    );
    return result!.id;
  },

  async update(email: string, name: string, role: UserRole, signature: string | null, agentEmail: string | null, aiProfile: string | null, active: boolean, id: number): Promise<void> {
    await execute(
      'UPDATE users SET email = $1, name = $2, role = $3, signature = $4, agent_email = $5, ai_profile = $6, active = $7 WHERE id = $8',
      [email, name, role, signature, agentEmail, aiProfile, active, id]
    );
  },

  async updatePassword(passwordHash: string, id: number): Promise<void> {
    await execute('UPDATE users SET password_hash = $1 WHERE id = $2', [passwordHash, id]);
  },

  async delete(id: number): Promise<void> {
    await execute('DELETE FROM users WHERE id = $1', [id]);
  },

  async getDistinctAgentEmails(search?: string): Promise<{ email: string }[]> {
    if (search && search.length > 0) {
      // Filter by search term with ILIKE for case-insensitive matching
      return query<{ email: string }>(
        'SELECT DISTINCT agent_email as email FROM users WHERE agent_email IS NOT NULL AND agent_email ILIKE $1 ORDER BY agent_email LIMIT 50',
        [`%${search}%`]
      );
    }
    // Return empty array when no search term (don't fetch all emails)
    return [];
  },
};

export const cannedResponseQueries = {
  async getAll(): Promise<CannedResponse[]> {
    return query<CannedResponse>('SELECT * FROM canned_responses ORDER BY title ASC');
  },

  async getById(id: number): Promise<CannedResponse | undefined> {
    return queryOne<CannedResponse>('SELECT * FROM canned_responses WHERE id = $1', [id]);
  },

  async create(title: string, content: string, createdBy: number | null): Promise<number> {
    const result = await queryOne<{ id: number }>(
      'INSERT INTO canned_responses (title, content, created_by) VALUES ($1, $2, $3) RETURNING id',
      [title, content, createdBy]
    );
    return result!.id;
  },

  async update(title: string, content: string, id: number): Promise<void> {
    await execute('UPDATE canned_responses SET title = $1, content = $2 WHERE id = $3', [title, content, id]);
  },

  async delete(id: number): Promise<void> {
    await execute('DELETE FROM canned_responses WHERE id = $1', [id]);
  },
};

export const draftQueries = {
  async getByTicketAndUser(ticketId: number, userId: number): Promise<Draft | undefined> {
    return queryOne<Draft>('SELECT * FROM drafts WHERE ticket_id = $1 AND user_id = $2', [ticketId, userId]);
  },

  async upsert(ticketId: number, userId: number, content: string): Promise<void> {
    await execute(
      `INSERT INTO drafts (ticket_id, user_id, content, updated_at)
       VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
       ON CONFLICT (ticket_id, user_id)
       DO UPDATE SET content = EXCLUDED.content, updated_at = CURRENT_TIMESTAMP`,
      [ticketId, userId, content]
    );
  },

  /** Save a draft, keeping one that is already there unless replace is set. False if it was kept. */
  async save(ticketId: number, userId: number, content: string, replace: boolean): Promise<boolean> {
    const saved = await queryOne<{ id: number }>(
      `INSERT INTO drafts (ticket_id, user_id, content, updated_at)
       VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
       ON CONFLICT (ticket_id, user_id)
       DO UPDATE SET content = EXCLUDED.content, updated_at = CURRENT_TIMESTAMP WHERE $4
       RETURNING ticket_id AS id`,
      [ticketId, userId, content, replace]
    );
    return saved !== undefined && saved !== null;
  },

  async delete(ticketId: number, userId: number): Promise<void> {
    await execute('DELETE FROM drafts WHERE ticket_id = $1 AND user_id = $2', [ticketId, userId]);
  },
};

const API_TOKEN_COLUMNS = 'id, user_id, name, token_hint, can_send, created_at, last_used_at';

export const apiTokenQueries = {
  async getByUserId(userId: number): Promise<ApiToken[]> {
    return query<ApiToken>(`SELECT ${API_TOKEN_COLUMNS} FROM api_tokens WHERE user_id = $1 ORDER BY created_at DESC, id DESC`, [userId]);
  },

  async getByHash(tokenHash: string): Promise<ApiToken | undefined> {
    return queryOne<ApiToken>(`SELECT ${API_TOKEN_COLUMNS} FROM api_tokens WHERE token_hash = $1`, [tokenHash]);
  },

  async create(userId: number, name: string, tokenHash: string, tokenHint: string, canSend: boolean): Promise<ApiToken> {
    const token = await queryOne<ApiToken>(
      `INSERT INTO api_tokens (user_id, name, token_hash, token_hint, can_send)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING ${API_TOKEN_COLUMNS}`,
      [userId, name, tokenHash, tokenHint, canSend]
    );
    return token!;
  },

  /** Record use, at most once a minute (agents make many calls in a row) */
  async touch(id: number): Promise<void> {
    await execute(
      `UPDATE api_tokens SET last_used_at = CURRENT_TIMESTAMP
       WHERE id = $1 AND (last_used_at IS NULL OR last_used_at < CURRENT_TIMESTAMP - interval '1 minute')`,
      [id]
    );
  },

  /** Delete one of the user's own tokens. False if they have no such token. */
  async delete(id: number, userId: number): Promise<boolean> {
    const deleted = await queryOne<{ id: number }>('DELETE FROM api_tokens WHERE id = $1 AND user_id = $2 RETURNING id', [id, userId]);
    return !!deleted;
  },
};

export const tagQueries = {
  async getAll(): Promise<Tag[]> {
    return query<Tag>('SELECT * FROM tags ORDER BY name');
  },

  async getById(id: number): Promise<Tag | undefined> {
    return queryOne<Tag>('SELECT * FROM tags WHERE id = $1', [id]);
  },

  async getByName(name: string): Promise<Tag | undefined> {
    return queryOne<Tag>('SELECT * FROM tags WHERE name = $1', [name]);
  },

  async create(name: string): Promise<number> {
    const result = await queryOne<{ id: number }>('INSERT INTO tags (name) VALUES ($1) RETURNING id', [name]);
    return result!.id;
  },

  async delete(id: number): Promise<void> {
    await execute('DELETE FROM tags WHERE id = $1', [id]);
  },
};

export const ticketTagQueries = {
  async getByTicketId(ticketId: number): Promise<Tag[]> {
    return query<Tag>(
      `SELECT tags.* FROM tags
       INNER JOIN ticket_tags ON tags.id = ticket_tags.tag_id
       WHERE ticket_tags.ticket_id = $1
       ORDER BY tags.name`,
      [ticketId]
    );
  },

  async addTagToTicket(ticketId: number, tagId: number): Promise<void> {
    await execute('INSERT INTO ticket_tags (ticket_id, tag_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [ticketId, tagId]);
  },

  async removeTagFromTicket(ticketId: number, tagId: number): Promise<void> {
    await execute('DELETE FROM ticket_tags WHERE ticket_id = $1 AND tag_id = $2', [ticketId, tagId]);
  },

  async getTicketsByTagId(tagId: number): Promise<{ ticket_id: number }[]> {
    return query<{ ticket_id: number }>('SELECT ticket_id FROM ticket_tags WHERE tag_id = $1', [tagId]);
  },

  async deleteByTicketId(ticketId: number): Promise<void> {
    await execute('DELETE FROM ticket_tags WHERE ticket_id = $1', [ticketId]);
  },

  async bulkGetByTicketIds(ticketIds: number[]): Promise<{ ticket_id: number; id: number; name: string; created_at: string }[]> {
    if (ticketIds.length === 0) {
      return [];
    }
    return query<{ ticket_id: number; id: number; name: string; created_at: string }>(
      `SELECT ticket_tags.ticket_id, tags.id, tags.name, tags.created_at
       FROM ticket_tags
       INNER JOIN tags ON tags.id = ticket_tags.tag_id
       WHERE ticket_tags.ticket_id = ANY($1)
       ORDER BY tags.name`,
      [ticketIds]
    );
  },
};

export const ticketReadQueries = {
  /** Record that a user has just opened (read) a ticket */
  async markRead(ticketId: number, userId: number): Promise<void> {
    await execute(
      `INSERT INTO ticket_reads (user_id, ticket_id, last_read_at) VALUES ($1, $2, CURRENT_TIMESTAMP)
       ON CONFLICT (user_id, ticket_id) DO UPDATE SET last_read_at = EXCLUDED.last_read_at`,
      [userId, ticketId]
    );
  },

  /**
   * Of these tickets, the ones unread for this user: they have a customer email (type 'email',
   * sender not one of ourAddresses) newer than the user's last read and their unread_since.
   * GREATEST skips the NULL last_read_at of a never-opened ticket.
   */
  async getUnreadTicketIds(ticketIds: number[], userId: number, ourAddresses: string[]): Promise<Set<number>> {
    if (ticketIds.length === 0) return new Set();
    const rows = await query<{ id: number }>(
      `SELECT t.id
       FROM unnest($1::int[]) AS t(id)
       JOIN users u ON u.id = $2
       LEFT JOIN ticket_reads r ON r.ticket_id = t.id AND r.user_id = $2
       WHERE EXISTS (
         SELECT 1 FROM messages m
         WHERE m.ticket_id = t.id
           AND m.type = 'email'
           AND m.created_at > GREATEST(r.last_read_at, u.unread_since)
           AND LOWER(TRIM(COALESCE(SUBSTRING(m.sender_email FROM '<([^>]+)>'), m.sender_email))) <> ALL($3::text[])
       )`,
      [ticketIds, userId, ourAddresses]
    );
    return new Set(rows.map(r => r.id));
  },
};

export const ticketHistoryQueries = {
  /**
   * Create a new history entry
   */
  async create(entry: TicketHistoryCreateRequest): Promise<TicketHistoryEntry> {
    const result = await queryOne<TicketHistoryEntry>(
      `INSERT INTO ticket_history
       (ticket_id, field_name, old_value, new_value, changed_by_user_id,
        changed_by_email, changed_by_name, change_source, notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING *`,
      [
        entry.ticket_id,
        entry.field_name,
        entry.old_value,
        entry.new_value,
        entry.changed_by_user_id,
        entry.changed_by_email,
        entry.changed_by_name,
        entry.change_source || 'manual',
        entry.notes || null,
      ]
    );
    return result!;
  },

  /**
   * Get full history for a ticket (ordered by most recent first)
   */
  async getByTicketId(ticketId: number): Promise<TicketHistoryEntry[]> {
    return query<TicketHistoryEntry>(
      `SELECT * FROM ticket_history
       WHERE ticket_id = $1
       ORDER BY changed_at DESC`,
      [ticketId]
    );
  },

  /**
   * Get history filtered by field name
   */
  async getByTicketAndField(
    ticketId: number,
    fieldName: string
  ): Promise<TicketHistoryEntry[]> {
    return query<TicketHistoryEntry>(
      `SELECT * FROM ticket_history
       WHERE ticket_id = $1 AND field_name = $2
       ORDER BY changed_at DESC`,
      [ticketId, fieldName]
    );
  },

  /**
   * Get recent changes across all tickets (admin audit log)
   */
  async getRecent(limit: number = 100): Promise<TicketHistoryEntry[]> {
    return query<TicketHistoryEntry>(
      `SELECT * FROM ticket_history
       ORDER BY changed_at DESC
       LIMIT $1`,
      [limit]
    );
  },

  /**
   * Get all changes by a specific user
   */
  async getByUser(userId: number, limit: number = 100): Promise<TicketHistoryEntry[]> {
    return query<TicketHistoryEntry>(
      `SELECT * FROM ticket_history
       WHERE changed_by_user_id = $1
       ORDER BY changed_at DESC
       LIMIT $2`,
      [userId, limit]
    );
  },

  /**
   * Count total history entries for a ticket
   */
  async countByTicket(ticketId: number): Promise<number> {
    const result = await queryOne<{ count: number }>(
      'SELECT COUNT(*) as count FROM ticket_history WHERE ticket_id = $1',
      [ticketId]
    );
    return result?.count || 0;
  },
};

// ============================================================================
// Helper Functions (matching SQLite interface)
// ============================================================================


export async function getTicketsFiltered(options: {
  status?: string[];
  assigneeId?: number | null;
  customerEmail?: string;
  tagId?: number;
  followUp?: 'all' | 'due' | 'overdue' | 'scheduled';
  limit?: number;
  offset?: number;
  sortOrder?: 'asc' | 'desc';
}): Promise<(Ticket & { message_count: number; last_message_preview: string | null; attachment_count: number; last_message_sender_email: string | null; last_message_sender_name: string | null; last_message_at: string | null; total_count: number; tags?: Tag[] })[]> {
  const { status, assigneeId, customerEmail, tagId, followUp, limit = 50, offset = 0, sortOrder = 'desc' } = options;

  // Build WHERE clause
  const whereClauses: string[] = [];
  const params: any[] = [];
  let paramIndex = 1;

  // Build JOIN clause for tag filtering
  let tagJoin = '';
  if (tagId !== undefined) {
    tagJoin = 'INNER JOIN ticket_tags ON tickets.id = ticket_tags.ticket_id';
    whereClauses.push(`ticket_tags.tag_id = $${paramIndex++}`);
    params.push(tagId);
  }

  if (status && status.length > 0) {
    whereClauses.push(`tickets.status = ANY($${paramIndex++})`);
    params.push(status);
  }

  if (assigneeId !== undefined) {
    if (assigneeId === null) {
      whereClauses.push('tickets.assignee_id IS NULL');
    } else {
      whereClauses.push(`tickets.assignee_id = $${paramIndex++}`);
      params.push(assigneeId);
    }
  }

  if (customerEmail) {
    whereClauses.push(`tickets.customer_email = $${paramIndex++}`);
    params.push(customerEmail);
  }

  // Follow-up filter: 'due' shows tickets without follow-up OR due now/past
  // 'overdue' shows only past due, 'scheduled' shows only future
  if (followUp && followUp !== 'all') {
    if (followUp === 'due') {
      // Show tickets without follow-up OR with follow-up due now or in the past
      whereClauses.push('(tickets.follow_up_at IS NULL OR tickets.follow_up_at <= NOW())');
    } else if (followUp === 'overdue') {
      // Show only tickets with follow-up in the past
      whereClauses.push('tickets.follow_up_at < NOW()');
    } else if (followUp === 'scheduled') {
      // Show only tickets with follow-up in the future
      whereClauses.push('tickets.follow_up_at > NOW()');
    }
  }

  const whereClause = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

  // Count separately (an index-friendly COUNT over the filter) so the page query can stop
  // after LIMIT rows instead of materializing every matching ticket
  const countRow = await queryOne<{ total_count: string }>(
    `SELECT COUNT(*) as total_count FROM tickets ${tagJoin} ${whereClause}`,
    params
  );
  const totalCount = parseInt(countRow?.total_count || '0', 10);

  // Add limit and offset
  params.push(limit, offset);
  const limitOffsetClause = `LIMIT $${paramIndex++} OFFSET $${paramIndex++}`;

  const sortDirection = sortOrder === 'asc' ? 'ASC' : 'DESC';

  // Page and display use the same order (last activity, as the search path does), so
  // infinite scroll doesn't skip or repeat tickets. ticket_tags' primary key is
  // (ticket_id, tag_id), so the tag join can't duplicate tickets: no DISTINCT needed.
  const queryText = `
    WITH paginated_tickets AS (
      SELECT ${TICKET_COLUMNS}
      FROM tickets
      ${tagJoin}
      ${whereClause}
      ORDER BY COALESCE(tickets.last_message_at, tickets.created_at) ${sortDirection}, tickets.id ${sortDirection}
      ${limitOffsetClause}
    )
    ${ticketListStatsSql(sortDirection)}
  `;

  const tickets = await query<any>(queryText, params);

  if (tickets.length === 0) {
    return [];
  }

  // Tags are attached by the route (attachTagsToTickets), for both the search and filter paths
  return tickets.map(ticket => ({ ...ticket, total_count: totalCount }));
}

export async function countTicketsFiltered(options: {
  status?: string[];
  assigneeId?: number | null;
  customerEmail?: string;
  tagId?: number;
}): Promise<number> {
  const { status, assigneeId, customerEmail, tagId } = options;

  // Build WHERE clause
  const whereClauses: string[] = [];
  const params: any[] = [];
  let paramIndex = 1;

  // Build JOIN clause for tag filtering
  let tagJoin = '';
  if (tagId !== undefined) {
    tagJoin = 'INNER JOIN ticket_tags ON tickets.id = ticket_tags.ticket_id';
    whereClauses.push(`ticket_tags.tag_id = $${paramIndex++}`);
    params.push(tagId);
  }

  if (status && status.length > 0) {
    whereClauses.push(`tickets.status = ANY($${paramIndex++})`);
    params.push(status);
  }

  if (assigneeId !== undefined) {
    if (assigneeId === null) {
      whereClauses.push('tickets.assignee_id IS NULL');
    } else {
      whereClauses.push(`tickets.assignee_id = $${paramIndex++}`);
      params.push(assigneeId);
    }
  }

  if (customerEmail) {
    whereClauses.push(`tickets.customer_email = $${paramIndex++}`);
    params.push(customerEmail);
  }

  const whereClause = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

  const result = await queryOne<{ count: number }>(
    `SELECT COUNT(DISTINCT tickets.id) as count
     FROM tickets
     ${tagJoin}
     ${whereClause}`,
    params
  );

  return result?.count || 0;
}

export async function getTicketById(id: number): Promise<Ticket | undefined> {
  return ticketQueries.getById(id);
}

export async function getMessagesByTicketId(ticketId: number): Promise<Message[]> {
  return messageQueries.getByTicketId(ticketId);
}

export async function getUserByEmail(email: string): Promise<User | undefined> {
  return userQueries.getByEmail(email);
}

export async function getUserById(id: number): Promise<User | undefined> {
  return userQueries.getById(id);
}

// Initialize with default admin user if none exists, or sync existing admin with .env
/**
 * User 1 is the default admin: its email, name and password come from .env (DEFAULT_ADMIN_*)
 * and are re-synced on every start, and the internal API key acts as this user. So the app
 * must not change those fields, its role or active flag, or delete it.
 */
export const DEFAULT_ADMIN_USER_ID = 1;

export async function ensureDefaultUser(): Promise<void> {
  const users = await userQueries.getAll();

  if (users.length === 0) {
    // Create default admin from environment configuration
    const hash = bcrypt.hashSync(config.defaultAdminPassword, 10);
    await userQueries.create(
      config.defaultAdminEmail,
      hash,
      config.defaultAdminName,
      'admin'
    );
    logger?.info({ email: config.defaultAdminEmail }, 'Created default admin user');
    if (config.defaultAdminEmail === 'admin@example.com' || config.defaultAdminPassword === 'admin123') {
      logger?.warn('Using default credentials - set DEFAULT_ADMIN_EMAIL and DEFAULT_ADMIN_PASSWORD in .env for production');
    }
  } else {
    // Sync the first user (ID=1, the default admin) with .env configuration
    const defaultAdmin = await getUserById(DEFAULT_ADMIN_USER_ID);
    if (defaultAdmin) {
      const updates: string[] = [];

      // Check if email needs updating
      if (defaultAdmin.email !== config.defaultAdminEmail) {
        updates.push(`email: "${defaultAdmin.email}" → "${config.defaultAdminEmail}"`);
      }

      // Check if name needs updating
      if (defaultAdmin.name !== config.defaultAdminName) {
        updates.push(`name: "${defaultAdmin.name}" → "${config.defaultAdminName}"`);
      }

      // Check if password needs updating
      const passwordMatches = bcrypt.compareSync(config.defaultAdminPassword, defaultAdmin.password_hash);
      if (!passwordMatches) {
        updates.push('password');
      }

      // Update if there are changes
      if (updates.length > 0) {
        const newPasswordHash = bcrypt.hashSync(config.defaultAdminPassword, 10);
        await userQueries.update(
          config.defaultAdminEmail,
          config.defaultAdminName,
          defaultAdmin.role,
          defaultAdmin.signature || null,
          defaultAdmin.agent_email || null,
          defaultAdmin.ai_profile || null,
          defaultAdmin.active ?? true,
          defaultAdmin.id
        );
        await userQueries.updatePassword(newPasswordHash, defaultAdmin.id);
        logger?.info({ userId: defaultAdmin.id, updates }, 'Updated default admin user');
      }
    }
  }
}

// Clean up on exit
process.on('exit', () => {
  pool.end();
});

// ============================================================================
// Routing Rules
// ============================================================================

export const routingRuleQueries = {
  async getAll(): Promise<RoutingRule[]> {
    const rows = await query<any>(
      'SELECT * FROM routing_rules ORDER BY sort_order ASC, id ASC'
    );
    return rows.map(parseRule);
  },

  async getActive(): Promise<RoutingRule[]> {
    const rows = await query<any>(
      'SELECT * FROM routing_rules WHERE active = TRUE ORDER BY sort_order ASC, id ASC'
    );
    return rows.map(parseRule);
  },

  async getById(id: number): Promise<RoutingRule | undefined> {
    const row = await queryOne<any>('SELECT * FROM routing_rules WHERE id = $1', [id]);
    return row ? parseRule(row) : undefined;
  },

  async create(
    name: string,
    sortOrder: number,
    conditionGroups: RuleConditionGroup[],
    actions: RuleActions,
    active: boolean = true,
    stopProcessing: boolean = true
  ): Promise<RoutingRule> {
    const row = await queryOne<any>(
      `INSERT INTO routing_rules (name, sort_order, condition_groups, actions, active, stop_processing)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING *`,
      [name, sortOrder, JSON.stringify(conditionGroups), JSON.stringify(actions), active, stopProcessing]
    );
    return parseRule(row!);
  },

  async update(
    id: number,
    name: string,
    sortOrder: number,
    conditionGroups: RuleConditionGroup[],
    actions: RuleActions,
    active: boolean,
    stopProcessing: boolean
  ): Promise<RoutingRule | undefined> {
    const row = await queryOne<any>(
      `UPDATE routing_rules
       SET name = $1, sort_order = $2, condition_groups = $3, actions = $4, active = $5, stop_processing = $6
       WHERE id = $7
       RETURNING *`,
      [name, sortOrder, JSON.stringify(conditionGroups), JSON.stringify(actions), active, stopProcessing, id]
    );
    return row ? parseRule(row) : undefined;
  },

  async delete(id: number): Promise<void> {
    await execute('DELETE FROM routing_rules WHERE id = $1', [id]);
  },

  async reorder(newOrder: { id: number; sort_order: number }[]): Promise<void> {
    for (const { id, sort_order } of newOrder) {
      await execute('UPDATE routing_rules SET sort_order = $1 WHERE id = $2', [sort_order, id]);
    }
  },
};

function parseRule(row: any): RoutingRule {
  return {
    id: row.id,
    name: row.name,
    active: row.active,
    sort_order: row.sort_order,
    condition_groups: row.condition_groups || [],
    actions: row.actions || {},
    stop_processing: row.stop_processing ?? true,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

// Re-export types for downstream consumers
export type {
  ChangeSource,
  TicketHistoryEntry,
  TicketHistoryCreateRequest,
  RoutingRule,
  RuleConditionGroup,
  RuleActions,
} from './types.js';
