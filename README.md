<p align="center">
  <img src="https://img.shields.io/badge/license-FSL--1.1--MIT-blue.svg" alt="License" />
  <img src="https://img.shields.io/badge/node-24%2B-brightgreen.svg" alt="Node.js" />
  <img src="https://img.shields.io/badge/TypeScript-5.0-blue.svg" alt="TypeScript" />
</p>

<h1 align="center">Support Inbox</h1>

<p align="center">
  <strong>The agent-first support inbox</strong><br/>
  AI agents do the first pass. Your team makes the call.<br/>
  A self-hosted, source-available alternative to Intercom, Zendesk, and Help Scout
</p>

<p align="center">
  <a href="#ai-agents-mcp">AI Agents</a> •
  <a href="#features">Features</a> •
  <a href="#quick-start">Quick Start</a> •
  <a href="#deployment">Deployment</a> •
  <a href="#api--webhooks">API & Webhooks</a> •
  <a href="#managed-services">Managed Services</a> •
  <a href="#contributing">Contributing</a>
</p>

---

## Why Support Inbox?

Most help desks were built for people clicking through tickets, with AI added on later. Support Inbox is built for agents and people to share the work, in the same inbox, on the same tickets.

Connect Claude or any other MCP client and say what you need:

> *"Go through the new tickets, tag them, and draft replies for the simple ones."*
>
> *"Which customers have waited longest? Summarize each one and suggest what to do."*
>
> *"Add a note to ticket 482 with what we agreed on the phone, and follow up on Friday."*

The drafts, notes and tags appear in the inbox as the agent works. You read, edit and send.

- **Agent-First** — An MCP server is built in. Create a token, connect your agent, and it can work
- **People in Control** — Agents draft and your team sends, unless you decide otherwise. Every note and change shows which agent made it
- **Bring Your Own AI** — Use the agent and the model you already have. No AI add-on to buy from us
- **Email-First** — Works with your existing inbox (Gmail, Outlook, any IMAP/SMTP)
- **Free to Self-Host** — No per-seat pricing, no feature gates, [source available](#license)
- **Self-Hosted** — Runs on your servers, on ~100-200MB of RAM. You choose which agents can read it

---

## Features

### 🤖 AI Agents

- **Triage** — Set status, priority, assignee, tags and follow-up dates
- **Draft** — Leave a reply in the ticket's reply box, ready for a person to review and send
- **Research** — Search every conversation, read the history, and check reports and canned responses
- **Hand over** — Add internal notes so the next person has the context

Works with any MCP client that can send a token. [Connect an agent](#ai-agents-mcp).

### 📧 Email Integration

Turn your support email into a powerful shared inbox. Customers email you normally, and your team and its agents answer from one place.

### ⚡ Real-Time Collaboration

See new tickets, and what agents are doing with them, instantly. Know when teammates are viewing the same ticket. No more page refreshing.

### 📝 Rich Text Editor

Compose professional responses with formatting, lists, code blocks, and more. Auto-saving drafts ensure you never lose work.

### 🏷️ Ticket Management

- **Status tracking** — New, Open, Awaiting Customer, Resolved
- **Priority levels** — Low, Normal, High, Urgent
- **Assignment** — Clear ownership for every conversation
- **Tags** — Organize and filter tickets your way

### 💬 Internal Notes

Add private notes that customers never see. Perfect for handoffs between teammates, and between agents and people.

### 📎 Attachments

Upload files with replies. Supports local storage or AWS S3 for cloud hosting.

### 🔌 Integrations

- **Webhooks** for automation (n8n, Zapier, Make.com)
- **REST API** for custom integrations
- **MCP server** for [AI agents](#ai-agents-mcp)
- **AI suggestions** — Bring your own AI to the reply editor

### 👤 Customer Context Panel

Display rich customer information alongside every conversation. Connect to your ERP, CRM, or any data source to show order history, account details, subscription status, and more.

> **Need help integrating?** [Blue Leaf LLC](https://www.blle.co/box) builds custom integrations to pull data from your existing systems.

---

## Quick Start

### With Docker (recommended)

Runs the app and its PostgreSQL database together, with nothing to build. You need [Docker](https://docs.docker.com/get-docker/) with Compose.

**1. Download the two files**

```bash
mkdir support-inbox && cd support-inbox
curl -fLO https://github.com/bookatechie/support-inbox/releases/latest/download/docker-compose.yml
curl -fL -o .env https://github.com/bookatechie/support-inbox/releases/latest/download/docker.env
```

**2. Generate the secrets**

```bash
sed -i.bak -e "s/^POSTGRES_PASSWORD=$/&$(openssl rand -hex 32)/" -e "s/^JWT_SECRET=$/&$(openssl rand -hex 32)/" .env && rm .env.bak
```

**3. Choose your login:** open `.env` and set `DEFAULT_ADMIN_EMAIL` and `DEFAULT_ADMIN_PASSWORD`. Email settings can wait.

**4. Start it**

```bash
docker compose up -d
```

Open **http://localhost:3001** and log in. The database tables are created on first start.

To connect your mailbox, fill in the `IMAP_*` and `SMTP_*` settings in `.env` and run `docker compose up -d` again. See [Docker deployment](#docker) for HTTPS, upgrades and backups.

**5. Connect your first agent:** open the menu, choose **AI Agents**, and follow [the steps below](#ai-agents-mcp).

### From source

You need Node.js 24+ and a PostgreSQL database. To run just the database in Docker:

```bash
docker run -d --name support-inbox-db -p 127.0.0.1:5432:5432 \
  -e POSTGRES_USER=support_inbox -e POSTGRES_PASSWORD=devpassword -e POSTGRES_DB=support_inbox \
  postgres:16-alpine
```

Then:

```bash
git clone https://github.com/bookatechie/support-inbox.git
cd support-inbox

# Install dependencies
npm install
cd src/client && npm install && cd ../..

# Configure your environment
cp .env.example .env
# Edit .env: set POSTGRES_* to your database (POSTGRES_SSL=disable for a local one).
# Clear IMAP_USER and IMAP_PASSWORD to try the app without importing email.

# Create the database tables
npm run migrate

# Start development servers
npm run dev          # Backend (Terminal 1)
npm run dev:client   # Frontend (Terminal 2)

# Open http://localhost:3000
```

**Default login:** `admin@example.com` / `admin123` (configure in `.env` before first run)

---

## AI Agents (MCP)

Every install includes an MCP (Model Context Protocol) server at `/mcp`. There is nothing extra to run.

### Connect an agent

**1. Create a token.** In the inbox, open the menu, choose **AI Agents**, then **Connect Agent**. Name it after the agent, and copy the token. It starts with `inbox_` and is shown once. Anyone with a login can do this.

**2. Add the inbox to your agent.** Use your own address in place of `inbox.example.com`.

**Claude Code**

```bash
claude mcp add --transport http support-inbox https://inbox.example.com/mcp \
  --header "Authorization: Bearer YOUR_TOKEN"
```

**claude.ai and Claude Desktop**

1. Add a custom connector with the address `https://inbox.example.com/mcp`.
2. As the sign-in method, choose **API key**, sent as **Authorization: Bearer**.
3. Paste the token as the API key. This is the token from the inbox, not an Anthropic API key or `INTERNAL_API_KEY`.

Claude connects from Anthropic's servers, so the inbox needs a public HTTPS address on the standard port (443). `localhost` won't work here. On Team and Enterprise plans, a connector shared with the organization uses one token, so everyone's work is recorded under the person who created it.

**Other MCP clients:** use the streamable HTTP transport with the address above, and send the header `Authorization: Bearer YOUR_TOKEN`.

**3. Give it something to do.** For example: *"Go through the new tickets, tag them, and draft replies for the simple ones."*

### What agents can do

| Agents can | Tools |
| ---------- | ----- |
| Read | `get_workspace`, `search_tickets`, `get_ticket`, `list_canned_responses`, `get_reports` |
| Prepare | `save_draft`, `add_note` |
| Triage | `update_ticket` (status, priority, assignee, follow-up, tags), `create_ticket` |
| Email customers | `send_reply`, only with a token that allows it |

### Staying in control

- Replies are saved as drafts for a person to send, unless the token was created with permission to email customers. Leave that off unless you trust the agent to reply alone: customer emails can contain text meant to trick it.
- An agent has to ask explicitly to overwrite an existing draft, can't change a customer's address, and can't delete anything.
- Each token belongs to one person, works only on `/mcp`, and can be revoked at any time. It stops working when the person's account is deactivated.
- Notes and ticket history name the agent, and reports don't count its work as the person's own.

**Turning it off:** set `MCP_ENABLED=false` in `.env` and restart the app (with Docker, run `docker compose up -d`). Agents can no longer connect and the AI Agents page is hidden. Existing tokens are kept, and work again if you turn it back on.

**Not supported yet:** clients that can only sign in with OAuth. Use HTTPS for anything other than localhost.

---

## Deployment

### Docker

`docker compose up -d` starts the app and database, and restarts them after a reboot.

- **HTTPS:** the app only accepts connections from the same machine by default. Put a reverse proxy such as Caddy, nginx or a tunnel in front of `127.0.0.1:3001`, and set `SERVER_URL` to the public address.
- **Settings:** after changing `.env`, run `docker compose up -d` again. The database password is the exception: it is fixed when the database is first created.
- **Upgrade:** back up, then `docker compose pull && docker compose up -d`. New database migrations are applied at startup. Check the [release notes](https://github.com/bookatechie/support-inbox/releases) first.
- **Stay on one version:** set `APP_VERSION` in `.env`, for example `APP_VERSION=1.0.0`.
- **Build it yourself:** clone the repository, copy `.env.docker.example` to `.env`, fill it in, and run `docker compose up -d --build`.
- **Logs:** `docker compose logs -f app`
- **Back up the database:** `docker compose exec -T db pg_dump -U support_inbox support_inbox > backup.sql`
- **Back up attachments:** `docker compose cp app:/app/data/attachments ./attachments-backup` (not needed with S3)
- **Stop:** `docker compose down`. Your data is kept. Adding `-v` **deletes the database and attachments**.

To use a managed database instead, run the image `ghcr.io/bookatechie/support-inbox` on its own with the settings from `.env.example`, plus `RUN_MIGRATIONS=true` to create the tables.

### Production Build

```bash
npm run build
npm run migrate      # Creates or updates the database tables
npm start
# Available at http://localhost:3001
```

### Cloud Hosting

Deploy to any Node.js-compatible platform:

- **[DigitalOcean App Platform](https://m.do.co/c/3c892b83131b)** — Connect your repo, auto-deploy on push
- **Railway** — Zero-config Node.js hosting
- **Render** — Free tier available for small teams
- **Fly.io** — Edge deployment with global distribution
- **Any VPS** — Ubuntu/Debian with Node.js 24+

For the PostgreSQL database, we recommend [DigitalOcean Managed Databases](https://m.do.co/c/3c892b83131b) — automatic backups, scaling, and maintenance-free operation starting at $15/month.

> **Want us to handle deployment?** [Blue Leaf LLC](https://www.blle.co/box) provides fully managed hosting with security hardening, automatic backups, and ongoing maintenance.

### Systemd Service (VPS)

```ini
[Unit]
Description=Support Inbox
After=network.target

[Service]
Type=simple
User=www-data
WorkingDirectory=/path/to/support-inbox
ExecStart=/usr/bin/npm start
Restart=always
Environment="NODE_ENV=production"

[Install]
WantedBy=multi-user.target
```

---

## API & Webhooks

### REST API

Generate a secure API key and add it to your `.env` file:

```bash
# Generate a secure key
openssl rand -base64 32

# Add to .env
INTERNAL_API_KEY=your-generated-key-here
```

Then authenticate requests with the `X-API-Key` header:

```bash
# Create a ticket
curl -X POST http://localhost:3001/api/tickets \
  -H "X-API-Key: your-api-key" \
  -H "Content-Type: application/json" \
  -d '{"subject": "Hello", "customer_email": "customer@example.com", "message_body": "Hi there"}'
```

### Webhooks

Configure `WEBHOOK_URL` to receive events:

- `new_ticket` — New ticket created
- `customer_reply` — Customer replied
- `new_reply` — Agent replied
- `ticket_update` — Status/priority/assignee changed

Build powerful automations with n8n, Zapier, or custom scripts.

> **Need automation expertise?** [Blue Leaf LLC](https://www.blle.co/box) builds custom workflows for auto-assignment, intelligent tagging, priority detection, and automated draft generation.

---

## Email Providers

Works with any IMAP/SMTP provider:

| Provider                | Status                       |
| ----------------------- | ---------------------------- |
| Gmail                   | ✅ Supported (app passwords) |
| Microsoft 365 / Outlook | ✅ Supported                 |
| Dreamhost / cPanel      | ✅ Supported                 |
| ProtonMail Bridge       | ✅ Supported                 |
| FastMail                | ✅ Supported                 |
| Any IMAP/SMTP           | ✅ Supported                 |

---

## Tech Stack

| Layer     | Technology                            |
| --------- | ------------------------------------- |
| Backend   | Node.js, Fastify, TypeScript          |
| Database  | PostgreSQL                            |
| Frontend  | React 19, Tailwind CSS, shadcn/ui     |
| Real-Time | Server-Sent Events (SSE)              |
| Email     | Nodemailer (SMTP), imap-simple (IMAP) |

---

## Managed Services

Don't want to manage infrastructure yourself? [Blue Leaf LLC](https://www.blle.co/box) offers complete Support Inbox implementation and hosting:

### 🚀 Deployment & Hosting

- Secure cloud deployment with SSL and backups
- Managed PostgreSQL database
- Ongoing maintenance and security updates
- 99.9% uptime SLA

### 🤖 AI-Powered Responses

- Connect to your FAQ and knowledge base for intelligent draft suggestions
- Customer context-aware responses using your CRM/ERP data
- Sentiment analysis and tone recommendations
- Works with OpenAI, Claude, or your preferred AI provider

### ⚙️ Automation & Workflows

- Auto-assignment rules based on ticket content, customer tier, or workload
- Intelligent tagging and categorization
- Priority detection for urgent issues
- Automated draft generation for common inquiries

### 🔗 Custom Integrations

- ERP/CRM data in the customer sidebar (order history, account status, etc.)
- Slack/Teams notifications for new tickets
- Two-way sync with your existing tools
- Custom API development

[View Pricing & Plans →](https://www.blle.co/box)

---

## FAQ

**Will an agent email my customers on its own?**
Not unless you allow it. Agents save drafts for a person to send. Emailing customers is a separate permission, chosen when you create the token.

**Which AI does it use?**
Yours. The inbox doesn't include a model or send your tickets to one by itself. An agent you connect can read tickets, and what it reads goes to the AI provider behind it.

**Can I use it without AI?**
Yes. It's a complete shared inbox without any agents, and `MCP_ENABLED=false` turns agent access off.

**Is this production-ready?**
Currently in active development. Core features work well, but expect updates.

**Do I need a separate database?**
PostgreSQL is required. The Docker setup includes it. For larger installations we recommend managed database services (like DigitalOcean Managed Databases) for automatic backups and maintenance-free operation.

**How do I backup my data?**
Back up your PostgreSQL database and the `data/` folder (for local attachments). With Docker, use the commands under [Docker](#docker).

**How much does it cost?**
Free to self-host for your own organization. Your only costs are hosting and email provider. See [License](#license).

---

## License

[Functional Source License 1.1, MIT Future License](LICENSE.md) (FSL-1.1-MIT).

- **Free** to self-host and use for your own organization, at any size, including commercial use, and to modify.
- **Commercial license required** to offer Support Inbox, or anything built on it, to others as a commercial product or service: hosting it for customers, selling it, or reselling it. To buy one, [contact us at blle.co](https://www.blle.co/#contact).
- **Each version becomes MIT** two years after its release.

Versions released before this license was adopted remain available under the MIT License.

---

<p align="center">
  <strong>Built for teams who want agents doing the work, and people making the decisions.</strong>
</p>
