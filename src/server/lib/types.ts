/**
 * Core type definitions for Support Inbox
 * Single source of truth for all TypeScript interfaces
 */

// Database Models
export interface Ticket {
  id: number;
  subject: string;
  customer_email: string;
  customer_name: string | null;
  reply_to_email: string | null;
  status: TicketStatus;
  priority: TicketPriority;
  assignee_id: number | null;
  message_id: string | null;
  follow_up_at: string | null;
  created_at: string;
  updated_at: string;
  last_message_sender_email?: string | null;
  last_message_sender_name?: string | null;
  last_message_at?: string | null;
}

export interface EmailMetadata {
  subject?: string;
  to?: string[];
  cc?: string[];
  bcc?: string[];
  inReplyTo?: string | null;
  references?: string[];
  priority?: string | null;
  receivedDate?: string | null; // ISO 8601 string
  originalTo?: string | null;
  emailClient?: string | null;
  headers?: Record<string, string | string[]>; // Raw headers for debugging
}

export type MessageType = 'email' | 'note' | 'sms' | 'chat' | 'phone' | 'system';

export interface Message {
  id: number;
  ticket_id: number;
  sender_email: string;
  sender_name: string | null;
  body: string;
  body_html: string | null;
  email_metadata: string | null; // JSON string of EmailMetadata
  type: MessageType;
  tracking_token: string | null;
  message_id: string | null;
  created_at: string;
  scheduled_at: string | null; // NULL = send immediately, timestamp = scheduled for later
  sent_at: string | null; // NULL = not sent yet, timestamp = when actually sent
  to_emails: string | null; // JSON array of To recipient email addresses
  cc_emails: string | null; // JSON array of CC recipient email addresses
}

export interface Attachment {
  id: number;
  message_id: number;
  filename: string;
  file_path: string;
  size_bytes: number | null;
  mime_type: string | null;
  created_at: string;
}

export interface User {
  id: number;
  email: string;
  password_hash: string;
  name: string;
  role: UserRole;
  signature: string | null;
  agent_email: string | null;
  ai_profile: string | null;
  active: boolean; // PostgreSQL: true = active, false = inactive
  created_at: string;
  unread_since: string; // Customer emails older than this never count as unread for this user
}

export interface CannedResponse {
  id: number;
  title: string;
  content: string;
  created_by: number | null;
  created_at: string;
}

/** Personal access token for an AI agent. The token itself is never stored, only its hash. */
export interface ApiToken {
  id: number;
  user_id: number;
  name: string;
  token_hint: string;
  can_send: boolean; // may email customers; otherwise drafts only
  created_at: string;
  last_used_at: string | null;
}

export interface Draft {
  id: number;
  ticket_id: number;
  user_id: number;
  content: string;
  updated_at: string;
}

export interface Tag {
  id: number;
  name: string;
  created_at: string;
}

export interface TicketTag {
  ticket_id: number;
  tag_id: number;
  created_at: string;
}

export interface EmailOpen {
  id: number;
  message_id: number;
  tracking_token: string;
  opened_at: string;
  user_agent: string | null;
  ip_address: string | null;
}

export type ChangeSource = 'manual' | 'automation' | 'api' | 'email_reply';

export interface TicketHistoryEntry {
  id: number;
  ticket_id: number;
  field_name: string;
  old_value: string | null;
  new_value: string | null;
  changed_by_user_id: number | null;
  changed_by_email: string;
  changed_by_name: string | null;
  changed_at: string;
  change_source: ChangeSource;
  notes: string | null;
}

export interface TicketHistoryCreateRequest {
  ticket_id: number;
  field_name: string;
  old_value: string | null;
  new_value: string | null;
  changed_by_user_id: number | null;
  changed_by_email: string;
  changed_by_name: string;
  change_source?: ChangeSource;
  notes?: string;
}

// Enums
export type TicketStatus = 'new' | 'open' | 'awaiting_customer' | 'resolved';
export type TicketPriority = 'low' | 'normal' | 'high' | 'urgent';
export type UserRole = 'agent' | 'admin';

// Routing Rules Engine Types
export type RuleConditionOperator =
  | 'equals'
  | 'not_equals'
  | 'contains'
  | 'not_contains'
  | 'starts_with'
  | 'ends_with'
  | 'regex'
  | 'in'
  | 'not_in';

export interface RuleCondition {
  field: 'subject' | 'body' | 'body_html' | 'sender_email' | 'customer_email' | 'customer_domain' | 'to_email' | 'attachment_count' | 'has_attachments';
  operator: RuleConditionOperator;
  value: string | string[] | number | boolean;
  case_sensitive?: boolean;
}

export interface RuleConditionGroup {
  combinator: 'and' | 'or';
  conditions: RuleCondition[];
}

export interface RuleWebhookAction {
  url: string;
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH';
}

export interface RuleActions {
  set_assignee_id?: number | null;
  set_priority?: TicketPriority;
  set_status?: TicketStatus;
  add_tags?: string[];
  remove_tags?: string[];
  set_follow_up_at?: string | null;
  add_internal_note?: string;
  // Support multiple webhooks per rule
  webhooks?: RuleWebhookAction[];
}

export interface RoutingRule {
  id: number;
  name: string;
  active: boolean;
  sort_order: number;
  condition_groups: RuleConditionGroup[];
  actions: RuleActions;
  // When true (default), stop evaluating further rules after this one matches
  stop_processing: boolean;
  created_at: string;
  updated_at: string;
}

export interface RuleEvaluationResult {
  matched: boolean;
  rule: RoutingRule | null;
  actions_applied: Partial<RuleActions> | null;
  audit: string[];
}

// Extended Types
export interface TicketWithMessages extends Ticket {
  messages: MessageWithAttachments[];
  assignee?: UserSafe;
  customer_ticket_count?: number;
  /** Others on the latest incoming email (excluding the customer and our own addresses) */
  reply_all?: { to: string[]; cc: string[] };
}

export interface TicketWithHistory extends Ticket {
  history?: TicketHistoryEntry[];
}

export interface MessageWithAttachments extends Message {
  attachments: Attachment[];
  /** Sent from one of our addresses (support mailbox or a user), i.e. not by the customer */
  from_us?: boolean;
  email_opens?: EmailOpen[];
  first_opened_at?: string | null;
}

// Safe user type (without password_hash)
export type UserSafe = Omit<User, 'password_hash' | 'unread_since'>;

// API Request/Response Types
export interface CreateTicketRequest {
  subject: string;
  customer_email: string;
  customer_name?: string;
  message_body: string;
  message_id?: string;
  assignee_email?: string;
  from_email?: string;
  follow_up_at?: string | null;
  tags?: (number | string)[];  // Array of tag IDs or tag names
  send_email?: boolean;  // Whether to send the email (default: true). Set false if caller sends externally.
  type?: MessageType;  // Initial message type. Defaults to 'email'. Any non-email type skips sending to the customer.
}

export interface CreateTicketOptions {
  status?: TicketStatus;
  assigneeId?: number | null;
  priority?: TicketPriority;
}

export interface ReplyToTicketRequest {
  body: string;
  type?: MessageType;
  attachments?: string[]; // S3 keys
  to_emails?: string[]; // Additional To recipients
  cc_emails?: string[];
  reply_to_message_id?: number; // Specific message to reply to (for quoting and recipient)
  scheduled_at?: string; // ISO 8601 timestamp for scheduled sending (null/undefined = send immediately)
  from_email?: string; // Override sender email address (name is looked up from agent, or defaults to current user)
}

export interface UpdateTicketRequest {
  status?: TicketStatus;
  priority?: TicketPriority;
  assignee_id?: number | null;
  assignee_email?: string | null;  // Alternative to assignee_id - will be resolved to user ID
  customer_email?: string;
  customer_name?: string;
  follow_up_at?: string | null;
}

export interface LoginRequest {
  email: string;
  password: string;
}

export interface LoginResponse {
  token: string;
  user: UserSafe;
}

export interface CreateUserRequest {
  email: string;
  password: string;
  name: string;
  role?: UserRole;
}

// Email Parsing Types
export type AutoReplyKind = 'out-of-office' | 'bounced';

export interface ParsedEmail {
  subject: string;
  from: string;
  fromName: string | null;
  replyTo: string | null;
  to: string[];
  cc: string[];
  bcc: string[];
  body: string;
  bodyHtml: string | null;
  bodyHtmlStripped: string;  // HTML with tags stripped for full-text search indexing
  messageId: string | null;
  inReplyTo: string | null;
  references: string[];
  attachments: ParsedAttachment[];
  date: Date;
  // Additional headers for debugging and features
  priority?: string | null; // Email priority (high/normal/low)
  receivedDate?: Date | null; // When server received email
  originalTo?: string | null; // X-Original-To header (original recipient before forwarding)
  emailClient?: string | null; // X-Mailer or User-Agent
  headers?: Record<string, string | string[]>; // Raw headers map for debugging
  // Forwarded email detection
  isForwarded: boolean; // Whether the email is a forwarded message
  forwardedFrom: string | null; // Original sender email extracted from forwarded body
  forwardedFromName: string | null; // Original sender name extracted from forwarded body
  autoReply: AutoReplyKind | null; // Out-of-office auto-reply or bounce (not a real customer reply)
}

export interface ParsedAttachment {
  filename: string;
  content: Buffer;
  contentType: string;
  size: number;
  cid?: string; // Content-ID of an inline image, referenced from the HTML as cid:<cid>
}

// SSE Event Types
export type SSEEventType =
  | 'new-ticket'
  | 'ticket-update'
  | 'new-message'
  | 'message-deleted'
  | 'viewer-joined'
  | 'viewer-left'
  | 'user-composing'
  | 'ticket-tags-updated'
  | 'draft-saved';

export interface SSEEvent {
  type: SSEEventType;
  data: unknown;
}

export interface NewTicketEvent extends SSEEvent {
  type: 'new-ticket';
  data: Ticket;
}

export interface TicketUpdateEvent extends SSEEvent {
  type: 'ticket-update';
  data: Ticket;
}

export interface NewMessageEvent extends SSEEvent {
  type: 'new-message';
  data: {
    ticketId: number;
    message: Message;
  };
}

export interface ViewerJoinedEvent extends SSEEvent {
  type: 'viewer-joined';
  data: {
    ticketId: number;
    userEmail: string;
    userName: string;
  };
}

export interface ViewerLeftEvent extends SSEEvent {
  type: 'viewer-left';
  data: {
    ticketId: number;
    userEmail: string;
  };
}

export interface UserComposingEvent extends SSEEvent {
  type: 'user-composing';
  data: {
    ticketId: number;
    userEmail: string;
    userName: string;
  };
}

// Presence Tracking
export interface TicketViewer {
  ticketId: number;
  userEmail: string;
  userName: string;
  joinedAt: Date;
}

export interface TicketLock {
  ticketId: number;
  lockedBy: string;
  lockedAt: Date;
  expiresAt: Date;
}

// Database Config
export interface DatabaseConfig {
  path: string;
}

// IMAP Config
export interface ImapConfig {
  user: string;
  password: string;
  host: string;
  port: number;
  tls: boolean;
  pollInterval: number; // milliseconds
}

// SMTP Config
export interface SmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  password: string;
  from: string;
}

// JWT Payload
export interface JwtPayload {
  userId: number;
  email: string;
  role: UserRole;
}

// Query Filters
export interface TicketFilters {
  status?: TicketStatus | TicketStatus[];
  priority?: TicketPriority | TicketPriority[];
  assignee_id?: number | null;
  customer_email?: string;
  search?: string;
  limit?: number;
  offset?: number;
}

// Statistics
export interface TicketStats {
  total: number;
  new: number;
  open: number;
  awaiting_customer: number;
  resolved: number;
  unassigned: number;
  avg_first_response_time: number | null; // seconds
  avg_resolution_time: number | null; // seconds
}
