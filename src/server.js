import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";

// Config directory can be overridden (e.g. for multiple accounts, or testing).
// Defaults to the XDG-ish per-user location set up by `bin/setup.mjs`.
const CONFIG_DIR = process.env.PROTON_BRIDGE_MCP_HOME || join(homedir(), ".config", "proton-bridge-mcp");
const CREDS_PATH = join(CONFIG_DIR, "credentials.json");
const CA_PATH = join(CONFIG_DIR, "bridge-ca.pem");

function loadConfig() {
  // Env vars take precedence (useful for CI, containers, or one-off overrides);
  // otherwise fall back to the credentials file written by the setup wizard.
  const fileConfig = existsSync(CREDS_PATH) ? JSON.parse(readFileSync(CREDS_PATH, "utf8")) : {};

  const config = {
    host: process.env.PROTON_BRIDGE_HOST || fileConfig.host,
    port: Number(process.env.PROTON_BRIDGE_PORT || fileConfig.port || 1143),
    user: process.env.PROTON_BRIDGE_USER || fileConfig.user,
    password: process.env.PROTON_BRIDGE_PASSWORD || fileConfig.password,
    caPath: process.env.PROTON_BRIDGE_CA_PATH || (existsSync(CA_PATH) ? CA_PATH : undefined),
  };

  for (const key of ["host", "user", "password"]) {
    if (!config[key]) {
      throw new Error(
        `Missing Proton Bridge "${key}". Run \`npx proton-bridge-mcp-setup\` or set ` +
          `PROTON_BRIDGE_HOST / PROTON_BRIDGE_USER / PROTON_BRIDGE_PASSWORD.`
      );
    }
  }
  return config;
}

// Bridge issues its own self-signed cert per install; there's no public CA to
// chain it to. We pin the exact cert fetched at setup time as the trusted
// root instead of disabling verification, so a swapped/MITM'd cert on the
// loopback interface still fails the handshake.
function buildTlsOptions(config) {
  if (!config.caPath) {
    throw new Error(
      `No pinned Bridge certificate found at ${CA_PATH}. Run \`npx proton-bridge-mcp-setup\` first.`
    );
  }
  return {
    ca: [readFileSync(config.caPath, "utf8")],
    // Chain validation against the pinned cert (above) already proves this is
    // our exact Bridge instance; skip hostname/SAN matching since we connect
    // by loopback IP/hostname and imapflow's STARTTLS upgrade may request a
    // servername that doesn't match the cert's CN/SAN.
    checkServerIdentity: () => undefined,
  };
}

async function withClient(fn) {
  const config = loadConfig();
  const client = new ImapFlow({
    host: config.host,
    port: config.port,
    secure: false, // Bridge speaks STARTTLS on this port, not implicit TLS
    tls: buildTlsOptions(config),
    auth: { user: config.user, pass: config.password },
    logger: false,
  });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.logout().catch(() => client.close());
  }
}

export function createServer() {
  const server = new McpServer({ name: "proton-bridge-mcp", version: "1.0.0" });

  server.registerTool(
    "list_mailboxes",
    {
      title: "List mailboxes",
      description: "List all mail folders/mailboxes available on the Proton Mail account via Bridge.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async () => {
      const mailboxes = await withClient(async (client) => {
        const list = await client.list();
        return list.map((m) => ({ path: m.path, specialUse: m.specialUse || null }));
      });
      return { content: [{ type: "text", text: JSON.stringify(mailboxes, null, 2) }] };
    }
  );

  server.registerTool(
    "list_messages",
    {
      title: "List recent messages",
      description: "List the most recent messages in a mailbox (default INBOX), newest first.",
      inputSchema: {
        mailbox: z.string().default("INBOX").describe("Mailbox path, e.g. INBOX, Archive, Sent"),
        limit: z.number().int().min(1).max(100).default(20),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ mailbox, limit }) => {
      const messages = await withClient(async (client) => {
        const lock = await client.getMailboxLock(mailbox);
        try {
          const total = client.mailbox.exists;
          if (!total) return [];
          const start = Math.max(1, total - limit + 1);
          const out = [];
          for await (const msg of client.fetch(`${start}:${total}`, { envelope: true, flags: true, uid: true })) {
            out.push({
              uid: msg.uid,
              subject: msg.envelope?.subject || "(no subject)",
              from: msg.envelope?.from?.map((a) => a.address).join(", ") || "",
              date: msg.envelope?.date || null,
              flags: [...(msg.flags || [])],
            });
          }
          return out.reverse();
        } finally {
          lock.release();
        }
      });
      return { content: [{ type: "text", text: JSON.stringify(messages, null, 2) }] };
    }
  );

  server.registerTool(
    "search_messages",
    {
      title: "Search messages",
      description: "Search a mailbox by sender, subject, or body text.",
      inputSchema: {
        mailbox: z.string().default("INBOX"),
        from: z.string().optional().describe("Filter by sender address/name substring"),
        subject: z.string().optional().describe("Filter by subject substring"),
        text: z.string().optional().describe("Filter by full text (body) substring"),
        limit: z.number().int().min(1).max(100).default(20),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ mailbox, from, subject, text, limit }) => {
      const messages = await withClient(async (client) => {
        const lock = await client.getMailboxLock(mailbox);
        try {
          const criteria = {};
          if (from) criteria.from = from;
          if (subject) criteria.subject = subject;
          if (text) criteria.text = text;
          const uids = await client.search(criteria, { uid: true });
          const slice = uids.slice(-limit).reverse();
          const out = [];
          for (const uid of slice) {
            const msg = await client.fetchOne(uid, { envelope: true, flags: true, uid: true }, { uid: true });
            if (!msg) continue;
            out.push({
              uid: msg.uid,
              subject: msg.envelope?.subject || "(no subject)",
              from: msg.envelope?.from?.map((a) => a.address).join(", ") || "",
              date: msg.envelope?.date || null,
              flags: [...(msg.flags || [])],
            });
          }
          return out;
        } finally {
          lock.release();
        }
      });
      return { content: [{ type: "text", text: JSON.stringify(messages, null, 2) }] };
    }
  );

  server.registerTool(
    "get_message",
    {
      title: "Get message content",
      description: "Fetch the full parsed content (text/html body) of a single message by UID.",
      inputSchema: {
        mailbox: z.string().default("INBOX"),
        uid: z.number().int(),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ mailbox, uid }) => {
      const result = await withClient(async (client) => {
        const lock = await client.getMailboxLock(mailbox);
        try {
          const raw = await client.download(uid, undefined, { uid: true });
          if (!raw) return null;
          const parsed = await simpleParser(raw.content);
          return {
            subject: parsed.subject || "(no subject)",
            from: parsed.from?.text || "",
            to: parsed.to?.text || "",
            date: parsed.date || null,
            text: parsed.text || "",
          };
        } finally {
          lock.release();
        }
      });
      if (!result) return { content: [{ type: "text", text: "Message not found." }], isError: true };
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  return server;
}

export async function main() {
  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
