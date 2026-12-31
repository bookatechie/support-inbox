/**
 * MCP endpoint (Model Context Protocol): lets AI agents work in the inbox.
 * Served at /mcp over streamable HTTP, without sessions. Agents sign in with a personal token
 * (Authorization: Bearer ...) created on the AI Agents page. MCP_ENABLED=false turns it off.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { config } from '../lib/config.js';
import { authenticateApiToken, type AgentIdentity } from '../lib/api-tokens.js';
import { createAgentServer } from './tools.js';

declare module 'fastify' {
  interface FastifyRequest {
    agent: AgentIdentity | null;
  }
}

export default async function mcpEndpoint(fastify: FastifyInstance) {
  if (!config.mcpEnabled) {
    // Without this, the page of the web app would be the answer
    fastify.all('/mcp', async (_request, reply) => reply.status(404).send({ error: 'AI agents are turned off on this server' }));
    return;
  }

  fastify.decorateRequest('agent', null);

  const mcp = createMcpHandler((context) => {
    const agent = context.authInfo?.extra?.agent as AgentIdentity | undefined;
    if (!agent) throw new Error('MCP request without an agent');
    return createAgentServer(agent, fastify.log);
  }, {
    onerror: (error) => fastify.log.warn({ err: error.message }, 'MCP request failed'),
  });

  // Open streams would hold up the shutdown
  fastify.addHook('preClose', () => mcp.close());

  const authenticate = async (request: FastifyRequest, reply: FastifyReply) => {
    const secret = request.headers.authorization?.match(/^Bearer\s+(\S+)$/i)?.[1];
    request.agent = secret ? await authenticateApiToken(secret) : null;
    if (!request.agent) {
      return reply
        .status(401)
        .header('WWW-Authenticate', 'Bearer')
        .send({ error: 'A valid agent token is required. Create one on the AI Agents page.' });
    }
  };

  // GET and DELETE are for sessions, which this server doesn't use: the handler answers 405
  fastify.route({
    method: ['GET', 'POST', 'DELETE'],
    url: '/mcp',
    onRequest: [authenticate],
    config: { compress: false }, // responses can be event streams, which must not be held back
    handler: async (request, reply) => {
      const agent = request.agent!;

      // Stop working on a request when the client goes away
      const abort = new AbortController();
      reply.raw.on('close', () => abort.abort());

      const headers = new Headers();
      for (const [name, value] of Object.entries(request.headers)) {
        // The token has done its job, so it isn't handed on
        if (value !== undefined && name !== 'authorization') headers.set(name, String(value));
      }

      const response = await mcp.fetch(
        new Request(`http://localhost${request.url}`, { method: request.method, headers, signal: abort.signal }),
        {
          authInfo: {
            token: '',
            clientId: `token-${agent.token.id}`,
            scopes: agent.token.can_send ? ['send'] : [],
            extra: { agent },
          },
          parsedBody: request.body,
        }
      );
      return reply.send(response);
    },
  });
}
