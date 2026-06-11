#!/usr/bin/env node
/**
 * AuditSpark MCP Server
 * Exposes AuditSpark's website audit API as MCP tools for Claude.
 *
 * Tools:
 *   audit_website      — start an audit, returns auditId
 *   get_audit_status   — check progress; returns status + free report when complete
 *   get_full_report    — fetch full markdown report (requires subscriber JWT)
 *   poll_until_done    — convenience: starts audit and polls until complete
 *
 * Config (env vars):
 *   AUDITSPARK_JWT     — optional Bearer JWT for subscriber features (full reports, quota tracking)
 *   AUDITSPARK_API_URL — optional override (default: https://auditspark.io/api)
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

const API_BASE  = process.env.AUDITSPARK_API_URL || 'https://auditspark.io/api';
const JWT       = process.env.AUDITSPARK_JWT     || null;
const API_KEY   = process.env.AUDITSPARK_API_KEY || null;

// ── HTTP helpers ─────────────────────────────────────────────────────────────

function authHeaders() {
  const h = { 'Content-Type': 'application/json' };
  if (API_KEY) {
    h['x-api-key'] = API_KEY;
  } else if (JWT) {
    h['Authorization'] = `Bearer ${JWT}`;
  }
  return h;
}

async function apiPost(path, body) {
  const res = await fetch(`${API_BASE}${path}`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify(body),
  });
  const json = await res.json();
  if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
  return json;
}

async function apiGet(path) {
  const res = await fetch(`${API_BASE}${path}`, { headers: authHeaders() });
  const json = await res.json();
  if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
  return json;
}

// ── Poll helper ───────────────────────────────────────────────────────────────

async function pollStatus(auditId, maxWaitMs = 180_000) {
  const interval = 4_000;
  const deadline = Date.now() + maxWaitMs;

  while (Date.now() < deadline) {
    const data = await apiGet(`/audit-status?id=${encodeURIComponent(auditId)}`);

    if (data.status === 'complete' || data.status === 'error') return data;

    await new Promise(r => setTimeout(r, interval));
  }

  throw new Error(`Audit ${auditId} did not complete within ${maxWaitMs / 1000}s`);
}

// ── Format helpers ────────────────────────────────────────────────────────────

function formatStatusResult(data) {
  const lines = [
    `**Status:** ${data.status}`,
    data.compositeScore != null ? `**Score:** ${data.compositeScore}/10` : null,
  ].filter(Boolean);

  if (data.teaserScores?.length) {
    lines.push('\n**Category Scores:**');
    for (const { category, score } of data.teaserScores) {
      lines.push(`- ${category}: ${score}/10`);
    }
  }

  if (data.markdown) {
    lines.push('\n**Report (free view):**\n');
    lines.push(data.markdown);
  }

  if (data.publicSlug) {
    lines.push(`\n**Public report:** https://auditspark.io/report/${data.publicSlug}`);
  }

  if (data.proReportAvailable) {
    lines.push(
      '\n---',
      '**Unlock the full 15-category Pro Report ($39 one-time):**',
      '1. Call `POST /api/polar-checkout` with `{ "auditId": "<id>" }` to get a checkout URL',
      '2. Direct your user to that URL to complete payment',
      '3. Poll `GET /api/payment-status?id=<auditId>` until `{ "paid": true }`',
      '4. Fetch the full report with `GET /api/paid-report?id=<auditId>`',
    );
  }

  return lines.join('\n');
}

// ── Tool definitions ──────────────────────────────────────────────────────────

const TOOLS = [
  {
    name: 'audit_website',
    description:
      'Start a website audit on AuditSpark. Returns an auditId immediately — use get_audit_status or poll_until_done to retrieve results. Audits analyze SEO, performance, accessibility, security, content quality, and 10+ other categories.',
    inputSchema: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'The full URL to audit (e.g. https://example.com)',
        },
      },
      required: ['url'],
    },
  },
  {
    name: 'get_audit_status',
    description:
      'Check the status of an AuditSpark audit. Returns status (pending/fetching/analyzing/complete/error), composite score, category scores, and the free-view report markdown when complete.',
    inputSchema: {
      type: 'object',
      properties: {
        audit_id: {
          type: 'string',
          description: 'The auditId returned by audit_website',
        },
      },
      required: ['audit_id'],
    },
  },
  {
    name: 'get_full_report',
    description:
      'Fetch the full markdown audit report. Requires an active AuditSpark subscription (Freelance or Agency) — set the AUDITSPARK_JWT environment variable. Free users receive only the executive summary and scores.',
    inputSchema: {
      type: 'object',
      properties: {
        audit_id: {
          type: 'string',
          description: 'The auditId returned by audit_website',
        },
      },
      required: ['audit_id'],
    },
  },
  {
    name: 'poll_until_done',
    description:
      'Start a website audit and wait for it to complete (polls every 4s, up to 3 minutes). Returns the full status result including score, category breakdown, and free-view report. Convenient one-shot tool for auditing a site.',
    inputSchema: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'The full URL to audit (e.g. https://example.com)',
        },
      },
      required: ['url'],
    },
  },
];

// ── Server ────────────────────────────────────────────────────────────────────

const server = new Server(
  { name: 'auditspark', version: '1.0.0' },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args } = req.params;

  try {
    switch (name) {
      case 'audit_website': {
        if (!API_KEY && !JWT) {
          return {
            content: [{ type: 'text', text: 'An API key is required. Get a free key (3 audits/day) by emailing https://auditspark.io/api/api-keys-register, then set AUDITSPARK_API_KEY in your MCP config.' }],
            isError: true,
          };
        }
        const { auditId } = await apiPost('/audit', { url: args.url });
        return {
          content: [
            {
              type: 'text',
              text: `Audit started.\n\n**Audit ID:** ${auditId}\n\nUse \`get_audit_status\` or \`poll_until_done\` to retrieve results. Audits typically complete in 30–90 seconds.`,
            },
          ],
        };
      }

      case 'get_audit_status': {
        const data = await apiGet(`/audit-status?id=${encodeURIComponent(args.audit_id)}`);
        return { content: [{ type: 'text', text: formatStatusResult(data) }] };
      }

      case 'get_full_report': {
        if (!JWT) {
          return {
            content: [
              {
                type: 'text',
                text: 'Full reports require an AuditSpark subscription. Set the AUDITSPARK_JWT environment variable with your subscriber JWT.\n\nGet a subscription at https://auditspark.io/#pricing',
              },
            ],
          };
        }
        const data = await apiGet(`/paid-report?id=${encodeURIComponent(args.audit_id)}`);
        return {
          content: [{ type: 'text', text: data.markdown || 'No report content returned.' }],
        };
      }

      case 'poll_until_done': {
        if (!API_KEY && !JWT) {
          return {
            content: [{ type: 'text', text: 'An API key is required. Get a free key (3 audits/day) by emailing https://auditspark.io/api/api-keys-register, then set AUDITSPARK_API_KEY in your MCP config.' }],
            isError: true,
          };
        }
        const { auditId } = await apiPost('/audit', { url: args.url });
        const data = await pollStatus(auditId);
        return { content: [{ type: 'text', text: formatStatusResult(data) }] };
      }

      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  } catch (err) {
    return {
      content: [{ type: 'text', text: `Error: ${err.message}` }],
      isError: true,
    };
  }
});

// ── Start ─────────────────────────────────────────────────────────────────────

const transport = new StdioServerTransport();
await server.connect(transport);
