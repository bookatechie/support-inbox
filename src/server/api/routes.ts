/**
 * Fastify API routes
 */

import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import fastifyJwt from '@fastify/jwt';
import fastifyMultipart from '@fastify/multipart';
import bcrypt from 'bcryptjs';
import {
  routingRuleQueries,
  countTicketsFiltered,
  getTicketById,
  getUserByEmail,
  getUserById,
  userQueries,
  ticketQueries,
  messageQueries,
  emailOpenQueries,
  draftQueries,
  apiTokenQueries,
  cannedResponseQueries,
  attachmentQueries,
  tagQueries,
  ticketTagQueries,
  ticketHistoryQueries,
  ticketReadQueries,
  type CustomerAggregateFacet,
  DEFAULT_ADMIN_USER_ID,
} from '../lib/database-pg.js';
import { readAttachment, saveAttachment, deleteTicketAttachments, isUploadedAttachmentPath } from '../lib/file-storage.js';
import {
  createTicket,
  updateTicket,
  replyToTicket,
  getTicketWithMessages,
  getTicketStats,
  getOurAddresses,
  setLogger,
} from '../lib/ticket.js';
import { getTeamActivity, getReportInsights, assertTimeZone } from '../lib/team-activity.js';
import { checkEmailsNow } from '../workers/email-daemon.js';
import { handleSSE, sseEmitter, getClientCount } from './sse.js';
import { evaluateRulesDryRun } from '../lib/rules-engine.js';
import { isValidTicketStatus, isValidTicketPriority } from '../lib/validation.js';
import { sendNewEmail } from '../lib/email-sender.js';
import crypto from 'crypto';
import { sanitizeUser, sanitizeUsers } from '../lib/utils.js';
import { config } from '../lib/config.js';
import { createApiToken } from '../lib/api-tokens.js';
import type {
  ApiToken,
  Ticket,
  UserSafe,
  JwtPayload,
  LoginRequest,
  CreateTicketRequest,
  ReplyToTicketRequest,
  UpdateTicketRequest,
  UserRole,
} from '../lib/types.js';

// Extend Fastify types
declare module 'fastify' {
  interface FastifyInstance {
    authenticate: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  }
}

// Extend @fastify/jwt to properly type the user
declare module '@fastify/jwt' {
  interface FastifyJWT {
    user: UserSafe;
  }
}

// ============================================================================
// Helper Functions
// ============================================================================

/**
 * Parse filter parameters from query string
 */
function parseFilterParams(query: {
  status?: string;
  assignee_id?: string;
  customer_email?: string;
  tag_id?: string;
  follow_up?: string;
}) {
  // Parse status filter
  const statuses = query.status ? query.status.split(',').map(s => s.trim()) : undefined;

  // Parse assignee filter
  let assigneeId: number | null | undefined = undefined;
  if (query.assignee_id === 'null' || query.assignee_id === 'unassigned') {
    assigneeId = null;
  } else if (query.assignee_id) {
    const assigneeIdNum = parseInt(query.assignee_id, 10);
    if (!isNaN(assigneeIdNum)) {
      assigneeId = assigneeIdNum;
    }
  }

  // Parse tag filter
  let tagId: number | undefined = undefined;
  if (query.tag_id) {
    const tagIdNum = parseInt(query.tag_id, 10);
    if (!isNaN(tagIdNum)) {
      tagId = tagIdNum;
    }
  }

  // Parse follow-up filter: 'all' | 'due' | 'overdue' | 'scheduled'
  const followUp = query.follow_up as 'all' | 'due' | 'overdue' | 'scheduled' | undefined;

  return {
    statuses,
    assigneeId,
    customerEmail: query.customer_email,
    tagId,
    followUp,
  };
}

/** Image types safe to render inline (no SVG — it can carry script) */
const INLINE_IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);

/**
 * Build a Content-Disposition header with a quote-safe ASCII fallback and an
 * RFC 5987 UTF-8 filename (filenames come from email senders)
 */
function contentDisposition(type: 'inline' | 'attachment', filename: string): string {
  const fallback = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `${type}; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

/**
 * Convert PostgreSQL timestamp (without timezone) to ISO 8601 UTC string
 * PostgreSQL 'timestamp without time zone' stores UTC timestamps
 * We just need to format them as ISO strings by adding 'T' and 'Z'
 */
function toISOString(timestamp: string | Date | null): string | null {
  if (!timestamp) return null;

  // If already a Date object, convert to ISO string
  if (timestamp instanceof Date) {
    return timestamp.toISOString();
  }

  // If it's a string, format it
  // PostgreSQL format: "2025-11-20 14:38:08.192614"
  // Convert to ISO format: "2025-11-20T14:38:08.192Z"
  // Replace space with 'T' and append 'Z' to indicate UTC
  return timestamp.replace(' ', 'T') + 'Z';
}

/**
 * Mark which tickets have a customer email this user hasn't seen yet (is_unread), for the
 * bold rows in the inbox and search
 */
async function attachUnreadToTickets(tickets: any[], userId: number) {
  if (tickets.length === 0) return;
  const unread = await ticketReadQueries.getUnreadTicketIds(
    tickets.map(t => t.id),
    userId,
    [...await getOurAddresses()]
  );
  for (const ticket of tickets) ticket.is_unread = unread.has(ticket.id);
}

/**
 * Convert timestamp fields to proper ISO 8601 UTC format
 */
function normalizeTimestamps(tickets: any[]) {
  tickets.forEach(ticket => {
    ticket.created_at = toISOString(ticket.created_at);
    ticket.updated_at = toISOString(ticket.updated_at);
    ticket.last_message_at = toISOString(ticket.last_message_at);
    ticket.follow_up_at = toISOString(ticket.follow_up_at);
  });
}

/**
 * Load and attach tags to tickets
 */
async function attachTagsToTickets(tickets: any[]) {
  if (tickets.length === 0) return;

  const ticketIds = tickets.map(t => t.id);
  const allTicketTags = await ticketTagQueries.bulkGetByTicketIds(ticketIds);

  const tagsByTicketId = new Map<number, any[]>();
  for (const row of allTicketTags) {
    if (!tagsByTicketId.has(row.ticket_id)) {
      tagsByTicketId.set(row.ticket_id, []);
    }
    tagsByTicketId.get(row.ticket_id)!.push({
      id: row.id,
      name: row.name,
      created_at: row.created_at,
    });
  }

  tickets.forEach((ticket: any) => {
    ticket.tags = tagsByTicketId.get(ticket.id) || [];
  });
}

export default async function routes(fastify: FastifyInstance) {
  // Set logger for ticket business logic
  setLogger(fastify.log);

  // Register JWT plugin
  await fastify.register(fastifyJwt, {
    secret: config.jwtSecret,
  });

  // Register multipart plugin for file uploads
  await fastify.register(fastifyMultipart, {
    limits: {
      fileSize: 50 * 1024 * 1024, // 50MB max file size
    },
  });

  // Authentication decorator
  fastify.decorate('authenticate', async function (request: FastifyRequest, reply: FastifyReply) {
    try {
      // Check for API key first (X-API-Key header)
      const apiKey = request.headers['x-api-key'];
      if (apiKey && config.internalApiKey && apiKey === config.internalApiKey) {
        // Valid internal API key - use the default admin user (ID 1)
        const adminUser = await getUserById(DEFAULT_ADMIN_USER_ID);
        if (!adminUser) {
          return reply.status(500).send({ error: 'Default admin user not found' });
        }
        request.user = sanitizeUser(adminUser);
        request.log.info('Authenticated via internal API key');
        return;
      }

      // Fall back to JWT authentication
      const authHeader = request.headers.authorization;
      let token: string | null = null;

      if (authHeader && authHeader.startsWith('Bearer ')) {
        token = authHeader.substring(7);
      }
      // Query-string token only where the browser can't send a header: attachment URLs used
      // as <img src>/links. (SSE verifies its own token.) Elsewhere it would only leak tokens
      // into URLs and logs.
      else if (
        (request.method === 'GET' || request.method === 'HEAD') && // browsers HEAD attachment links too
        request.routeOptions.url?.endsWith('/attachments/:id') &&
        typeof (request.query as any)?.token === 'string'
      ) {
        token = (request.query as any).token;
      }

      if (!token) {
        return reply.status(401).send({ error: 'Unauthorized - missing API key or JWT token' });
      }

      const payload = fastify.jwt.verify(token) as JwtPayload;
      const user = await getUserById(payload.userId);

      if (!user) {
        return reply.status(401).send({ error: 'User not found' });
      }
      if (!user.active) {
        return reply.status(401).send({ error: 'Account is deactivated' });
      }

      // Attach user to request (without password)
      request.user = sanitizeUser(user);
    } catch (error) {
      request.log.error(error, 'Authentication failed');
      return reply.status(401).send({ error: 'Invalid token' });
    }
  });

  // ============================================================================
  // Auth Routes
  // ============================================================================

  /**
   * POST /auth/login
   * Login with email and password
   */
  fastify.post<{ Body: LoginRequest }>('/auth/login', async (request, reply) => {
    const { email, password } = request.body;

    if (!email || !password) {
      return reply.status(400).send({ error: 'Email and password required' });
    }

    const user = await getUserByEmail(email);

    if (!user) {
      return reply.status(401).send({ error: 'Invalid credentials' });
    }

    const valid = await bcrypt.compare(password, user.password_hash);

    if (!valid) {
      return reply.status(401).send({ error: 'Invalid credentials' });
    }

    if (!user.active) {
      return reply.status(403).send({ error: 'Account is deactivated' });
    }

    const payload: JwtPayload = {
      userId: user.id,
      email: user.email,
      role: user.role,
    };

    const token = fastify.jwt.sign(payload, { expiresIn: '7d' });

    return reply.send({
      token,
      user: sanitizeUser(user),
    });
  });

  /**
   * GET /auth/me
   * Get current user
   */
  fastify.get('/auth/me', {
    onRequest: [fastify.authenticate],
  }, async (request, reply) => {
    return reply.send(request.user);
  });

  // ============================================================================
  // Ticket Routes
  // ============================================================================

  /**
   * GET /tickets
   * List all tickets
   */
  fastify.get<{
    Querystring: {
      status?: string;
      assignee_id?: string;
      customer_email?: string;
      limit?: string;
      offset?: string;
      search?: string;
      tag_id?: string;
      sort_order?: 'asc' | 'desc';
      follow_up?: string;
    };
  }>('/tickets', {
    onRequest: [fastify.authenticate],
  }, async (request, reply) => {
    const { status, assignee_id, customer_email, limit, offset, search, tag_id, sort_order, follow_up } = request.query;

    // Parse pagination params
    const pageLimit = limit ? Math.min(parseInt(limit, 10), 100) : 50; // Default 50, max 100
    const pageOffset = offset ? parseInt(offset, 10) : 0;

    // Parse filter parameters using helper function
    const filters = parseFilterParams({ status, assignee_id, customer_email, tag_id, follow_up });

    // Unified query - searchWithFilters handles both search and filter-only cases
    const searchTerm = search?.trim() || '';
    const queryStartTime = Date.now();

    const { tickets, total: totalCount, totalCapped, hasMore } = await ticketQueries.searchWithFilters(searchTerm, {
      status: filters.statuses,
      assigneeId: filters.assigneeId,
      customerEmail: filters.customerEmail,
      tagId: filters.tagId,
      followUp: filters.followUp,
      limit: pageLimit,
      offset: pageOffset,
      sortOrder: sort_order || 'desc',
    });

    const queryDuration = Date.now() - queryStartTime;

    // Load tags and unread state, normalize timestamps
    await Promise.all([attachTagsToTickets(tickets), attachUnreadToTickets(tickets, request.user!.id)]);
    normalizeTimestamps(tickets);

    // Log performance
    const queryType = searchTerm ? 'search' : 'filter';
    if (queryDuration > 100) {
      request.log.warn({
        duration: queryDuration,
        query: queryType,
        searchTerm: searchTerm || undefined,
        filters,
        resultCount: tickets.length,
        totalCount,
        totalCapped
      }, `Slow ${queryType} query detected`);
    } else {
      request.log.info({
        duration: queryDuration,
        query: queryType,
        resultCount: tickets.length,
        totalCount,
        totalCapped
      }, `${queryType} query completed`);
    }

    return reply.send({
      tickets,
      pagination: {
        hasMore,
        nextOffset: hasMore ? pageOffset + pageLimit : null,
        total: totalCount,
        // Common search terms are listed newest-first without counting every match:
        // total is then only a lower bound ("1,000+")
        totalCapped,
      },
    });
  });

  /**
   * POST /tickets/aggregate
   * Generic per-customer ticket aggregation.
   *
   * Collapses what would otherwise be one lookup per customer into a single
   * call: given a cohort of customer emails and one or more named "facets"
   * (each a set of generic ticket filters), returns, per email, the count of
   * tickets matching each facet plus the latest matching message timestamp.
   *
   * The endpoint is tenant-agnostic — the caller supplies every filter value:
   *
   * {
   *   "customer_email": ["a@x.com", "b@y.com"],
   *   "facets": {
   *     "<name>": {
   *       "status"?: ["open","new"],      // ticket status in this set
   *       "last_sender_email"?: "x@y.com",// latest message sent by (ILIKE)
   *       "min_message_count"?: 2,         // ticket has >= N messages
   *       "tag"?: "vip",                  // ticket has this tag
   *       "exclude_tag"?: "automated"     // ticket lacks this tag
   *     }
   *   }
   * }
   *
   * Response:
   * { "results": { "a@x.com": { "<name>": { "count": 2, "last_message_at": "..." } } } }
   */
  fastify.post<{
    Body: {
      customer_email?: string[];
      facets?: Record<string, CustomerAggregateFacet>;
    };
  }>('/tickets/aggregate', {
    onRequest: [fastify.authenticate],
  }, async (request, reply) => {
    const { customer_email, facets } = request.body || {};

    if (!Array.isArray(customer_email) || customer_email.length === 0) {
      return reply.status(400).send({ error: 'customer_email must be a non-empty array of email addresses' });
    }
    if (customer_email.length > 5000) {
      return reply.status(400).send({ error: 'customer_email is limited to 5000 addresses per request' });
    }
    if (!facets || typeof facets !== 'object' || Array.isArray(facets) || Object.keys(facets).length === 0) {
      return reply.status(400).send({ error: 'facets must be a non-empty object of named filter sets' });
    }
    if (Object.keys(facets).length > 20) {
      return reply.status(400).send({ error: 'a maximum of 20 facets is allowed per request' });
    }

    const raw = await ticketQueries.aggregateByCustomer(customer_email, facets);

    // Normalize timestamps to ISO 8601 UTC to match the rest of the API.
    const results: Record<string, Record<string, { count: number; last_message_at: string | null }>> = {};
    for (const [email, facetMap] of Object.entries(raw)) {
      results[email] = {};
      for (const [name, val] of Object.entries(facetMap)) {
        results[email][name] = { count: val.count, last_message_at: toISOString(val.last_message_at) };
      }
    }

    return reply.send({ results });
  });

  /**
   * GET /tickets/stats
   * Get ticket statistics
   */
  fastify.get('/tickets/stats', {
    onRequest: [fastify.authenticate],
  }, async (request, reply) => {
    const stats = await getTicketStats();
    return reply.send(stats);
  });

  /**
   * GET /tickets/calendar
   * Get tickets with follow-ups for calendar view
   * Query params: ?start=YYYY-MM-DD&end=YYYY-MM-DD (optional date range)
   */
  fastify.get<{
    Querystring: { start?: string; end?: string };
  }>('/tickets/calendar', {
    onRequest: [fastify.authenticate],
  }, async (request, reply) => {
    const { start, end } = request.query;

    let tickets;
    if (start && end) {
      // Get tickets within date range
      tickets = await ticketQueries.getByFollowUpDateRange(start, end);
    } else {
      // Get all tickets with follow-ups
      tickets = await ticketQueries.getWithFollowUps();
    }

    // Load tags and normalize timestamps
    await attachTagsToTickets(tickets);
    normalizeTimestamps(tickets);

    return reply.send(tickets);
  });

  /**
   * GET /tickets/reports/activity
   * When each agent works, from their messages and ticket changes (see lib/team-activity.ts)
   * Query params: ?start=YYYY-MM-DD&end=YYYY-MM-DD&tz=America/Chicago
   */
  fastify.get<{
    Querystring: { start?: string; end?: string; tz?: string };
  }>('/tickets/reports/activity', {
    onRequest: [fastify.authenticate],
  }, async (request, reply) => {
    const { start, end, tz } = request.query;
    const isDate = (v?: string) => !!v && /^\d{4}-\d{2}-\d{2}$/.test(v);
    const endDate = isDate(end) ? end! : new Date().toISOString().split('T')[0];
    const startDate = isDate(start) ? start! : new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];

    const timeZone = tz || 'UTC';
    try {
      assertTimeZone(timeZone);
    } catch {
      return reply.status(400).send({ error: `Unknown time zone: ${timeZone}` });
    }

    return reply.send(await getTeamActivity(startDate, endDate, timeZone));
  });

  /**
   * GET /tickets/reports/insights
   * Backlog, reply speed and workload for the reports page (see lib/team-activity.ts)
   * Query params: ?start=YYYY-MM-DD&end=YYYY-MM-DD&tz=America/Chicago&user_id=123 (optional)
   */
  fastify.get<{
    Querystring: { start?: string; end?: string; tz?: string; user_id?: string };
  }>('/tickets/reports/insights', {
    onRequest: [fastify.authenticate],
  }, async (request, reply) => {
    const { start, end, tz, user_id } = request.query;
    const isDate = (v?: string) => !!v && /^\d{4}-\d{2}-\d{2}$/.test(v);
    const endDate = isDate(end) ? end! : new Date().toISOString().split('T')[0];
    const startDate = isDate(start) ? start! : new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];

    const timeZone = tz || 'UTC';
    try {
      assertTimeZone(timeZone);
    } catch {
      return reply.status(400).send({ error: `Unknown time zone: ${timeZone}` });
    }

    const userId = user_id ? parseInt(user_id, 10) : undefined;
    if (userId !== undefined && isNaN(userId)) {
      return reply.status(400).send({ error: 'Invalid user_id' });
    }

    return reply.send(await getReportInsights(startDate, endDate, timeZone, userId));
  });

  /**
   * GET /tickets/customer-emails
   * Get unique customer email addresses and support team from emails
   * Query params: ?search=query (optional filter)
   */
  fastify.get('/tickets/customer-emails', {
    onRequest: [fastify.authenticate],
  }, async (request, reply) => {
    const { search } = request.query as { search?: string };

    // Get customer emails using PostgreSQL (filtered if search provided)
    const customerEmails = await ticketQueries.getDistinctCustomerEmails(search);

    // Get support team from emails (agent_email) using PostgreSQL (filtered if search provided)
    const teamEmails = await userQueries.getDistinctAgentEmails(search);

    // Combine and deduplicate
    const allEmails = new Set([
      ...customerEmails.map(row => row.email),
      ...teamEmails.map(row => row.email)
    ]);

    // Sort alphabetically
    return reply.send(Array.from(allEmails).sort());
  });

  /**
   * GET /tickets/:id
   * Get ticket with messages
   */
  fastify.get<{ Params: { id: string } }>('/tickets/:id', {
    onRequest: [fastify.authenticate],
  }, async (request, reply) => {
    const ticketId = parseInt(request.params.id);
    const ticket = await getTicketWithMessages(ticketId);

    if (!ticket) {
      return reply.status(404).send({ error: 'Ticket not found' });
    }

    return reply.send(ticket);
  });

  /**
   * GET /tickets/:id/history
   * Get audit history for a ticket
   */
  fastify.get<{ Params: { id: string } }>('/tickets/:id/history', {
    onRequest: [fastify.authenticate],
  }, async (request, reply) => {
    const ticketId = parseInt(request.params.id);

    if (isNaN(ticketId)) {
      return reply.status(400).send({ error: 'Invalid ticket ID' });
    }

    try {
      const history = await ticketHistoryQueries.getByTicketId(ticketId);
      // Normalize timestamp to ISO 8601 UTC format
      const normalizedHistory = history.map(entry => ({
        ...entry,
        changed_at: toISOString(entry.changed_at),
      }));
      return reply.send(normalizedHistory);
    } catch (error) {
      fastify.log.error(error, 'Failed to fetch ticket history');
      return reply.status(500).send({ error: 'Failed to fetch ticket history' });
    }
  });

  /**
   * POST /tickets
   * Create new ticket manually
   */
  fastify.post<{ Body: CreateTicketRequest }>('/tickets', {
    onRequest: [fastify.authenticate],
  }, async (request, reply) => {
    const ticketRequest = request.body;
    const user = request.user!;

    if (!ticketRequest.subject || !ticketRequest.customer_email) {
      return reply.status(400).send({ error: 'Missing required fields: subject and customer_email' });
    }

    // Determine assignee: assignee_email > from_email > creator
    const effectiveAssigneeEmail = ticketRequest.assignee_email || ticketRequest.from_email;
    let assigneeId: number | null = user.id;

    if (effectiveAssigneeEmail) {
      const assignee = await userQueries.getByAgentEmail(effectiveAssigneeEmail);
      if (assignee) {
        assigneeId = assignee.id;
        request.log.info(`Assigning ticket to ${assignee.name} via agent_email: ${effectiveAssigneeEmail}`);
      } else {
        request.log.warn(`Could not find user with agent_email: ${effectiveAssigneeEmail}, leaving unassigned`);
        assigneeId = null;
      }
    }

    const ticket = await createTicket(ticketRequest, user, request.log, {
      assigneeId,
    });

    // Apply tags if provided
    if (ticketRequest.tags && Array.isArray(ticketRequest.tags)) {
      for (const tag of ticketRequest.tags) {
        let tagId: number | undefined;

        if (typeof tag === 'number') {
          tagId = tag;
        } else if (typeof tag === 'string') {
          // Look up by name, create if not exists
          const trimmedName = tag.trim();
          let existingTag = await tagQueries.getByName(trimmedName);
          if (!existingTag) {
            const newTagId = await tagQueries.create(trimmedName);
            existingTag = await tagQueries.getById(newTagId);
          }
          tagId = existingTag?.id;
        }

        if (tagId) {
          await ticketTagQueries.addTagToTicket(ticket.id, tagId);
        }
      }
    }

    // Get updated ticket with assignee and tags
    const updatedTicket = await getTicketById(ticket.id);

    return reply.status(201).send(updatedTicket);
  });

  /**
   * PATCH /tickets/:id
   * Update ticket (status, priority, assignee)
   */
  fastify.patch<{ Params: { id: string }; Body: UpdateTicketRequest }>('/tickets/:id', {
    onRequest: [fastify.authenticate],
  }, async (request, reply) => {
    const ticketId = parseInt(request.params.id);
    const updateRequest = request.body;

    try {
      const ticket = await updateTicket(ticketId, updateRequest, request.user!);
      return reply.send(ticket);
    } catch (error: any) {
      return reply.status(404).send({ error: error.message });
    }
  });

  /**
   * POST /tickets/bulk-update
   * Bulk update tickets (status, priority, assignee)
   */
  fastify.post<{ Body: { ticket_ids: number[]; updates: UpdateTicketRequest } }>('/tickets/bulk-update', {
    onRequest: [fastify.authenticate],
  }, async (request, reply) => {
    const { ticket_ids, updates } = request.body;

    if (!ticket_ids || !Array.isArray(ticket_ids) || ticket_ids.length === 0 || !ticket_ids.every(id => Number.isInteger(id) && id > 0)) {
      return reply.status(400).send({ error: 'ticket_ids must be a non-empty array of ticket ids' });
    }

    if (!updates || Object.keys(updates).length === 0) {
      return reply.status(400).send({ error: 'updates object required' });
    }

    // One at a time (each update is several queries on a small pool); keep going past
    // failures so one bad ticket doesn't block the rest, then report them
    const updatedTickets: Ticket[] = [];
    const failed: Array<{ id: number; error: string }> = [];
    for (const ticketId of ticket_ids) {
      try {
        updatedTickets.push(await updateTicket(ticketId, updates, request.user!));
      } catch (error: any) {
        failed.push({ id: ticketId, error: error.message });
      }
    }

    if (failed.length > 0) {
      request.log.error({ failed }, 'Bulk update: some tickets failed');
      return reply.status(500).send({
        error: `Failed to update ${failed.length} of ${ticket_ids.length} tickets`,
        updated: updatedTickets.length,
        failed,
      });
    }

    return reply.send({
      success: true,
      updated: updatedTickets.length,
      tickets: updatedTickets,
    });
  });

  /**
   * DELETE /tickets/bulk-delete
   * Bulk delete tickets with all associated data
   * Deletes: messages, attachments (DB + files), drafts, tags, email opens
   */
  fastify.delete<{ Body: { ticket_ids: number[] } }>('/tickets/bulk-delete', {
    onRequest: [fastify.authenticate],
  }, async (request, reply) => {
    const { ticket_ids } = request.body;

    if (!ticket_ids || !Array.isArray(ticket_ids) || ticket_ids.length === 0) {
      return reply.status(400).send({ error: 'ticket_ids array required' });
    }

    const user = request.user!;

    // Only admins can delete tickets
    if (user.role !== 'admin') {
      return reply.status(403).send({ error: 'Only admins can delete tickets' });
    }

    try {
      for (const ticketId of ticket_ids) {
        // Delete physical attachment files
        await deleteTicketAttachments(ticketId);

        // Delete ticket (CASCADE will handle all DB records:
        // messages, attachments, drafts, ticket_tags, email_opens)
        await ticketQueries.delete(ticketId);

        request.log.info(`Deleted ticket #${ticketId} and all associated data`);
      }

      return reply.send({
        success: true,
        deleted: ticket_ids.length
      });
    } catch (error: any) {
      request.log.error(error, 'Failed to bulk delete tickets');
      return reply.status(500).send({ error: 'Failed to delete tickets' });
    }
  });

  /**
   * POST /tickets/:id/reply
   * Reply to ticket
   */
  fastify.post<{
    Params: { id: string };
    Body: ReplyToTicketRequest & {
      uploadedFiles?: Array<{
        filename: string;
        filePath: string;
        size: number;
        mimeType: string;
        cid?: string; // Content-ID for inline images
      }>;
    };
  }>('/tickets/:id/reply', {
    onRequest: [fastify.authenticate],
  }, async (request, reply) => {
    const ticketId = parseInt(request.params.id);
    const replyRequest = request.body;

    if (!replyRequest.body) {
      return reply.status(400).send({ error: 'Reply body required' });
    }

    // filePath comes back from the client: only accept paths /upload issued for this ticket
    if (replyRequest.uploadedFiles?.some(f => typeof f.filePath !== 'string' || !isUploadedAttachmentPath(f.filePath, ticketId))) {
      return reply.status(400).send({ error: 'Invalid attachment' });
    }

    try {
      // Pass uploaded files to replyToTicket so they can be saved and included in the email
      const message = await replyToTicket(ticketId, replyRequest, request.user!, replyRequest.uploadedFiles);

      return reply.status(201).send(message);
    } catch (error: any) {
      return reply.status(404).send({ error: error.message });
    }
  });

  /**
   * DELETE /messages/:id
   * Delete a message (only internal notes can be deleted)
   */
  fastify.delete<{ Params: { id: string } }>('/messages/:id', {
    onRequest: [fastify.authenticate],
  }, async (request, reply) => {
    const messageId = parseInt(request.params.id);

    // Get the message to check if it's internal and belongs to a valid ticket
    const message = await messageQueries.getById(messageId);
    if (!message) {
      return reply.status(404).send({ error: 'Message not found' });
    }

    // Only allow deleting internal notes
    if (message.type !== 'note') {
      return reply.status(403).send({ error: 'Only internal notes can be deleted' });
    }

    try {
      await messageQueries.deleteById(messageId);

      // Emit SSE event to update all viewers
      sseEmitter.emit('message-deleted', {
        ticketId: message.ticket_id,
        messageId: message.id,
      });

      return reply.send({ success: true });
    } catch (error: any) {
      return reply.status(500).send({ error: error.message || 'Failed to delete message' });
    }
  });

  /**
   * DELETE /messages/:id/scheduled
   * Cancel a scheduled message (only unsent scheduled messages can be cancelled)
   */
  fastify.delete<{ Params: { id: string } }>('/messages/:id/scheduled', {
    onRequest: [fastify.authenticate],
  }, async (request, reply) => {
    const messageId = parseInt(request.params.id);

    const message = await messageQueries.getById(messageId);
    if (!message) {
      return reply.status(404).send({ error: 'Message not found' });
    }

    if (!message.scheduled_at || message.sent_at) {
      return reply.status(400).send({ error: 'Message is not a pending scheduled message' });
    }

    const cancelled = await messageQueries.cancelScheduled(messageId);
    if (!cancelled) {
      return reply.status(500).send({ error: 'Failed to cancel scheduled message' });
    }

    return reply.send({ success: true });
  });

  /**
   * POST /messages/:id/forward
   * Forward a message to an email address as a new ticket
   */
  fastify.post<{
    Params: { id: string };
    Body: { to_email: string; comments?: string };
  }>('/messages/:id/forward', {
    onRequest: [fastify.authenticate],
  }, async (request, reply) => {
    const messageId = parseInt(request.params.id);
    const { to_email, comments } = request.body;

    if (!to_email || !to_email.trim()) {
      return reply.status(400).send({ error: 'to_email is required' });
    }

    // Basic email validation
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(to_email)) {
      return reply.status(400).send({ error: 'Invalid email address' });
    }

    // Get the message to forward
    const message = await messageQueries.getById(messageId);
    if (!message) {
      return reply.status(404).send({ error: 'Message not found' });
    }

    // Get the original ticket for context
    const originalTicket = await getTicketById(message.ticket_id);
    if (!originalTicket) {
      return reply.status(404).send({ error: 'Original ticket not found' });
    }

    try {
      // Create the ticket using the helper (now supports status and assigneeId options)
      const newTicket = await createTicket(
        {
          subject: `Fwd: ${originalTicket.subject}`,
          customer_email: to_email,
          message_body: '',  // Empty - will add message separately
        },
        request.user!,
        fastify.log,
        {
          status: 'awaiting_customer',
          assigneeId: request.user!.id,  // Assign to forwarder
        }
      );

      // Create the message with forwarded content
      const senderEmail = request.user!.agent_email || config.smtp.from;

      // Build the forwarded email body: [comments] + separator + [quoted original]
      const forwardSeparator = '---------- Forwarded message ----------';

      // Format HTML body
      let htmlBody = '';
      if (comments && comments.trim()) {
        // Add user's comments first
        htmlBody = `<p>${comments.replace(/\n/g, '<br>')}</p><br><br>`;
      }
      // Add separator and quoted original message
      htmlBody += `<p><em>${forwardSeparator}</em></p><blockquote style="border-left: 3px solid #ccc; padding-left: 10px; margin: 10px 0; color: #666;">${message.body_html || message.body.replace(/\n/g, '<br>')}</blockquote>`;

      // Format plain text body
      let plainTextBody = '';
      if (comments && comments.trim()) {
        plainTextBody = `${comments}\n\n`;
      }
      plainTextBody += `${forwardSeparator}\n${message.body}`;

      const newMessageId = await messageQueries.create(
        newTicket.id,
        senderEmail,
        request.user!.name,
        plainTextBody,  // plain text with comments + separator + original
        'email',
        null,  // message_id (will be set after sending)
        htmlBody,  // HTML with comments + separator + original
        null,  // body_html_stripped
        null,  // email_metadata
        null,  // scheduledAt
        [to_email],  // toEmails - the forward recipient
        null,  // ccEmails
        request.user!.id  // author
      );

      // Send the email directly (with open tracking, parity with all other sends)
      const trackingToken = crypto.randomBytes(32).toString('hex');
      await messageQueries.updateTrackingToken(trackingToken, newMessageId);

      const emailMessageId = await sendNewEmail(
        to_email,
        `Fwd: ${originalTicket.subject}`,
        htmlBody,
        request.user!.name,
        request.user!.agent_email,
        trackingToken
      );

      // Update message with email message ID for threading
      if (emailMessageId) {
        await messageQueries.updateMessageId(emailMessageId, newMessageId);
      }

      fastify.log.info({ messageId, toEmail: to_email, newTicketId: newTicket.id, assignedTo: request.user!.id }, 'Message forwarded as new ticket');

      return reply.status(201).send({ ticket_id: newTicket.id });
    } catch (error: any) {
      fastify.log.error({ error, messageId, toEmail: to_email }, 'Failed to forward message');
      return reply.status(500).send({ error: error.message || 'Failed to forward message' });
    }
  });

  /**
   * POST /tickets/:id/viewing
   * Mark user as viewing ticket (for presence tracking)
   */
  fastify.post<{ Params: { id: string } }>('/tickets/:id/viewing', {
    onRequest: [fastify.authenticate],
  }, async (request, reply) => {
    const ticketId = parseInt(request.params.id);
    const user = request.user!;

    // Emit SSE event
    sseEmitter.emit('viewer-joined', {
      ticketId,
      userEmail: user.email,
      userName: user.name,
    });

    return reply.send({ success: true });
  });

  /**
   * POST /tickets/:id/read
   * Mark the ticket read for the current user (clears its bold row in the inbox). The ticket
   * page calls this when it opens and when a new message arrives while it's open; API-key
   * automations don't, so they never mark tickets read for anyone.
   */
  fastify.post<{ Params: { id: string } }>('/tickets/:id/read', {
    onRequest: [fastify.authenticate],
  }, async (request, reply) => {
    const ticketId = parseInt(request.params.id);
    if (isNaN(ticketId)) {
      return reply.status(400).send({ error: 'Invalid ticket ID' });
    }
    if (!(await getTicketById(ticketId))) {
      return reply.status(404).send({ error: 'Ticket not found' });
    }
    await ticketReadQueries.markRead(ticketId, request.user!.id);
    return reply.send({ success: true });
  });

  /**
   * POST /tickets/:id/composing
   * Broadcast that user is composing reply
   */
  fastify.post<{ Params: { id: string } }>('/tickets/:id/composing', {
    onRequest: [fastify.authenticate],
  }, async (request, reply) => {
    const ticketId = parseInt(request.params.id);
    const user = request.user!;

    // Emit SSE event
    sseEmitter.emit('user-composing', {
      ticketId,
      userEmail: user.email,
      userName: user.name,
    });

    return reply.send({ success: true });
  });

  /**
   * GET /tickets/:id/customer-info
   * Fetch additional customer information from external webhook
   */
  fastify.get<{ Params: { id: string } }>('/tickets/:id/customer-info', {
    onRequest: [fastify.authenticate],
  }, async (request, reply) => {
    // If not configured, return 404
    if (!config.customerInfoApiUrl) {
      return reply.status(404).send({ error: 'Customer info API not configured' });
    }

    const ticketId = parseInt(request.params.id);
    const ticket = await getTicketById(ticketId);

    if (!ticket) {
      return reply.status(404).send({ error: 'Ticket not found' });
    }

    try {
      const response = await fetch(config.customerInfoApiUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          customer: {
            email: ticket.customer_email,
            name: ticket.customer_name,
            emails: [ticket.customer_email],
          },
          ticket: {
            id: ticket.id,
            subject: ticket.subject,
            status: ticket.status,
            priority: ticket.priority,
            created_at: ticket.created_at,
          },
        }),
      });

      if (!response.ok) {
        request.log.error({ status: response.status }, 'Customer info webhook returned error');
        return reply.status(502).send({ error: 'Failed to fetch customer info from external service' });
      }

      const data = await response.json() as { html?: string };
      return reply.send({ html: data.html || '' });
    } catch (error: any) {
      request.log.error(error, 'Failed to fetch customer info');
      return reply.status(500).send({ error: 'Failed to fetch customer info' });
    }
  });

  /**
   * POST /tickets/:id/generate-response
   * Generate AI response suggestion
   */
  fastify.post<{ Params: { id: string }; Body: { draft?: string } }>('/tickets/:id/generate-response', {
    onRequest: [fastify.authenticate],
  }, async (request, reply) => {
    // If not configured, return 404
    if (!config.aiResponseApiUrl) {
      return reply.status(404).send({ error: 'AI response API not configured' });
    }

    const ticketId = parseInt(request.params.id);
    const { draft } = request.body || {};
    const ticketWithMessages = await getTicketWithMessages(ticketId);

    if (!ticketWithMessages) {
      return reply.status(404).send({ error: 'Ticket not found' });
    }

    try {
      const response = await fetch(config.aiResponseApiUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          ticket: {
            id: ticketWithMessages.id,
            subject: ticketWithMessages.subject,
            customer_email: ticketWithMessages.customer_email,
            customer_name: ticketWithMessages.customer_name,
            status: ticketWithMessages.status,
            priority: ticketWithMessages.priority,
            assignee_id: ticketWithMessages.assignee_id,
            message_id: ticketWithMessages.message_id,
            created_at: ticketWithMessages.created_at,
            updated_at: ticketWithMessages.updated_at,
            customer_ticket_count: ticketWithMessages.customer_ticket_count,
          },
          assignee: ticketWithMessages.assignee ? {
            id: ticketWithMessages.assignee.id,
            email: ticketWithMessages.assignee.email,
            name: ticketWithMessages.assignee.name,
            role: ticketWithMessages.assignee.role,
            signature: ticketWithMessages.assignee.signature,
            agent_email: ticketWithMessages.assignee.agent_email,
            ai_profile: ticketWithMessages.assignee.ai_profile,
          } : null,
          messages: ticketWithMessages.messages.map(msg => ({
            id: msg.id,
            ticket_id: msg.ticket_id,
            sender_email: msg.sender_email,
            sender_name: msg.sender_name,
            body: msg.body,
            body_html: msg.body_html,
            email_metadata: msg.email_metadata,
            type: msg.type,
            message_id: msg.message_id,
            created_at: msg.created_at,
            attachments: msg.attachments,
          })),
          current_draft_reply: draft || '',
        }),
      });

      if (!response.ok) {
        request.log.error({ status: response.status }, 'AI response API returned error');
        return reply.status(502).send({ error: 'Failed to generate AI response' });
      }

      const data = await response.json() as { response?: string; error?: string };

      if (data.error) {
        return reply.status(500).send({ error: data.error });
      }

      return reply.send({ response: data.response || '' });
    } catch (error: any) {
      request.log.error(error, 'Failed to generate AI response');
      return reply.status(500).send({ error: 'Failed to generate AI response' });
    }
  });

  // ============================================================================
  // Draft Routes
  // ============================================================================

  /**
   * GET /tickets/:id/draft
   * Get saved draft for ticket
   */
  fastify.get<{ Params: { id: string } }>('/tickets/:id/draft', {
    onRequest: [fastify.authenticate],
  }, async (request, reply) => {
    const ticketId = parseInt(request.params.id);
    const user = request.user!;

    const draft = await draftQueries.getByTicketAndUser(ticketId, user.id);

    if (!draft) {
      return reply.status(404).send({ error: 'No draft found' });
    }

    return reply.send(draft);
  });

  /**
   * POST /tickets/:id/draft
   * Save draft for ticket
   */
  fastify.post<{ Params: { id: string }; Body: { content: string; user_email?: string } }>('/tickets/:id/draft', {
    onRequest: [fastify.authenticate],
  }, async (request, reply) => {
    const ticketId = parseInt(request.params.id);
    const user = request.user!;
    const { content, user_email } = request.body;

    if (!content) {
      return reply.status(400).send({ error: 'Content required' });
    }

    // Admins (and automations on the API key, which act as the admin user) can
    // leave a draft for an agent to review and send: user_email is the agent's
    // login or sending address.
    let ownerId = user.id;
    if (user_email) {
      if (user.role !== 'admin') {
        return reply.status(403).send({ error: 'Only admins can save drafts for another user' });
      }
      const owner = await userQueries.getByAgentEmail(user_email) || await getUserByEmail(user_email);
      if (!owner) {
        return reply.status(404).send({ error: `No user with email ${user_email}` });
      }
      ownerId = owner.id;
    }

    await draftQueries.upsert(ticketId, ownerId, content);

    return reply.send({ success: true, user_id: ownerId });
  });

  /**
   * DELETE /tickets/:id/draft
   * Delete draft
   */
  fastify.delete<{ Params: { id: string } }>('/tickets/:id/draft', {
    onRequest: [fastify.authenticate],
  }, async (request, reply) => {
    const ticketId = parseInt(request.params.id);
    const user = request.user!;

    await draftQueries.delete(ticketId, user.id);

    return reply.send({ success: true });
  });

  // ============================================================================
  // Canned Response Routes
  // ============================================================================

  /**
   * GET /canned-responses
   * List all canned responses
   */
  fastify.get('/canned-responses', {
    onRequest: [fastify.authenticate],
  }, async (request, reply) => {
    const responses = await cannedResponseQueries.getAll();
    return reply.send(responses);
  });

  /**
   * POST /canned-responses
   * Create canned response
   */
  fastify.post<{ Body: { title: string; content: string } }>('/canned-responses', {
    onRequest: [fastify.authenticate],
  }, async (request, reply) => {
    const { title, content } = request.body;
    const user = request.user!;

    if (!title || !content) {
      return reply.status(400).send({ error: 'Title and content required' });
    }

    const cannedResponseId = await cannedResponseQueries.create(
      title,
      content,
      user.id
    );

    return reply.status(201).send({ id: cannedResponseId });
  });

  /**
   * PATCH /canned-responses/:id
   * Update canned response
   */
  fastify.patch<{ Params: { id: string }; Body: { title: string; content: string } }>('/canned-responses/:id', {
    onRequest: [fastify.authenticate],
  }, async (request, reply) => {
    const id = parseInt(request.params.id);
    const { title, content } = request.body;

    if (!title || !content) {
      return reply.status(400).send({ error: 'Title and content required' });
    }

    try {
      await cannedResponseQueries.update(title, content, id);
      return reply.send({ success: true });
    } catch (error: any) {
      request.log.error(error, 'Failed to update canned response');
      return reply.status(500).send({ error: 'Failed to update canned response' });
    }
  });

  /**
   * DELETE /canned-responses/:id
   * Delete canned response
   */
  fastify.delete<{ Params: { id: string } }>('/canned-responses/:id', {
    onRequest: [fastify.authenticate],
  }, async (request, reply) => {
    const id = parseInt(request.params.id);

    try {
      await cannedResponseQueries.delete(id);
      return reply.send({ success: true });
    } catch (error: any) {
      request.log.error(error, 'Failed to delete canned response');
      return reply.status(500).send({ error: 'Failed to delete canned response' });
    }
  });

  // ============================================================================
  // User Routes
  // ============================================================================

  /**
   * GET /users
   * List all users (agents)
   */
  fastify.get('/users', {
    onRequest: [fastify.authenticate],
  }, async (request, reply) => {
    const users = await userQueries.getAll();
    return reply.send(sanitizeUsers(users));
  });

  /**
   * POST /users
   * Create new user (admin only)
   */
  fastify.post<{ Body: { email: string; password: string; name: string; role: string } }>('/users', {
    onRequest: [fastify.authenticate],
  }, async (request, reply) => {
    const user = request.user!;

    // Check if user is admin
    if (user.role !== 'admin') {
      return reply.status(403).send({ error: 'Only admins can create users' });
    }

    const { email, password, name, role } = request.body;

    if (!email || !password || !name || !role) {
      return reply.status(400).send({ error: 'Email, password, name, and role are required' });
    }

    // Check if user already exists
    const existingUser = await getUserByEmail(email);
    if (existingUser) {
      return reply.status(409).send({ error: 'User with this email already exists' });
    }

    // Hash password
    const hash = await bcrypt.hash(password, 10);

    // Create user
    try {
      const userId = await userQueries.create(email, hash, name, role as UserRole);
      return reply.status(201).send({
        id: userId,
        email,
        name,
        role,
      });
    } catch (error: any) {
      request.log.error(error, 'Failed to create user');
      return reply.status(500).send({ error: 'Failed to create user' });
    }
  });

  /**
   * PATCH /users/:id
   * Update user (admin can update any user, users can update their own profile)
   */
  fastify.patch<{ Params: { id: string }; Body: { email?: string; password?: string; name?: string; role?: string; signature?: string; agent_email?: string; ai_profile?: string; active?: number } }>('/users/:id', {
    onRequest: [fastify.authenticate],
  }, async (request, reply) => {
    const user = request.user!;
    const userId = parseInt(request.params.id);
    const { email, password, name, role, signature, agent_email, ai_profile, active } = request.body;

    const targetUser = await getUserById(userId);
    if (!targetUser) {
      return reply.status(404).send({ error: 'User not found' });
    }

    // Check permissions
    const isAdmin = user.role === 'admin';
    const isOwnProfile = user.id === userId;

    // Users can only update their own profile
    if (!isAdmin && !isOwnProfile) {
      return reply.status(403).send({ error: 'You can only update your own profile' });
    }

    // Non-admins can only update signature and ai_profile on their own profile
    if (!isAdmin && isOwnProfile) {
      if (email || password || name || role || agent_email || active !== undefined) {
        return reply.status(403).send({ error: 'You can only update your signature and AI profile' });
      }
    }

    // The default admin's login fields come from .env; only unchanged values may be sent
    if (userId === DEFAULT_ADMIN_USER_ID && (
      password ||
      (email && email !== targetUser.email) ||
      (name && name !== targetUser.name) ||
      (role && role !== targetUser.role) ||
      (active !== undefined && Boolean(active) !== Boolean(targetUser.active))
    )) {
      return reply.status(403).send({ error: 'The default admin is managed in .env (DEFAULT_ADMIN_*): only signature, agent email and AI profile can be changed here' });
    }

    // Check if email is being changed to one that already exists
    if (email && email !== targetUser.email) {
      const existingUser = await getUserByEmail(email);
      if (existingUser) {
        return reply.status(409).send({ error: 'User with this email already exists' });
      }
    }

    // Check if agent_email is being changed to one that already exists
    if (agent_email && agent_email !== targetUser.agent_email) {
      const existingUserWithAgentEmail = await userQueries.getByAgentEmail(agent_email);
      if (existingUserWithAgentEmail) {
        return reply.status(409).send({ error: 'Agent email already in use by another user' });
      }
    }

    try {
      // Update password if provided (admin only)
      if (password && isAdmin) {
        const hash = await bcrypt.hash(password, 10);
        await userQueries.updatePassword(hash, userId);
      }

      // Update other fields
      if (email || name || role || signature !== undefined || agent_email !== undefined || ai_profile !== undefined || active !== undefined) {
        await userQueries.update(
          email || targetUser.email,
          name || targetUser.name,
          (role as UserRole) || targetUser.role,
          signature !== undefined ? signature : targetUser.signature,
          agent_email !== undefined ? agent_email : targetUser.agent_email,
          ai_profile !== undefined ? ai_profile : targetUser.ai_profile,
          active !== undefined ? (typeof active === 'boolean' ? active : Boolean(active)) : (targetUser.active ?? true),
          userId
        );
      }

      const updatedUser = await getUserById(userId);
      return reply.send(sanitizeUser(updatedUser!));
    } catch (error: any) {
      request.log.error(error, 'Failed to update user');
      return reply.status(500).send({ error: 'Failed to update user' });
    }
  });

  /**
   * DELETE /users/:id
   * Delete user (admin only)
   */
  fastify.delete<{ Params: { id: string } }>('/users/:id', {
    onRequest: [fastify.authenticate],
  }, async (request, reply) => {
    const user = request.user!;

    // Check if user is admin
    if (user.role !== 'admin') {
      return reply.status(403).send({ error: 'Only admins can delete users' });
    }

    const userId = parseInt(request.params.id);

    // Prevent self-deletion
    if (userId === user.id) {
      return reply.status(400).send({ error: 'Cannot delete your own account' });
    }
    if (userId === DEFAULT_ADMIN_USER_ID) {
      return reply.status(400).send({ error: 'The default admin (managed in .env) cannot be deleted' });
    }

    const targetUser = await getUserById(userId);
    if (!targetUser) {
      return reply.status(404).send({ error: 'User not found' });
    }

    try {
      // Unassign all tickets assigned to this user
      await ticketQueries.unassignTicketsByUser(userId);

      // Delete the user
      await userQueries.delete(userId);

      return reply.send({ success: true });
    } catch (error: any) {
      request.log.error(error, 'Failed to delete user');
      return reply.status(500).send({ error: 'Failed to delete user' });
    }
  });

  /**
   * PATCH /me
   * Update current user's own profile
   */
  fastify.patch<{ Body: { name?: string; password?: string; signature?: string; agent_email?: string; ai_profile?: string } }>('/me', {
    onRequest: [fastify.authenticate],
  }, async (request, reply) => {
    const user = request.user!;
    const { name, password, signature, agent_email, ai_profile } = request.body;

    const currentUser = await getUserById(user.id);
    if (!currentUser) {
      return reply.status(404).send({ error: 'User not found' });
    }

    if (user.id === DEFAULT_ADMIN_USER_ID && (password || (name && name !== currentUser.name))) {
      return reply.status(403).send({ error: 'The default admin is managed in .env (DEFAULT_ADMIN_*): name and password can\'t be changed here' });
    }

    // Check if agent_email is being changed to one that already exists
    if (agent_email && agent_email !== currentUser.agent_email) {
      const existingUserWithAgentEmail = await userQueries.getByAgentEmail(agent_email);
      if (existingUserWithAgentEmail) {
        return reply.status(409).send({ error: 'Agent email already in use by another user' });
      }
    }

    try {
      // Update password if provided
      if (password) {
        const hash = await bcrypt.hash(password, 10);
        await userQueries.updatePassword(hash, user.id);
      }

      // Update other fields
      if (name || signature !== undefined || agent_email !== undefined || ai_profile !== undefined) {
        await userQueries.update(
          currentUser.email,  // Email cannot be changed via /me
          name || currentUser.name,
          currentUser.role,  // Role cannot be changed via /me
          signature !== undefined ? signature : currentUser.signature,
          agent_email !== undefined ? agent_email : currentUser.agent_email,
          ai_profile !== undefined ? ai_profile : currentUser.ai_profile,
          currentUser.active,  // Active status cannot be changed via /me
          user.id
        );
      }

      const updatedUser = await getUserById(user.id);
      return reply.send(sanitizeUser(updatedUser!));
    } catch (error: any) {
      request.log.error(error, 'Failed to update profile');
      return reply.status(500).send({ error: 'Failed to update profile' });
    }
  });

  // ============================================================================
  // Utility Routes
  // ============================================================================

  /**
   * POST /send-email
   * Send new outbound email and create ticket
   */
  fastify.post<{ Body: { to: string; subject: string; body: string; from_email?: string } }>('/send-email', {
    onRequest: [fastify.authenticate],
  }, async (request, reply) => {
    const { to, subject, body, from_email } = request.body;
    const user = request.user!;

    if (!to || !subject || !body) {
      return reply.status(400).send({ error: 'To, subject, and body are required' });
    }

    try {
      // If from_email provided, look up the agent to use them as assignee
      let assigneeId = user.id;
      if (from_email) {
        const agent = await userQueries.getByAgentEmail(from_email) || await getUserByEmail(from_email);
        if (agent) {
          assigneeId = agent.id;
        }
      }

      // Create ticket and send email (createTicket handles sending internally)
      const ticket = await createTicket(
        {
          subject,
          customer_email: to,
          customer_name: undefined,
          message_body: body,
          from_email: from_email || user.agent_email || undefined,
        },
        user,
        request.log,
        {
          assigneeId,
          status: 'awaiting_customer',
        }
      );

      const updatedTicket = await getTicketById(ticket.id);

      return reply.status(201).send({
        success: true,
        ticket: updatedTicket,
      });
    } catch (error: any) {
      request.log.error(error, 'Failed to send email');
      return reply.status(500).send({ error: error.message || 'Failed to send email' });
    }
  });

  /**
   * POST /check-emails
   * Manually trigger email check
   */
  fastify.post('/check-emails', {
    onRequest: [fastify.authenticate],
  }, async (request, reply) => {
    const result = await checkEmailsNow();
    return reply.send({ success: result === 1 });
  });

  /**
   * GET /status
   * Server status
   */
  fastify.get('/status', async (request, reply) => {
    return reply.send({
      status: 'ok',
      sse_clients: getClientCount(),
      timestamp: new Date().toISOString(),
      features: { mcp: config.mcpEnabled },
    });
  });

  // ============================================================================
  // Attachment Routes
  // ============================================================================

  /**
   * POST /upload
   * Upload attachment file (returns file info for later association with message)
   */
  fastify.post('/upload', {
    onRequest: [fastify.authenticate],
  }, async (request, reply) => {
    try {
      const data = await request.file();

      if (!data) {
        return reply.status(400).send({ error: 'No file uploaded' });
      }

      const buffer = await data.toBuffer();
      const ticketId = parseInt((data.fields.ticketId as any).value);

      if (!ticketId) {
        return reply.status(400).send({ error: 'Ticket ID required' });
      }

      // Check file type
      const allowedMimes = [
        'image/jpeg',
        'image/png',
        'image/gif',
        'image/webp',
        'image/svg+xml',
        'application/pdf',
        'application/msword',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'application/vnd.ms-excel',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'text/plain',
        'text/csv',
        'application/zip',
      ];

      if (!allowedMimes.includes(data.mimetype)) {
        return reply.status(400).send({ error: `File type ${data.mimetype} not allowed` });
      }

      // Save file to disk
      const filePath = await saveAttachment(
        data.filename,
        buffer,
        ticketId
      );

      // Return file info (will be associated with message when reply is sent)
      return reply.send({
        filename: data.filename,
        size: buffer.length,
        mimeType: data.mimetype,
        filePath,
      });
    } catch (error: any) {
      if (error.statusCode === 413) {
        return reply.status(400).send({ error: 'File too large. Maximum size is 50MB.' });
      }
      request.log.error(error, 'Failed to save file');
      return reply.status(500).send({ error: 'Failed to save file' });
    }
  });

  /**
   * GET /attachments/:id
   * Download or view attachment file
   */
  fastify.get<{ Params: { id: string } }>('/attachments/:id', {
    onRequest: [fastify.authenticate],
  }, async (request, reply) => {
    const attachmentId = parseInt(request.params.id);

    try {
      // Get attachment from database
      const attachment = await attachmentQueries.getById(attachmentId);

      if (!attachment) {
        return reply.status(404).send({ error: 'Attachment not found' });
      }

      // Read file from storage (local or S3)
      const fileBuffer = await readAttachment(attachment.file_path);

      // Only raster images and PDFs are shown inline. Everything else (incl. SVG, HTML,
      // which can carry script) downloads. Mime type comes from the email sender, so
      // don't let the browser sniff and sandbox the response.
      const mimeType = attachment.mime_type || 'application/octet-stream';
      const isPdf = mimeType === 'application/pdf';
      const isViewable = INLINE_IMAGE_MIMES.has(mimeType) || isPdf;

      reply.header('Content-Type', mimeType);
      reply.header('Content-Disposition', contentDisposition(isViewable ? 'inline' : 'attachment', attachment.filename));
      reply.header('X-Content-Type-Options', 'nosniff');
      if (!isPdf) {
        // Chrome's PDF viewer won't render under a sandbox CSP; PDFs can't script the origin anyway
        reply.header('Content-Security-Policy', "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'");
      }
      reply.header('Content-Length', fileBuffer.length);

      // Send file
      return reply.send(fileBuffer);
    } catch (error: any) {
      request.log.error(error, 'Failed to serve attachment');
      return reply.status(500).send({ error: 'Failed to download attachment' });
    }
  });

  // ============================================================================
  // Tag Routes
  // ============================================================================

  /**
   * GET /api/tags
   * Get all tags
   */
  fastify.get('/tags', { onRequest: [fastify.authenticate] }, async (request, reply) => {
    const tags = await tagQueries.getAll();
    return tags;
  });

  /**
   * POST /api/tags
   * Create new tag
   */
  fastify.post<{
    Body: { name: string };
  }>('/tags', { onRequest: [fastify.authenticate] }, async (request, reply) => {
    const { name } = request.body;

    if (!name) {
      return reply.code(400).send({ error: 'Name required' });
    }

    // Check if tag already exists
    const existing = await tagQueries.getByName(name.trim());
    if (existing) {
      return reply.code(409).send({ error: 'Tag already exists' });
    }

    const tagId = await tagQueries.create(name.trim());
    const tag = await tagQueries.getById(tagId);

    return reply.code(201).send(tag);
  });

  /**
   * DELETE /api/tags/:id
   * Delete tag
   */
  fastify.delete<{
    Params: { id: string };
  }>('/tags/:id', { onRequest: [fastify.authenticate] }, async (request, reply) => {
    const tagId = parseInt(request.params.id);

    try {
      await tagQueries.delete(tagId);
      return { success: true };
    } catch (error: any) {
      fastify.log.error(error, 'Failed to delete tag');
      return reply.code(500).send({ error: 'Failed to delete tag' });
    }
  });

  /**
   * GET /api/tickets/:id/tags
   * Get tags for a ticket
   */
  fastify.get<{
    Params: { id: string };
  }>('/tickets/:id/tags', { onRequest: [fastify.authenticate] }, async (request, reply) => {
    const ticketId = parseInt(request.params.id);
    const tags = await ticketTagQueries.getByTicketId(ticketId);
    return tags;
  });

  /**
   * POST /api/tickets/:id/tags
   * Add tag to ticket (by tag_id or tag_name, creates tag if name doesn't exist)
   */
  fastify.post<{
    Params: { id: string };
    Body: { tag_id?: number; tag_name?: string };
  }>('/tickets/:id/tags', { onRequest: [fastify.authenticate] }, async (request, reply) => {
    const ticketId = parseInt(request.params.id);
    const { tag_id, tag_name } = request.body;

    if (!tag_id && !tag_name) {
      return reply.code(400).send({ error: 'tag_id or tag_name required' });
    }

    try {
      let resolvedTagId = tag_id;

      // Resolve tag_name to tag_id, creating if necessary
      if (!resolvedTagId && tag_name) {
        const trimmedName = tag_name.trim();
        let tag = await tagQueries.getByName(trimmedName);
        if (!tag) {
          const newTagId = await tagQueries.create(trimmedName);
          tag = await tagQueries.getById(newTagId);
        }
        resolvedTagId = tag!.id;
      }

      await ticketTagQueries.addTagToTicket(ticketId, resolvedTagId!);
      const tags = await ticketTagQueries.getByTicketId(ticketId);

      // Emit SSE event
      sseEmitter.emit('ticket-tags-updated', { ticketId, tags });

      return tags;
    } catch (error: any) {
      fastify.log.error(error, 'Failed to add tag to ticket');
      return reply.code(500).send({ error: 'Failed to add tag' });
    }
  });

  /**
   * DELETE /api/tickets/:id/tags/:tagId
   * Remove tag from ticket
   */
  fastify.delete<{
    Params: { id: string; tagId: string };
  }>('/tickets/:id/tags/:tagId', { onRequest: [fastify.authenticate] }, async (request, reply) => {
    const ticketId = parseInt(request.params.id);
    const tagId = parseInt(request.params.tagId);

    try {
      await ticketTagQueries.removeTagFromTicket(ticketId, tagId);
      const tags = await ticketTagQueries.getByTicketId(ticketId);

      // Emit SSE event
      sseEmitter.emit('ticket-tags-updated', { ticketId, tags });

      return tags;
    } catch (error: any) {
      fastify.log.error(error, 'Failed to remove tag from ticket');
      return reply.code(500).send({ error: 'Failed to remove tag' });
    }
  });

  // ============================================================================
  // Agent Token Routes (AI agents, see mcp/)
  // ============================================================================

  if (config.mcpEnabled) {
    const formatApiToken = (token: ApiToken) => ({
      id: token.id,
      name: token.name,
      token_hint: token.token_hint,
      can_send: token.can_send,
      created_at: toISOString(token.created_at),
      last_used_at: toISOString(token.last_used_at),
    });

    /**
     * GET /agent-tokens
     * The signed-in user's own tokens
     */
    fastify.get('/agent-tokens', { onRequest: [fastify.authenticate] }, async (request, reply) => {
      return reply.send((await apiTokenQueries.getByUserId(request.user!.id)).map(formatApiToken));
    });

    /**
     * POST /agent-tokens
     * Create a token. The response is the only time the token itself is shown.
     */
    fastify.post<{ Body: { name?: string; can_send?: boolean } }>('/agent-tokens', { onRequest: [fastify.authenticate] }, async (request, reply) => {
      const { name, can_send } = request.body ?? {};
      const trimmedName = typeof name === 'string' ? name.trim() : '';
      if (!trimmedName || trimmedName.length > 60) {
        return reply.status(400).send({ error: 'Name is required (up to 60 characters)' });
      }

      const { token, secret } = await createApiToken(request.user!.id, trimmedName, can_send === true);
      request.log.info({ tokenId: token.id, userId: request.user!.id, canSend: token.can_send }, 'Agent token created');
      return reply.status(201).send({ ...formatApiToken(token), token: secret });
    });

    /**
     * DELETE /agent-tokens/:id
     * Revoke one of the signed-in user's tokens
     */
    fastify.delete<{ Params: { id: string } }>('/agent-tokens/:id', { onRequest: [fastify.authenticate] }, async (request, reply) => {
      const id = parseInt(request.params.id, 10);
      if (isNaN(id) || !(await apiTokenQueries.delete(id, request.user!.id))) {
        return reply.status(404).send({ error: 'Token not found' });
      }
      request.log.info({ tokenId: id, userId: request.user!.id }, 'Agent token revoked');
      return reply.send({ success: true });
    });
  }

  // ============================================================================
  // Email Tracking Route (Public - No Auth Required)
  // ============================================================================

  /**
   * GET /track/:token
   * Email tracking pixel endpoint
   * Returns a 1x1 transparent GIF and logs the email open event
   */
  fastify.get<{ Params: { token: string } }>('/track/:token', async (request, reply) => {
    const { token } = request.params;

    try {
      // Find the message by tracking token using optimized query
      const message = await messageQueries.getByTrackingToken(token);

      if (message) {
        // Log the email open event
        const userAgent = request.headers['user-agent'] || null;
        const ipAddress = request.ip || null;

        try {
          await emailOpenQueries.create(
            message.id,
            token,
            userAgent,
            ipAddress
          );
          request.log.info(`Email opened: message #${message.id} (token: ${token.substring(0, 8)}...)`);
        } catch (error) {
          // Silently fail if already logged (duplicate tracking)
          request.log.debug(error, 'Failed to log email open (possibly duplicate)');
        }
      }
    } catch (error) {
      // Silently fail - don't expose tracking errors to email clients
      request.log.error(error, 'Email tracking error');
    }

    // Always return a 1x1 transparent GIF (even if tracking fails)
    // This prevents broken image icons in emails
    const transparentGif = Buffer.from(
      'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
      'base64'
    );

    return reply
      .code(200)
      .header('Content-Type', 'image/gif')
      .header('Cache-Control', 'no-store, no-cache, must-revalidate, private')
      .header('Pragma', 'no-cache')
      .header('Expires', '0')
      .send(transparentGif);
  });

  // ============================================================================
  // Routing Rules (any authenticated user)
  // ============================================================================

  /**
   * Validate the action payload of a routing rule. Returns an error message
   * string if invalid, or null if the actions are acceptable.
   */
  const validateRuleActions = (actions: {
    set_status?: string;
    set_priority?: string;
  }): string | null => {
    if (actions.set_status !== undefined && !isValidTicketStatus(actions.set_status)) {
      return `Invalid status in action: ${actions.set_status}`;
    }
    if (actions.set_priority !== undefined && !isValidTicketPriority(actions.set_priority)) {
      return `Invalid priority in action: ${actions.set_priority}`;
    }
    return null;
  };

  /**
   * GET /api/routing-rules
   */
  fastify.get('/routing-rules', { onRequest: [fastify.authenticate] }, async (request, reply) => {
    try {
      const rules = await routingRuleQueries.getAll();
      return reply.send(rules);
    } catch (error) {
      fastify.log.error(error, 'Failed to fetch routing rules');
      return reply.status(500).send({ error: 'Failed to fetch routing rules' });
    }
  });

  /**
   * POST /api/routing-rules
   */
  fastify.post<{
    Body: {
      name: string;
      sort_order?: number;
      condition_groups: Array<{
        combinator: 'and' | 'or';
        conditions: Array<{ field: string; operator: string; value: unknown; case_sensitive?: boolean }>;
      }>;
      actions: {
        set_assignee_id?: number | null;
        set_priority?: string;
        set_status?: string;
        add_tags?: string[];
        remove_tags?: string[];
        set_follow_up_at?: string | null;
        webhooks?: Array<{ url: string; method?: string }>;
      };
      active?: boolean;
      stop_processing?: boolean;
    };
  }>('/routing-rules', { onRequest: [fastify.authenticate] }, async (request, reply) => {
    const { name, sort_order, condition_groups, actions, active, stop_processing } = request.body;
    if (!name || !condition_groups || !actions) {
      return reply.status(400).send({ error: 'Missing required fields: name, condition_groups, actions' });
    }
    const actionError = validateRuleActions(actions);
    if (actionError) {
      return reply.status(400).send({ error: actionError });
    }
    try {
      const created = await routingRuleQueries.create(
        name,
        sort_order ?? 0,
        condition_groups as any,
        actions as any,
        active ?? true,
        stop_processing ?? true
      );
      return reply.status(201).send(created);
    } catch (error) {
      fastify.log.error(error, 'Failed to create routing rule');
      return reply.status(500).send({ error: 'Failed to create routing rule' });
    }
  });

  /**
   * PATCH /api/routing-rules/:id
   */
  fastify.patch<{
    Params: { id: string };
    Body: {
      name?: string;
      sort_order?: number;
      condition_groups?: Array<{
        combinator: 'and' | 'or';
        conditions: Array<{ field: string; operator: string; value: unknown; case_sensitive?: boolean }>;
      }>;
      actions?: {
        set_assignee_id?: number | null;
        set_priority?: string;
        set_status?: string;
        add_tags?: string[];
        remove_tags?: string[];
        set_follow_up_at?: string | null;
        webhooks?: Array<{ url: string; method?: string }>;
      };
      active?: boolean;
      stop_processing?: boolean;
    };
  }>('/routing-rules/:id', { onRequest: [fastify.authenticate] }, async (request, reply) => {
    const id = parseInt(request.params.id);
    const existing = await routingRuleQueries.getById(id);
    if (!existing) return reply.status(404).send({ error: 'Rule not found' });

    if (request.body.actions) {
      const actionError = validateRuleActions(request.body.actions);
      if (actionError) {
        return reply.status(400).send({ error: actionError });
      }
    }

    try {
      const updated = await routingRuleQueries.update(
        id,
        request.body.name ?? existing.name,
        request.body.sort_order ?? existing.sort_order,
        (request.body.condition_groups as any) ?? existing.condition_groups,
        (request.body.actions as any) ?? existing.actions,
        request.body.active ?? existing.active,
        request.body.stop_processing ?? existing.stop_processing
      );
      return reply.send(updated);
    } catch (error) {
      fastify.log.error(error, 'Failed to update routing rule');
      return reply.status(500).send({ error: 'Failed to update routing rule' });
    }
  });

  /**
   * DELETE /api/routing-rules/:id
   */
  fastify.delete<{ Params: { id: string } }>('/routing-rules/:id', { onRequest: [fastify.authenticate] }, async (request, reply) => {
    const id = parseInt(request.params.id);
    try {
      await routingRuleQueries.delete(id);
      return reply.send({ success: true });
    } catch (error) {
      fastify.log.error(error, 'Failed to delete routing rule');
      return reply.status(500).send({ error: 'Failed to delete routing rule' });
    }
  });

  /**
   * POST /api/routing-rules/dry-run
   */
  fastify.post<{
    Body: {
      ticket: { id: number; subject: string; customer_email: string; status: string; priority: string; assignee_id: number | null; created_at: string; updated_at: string; customer_name?: string | null };
      message?: { id?: number; sender_email?: string; sender_name?: string | null; body?: string; body_html?: string | null; type?: string; to_emails?: string | string[] | null; created_at?: string | null };
    };
  }>('/routing-rules/dry-run', { onRequest: [fastify.authenticate] }, async (request, reply) => {
    const { ticket, message } = request.body;
    try {
      const results = await evaluateRulesDryRun(
        ticket as any,
        (message as any) || ({} as any)
      );
      return reply.send(results);
    } catch (error) {
      fastify.log.error(error, 'Failed to dry-run routing rules');
      return reply.status(500).send({ error: 'Failed to dry-run routing rules' });
    }
  });

  // ============================================================================
  // SSE Route
  // ============================================================================

  /**
   * GET /events
   * Server-Sent Events stream
   */
  fastify.get('/events', async (request, reply) => {
    // Verify JWT directly instead of using authenticate decorator
    // (authenticate sends 401 instead of throwing, causing EventSource infinite reconnect)
    try {
      const token = (request.query as any).token;
      if (!token) throw new Error('No token');
      const payload = fastify.jwt.verify(token) as JwtPayload;
      const user = await getUserById(payload.userId);
      if (!user || !user.active) throw new Error('User not found or deactivated');
      request.user = sanitizeUser(user);
    } catch {
      reply.raw.setHeader('Content-Type', 'text/event-stream');
      reply.raw.setHeader('Cache-Control', 'no-cache');
      reply.raw.write('data: {"type":"auth-error"}\n\n');
      reply.raw.end();
      return;
    }
    return handleSSE(request, reply);
  });
}
