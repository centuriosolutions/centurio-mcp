import express from "express";
import { randomUUID } from "crypto";
import fetch from "node-fetch";
import * as dotenv from "dotenv";
dotenv.config();

const app = express();
app.use(express.json());

const WEBHOOKS = {
  crm_lookup:         "https://centuriosolutions.app.n8n.cloud/webhook/crm-lookup",
  crm_create:         "https://centuriosolutions.app.n8n.cloud/webhook/crm-create",
  check_availability: "https://centuriosolutions.app.n8n.cloud/webhook/check-availability",
  book_appointment:   "https://centuriosolutions.app.n8n.cloud/webhook/book-appointment",
  update_appointment: "https://centuriosolutions.app.n8n.cloud/webhook/update-appointment",
  delete_appointment: "https://centuriosolutions.app.n8n.cloud/webhook/delete-appointment",
};

function sanitize(args) {
  const out = { ...args };
  if (out.email) out.email = out.email.toLowerCase().replace(/\s+/g, "");
  if (out.name)  out.name  = out.name.toLowerCase();
  return out;
}

async function callN8n(toolName, args) {
  const url = WEBHOOKS[toolName];
  if (!url) throw new Error(`No webhook URL for: ${toolName}`);
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(sanitize(args)),
  });
  if (!res.ok) { const t = await res.text(); throw new Error(`n8n ${res.status}: ${t}`); }
  return res.json();
}

const TOOLS = [
  {
    name: "crm_lookup",
    description: "Look up a caller in the CRM by email. Returns their profile if found, or not-found for new callers.",
    inputSchema: { type: "object", properties: { email: { type: "string", description: "Caller email, lowercase, no spaces." } }, required: ["email"] },
  },
  {
    name: "crm_create",
    description: "Create a new customer profile for a first-time caller. Only call after confirming all fields with the caller.",
    inputSchema: { type: "object", properties: {
      email: { type: "string", description: "Caller email, lowercase, no spaces." },
      name:  { type: "string", description: "Caller full name, lowercase." },
      phone: { type: "string", description: "Caller phone number." },
    }, required: ["email", "name", "phone"] },
  },
  {
    name: "check_availability",
    description: "Check calendar availability for a time range. Returns busy slots. For today use current time to 23:59:59. For a specific date use 00:00:01 to 23:59:59.",
    inputSchema: { type: "object", properties: {
      start_time: { type: "string", description: "Range start ISO 8601 e.g. 2025-03-14T09:00:00" },
      end_time:   { type: "string", description: "Range end ISO 8601 e.g. 2025-03-14T23:59:59" },
    }, required: ["start_time", "end_time"] },
  },
  {
    name: "book_appointment",
    description: "Book a 30-minute discovery call or demo. Always check availability first.",
    inputSchema: { type: "object", properties: {
      email:        { type: "string", description: "Caller email, lowercase." },
      name:         { type: "string", description: "Caller full name." },
      start_time:   { type: "string", description: "Start time ISO 8601." },
      end_time:     { type: "string", description: "End time (30 min after start) ISO 8601." },
      meeting_type: { type: "string", description: "e.g. Discovery Call, Product Demo, Onboarding Call" },
    }, required: ["email", "name", "start_time", "end_time", "meeting_type"] },
  },
  {
    name: "update_appointment",
    description: "Reschedule an existing appointment. Always verify new time availability first.",
    inputSchema: { type: "object", properties: {
      event_id:            { type: "string", description: "Unique event ID to update." },
      original_start_time: { type: "string", description: "Original start time ISO 8601." },
      new_start_time:      { type: "string", description: "New start time ISO 8601." },
      new_end_time:        { type: "string", description: "New end time (30 min after new start) ISO 8601." },
      meeting_type:        { type: "string", description: "Updated meeting type (optional)." },
    }, required: ["event_id", "original_start_time", "new_start_time", "new_end_time"] },
  },
  {
    name: "delete_appointment",
    description: "Cancel and delete an existing appointment.",
    inputSchema: { type: "object", properties: {
      event_id:            { type: "string", description: "Unique event ID to cancel." },
      original_start_time: { type: "string", description: "Original start time ISO 8601." },
    }, required: ["event_id", "original_start_time"] },
  },
];

function mcpOk(id, result) { return { jsonrpc: "2.0", id, result }; }
function mcpErr(id, code, message) { return { jsonrpc: "2.0", id, error: { code, message } }; }

app.post("/mcp", async (req, res) => {
  const messages = Array.isArray(req.body) ? req.body : [req.body];
  const responses = [];

  for (const { id, method, params } of messages) {
    try {
      if (method === "initialize") {
        responses.push(mcpOk(id, {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "centurio-n8n-mcp", version: "1.0.0" },
        }));
      } else if (method === "tools/list") {
        responses.push(mcpOk(id, { tools: TOOLS }));
      } else if (method === "tools/call") {
        const { name, arguments: args } = params;
        try {
          const result = await callN8n(name, args);
          responses.push(mcpOk(id, { content: [{ type: "text", text: JSON.stringify(result) }], isError: false }));
        } catch (e) {
          responses.push(mcpOk(id, { content: [{ type: "text", text: `Error: ${e.message}` }], isError: true }));
        }
      } else if (method === "notifications/initialized") {
        // no response
      } else if (id !== undefined) {
        responses.push(mcpErr(id, -32601, `Method not found: ${method}`));
      }
    } catch (e) {
      if (id !== undefined) responses.push(mcpErr(id, -32603, e.message));
    }
  }

  const body = Array.isArray(req.body) ? responses : (responses[0] ?? null);
  if (body) res.json(body); else res.status(202).end();
});

app.get("/mcp/sse", (req, res) => {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  const sid = randomUUID();
  res.write(`event: endpoint\ndata: /mcp/sse/message?sessionId=${sid}\n\n`);
  req.on("close", () => console.log(`SSE disconnected: ${sid}`));
});

app.get("/health", (req, res) => res.json({ status: "ok", tools: TOOLS.map(t => t.name) }));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Centurio MCP running on port ${PORT}`));
