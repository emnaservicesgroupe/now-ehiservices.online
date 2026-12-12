import { Pool } from "pg";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createMcpServer, resolveAgentIdentity } from "./mcp-server";

/**
 * Starts the CRM's MCP server for an assistant on THIS computer, over standard input/output (no port, no network).
 * It refuses to start unless the database is on this computer, and in production mode, so it cannot be pointed at a live system by accident.
 * Standard output carries the protocol, so every message for a person goes to standard error.
 */
const e = process.env;
const fail = (msg: string): never => { process.stderr.write(`globe-bridge MCP: ${msg}\n`); process.exit(1); };
const LOCAL = ["127.0.0.1", "localhost", "::1", "[::1]"];

const appUrl = e["DATABASE_URL"], authUrl = e["AUTH_DATABASE_URL"], email = e["MCP_USER_EMAIL"];
if (!appUrl || !authUrl) fail("DATABASE_URL and AUTH_DATABASE_URL are required (use `pnpm local:mcp`, which reads the local settings).");
if (!email) fail("MCP_USER_EMAIL is required: the staff account the assistant acts as. It must not be an owner account.");
if (e["NODE_ENV"] === "production") fail("refusing to start in production mode: this server is for local use only.");
for (const u of [appUrl!, authUrl!]) if (!LOCAL.includes(new URL(u).hostname)) fail(`the database must be on this computer, not "${new URL(u).hostname}".`);

const appPool = new Pool({ connectionString: appUrl, max: 4 });
const authPool = new Pool({ connectionString: authUrl, max: 2 });
try { await resolveAgentIdentity(authPool, email!); } catch (err) { fail((err as Error).message); }

const server = createMcpServer({ appPool, authPool, userEmail: email!, dailyCap: Number(e["AGENT_DAILY_CALL_CAP"] ?? 500) });
await server.connect(new StdioServerTransport());
process.stderr.write(`globe-bridge MCP ready as ${email} (read-only; changes need a person's approval in the CRM)\n`);
const bye = async () => { await appPool.end().catch(() => undefined); await authPool.end().catch(() => undefined); process.exit(0); };
process.on("SIGINT", bye); process.on("SIGTERM", bye);
