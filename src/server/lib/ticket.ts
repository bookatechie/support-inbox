/**
 * Ticket business logic
 * Orchestrates database operations, email sending, and SSE events
 */

import crypto from 'crypto';
import { EventEmitter } from 'events';
import convert from 'heic-convert';
import {
  ticketQueries,
  messageQueries,
  attachmentQueries,
  emailOpenQueries,
  ticketHistoryQueries,
  userQueries,
  tagQueries,
  ticketTagQueries,
  getTicketById,
  getMessagesByTicketId,
  withTransaction,
  DEFAULT_ADMIN_USER_ID,
} from './database-pg.js';
import { sendReplyEmail, sendNewEmail } from './email-sender.js';
import { saveAttachment, getAttachmentPath, readAttachment } from './file-storage.js';
import { stripHtml } from './email-parser.js';
import {
  sendNewTicketWebhook,
  sendNewReplyWebhook,
  sendCustomerReplyWebhook,
  sendTicketUpdateWebhook,
} from './webhook.js';
import { config } from './config.js';
import { evaluateRulesForTicket } from './rules-engine.js';
import type {
  AutoReplyKind,
  Ticket,
  Message,
  ParsedEmail,
  ParsedAttachment,
  CreateTicketRequest,
  CreateTicketOptions,
  ReplyToTicketRequest,
  UpdateTicketRequest,
  TicketWithMessages,
  UserSafe,
  ChangeSource,
  MessageType,
} from './types.js';

// Logger interface for Pino/Fastify logger compatibility
interface Logger {
  info: (objOrMsg: object | string, msg?: string) => void;
  error: (objOrMsg: object | string, msg?: string) => void;
  debug: (objOrMsg: object | string, msg?: string) => void;
}

// Module-level logger (will be set by index.ts)
let logger: Logger | null = null;

export function setLogger(log: Logger): void {
  logger = log;
}

// SSE event emitter (will be set by SSE module)
let sseEmitter: EventEmitter | null = null;

export function setSseEmitter(emitter: EventEmitter): void {
  sseEmitter = emitter;
}

/**
 * Check if a file is HEIC format based on content type or filename
 */
function isHeicFile(contentType: string, filename: string): boolean {
  const lowerType = contentType.toLowerCase();
  const lowerName = filename.toLowerCase();
  return (
    lowerType === 'image/heic' ||
    lowerType === 'image/heif' ||
    lowerName.endsWith('.heic') ||
    lowerName.endsWith('.heif')
  );
}

/**
 * Convert HEIC image to JPEG
 * Returns the converted buffer, new filename, and new content type
 */
async function convertHeicToJpeg(
  content: Buffer,
  filename: string
): Promise<{ content: Buffer; filename: string; contentType: string }> {
  try {
    const jpegBuffer = await convert({
      buffer: new Uint8Array(content).buffer,
      format: 'JPEG',
      quality: 0.9,
    });

    // Replace .heic/.heif extension with .jpg
    const newFilename = filename.replace(/\.heic$/i, '.jpg').replace(/\.heif$/i, '.jpg');

    logger?.debug({ originalFilename: filename, newFilename }, 'Converted HEIC to JPEG');

    return {
      content: Buffer.from(jpegBuffer),
      filename: newFilename,
      contentType: 'image/jpeg',
    };
  } catch (error) {
    logger?.error({ err: error, filename }, 'Failed to convert HEIC file');
    // Return original if conversion fails
    return { content, filename, contentType: 'image/heic' };
  }
}

/**
 * Save attachments for a message, and point the message HTML's cid: image links
 * at the saved attachments (/api/attachments/:id; the client adds the auth token)
 */
async function saveMessageAttachments(
  messageId: number,
  ticketId: number,
  attachments: ParsedAttachment[],
  bodyHtml: string | null
): Promise<void> {
  let html = bodyHtml;
  for (const attachment of attachments) {
    try {
      let content = attachment.content;
      let filename = attachment.filename;
      let contentType = attachment.contentType;
      let size = attachment.size;

      // Convert HEIC to JPEG for browser compatibility
      if (isHeicFile(contentType, filename)) {
        const converted = await convertHeicToJpeg(content, filename);
        content = converted.content;
        filename = converted.filename;
        contentType = converted.contentType;
        size = content.length;
      }

      // Save file to disk
      const filePath = await saveAttachment(filename, content, ticketId);

      // Save to database
      const attachmentId = await attachmentQueries.create(
        messageId,
        filename,
        filePath,
        size,
        contentType
      );

      if (html && attachment.cid) {
        html = html.split(`cid:${attachment.cid}`).join(`/api/attachments/${attachmentId}`);
      }

      logger?.debug({ filename, size }, 'Saved attachment');
    } catch (error) {
      logger?.error({ err: error, filename: attachment.filename }, 'Failed to save attachment');
    }
  }

  if (html && html !== bodyHtml) {
    await messageQueries.updateBodyHtml(messageId, html);
  }
}

async function isTeamAddress(address: string | null | undefined): Promise<boolean> {
  const a = (address || '').trim().toLowerCase();
  if (!a) return false;
  return !!(await userQueries.getByAgentEmail(a) || await userQueries.getByEmail(a));
}

/**
 * Credit a forwarded email to the original sender only when a teammate forwarded a
 * customer's email into the inbox. A customer forwarding our own thread back to us
 * ("From: Allie ..." inside the body) stays the customer's message.
 */
async function isTeamForward(email: ParsedEmail): Promise<boolean> {
  if (!email.isForwarded || !email.forwardedFrom) return false;
  return await isTeamAddress(email.from) && !(await isTeamAddress(email.forwardedFrom));
}

/**
 * Create a new ticket from parsed email
 */
export async function createTicketFromEmail(email: ParsedEmail, logger?: Logger, assigneeId?: number): Promise<void> {
  // A teammate forwarding a customer's email: the customer is the original sender.
  // Otherwise use Reply-To if set (for automated emails), or From
  const useForwarded = await isTeamForward(email);
  const customerEmail = useForwarded
    ? email.forwardedFrom!
    : (email.replyTo || email.from);
  const customerName = useForwarded
    ? (email.forwardedFromName || email.fromName)
    : email.fromName;

  if (useForwarded) {
    logger?.info({ forwardedFrom: email.forwardedFrom, forwardedFromName: email.forwardedFromName, forwarder: email.from }, 'Detected forwarded email, using original sender as customer');
  }

  const emailMetadata = JSON.stringify({
    subject: email.subject,
    to: email.to,
    cc: email.cc,
    bcc: email.bcc,
    inReplyTo: email.inReplyTo,
    references: email.references,
    priority: email.priority,
    receivedDate: email.receivedDate?.toISOString(),
    originalTo: email.originalTo,
    emailClient: email.emailClient,
    headers: email.headers,
  });

  // Ticket + initial message commit together: if either fails, nothing is saved and the
  // email (still UNSEEN) is retried cleanly on the next poll - no orphan, message-less tickets.
  const { ticketId, messageId } = await withTransaction(async () => {
    const ticketId = await ticketQueries.create(
      email.subject,
      customerEmail,
      customerName,
      email.replyTo,
      email.messageId,
      'new',
      'normal',
      assigneeId || null
    );

    const messageId = await messageQueries.create(
      ticketId,
      email.from,
      email.fromName,
      email.body,
      'email',  // type = email (customer-facing)
      email.messageId,
      email.bodyHtml,
      email.bodyHtmlStripped,
      emailMetadata,
      null,  // scheduledAt
      email.to,  // toEmails
      email.cc   // ccEmails
    );

    return { ticketId, messageId };
  });

  // From here the email is saved, and a retry would skip it as already processed. So nothing
  // below may throw: log failures instead, and still run the remaining steps.
  try {
    // Save attachments if any
    if (email.attachments && email.attachments.length > 0) {
      await saveMessageAttachments(messageId, ticketId, email.attachments, email.bodyHtml);
    }
  } catch (err) {
    logger?.error({ err, ticketId }, 'Failed to save attachments for new ticket');
  }

  if (email.autoReply) {
    await tagAutoReply(ticketId, email.autoReply);
  }

  try {
    const ticket = (await getTicketById(ticketId))!;
    const message = (await messageQueries.getById(messageId))!;
    const attachments = await attachmentQueries.getByMessageId(messageId);

    // Evaluate routing rules (sub-ms, fire-and-forget for webhooks)
    try {
      await evaluateRulesForTicket(
        ticket,
        message,
        attachments,
        { toEmails: email.to, ccEmails: email.cc, fromDaemon: true }
      );
      // Re-fetch ticket incase rules modified assignee/priority/status
      const updatedTicket = await getTicketById(ticketId);
      if (updatedTicket) {
        Object.assign(ticket, updatedTicket);
      }
    } catch (err) {
      logger?.error({ err: err instanceof Error ? err.message : String(err), ticketId }, 'Rules engine evaluation failed');
    }

    // Emit SSE event
    if (sseEmitter) {
      sseEmitter.emit('new-ticket', ticket);
    }

    // Send webhook notification (fire-and-forget, handles errors internally)
    sendNewTicketWebhook(ticket, message, attachments, logger);
  } catch (err) {
    logger?.error({ err, ticketId }, 'Ticket saved but rules/notifications failed');
  }

  logger?.info({ ticketId, subject: email.subject, attachments: email.attachments?.length || 0 }, 'Created ticket from email');
}

/**
 * Tag a ticket with the kind of auto-reply it received ('out-of-office' / 'bounced'), so agents
 * can tell an automatic response from a real customer reply
 */
async function tagAutoReply(ticketId: number, kind: AutoReplyKind): Promise<void> {
  // Runs after the email is saved: never throw (a retry would skip the email as processed)
  try {
    const tagId = (await tagQueries.getByName(kind))?.id ?? await tagQueries.create(kind);
    await ticketTagQueries.addTagToTicket(ticketId, tagId);
    sseEmitter?.emit('ticket-tags-updated', { ticketId, tags: await ticketTagQueries.getByTicketId(ticketId) });
    await logAutoReplyChange(ticketId, 'tags', null, `+${kind}`, `Auto-reply received (${kind})`);
  } catch (error) {
    logger?.error({ err: error, ticketId, kind }, 'Failed to tag auto-reply');
  }
}

async function logAutoReplyChange(ticketId: number, fieldName: string, oldValue: string | null, newValue: string, notes: string): Promise<void> {
  try {
    await ticketHistoryQueries.create({
      ticket_id: ticketId,
      field_name: fieldName,
      old_value: oldValue,
      new_value: newValue,
      changed_by_user_id: null,
      changed_by_email: 'system',
      changed_by_name: 'Email',
      change_source: 'email_reply',
      notes,
    });
  } catch (error) {
    logger?.error({ err: error, ticketId, fieldName }, 'Failed to log auto-reply change');
  }
}

/**
 * Add message to existing ticket (customer reply)
 */
export async function addMessageToTicket(ticketId: number, email: ParsedEmail): Promise<Message> {
  // A teammate forwarding a customer's email: use the original sender; otherwise Reply-To or From
  const useForwarded = await isTeamForward(email);
  const senderEmail = useForwarded
    ? email.forwardedFrom!
    : (email.replyTo || email.from);

  const emailMetadata = JSON.stringify({
    subject: email.subject,
    to: email.to,
    cc: email.cc,
    bcc: email.bcc,
    inReplyTo: email.inReplyTo,
    references: email.references,
    priority: email.priority,
    receivedDate: email.receivedDate?.toISOString(),
    originalTo: email.originalTo,
    emailClient: email.emailClient,
    headers: email.headers,
  });

  const senderName = useForwarded
    ? (email.forwardedFromName || email.fromName)
    : email.fromName;

  const messageId = await messageQueries.create(
    ticketId,
    senderEmail,
    senderName,
    email.body,
    'email',  // type = email (customer-facing)
    email.messageId,
    email.bodyHtml,
    email.bodyHtmlStripped,
    emailMetadata,
    null,  // scheduledAt
    email.to,  // toEmails
    email.cc   // ccEmails
  );

  // Save attachments if any
  if (email.attachments && email.attachments.length > 0) {
    await saveMessageAttachments(messageId, ticketId, email.attachments, email.bodyHtml);
  }

  // Update ticket status to 'open' if it was awaiting customer or resolved. Out-of-office
  // replies and bounces reopen too (someone needs to follow up), tagged so it's clear why.
  const ticket = await getTicketById(ticketId);
  if (ticket && (ticket.status === 'awaiting_customer' || ticket.status === 'resolved')) {
    await ticketQueries.updateStatus('open', ticketId);
    if (email.autoReply) {
      await logAutoReplyChange(ticketId, 'status', ticket.status, 'open', `Reopened by auto-reply (${email.autoReply})`);
    }
  }
  if (email.autoReply) {
    await tagAutoReply(ticketId, email.autoReply);
  }

  // Note: updated_at is automatically updated by PostgreSQL triggers

  const message = (await messageQueries.getById(messageId))!;

  // Emit SSE event with attachments and email opens
  // Get attachments for this message
  const attachments = await attachmentQueries.getByMessageId(messageId);

  if (sseEmitter) {
    const emailOpens = await emailOpenQueries.getByMessageId(messageId);
    const firstOpen = emailOpens.length > 0 ? emailOpens[0] : null;

    const messageWithAttachments = {
      ...message,
      from_us: (await getOurAddresses()).has(addressOf(message.sender_email)),
      attachments,
      email_opens: emailOpens,
      first_opened_at: firstOpen?.opened_at || null,
    };

    sseEmitter.emit('new-message', { ticketId, message: messageWithAttachments });

    // Also emit ticket update
    const updatedTicket = await getTicketById(ticketId);
    if (updatedTicket) {
      sseEmitter.emit('ticket-update', updatedTicket);
    }
  }

  // Send webhook notification for customer reply (fire-and-forget, handles errors internally)
  const updatedTicket = await getTicketById(ticketId);
  if (updatedTicket) {
    sendCustomerReplyWebhook(updatedTicket, message, attachments);
  }

  logger?.info({ ticketId, attachments: email.attachments?.length || 0 }, 'Added message to ticket');

  return message;
}

/**
 * Create ticket manually (from API)
 * @param options Optional overrides for status, assigneeId, and priority
 */
export async function createTicket(
  request: CreateTicketRequest,
  user: UserSafe,
  logger?: Logger,
  options?: CreateTicketOptions,
  origin?: ChangeOrigin
): Promise<Ticket> {
  const ticketId = await ticketQueries.create(
    request.subject,
    request.customer_email,
    request.customer_name || null,
    null,  // reply_to_email - manual tickets don't have separate reply-to
    request.message_id || null,
    options?.status || 'new',
    options?.priority || 'normal',
    options?.assigneeId !== undefined ? options.assigneeId : null,
    request.follow_up_at || null
  );

  // Create initial message if message_body is provided
  let message = null;
  let attachments: any[] = [];
  if (request.message_body && request.message_body.trim()) {
    const isHtml = /<[a-z][\s\S]*>/i.test(request.message_body);
    const bodyText = isHtml ? request.message_body.replace(/<[^>]*>/g, '') : request.message_body;
    const bodyHtml = isHtml ? request.message_body : null;
    const bodyHtmlStripped = isHtml ? bodyText : null;

    // Sender is the agent (from_email or the authenticated user), not the customer
    const senderEmail = request.from_email || user.agent_email || config.smtp.from;
    let senderName = user.name;
    if (request.from_email) {
      const agent = await userQueries.getByAgentEmail(request.from_email);
      if (agent) senderName = agent.name;
    }

    const messageType: MessageType = request.type || 'email';
    const isEmail = messageType === 'email';

    const messageId = await messageQueries.create(
      ticketId,
      senderEmail,
      senderName,
      bodyText,
      messageType,
      request.message_id || null,
      bodyHtml,
      bodyHtmlStripped,
      null,  // email_metadata
      null,  // scheduledAt
      isEmail ? [request.customer_email] : null,  // toEmails - only email-type messages have recipients
      null,  // ccEmails
      origin ? null : user.id  // author: whoever is signed in (the admin user for API-key automations), nobody for AI agents
    );

    // Send the email and capture the real Message-ID (SES replaces Message-ID headers)
    // Only 'email'-type messages are dispatched to the customer.
    if (isEmail && request.send_email !== false) {
      try {
        // Generate tracking token for email open tracking (parity with reply/scheduled sends)
        const trackingToken = crypto.randomBytes(32).toString('hex');
        await messageQueries.updateTrackingToken(trackingToken, messageId);

        const emailMessageId = await sendNewEmail(
          request.customer_email,
          request.subject,
          bodyHtml || bodyText,
          senderName,
          senderEmail,
          trackingToken
        );

        if (emailMessageId) {
          await messageQueries.updateMessageId(emailMessageId, messageId);
        }
      } catch (error) {
        logger?.error({ err: error, ticketId }, 'Failed to send email for new ticket');
      }
    }

    message = (await messageQueries.getById(messageId))!;
    attachments = await attachmentQueries.getByMessageId(messageId);
  }

  const ticket = (await getTicketById(ticketId))!;

  // Evaluate routing rules if there's a message (manual support ticket)
  if (message) {
    try {
      await evaluateRulesForTicket(
        ticket,
        message,
        attachments,
        { fromDaemon: false }
      );
      // Re-fetch ticket in case rules modified assignee/priority/status
      const updatedTicket = await getTicketById(ticketId);
      if (updatedTicket) {
        Object.assign(ticket, updatedTicket);
      }
    } catch (err) {
      logger?.error({ err: err instanceof Error ? err.message : String(err), ticketId }, 'Rules engine evaluation failed for manual ticket');
    }
  }

  // Emit SSE event
  if (sseEmitter) {
    sseEmitter.emit('new-ticket', ticket);
  }

  // Send webhook notification if ticket has a message
  if (message) {
    sendNewTicketWebhook(ticket, message, attachments, logger);
  }

  logger?.info({ ticketId, createdBy: user.email }, 'Manually created ticket');

  return ticket;
}

/**
 * Reply to ticket (send email and save message)
 */
export async function replyToTicket(
  ticketId: number,
  request: ReplyToTicketRequest,
  user: UserSafe,
  uploadedFiles?: Array<{
    filename: string;
    filePath: string;
    size: number;
    mimeType: string;
    cid?: string;
  }>,
  origin?: ChangeOrigin
): Promise<Message> {
  const ticket = await getTicketById(ticketId);
  if (!ticket) {
    throw new Error('Ticket not found');
  }

  // Check if this is a scheduled message
  const isScheduled = request.scheduled_at && new Date(request.scheduled_at) > new Date();

  // Auto-assign ticket to replying user if unassigned (only for immediate sends).
  // Not for the default admin: it's the internal API key (automations like the
  // voicemail transcriber), and a robot owning the ticket hides it from the team.
  // The same goes for AI agents (origin).
  if (!ticket.assignee_id && !isScheduled && !origin && user.id !== DEFAULT_ADMIN_USER_ID) {
    logger?.info({ ticketId, assignee: user.name, assigneeEmail: user.email }, 'Auto-assigning ticket');
    await ticketQueries.updateAssignee(user.id, ticketId);

    // Log auto-assignment to audit trail
    await logTicketChange(ticketId, 'assignee_id', null, user.id, user, 'email_reply', 'Auto-assigned when agent replied');
  }

  // Build final HTML body with signature appended (if not a note and user has signature)
  // This ensures we store exactly what gets sent to the customer
  let finalHtmlBody = request.body;
  if (request.type !== 'note' && user.signature) {
    finalHtmlBody = `${request.body}${user.signature}`;
  }

  // Extract plain text from HTML for the body field
  // Simple HTML to text conversion - strip tags but preserve line breaks
  const plainText = finalHtmlBody
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<\/div>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .trim();

  // Save message with HTML in body_html field
  // Use from_email override, agent's company email, or fallback to shared inbox
  const senderEmail = request.from_email || user.agent_email || config.smtp.from;

  // If from_email is provided, look up the agent's name, otherwise use current user's name
  let senderName = user.name;
  if (request.from_email) {
    const agentByEmail = await userQueries.getByAgentEmail(request.from_email)
      || await userQueries.getByEmail(request.from_email);
    if (agentByEmail) {
      senderName = agentByEmail.name;
    }
  }

  // Determine actual recipients - use provided to_emails or fallback to ticket customer
  const actualToEmails = request.to_emails && request.to_emails.length > 0
    ? request.to_emails
    : [ticket.reply_to_email || ticket.customer_email];

  const messageId = await messageQueries.create(
    ticketId,
    senderEmail,  // Use agent's company email (what customer sees), not login email
    senderName,   // Use looked-up sender name based on from_email
    plainText,  // Plain text in body
    request.type || 'email',  // type defaults to 'email' if not specified
    null,  // message_id (agent reply, no email)
    finalHtmlBody,  // HTML in body_html (includes signature for non-notes)
    stripHtml(finalHtmlBody),  // body_html_stripped (stripped HTML for full-text search)
    null,  // email_metadata (agent reply, no email metadata)
    isScheduled ? request.scheduled_at! : null,  // scheduled_at
    request.type !== 'note' ? actualToEmails : null,  // toEmails (only for non-notes)
    request.type !== 'note' ? (request.cc_emails || null) : null,  // ccEmails (only for non-notes)
    origin ? null : user.id  // author: whoever is signed in (the admin user for API-key automations), nobody for AI agents
  );

  // messageId returned directly

  // Save attachments to database if any
  const emailAttachments: Array<{ filename: string; path?: string; content?: Buffer; cid?: string }> = [];
  if (uploadedFiles && uploadedFiles.length > 0) {
    for (const file of uploadedFiles) {
      await attachmentQueries.create(
        messageId,
        file.filename,
        file.filePath,
        file.size,
        file.mimeType
      );

      // Build attachment array for email
      // For S3, read file as buffer; for local storage, use path
      const attachmentPath = getAttachmentPath(file.filePath);
      const isS3Path = !attachmentPath.startsWith('/'); // S3 keys don't start with /

      if (isS3Path) {
        // Read from S3 as buffer
        const fileBuffer = await readAttachment(file.filePath);
        emailAttachments.push({
          filename: file.filename,
          content: fileBuffer,
          cid: file.cid,
        });
      } else {
        // Use local file path
        emailAttachments.push({
          filename: file.filename,
          path: attachmentPath,
          cid: file.cid,
        });
      }
    }
  }

  // Send email if not a note (notes are internal only) and not scheduled
  if (request.type !== 'note' && !isScheduled) {
    // Generate tracking token for email open tracking
    const trackingToken = crypto.randomBytes(32).toString('hex');
    await messageQueries.updateTrackingToken(trackingToken, messageId);

    // Get threading info (all message IDs, lightweight) and quoted message (1 most recent, with body)
    const threadingMessages = await messageQueries.getThreadingInfoByTicketId(ticketId);
    let quotedMessage;
    if (request.reply_to_message_id) {
      quotedMessage = await messageQueries.getById(request.reply_to_message_id);
    } else {
      const recentMessages = await messageQueries.getRecentEmailsByTicketId(ticketId, messageId, 1);
      quotedMessage = recentMessages[0] || null;
    }
    // First message if only our just-created message exists on the ticket (matches original logic)
    const totalMessages = await messageQueries.countByTicketId(ticketId);
    const isFirstMessage = totalMessages === 1;

    const emailMessageId = await sendReplyEmail(
      ticket,
      finalHtmlBody,
      senderName,
      isFirstMessage,
      emailAttachments.length > 0 ? emailAttachments : undefined,
      request.to_emails,
      request.cc_emails,
      trackingToken,
      user.agent_email,
      quotedMessage,
      request.from_email,
      threadingMessages
    );

    // Store the Message-ID for email threading
    if (emailMessageId) {
      await messageQueries.updateMessageId(emailMessageId, messageId);
    }
    await messageQueries.markSent(messageId);

    // Update ticket status to resolved after team member reply
    await ticketQueries.updateStatus('resolved', ticketId);
  }

  const message = (await messageQueries.getById(messageId))!;
  const attachments = await attachmentQueries.getByMessageId(messageId);

  // Emit SSE event with attachments and email opens
  if (sseEmitter) {
    const emailOpens = await emailOpenQueries.getByMessageId(messageId);
    const firstOpen = emailOpens.length > 0 ? emailOpens[0] : null;

    const messageWithAttachments = {
      ...message,
      from_us: true, // written by an agent in the app
      attachments,
      email_opens: emailOpens,
      first_opened_at: firstOpen?.opened_at || null,
    };

    sseEmitter.emit('new-message', { ticketId, message: messageWithAttachments });

    // Also emit ticket update
    const updatedTicket = await getTicketById(ticketId);
    if (updatedTicket) {
      sseEmitter.emit('ticket-update', updatedTicket);
    }
  }

  // Send webhook notification (fire-and-forget, handles errors internally)
  const updatedTicket = await getTicketById(ticketId);
  if (updatedTicket) {
    sendNewReplyWebhook(updatedTicket, message, attachments);
  }

  if (isScheduled) {
    logger?.info({ ticketId, by: user.email, scheduledAt: request.scheduled_at }, 'Scheduled reply for ticket');
  } else {
    logger?.info({ ticketId, by: user.email, type: request.type || 'email' }, 'Reply added to ticket');
  }

  return message;
}

/**
 * Send a scheduled message that is now due. The message is claimed (sent_at set) before
 * sending, so a slow DB write after the send can't make the next poll send it again, and a
 * cancel that races the send can't delete a message that is going out.
 */
export async function sendScheduledMessage(message: Message): Promise<boolean> {
  if (!(await messageQueries.claimScheduledForSending(message.id))) {
    logger?.info({ messageId: message.id }, 'Scheduled message already sent or cancelled, skipping');
    return false;
  }

  let emailMessageId: string;
  try {
    emailMessageId = await prepareAndSendScheduledMessage(message);
  } catch (error) {
    logger?.error({ err: error, messageId: message.id, ticketId: message.ticket_id }, 'Failed to send scheduled message, will retry on next interval');
    await messageQueries.releaseScheduledClaim(message.id).catch(err => {
      logger?.error({ err, messageId: message.id }, 'Failed to release scheduled message claim, it will not be retried');
    });
    return false;
  }

  // The email is out: failures from here on must not release the claim (that would resend it)
  try {
    if (emailMessageId) {
      await messageQueries.updateMessageId(emailMessageId, message.id);
    }
    await ticketQueries.updateStatus('resolved', message.ticket_id);
  } catch (err) {
    logger?.error({ err, messageId: message.id, ticketId: message.ticket_id }, 'Scheduled message sent but post-send updates failed');
  }

  logger?.info({ messageId: message.id, ticketId: message.ticket_id }, 'Scheduled message sent');
  return true;
}

/** Build and send a claimed scheduled message; returns the sent email's Message-ID */
async function prepareAndSendScheduledMessage(message: Message): Promise<string> {
  const ticket = await getTicketById(message.ticket_id);
  if (!ticket) {
    throw new Error(`Ticket ${message.ticket_id} not found for scheduled message`);
  }

  // Get attachments
  const attachments = await attachmentQueries.getByMessageId(message.id);
  const emailAttachments: Array<{ filename: string; path?: string; content?: Buffer }> = [];
  for (const att of attachments) {
    const path = getAttachmentPath(att.file_path);
    if (!path.startsWith('/')) {
      emailAttachments.push({ filename: att.filename, content: await readAttachment(att.file_path) });
    } else {
      emailAttachments.push({ filename: att.filename, path });
    }
  }

  // Generate tracking token
  const trackingToken = crypto.randomBytes(32).toString('hex');
  await messageQueries.updateTrackingToken(trackingToken, message.id);

  // Get threading info (all message IDs) and quoted message (1 most recent)
  const threadingMessages = await messageQueries.getThreadingInfoByTicketId(message.ticket_id);
  const recentMessages = await messageQueries.getRecentEmailsByTicketId(message.ticket_id, message.id, 1);
  const quotedMessage = recentMessages[0] || null;
  const totalMessages = await messageQueries.countByTicketId(message.ticket_id);
  const isFirstMessage = totalMessages <= 1;

  // Parse stored recipient emails (stored as JSON strings)
  const toEmails = message.to_emails ? JSON.parse(message.to_emails) : undefined;
  const ccEmails = message.cc_emails ? JSON.parse(message.cc_emails) : undefined;

  return sendReplyEmail(
    ticket,
    message.body_html || message.body,  // Signature already included in stored body
    message.sender_name || 'Support',
    isFirstMessage,
    emailAttachments.length > 0 ? emailAttachments : undefined,
    toEmails,
    ccEmails,
    trackingToken,
    message.sender_email,  // agentPersonalEmail - use stored sender
    quotedMessage,
    message.sender_email,  // fromEmailOverride - use stored sender
    threadingMessages
  );
}

/** Set when an AI agent acts for a user, so its work isn't mistaken for the person's own */
export interface ChangeOrigin {
  source: ChangeSource;
  /** Name of the token the agent used */
  via: string;
}

/**
 * Log a ticket field change to audit history
 */
export async function logTicketChange(
  ticketId: number,
  fieldName: string,
  oldValue: any,
  newValue: any,
  user: UserSafe,
  changeSource: ChangeSource = 'manual',
  notes?: string
): Promise<void> {
  // Don't log if values are the same
  if (oldValue === newValue) return;

  // Convert values to strings for storage
  const oldValueStr = oldValue === null || oldValue === undefined ? null : String(oldValue);
  const newValueStr = newValue === null || newValue === undefined ? null : String(newValue);

  try {
    await ticketHistoryQueries.create({
      ticket_id: ticketId,
      field_name: fieldName,
      old_value: oldValueStr,
      new_value: newValueStr,
      changed_by_user_id: user.id,
      changed_by_email: user.email,
      changed_by_name: user.name,
      change_source: changeSource,
      notes,
    });

    logger?.info({ ticketId, field: fieldName, oldValue: oldValueStr, newValue: newValueStr, by: user.email }, '[AUDIT] Ticket field changed');
  } catch (error) {
    logger?.error({ err: error, ticketId }, 'Failed to log ticket change');
    // Don't throw - audit logging failure shouldn't break ticket updates
  }
}

/**
 * Update ticket metadata
 */
export async function updateTicket(ticketId: number, request: UpdateTicketRequest, user: UserSafe, origin?: ChangeOrigin): Promise<Ticket> {
  const ticket = await getTicketById(ticketId);
  if (!ticket) {
    throw new Error('Ticket not found');
  }

  // Resolve assignee_email to assignee_id if provided
  if (request.assignee_email !== undefined && request.assignee_id === undefined) {
    if (request.assignee_email === null) {
      request.assignee_id = null;
    } else {
      const assignee = await userQueries.getByEmail(request.assignee_email);
      if (!assignee) {
        throw new Error(`User not found with email: ${request.assignee_email}`);
      }
      request.assignee_id = assignee.id;
    }
  }

  // Track changes for webhook
  const changes: { status?: string; priority?: string; assignee_id?: number | null; customer_email?: string; customer_name?: string; follow_up_at?: string | null } = {};

  // Update status with audit logging
  if (request.status !== undefined && request.status !== ticket.status) {
    const oldStatus = ticket.status;
    await ticketQueries.updateStatus(request.status, ticketId);
    await logTicketChange(ticketId, 'status', oldStatus, request.status, user, origin?.source, origin && `via ${origin.via}`);
    changes.status = request.status;
  }

  // Update priority with audit logging
  if (request.priority !== undefined && request.priority !== ticket.priority) {
    const oldPriority = ticket.priority;
    await ticketQueries.updatePriority(request.priority, ticketId);
    await logTicketChange(ticketId, 'priority', oldPriority, request.priority, user, origin?.source, origin && `via ${origin.via}`);
    changes.priority = request.priority;
  }

  // Update assignee with audit logging
  if (request.assignee_id !== undefined && request.assignee_id !== ticket.assignee_id) {
    const oldAssignee = ticket.assignee_id;
    await ticketQueries.updateAssignee(request.assignee_id, ticketId);
    await logTicketChange(ticketId, 'assignee_id', oldAssignee, request.assignee_id, user, origin?.source, origin && `via ${origin.via}`);
    changes.assignee_id = request.assignee_id;
  }

  // Update customer email with audit logging
  if (request.customer_email !== undefined && request.customer_email !== ticket.customer_email) {
    const oldEmail = ticket.customer_email;
    await ticketQueries.updateCustomerEmail(request.customer_email, ticketId);
    await logTicketChange(ticketId, 'customer_email', oldEmail, request.customer_email, user, origin?.source, origin && `via ${origin.via}`);
    changes.customer_email = request.customer_email;
  }

  // Update customer name with audit logging
  if (request.customer_name !== undefined && request.customer_name !== ticket.customer_name) {
    const oldName = ticket.customer_name;
    await ticketQueries.updateCustomerName(request.customer_name || null, ticketId);
    await logTicketChange(ticketId, 'customer_name', oldName, request.customer_name, user, origin?.source, origin && `via ${origin.via}`);
    changes.customer_name = request.customer_name;
  }

  // Update follow-up date with audit logging
  if (request.follow_up_at !== undefined && request.follow_up_at !== ticket.follow_up_at) {
    const oldFollowUp = ticket.follow_up_at;
    await ticketQueries.updateFollowUp(request.follow_up_at, ticketId);
    await logTicketChange(ticketId, 'follow_up_at', oldFollowUp, request.follow_up_at, user, origin?.source, origin && `via ${origin.via}`);
    changes.follow_up_at = request.follow_up_at;
  }

  const updatedTicket = (await getTicketById(ticketId))!;

  // Emit SSE event
  if (sseEmitter) {
    sseEmitter.emit('ticket-update', updatedTicket);
  }

  // Send webhook notification if there were changes (fire-and-forget, handles errors internally)
  if (Object.keys(changes).length > 0) {
    sendTicketUpdateWebhook(updatedTicket, changes, user.email);
  }

  logger?.info({ ticketId, by: user.email }, 'Ticket updated');

  return updatedTicket;
}

/**
 * Get ticket with all messages and attachments
 */
export async function getTicketWithMessages(ticketId: number): Promise<TicketWithMessages | null> {
  const ticket = await getTicketById(ticketId);
  if (!ticket) {
    return null;
  }

  const messages = await getMessagesByTicketId(ticketId);

  // Helper to convert timestamp to ISO 8601 UTC
  // PostgreSQL 'timestamp without time zone' stores UTC, just need to format it
  const toISO = (ts: string | Date) => {
    if (ts instanceof Date) return ts.toISOString();
    return ts.replace(' ', 'T') + 'Z';
  };

  const ours = await getOurAddresses();

  // Load attachments and email opens for all messages in two queries (not two per message)
  const messageIds = messages.map(m => m.id);
  const [allOpens, allAttachments] = messageIds.length > 0
    ? await Promise.all([
        emailOpenQueries.getByMessageIds(messageIds),
        attachmentQueries.getByMessageIds(messageIds),
      ])
    : [[], []];

  const opensByMessage = new Map<number, typeof allOpens>();
  for (const open of allOpens) {
    const list = opensByMessage.get(open.message_id) ?? [];
    list.push({ ...open, opened_at: toISO(open.opened_at) });
    opensByMessage.set(open.message_id, list);
  }
  const attachmentsByMessage = new Map<number, typeof allAttachments>();
  for (const att of allAttachments) {
    const list = attachmentsByMessage.get(att.message_id) ?? [];
    list.push({ ...att, created_at: toISO(att.created_at) });
    attachmentsByMessage.set(att.message_id, list);
  }

  // Add attachments and email opens to each message, and normalize timestamps
  const messagesWithAttachments = messages.map(message => {
    const emailOpens = opensByMessage.get(message.id) ?? [];
    const firstOpen = emailOpens.length > 0 ? emailOpens[0] : null;

    return {
      ...message,
      from_us: ours.has(addressOf(message.sender_email)),
      created_at: toISO(message.created_at),
      attachments: attachmentsByMessage.get(message.id) ?? [],
      email_opens: emailOpens,
      first_opened_at: firstOpen?.opened_at || null,
    };
  });

  // Get count of all tickets from this customer
  const customerTicketCount = await ticketQueries.countByCustomerEmail(ticket.customer_email);
  const replyAll = await computeReplyAll(ticket, messages, ours);

  return {
    ...ticket,
    created_at: toISO(ticket.created_at),
    updated_at: toISO(ticket.updated_at),
    messages: messagesWithAttachments,
    customer_ticket_count: customerTicketCount,
    reply_all: replyAll,
  };
}

/**
 * Who a reply should also go to, besides the ticket's customer: everyone on the latest
 * incoming email (its sender, To and CC), minus our own addresses (support mailbox, agents)
 * so we never email ourselves. The composer pre-fills these as removable chips.
 */
const addressOf = (value: string) => (value.match(/<([^>]+)>/)?.[1] ?? value).trim().toLowerCase();

/**
 * Our own addresses: the support mailbox (SMTP_FROM, SMTP_USER, IMAP_USER) and every user's
 * login and agent email. A message from one of these was sent by us, not by the customer.
 */
export async function getOurAddresses(): Promise<Set<string>> {
  const users = await userQueries.getAll();
  return new Set(
    [config.smtp.from, config.smtp.user, config.imap.user, ...users.flatMap(u => [u.email, u.agent_email])]
      .filter((a): a is string => !!a)
      .map(addressOf)
  );
}

async function computeReplyAll(ticket: Ticket, messages: Message[], ours: Set<string>): Promise<{ to: string[]; cc: string[] }> {
  // Latest email from someone other than us (the customer or someone they copied in)
  const latestIncoming = [...messages].reverse().find(m => m.type === 'email' && !ours.has(addressOf(m.sender_email)));
  if (!latestIncoming) return { to: [], cc: [] };

  const parseList = (json: string | null): string[] => {
    try { return json ? JSON.parse(json) : []; } catch { return []; }
  };

  const seen = new Set([addressOf(ticket.customer_email), ...ours]);
  const pick = (addresses: string[]) => addresses.map(addressOf).filter(a => a && !seen.has(a) && seen.add(a));

  const to = pick([latestIncoming.sender_email, ...parseList(latestIncoming.to_emails)]);
  const cc = pick(parseList(latestIncoming.cc_emails));
  return { to, cc };
}

/**
 * Check if an email has already been processed (deduplication)
 */
export async function isEmailAlreadyProcessed(messageId: string | null): Promise<boolean> {
  if (!messageId) {
    return false; // Can't deduplicate emails without Message-ID
  }

  const existingMessage = await messageQueries.getByEmailMessageId(messageId);
  return existingMessage !== undefined;
}

/**
 * Find existing ticket by email Message-ID
 * Searches both tickets.message_id (initial email) and messages.message_id (replies)
 */
export async function findTicketByMessageId(messageId: string): Promise<Ticket | undefined> {
  // First check tickets table (initial customer email)
  const ticket = await ticketQueries.getByMessageId(messageId);
  if (ticket) {
    return ticket;
  }

  // Then check messages table (agent replies)
  const message = await messageQueries.getByEmailMessageId(messageId);
  if (message) {
    return await getTicketById(message.ticket_id);
  }

  return undefined;
}

/**
 * Find existing ticket by checking In-Reply-To or References headers
 */
export async function findTicketByThreading(email: ParsedEmail): Promise<Ticket | undefined> {
  // Check In-Reply-To header
  if (email.inReplyTo) {
    const ticket = await findTicketByMessageId(email.inReplyTo);
    if (ticket) {
      return ticket;
    }
  }

  // Check References headers
  for (const ref of email.references) {
    const ticket = await findTicketByMessageId(ref);
    if (ticket) {
      return ticket;
    }
  }

  return undefined;
}

/**
 * Get ticket counts, total and per status
 */
export async function getTicketStats() {
  const stats = { total: 0, new: 0, open: 0, awaiting_customer: 0, resolved: 0 };
  for (const { status, count } of await ticketQueries.countByStatus()) {
    stats[status] = count;
    stats.total += count;
  }
  return stats;
}
