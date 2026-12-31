# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## ⚠️ Public Repository

This is a **public repository**. NEVER commit anything confidential or proprietary — no secrets, credentials, API keys, tokens, connection strings, internal hostnames/IPs, customer data, or other private operational details. When in doubt, keep it out of version control (use the git-ignored `tmp/` folder for local-only notes — see below).

## Local Reference Notes

Local, un-checked-in reference notes (e.g. production/ops details) live in `CLAUDE.local.md`, which Claude Code loads automatically each session. It is git-ignored, so these notes never get committed. Keep any confidential operational details there, not in this file.

## Project Overview

Support Inbox is an agent-first, email-based customer support inbox: AI agents (over MCP) and people work the same tickets in real time, with people in control of what customers receive. When adding a feature, consider whether agents need it too (see AI Agents below). It's a self-hosted alternative to platforms like Intercom or Zendesk, designed for small teams who want professional support tools without the complexity and cost of SaaS platforms.

## Tech Stack

### Backend
- **Runtime**: Node.js 24+
- **Framework**: Fastify 5 with TypeScript
- **Database**: PostgreSQL (via `pg` driver)
- **Email**: IMAP (inbound via `imap-simple`) + SMTP (outbound via `nodemailer`)
- **File Storage**: Local filesystem or AWS S3 (auto-detects based on config)
- **Real-time**: Server-Sent Events (SSE)
- **Auth**: JWT tokens via `@fastify/jwt`

### Frontend
- **Framework**: React 19 with TypeScript
- **Build Tool**: Vite 7
- **Styling**: Tailwind CSS 3 + shadcn/ui components
- **Rich Text Editor**: TipTap
- **State Management**: React Query (TanStack Query)
- **Icons**: Lucide React

## Code Organization

- **Backend**: `src/server/` - Fastify server, API routes, database, email workers
- **Frontend**: `src/client/` - React app with pages, components, hooks
- **Types**: Server types in `src/server/lib/types.ts`, client types in `src/client/src/types/index.ts`
- **UI Components**: shadcn/ui components in `src/client/src/components/ui/`
- **Process Flows**: [`FLOW.md`](FLOW.md) - Mermaid diagrams of all system flows (email ingestion, replies, webhooks, SSE, status transitions, threading, etc.)
- **Workflows & Routing Rules**: [`ROUTING_RULES.md`](ROUTING_RULES.md) - step-by-step workflows, rule conditions/actions, assignment logic
- **Migrations**: `migrations/NNN_*.sql` - the database schema and every change to it

## Development Commands

```bash
# Install dependencies (run both)
npm install
cd src/client && npm install && cd ../..

# Development (run in separate terminals)
npm run dev              # Backend with hot reload (tsx watch)
npm run dev:client       # Frontend with hot reload (Vite)

# Production build
npm run build            # Builds both server and client
npm start                # Start production server
npm run migrate          # Apply pending database migrations

# Individual builds
npm run build:server     # TypeScript compilation only
npm run build:client     # Vite build only

# Code quality
npm run type-check       # TypeScript type checking
npm run lint             # ESLint

# Cleanup
npm run clean            # Remove dist directory
```

## Key Files to Understand

### Backend

| File | Purpose |
|------|---------|
| `src/server/api/routes.ts` | All REST API endpoints (~2100 lines), registered under `/api` |
| `src/server/lib/database-pg.ts` | Queries grouped per table (`ticketQueries`, `messageQueries`, …), filtered ticket lists and search |
| `src/server/lib/ticket.ts` | Core ticket operations (create, reply, update) |
| `src/server/lib/migrations.ts` | Migration runner (`npm run migrate`, `RUN_MIGRATIONS=true`) |
| `src/server/mcp/endpoint.ts` | MCP server for AI agents at `/mcp` (token authentication, HTTP) |
| `src/server/mcp/tools.ts` | The tools agents get, and the limits enforced on them |
| `src/server/lib/api-tokens.ts` | Agent tokens: creation, hashing, lookup |
| `src/server/lib/config.ts` | Environment variable loading and validation |
| `src/server/workers/email-daemon.ts` | IMAP polling for incoming emails |
| `src/server/workers/scheduled-email-worker.ts` | Sends scheduled replies when due |
| `src/server/lib/rules-engine.ts` | Routing rules: evaluates conditions on new tickets, applies actions |
| `src/server/lib/rule-webhook.ts` | Webhook actions fired by routing rules |
| `src/server/lib/email-sender.ts` | SMTP email sending |
| `src/server/lib/webhook.ts` | Outgoing webhook notifications |
| `src/server/lib/errors.ts` | Custom error classes |

### Frontend

| File | Purpose |
|------|---------|
| `src/client/src/pages/TicketsPage.tsx` | Main inbox view with filters |
| `src/client/src/pages/TicketDetailPage.tsx` | Ticket conversation thread |
| `src/client/src/components/RichTextEditor.tsx` | TipTap-based rich text editor |
| `src/client/src/hooks/useSSE.ts` | Real-time updates via SSE |
| `src/client/src/lib/api.ts` | API client with all endpoints |
| `src/client/src/index.css` | Theme tokens (light/dark CSS variables) |
| `src/client/src/lib/constants.ts` | Status/priority colors and labels |
| `src/client/src/components/TicketBadges.tsx` | Status, priority and tag badges used on every screen |
| `src/client/src/components/TicketRow.tsx` | Ticket row shared by the inbox and search |

## Database Schema

The PostgreSQL schema lives in `migrations/` (`001_initial_schema.sql` plus numbered changes). `npm run migrate` applies the pending ones and records them in `schema_migrations`; the server does the same at startup only if `RUN_MIGRATIONS=true` (the Docker setup). Otherwise apply new ones before deploying code that needs them. A database that was migrated by hand has no history: record it once with `npm run migrate -- --baseline NNN` (the last migration applied). Key tables:

- **tickets**: Support tickets with status, priority, assignee
- **messages**: Threaded messages (customer, agent, internal notes)
- **users**: Agent accounts with roles (admin/agent)
- **attachments**: File attachments linked to messages
- **tags** / **ticket_tags**: Tagging system
- **canned_responses**: Template responses
- **drafts**: Auto-saved reply drafts
- **email_opens**: Email open tracking
- **ticket_history**: Audit trail of ticket changes (agents, routing rules, system)
- **messages.author_user_id**: the signed-in user who wrote a message (API-key automations run as the default admin user), so reports can tell an agent's own work from automations that send as them
- **routing_rules**: Ordered rules with condition groups and actions
- **api_tokens**: Personal tokens for AI agents (hash only), with `can_send` for emailing customers

## AI Agents (MCP)

`MCP_ENABLED=false` turns this off: `/mcp` and the token routes answer 404, and the client hides the page (`features.mcp` in `/api/status`).

Agents act as the user who created their token, through the same functions as the REST API (`ticket.ts`). When adding or changing a tool in `src/server/mcp/tools.ts`:

- Ticket content comes from outsiders and may try to instruct the agent. Enforce limits in code, not in descriptions: no HTML, no deleting, no changing a customer's address, and no email without `can_send`.
- Pass the `ChangeOrigin` to `ticket.ts` functions, so history and notes name the agent, the ticket isn't auto-assigned, and reports don't count the work as the person's own.
- Throw `ToolError` for problems the agent can fix. Other errors are logged and reported without details.

## Process Flow Diagrams

For detailed Mermaid diagrams of all system flows (email processing, agent replies, ticket lifecycle, webhooks, SSE events, threading, CC/TO handling, attachments, notes, scheduling, and more), see **[FLOW.md](FLOW.md)**.

## Email Flow Architecture

### Incoming Messages (Customer → Support)
1. Customer sends email to your support address (e.g., `support@yourcompany.com`)
2. Support Inbox polls your email via IMAP every minute (`IMAP_POLL_INTERVAL`, in minutes)
3. New emails automatically become tickets in the system; routing rules then run on them (assign, prioritize, tag, resolve, webhooks)
4. Replies to existing tickets add messages to the conversation thread
5. Attachments are uploaded to S3/local storage and linked to messages
6. Team members see new tickets instantly via real-time updates

### Outgoing Replies (Support → Customer)
1. Agent writes a reply in the rich text editor
2. Message is saved to the database and sent via SMTP
3. Email includes proper threading headers so replies stay organized
4. Customer receives a normal email and can reply directly
5. Their reply comes back as a new message on the same ticket

## API Authentication

Two authentication methods:

1. **JWT Token** (for UI): `Authorization: Bearer <token>`
2. **API Key** (for automation): `X-API-Key: <key>`

### API Key Setup
```bash
# Generate a secure key
openssl rand -base64 32

# Add to .env
INTERNAL_API_KEY=sk_internal_your-secure-random-key
```

## REST API Endpoints

All routes are under `/api`. Main ones:

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/tickets` | List tickets with filters and search |
| `POST` | `/api/tickets` | Create new ticket |
| `GET` | `/api/tickets/:id` | Get ticket with messages |
| `PATCH` | `/api/tickets/:id` | Update ticket (status, priority, assignee, follow-up) |
| `POST` | `/api/tickets/bulk-update` | Update several tickets |
| `POST` | `/api/tickets/:id/reply` | Reply to customer; `type: "note"` adds an internal note |
| `GET` | `/api/tickets/:id/history` | Ticket change history |
| `GET/POST/DELETE` | `/api/tickets/:id/draft` | Auto-saved reply draft. POST takes `{content, user_email?}`; admins and the API key can save a draft for another agent (`user_email` = their login or sending address) |
| `GET/POST/DELETE` | `/api/tickets/:id/tags` | Ticket tags |
| `GET` | `/api/tickets/stats`, `/api/tickets/calendar` | Counts, follow-up calendar |
| `GET` | `/api/tickets/reports/insights?start&end&tz&user_id` | Reports page: open backlog by age, customer wait by week, workload, emails per day |
| `GET` | `/api/tickets/reports/activity?start&end&tz` | Team activity: working hours, active time and reply speed per agent (`lib/team-activity.ts`) |
| `GET/POST/PATCH/DELETE` | `/api/routing-rules[/:id]` | Routing rules (`POST /api/routing-rules/dry-run` to test) |
| `GET/POST/PATCH/DELETE` | `/api/canned-responses[/:id]`, `/api/users[/:id]`, `/api/tags[/:id]` | Admin data |
| `GET` | `/api/events` | SSE stream |

See `src/server/api/routes.ts` for the rest (messages, attachments, uploads, tracking, AI response, customer info).

## Webhook Events

Configure `WEBHOOK_URL` in `.env` to receive POST requests:

### `new_ticket`
```json
{
  "event": "new_ticket",
  "ticket": {
    "id": 123,
    "subject": "Need help with order",
    "customer_email": "customer@example.com",
    "customer_name": "Jane Doe",
    "status": "new",
    "priority": "normal",
    "assignee_id": null,
    "created_at": "2025-01-15T10:30:00Z"
  },
  "message": {
    "id": 456,
    "sender_email": "customer@example.com",
    "body": "Message content...",
    "type": "email"
  }
}
```

### `customer_reply`
Triggered when a customer replies to an existing ticket.

### `new_reply`
Triggered when an agent sends a reply.

### `ticket_update`
```json
{
  "event": "ticket_update",
  "ticket": { /* updated ticket details */ },
  "changes": {
    "status": "resolved",
    "assignee_id": 5
  },
  "updated_by": "agent@example.com"
}
```

## Real-Time Updates (SSE)

The frontend connects to `/api/events` for live updates:

- `new-ticket`: New ticket created
- `ticket-update`: Status/priority/assignee changed
- `new-message`: New message added
- `viewer-joined` / `viewer-left`: Presence tracking

## Configuration

All config is via environment variables. See `.env.example` for full list:

**Required:**
- `POSTGRES_*`: Database connection
- `JWT_SECRET`: Token signing

**Email (for full functionality):**
- `IMAP_*`: Inbound email polling
- `SMTP_*`: Outbound email sending

**Optional:**
- `S3_*`: Cloud file storage (falls back to local)
- `WEBHOOK_URL`: External notifications
- `AI_RESPONSE_API_URL`: AI-generated response suggestions
- `CUSTOMER_INFO_API_URL`: External customer data lookup

### Default Admin Account

Configure in `.env` before first run:
- `DEFAULT_ADMIN_EMAIL`: Admin email (default: `admin@example.com`)
- `DEFAULT_ADMIN_PASSWORD`: Admin password (default: `admin123`)

The default admin account is created automatically when the database is empty.

## Development Guidelines

### TypeScript Best Practices

1. **Strong typing required** - Never use `any`
2. **Define types centrally** - Server types in `src/server/lib/types.ts`, client types in `src/client/src/types/index.ts`
3. **Type all function parameters and return values**

### Frontend Patterns

- **shadcn/ui components** in `src/client/src/components/ui/`
- **Use Tailwind CSS** utility classes, avoid custom CSS
- **Use theme tokens, not raw palette colors**: `bg-card`, `text-muted-foreground`, `border-border`, `text-primary`, `text-destructive`, and the semantic families `success`, `warning`, `info`, `note` (internal notes), each with `DEFAULT` (text), `-subtle` (background) and `-border`, e.g. `bg-warning-subtle text-warning border-warning-border`. They're defined in `index.css` for both light and dark mode. Raw colors are fine only for categorical palettes (avatars, editor text colors, charts)
- **Status and priority**: render with `StatusBadge` / `PriorityBadge`; colors live in `STATUS_COLORS` / `PRIORITY_COLORS` in `lib/constants.ts`. Status hue follows urgency (New orange, Open red, Awaiting Customer blue, Resolved grey); priority is an outlined badge with an icon, colored only when Urgent
- **Chrome stays near-neutral**: the brand violet (`primary`) is for primary actions, selection, focus and our-reply markers, not backgrounds or borders
- **React Query** for server state management
- **Use existing hooks** - Check `src/client/src/hooks/` before creating new ones

### Backend Patterns

- **Fastify routes** are defined in `src/server/api/routes.ts`
- **Database queries** are organized by table in `src/server/lib/database-pg.ts`
- **Business logic** goes in `src/server/lib/ticket.ts`
- **Webhooks** are fire-and-forget, handled in `src/server/lib/webhook.ts`

### Error Handling

- Use custom error classes from `src/server/lib/errors.ts`
- Fastify error handler returns consistent JSON responses
- Frontend shows toast notifications via Sonner

## Debugging Tips

1. **Check compiled output** - Read `dist/server/*.js` to verify changes
2. **Server logs** - Uses Pino logger, run with `pino-pretty` for readable output
3. **Database issues** - Check `database-pg.ts` for query implementations
4. **Email issues** - Check `email-daemon.ts` for IMAP and `email-sender.ts` for SMTP

## Common Tasks

### Adding a new API endpoint

1. Add route in `src/server/api/routes.ts`
2. Add database query in `src/server/lib/database-pg.ts` if needed
3. Add client API function in `src/client/src/lib/api.ts`
4. Add TypeScript types in both server and client

### Adding a new UI component

1. Check if shadcn/ui has the component first
2. Create in `src/client/src/components/`
3. Follow existing patterns for props and styling

### Modifying the database schema

1. Add a numbered migration in `migrations/` (`NNN_description.sql`, wrapped in `BEGIN; … COMMIT;`)
2. Apply it with `npm run migrate`. Files are split into statements at `;`, so avoid `E'\''` escapes and nested comments. A file without its own `BEGIN` runs in one transaction, unless it uses `CREATE INDEX CONCURRENTLY`
3. Update queries in `database-pg.ts` and the TypeScript types to match

## Automation Use Cases

### Auto-Assignment with n8n/Zapier
- Assign urgent tickets to senior agents automatically
- Route tickets by keyword to specialized teams
- Balance workload across available agents

### AI-Powered Responses
- Generate draft responses with your own AI workflows (OpenAI, Claude, Gemini)
- Use `AI_RESPONSE_API_URL` to integrate your custom AI endpoint
- Analyze sentiment and suggest appropriate tone
- Auto-generate responses based on knowledge base

### Smart Tagging & Categorization
- Analyze ticket content with AI to auto-tag by category
- Set priority based on urgency detection
- Route to specialized teams based on topic classification

### External Integrations
- Create Slack notifications for urgent tickets
- Log tickets to Google Sheets or Airtable
- Sync with CRM systems (Salesforce, HubSpot)
- Create tasks in project management tools

## Deployment (Docker)

`docker-compose.yml` runs the app and PostgreSQL together; user instructions are in the README.

- **`Dockerfile`**: multi-stage build, runs `node dist/server/index.js` as the `node` user. Attachments go to `/app/data/attachments` (a volume)
- **`.env.docker.example`**: the short settings file for Compose. Database host, port, user and name are fixed in `docker-compose.yml`
- **Migrations**: Compose sets `RUN_MIGRATIONS=true`, so pending ones are applied at startup
- **One instance only**: the email daemon and scheduled email worker run inside the server process
- New files that must not end up in an image belong in `.dockerignore`

### Releasing

1. Set the version in both packages: `npm version X.Y.Z --no-git-tag-version`, then the same in `src/client`
2. Add a `## X.Y.Z (date)` section to `CHANGELOG.md`; it becomes the release notes
3. Commit to `main`, then `git tag vX.Y.Z && git push origin main vX.Y.Z`

The tag starts `.github/workflows/release.yml`, which tests the image, publishes it to `ghcr.io` for amd64 and arm64, and creates the GitHub release with `docker-compose.yml` and `docker.env` (a copy of `.env.docker.example`) attached. The README's install steps download those two files.

## Data Backup

- **PostgreSQL**: Use `pg_dump` for database backups
- **Local attachments**: Back up the `data/` folder
- **S3 attachments**: Already backed up in the cloud
