/**
 * Support Inbox - Main Entry Point
 * Starts Fastify server, email daemon, and initializes all services
 */

import "dotenv/config";
import Fastify from "fastify";
import helmet from "@fastify/helmet";
import compress from "@fastify/compress";
import fastifyStatic from "@fastify/static";
import path from "path";
import { fileURLToPath } from "url";
import { existsSync } from "fs";

// Import components
import { ensureDefaultUser, setDatabaseLogger, testDatabaseConnection } from "./lib/database-pg.js";
import { runMigrations } from "./lib/migrations.js";
import { setLogger, setSseEmitter } from "./lib/ticket.js";
import { sseEmitter, closeAllConnections } from "./api/sse.js";
import { startEmailDaemon, stopEmailDaemon } from "./workers/email-daemon.js";
import { startScheduledEmailWorker, stopScheduledEmailWorker } from "./workers/scheduled-email-worker.js";
import { verifyEmailConnection, setEmailSenderLogger } from "./lib/email-sender.js";
import { setFileStorageLogger, initFileStorage } from "./lib/file-storage.js";
import { setWebhookLogger } from "./lib/webhook.js";
import { setRulesEngineLogger } from "./lib/rules-engine.js";
import { setRuleWebhookLogger } from "./lib/rule-webhook.js";
import { config } from "./lib/config.js";
import apiRoutes from "./api/routes.js";
import mcpEndpoint from "./mcp/endpoint.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = parseInt(process.env.PORT || "3001");
const HOST = process.env.HOST || "0.0.0.0";

// ============================================================================
// Create Fastify Instance
// ============================================================================

// Same as Fastify's default request serializer, but with ?token=... redacted: attachment URLs
// carry the JWT in the query string, and request logs would otherwise store live tokens.
const logSerializers = {
  req(request: { method: string; url: string; host?: string; hostname?: string; ip?: string; socket?: { remotePort?: number } }) {
    return {
      method: request.method,
      url: request.url.replace(/([?&]token=)[^&]*/g, "$1[redacted]"),
      host: request.host ?? request.hostname,
      remoteAddress: request.ip,
      remotePort: request.socket?.remotePort,
    };
  },
};

const fastify = Fastify({
  logger:
    process.env.NODE_ENV === "production"
      ? { serializers: logSerializers }
      : {
          serializers: logSerializers,
          transport: {
            target: "pino-pretty",
            options: {
              translateTime: "HH:MM:ss Z",
              ignore: "pid,hostname",
            },
          },
        },
  disableRequestLogging: false,
  requestIdLogLabel: "reqId",
});

// ============================================================================
// Error Handler
// ============================================================================

fastify.setErrorHandler((error, request, reply) => {
  // Client errors Fastify raises itself (body too large, bad JSON, ...) keep their 4xx status
  const status = error.statusCode && error.statusCode >= 400 && error.statusCode < 500 ? error.statusCode : 500;
  if (status >= 500) {
    request.log.error(error, "Unhandled error");
    reply.status(500).send({ error: "Internal server error" });
  } else {
    request.log.warn({ err: error.message, statusCode: status }, "Request rejected");
    reply.status(status).send({ error: error.message });
  }
});

// ============================================================================
// Initialize Services
// ============================================================================

async function initialize() {
  fastify.log.info("=".repeat(60));
  fastify.log.info("Support Inbox - Starting...");
  fastify.log.info("=".repeat(60));

  // 1. Initialize loggers for all modules
  const log = fastify.log;
  setDatabaseLogger(log);
  setLogger(log);
  setEmailSenderLogger(log);
  setFileStorageLogger(log);
  setWebhookLogger(log);
  setRulesEngineLogger(log);
  setRuleWebhookLogger(log);

  // 2. Test database connection (now that logger is set)
  testDatabaseConnection();

  // 3. Initialize file storage (logs configuration)
  initFileStorage();

  // 4. Ensure database has default user
  ensureDefaultUser();

  // 5. Connect SSE emitter to ticket module
  setSseEmitter(sseEmitter);

  // 6. Verify SMTP connection
  fastify.log.info("Verifying SMTP connection...");
  const smtpOk = await verifyEmailConnection();
  if (smtpOk) {
    fastify.log.info("✓ SMTP connection verified");
  } else {
    fastify.log.warn("✗ SMTP connection failed - check SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASSWORD");
    fastify.log.warn("  Outbound emails will not work until SMTP is configured correctly");
  }

  // 7. Start email daemon (if configured)
  if (process.env.IMAP_USER && process.env.IMAP_PASSWORD) {
    fastify.log.info("Starting email daemon...");
    startEmailDaemon(fastify.log);
    fastify.log.info("✓ Email daemon started");
  } else {
    fastify.log.warn("⚠️  Email daemon not started (IMAP credentials missing)");
    fastify.log.warn(
      "   Set IMAP_USER and IMAP_PASSWORD to enable email polling"
    );
  }

  // 8. Start scheduled email worker
  fastify.log.info("Starting scheduled email worker...");
  startScheduledEmailWorker(fastify.log);
  fastify.log.info("✓ Scheduled email worker started");

  fastify.log.info("=".repeat(60));
}

// ============================================================================
// Start Server
// ============================================================================

// Graceful Shutdown
const closeGracefully = async (signal: string) => {
  fastify.log.info(`${signal} received, shutting down gracefully...`);

  // Set a timeout to force exit if graceful shutdown hangs
  const forceExitTimeout = setTimeout(() => {
    fastify.log.error("Graceful shutdown timed out, forcing exit");
    process.exit(1);
  }, 5000);

  try {
    // Stop email daemon
    fastify.log.info("Stopping email daemon...");
    stopEmailDaemon();

    // Stop scheduled email worker
    fastify.log.info("Stopping scheduled email worker...");
    stopScheduledEmailWorker();

    // Close all SSE connections first
    fastify.log.info("Closing SSE connections...");
    closeAllConnections();

    // Close Fastify server (closes all connections)
    fastify.log.info("Closing server connections...");
    await fastify.close();

    clearTimeout(forceExitTimeout);
    fastify.log.info("Shutdown complete");
    process.exit(0);
  } catch (error) {
    fastify.log.error(error, "Error during shutdown");
    process.exit(1);
  }
};

process.on("SIGTERM", () => closeGracefully("SIGTERM"));
process.on("SIGINT", () => closeGracefully("SIGINT"));

// Global error handlers to prevent crashes from uncaught errors
// This catches errors from libraries like 'imap' that throw uncaught exceptions
process.on("uncaughtException", (error: Error) => {
  fastify.log.error({ err: error.message, stack: error.stack }, "Uncaught exception (handled - not crashing)");
});

process.on("unhandledRejection", (reason: unknown) => {
  fastify.log.error({ reason }, "Unhandled promise rejection (handled - not crashing)");
});

// ============================================================================
// Start Server Function
// ============================================================================

async function start() {
  try {
    // ============================================================================
    // Middleware Plugins
    // ============================================================================

    // Security
    await fastify.register(helmet, {
      contentSecurityPolicy: false, // Allow inline scripts for dev
    });

    // No CORS: the client is served from this origin (and proxied to it in dev), so no
    // cross-origin browser access is allowed.

    // Compression
    await fastify.register(compress);

    // ============================================================================
    // API Routes
    // ============================================================================

    await fastify.register(apiRoutes, { prefix: "/api" });

    // AI agents (MCP)
    await fastify.register(mcpEndpoint);

    // ============================================================================
    // Serve Frontend (if built)
    // ============================================================================

    const clientPath = path.join(__dirname, "../client");

    // Only serve static files if client directory exists
    if (existsSync(clientPath)) {
      // Serve static files
      await fastify.register(fastifyStatic, {
        root: clientPath,
        prefix: "/",
      });

      // SPA fallback - serve index.html for all non-API routes
      fastify.setNotFoundHandler((request, reply) => {
        // Only serve index.html for non-API routes. MCP clients look for sign-in details under
        // /.well-known, and would take the page for an answer.
        if (!request.url.startsWith("/api") && !request.url.startsWith("/.well-known/")) {
          reply.sendFile("index.html", clientPath);
        } else {
          reply.status(404).send({ error: "Not found" });
        }
      });
    } else {
      fastify.log.warn(
        `Client directory not found at ${clientPath}. Frontend will not be served.`
      );
    }

    // ============================================================================
    // Start Listening
    // ============================================================================

    // Wait for all plugins to be ready
    await fastify.ready();

    // Off by default: applying migrations by hand stays the default outside Docker
    if (process.env.RUN_MIGRATIONS === "true") {
      await runMigrations(fastify.log);
    }

    // Initialize services before listening
    await initialize();

    // Start listening
    await fastify.listen({ port: PORT, host: HOST });

    fastify.log.info(`
╔═══════════════════════════════════════════════════════════╗
║                   SUPPORT INBOX                           ║
║                   Running on port ${PORT}                    ║
╚═══════════════════════════════════════════════════════════╝

  API:      http://localhost:${PORT}/api
  Frontend: http://localhost:${PORT}
  Status:   http://localhost:${PORT}/api/status
  SSE:      http://localhost:${PORT}/api/events
  MCP:      ${config.mcpEnabled ? `http://localhost:${PORT}/mcp` : "off (MCP_ENABLED=false)"}

  Environment: ${process.env.NODE_ENV || "development"}
  Database:    PostgreSQL (${process.env.POSTGRES_HOST}:${process.env.POSTGRES_PORT}/${process.env.POSTGRES_DB})

`);

    fastify.log.info("Ready to accept requests!");
  } catch (err) {
    fastify.log.error(err, "Fatal error during startup");
    process.exit(1);
  }
}

// Start the server
start();
