# Changelog

## 1.1.0 (2026-12-31)

The agent-first release: AI agents can now work in the inbox alongside your team.

### Added

- **AI agents:** a built-in MCP server at `/mcp`. Agents can search and read tickets, draft replies for review, add notes, triage and create tickets. Tokens are created on the new AI Agents page, and can only email customers if you allow it. Set `MCP_ENABLED=false` to turn it off. See [AI Agents](https://github.com/bookatechie/support-inbox#ai-agents-mcp).
- Step-by-step instructions for Claude Code, claude.ai and other MCP clients, in the README and on the AI Agents page
- Drafts saved by an agent appear in an open ticket right away

### Fixed

- Tag changes and ticket history update live
- Follow-up changes in the ticket history are shown as dates
- Stopping the app without a mailbox configured no longer fails partway through

### Upgrading

- Adds database migration `010_add_api_tokens.sql`. Docker applies it at startup; otherwise run `npm run migrate` before starting the new version.
- Running from source now needs Node.js 24 or newer (Node.js 20 no longer gets security updates). The Docker image already includes it.

## 1.0.0 (2026-12-31)

The first full release since 0.0.1, and the first you can install with Docker without building anything. See the [Quick Start](https://github.com/bookatechie/support-inbox#quick-start).

### Highlights

- **Docker:** ready-made images for Intel/AMD and ARM, with a Compose file that includes PostgreSQL
- **Routing rules:** assign, prioritize, tag or resolve new tickets automatically, or call a webhook
- **Reports:** open backlog, customer wait, workload and team activity
- **Phones:** full-screen composer and layouts that fit small screens
- **Unread tickets:** shown in bold, separately for each agent

### Added

- Database migrations with `npm run migrate`, applied automatically in the Docker setup
- Reply-all by default, with To and CC shown on messages
- Follow-up filter, separate New and Open filters, and filters that are remembered between visits
- Resizable, collapsible customer panel and a floating composer
- Search in message text, subjects and recipients
- Markdown and code highlighting in messages
- Forwarded emails from teammates are credited to the original sender
- Out-of-office replies and bounces are tagged
- HEIC attachments are converted to JPEG
- API: ticket aggregation, tags and follow-up dates on new tickets, a custom sender, and drafts saved for another agent

### Fixed

- Security: deactivated users lose access immediately, tokens stay out of URLs and logs, plain-text emails are escaped, only images and PDFs open inline, and rule webhooks can't reach private addresses
- Email import: a stalled connection no longer stops new mail, and messages are marked as read only after they are saved
- Scheduled replies are sent only once
- Replies stay in the right thread, including with Amazon SES
- Lower memory use and faster ticket lists and search

### Before you upgrade from 0.0.1

- **License:** now [FSL-1.1-MIT](https://github.com/bookatechie/support-inbox/blob/main/LICENSE.md) instead of MIT. Using it for your own organization is still free, including commercially. Offering it to others as a product or service needs a commercial license. Earlier versions stay MIT.
- **Database:** back it up, then run `npm run migrate -- --baseline 001`. If you already applied later migrations by hand, use the number of the last one instead.
- **CORS:** requests from web pages on other domains are no longer allowed. Server-to-server API calls are not affected.

## 0.0.1 (2025-11-29)

Initial release.
