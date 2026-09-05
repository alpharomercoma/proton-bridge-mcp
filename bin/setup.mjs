#!/usr/bin/env node
// Interactive setup wizard: collects Bridge credentials, pins Bridge's TLS
// certificate (trust-on-first-use), verifies login, and writes both to a
// locked-down config directory that src/server.js reads at runtime.
import { mkdirSync, writeFileSync, chmodSync, existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { connect as netConnect } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { fileURLToPath } from "node:url";
import readline from "node:readline";
import { ImapFlow } from "imapflow";
import nodemailer from "nodemailer";

const CONFIG_DIR = process.env.PROTON_BRIDGE_MCP_HOME || join(homedir(), ".config", "proton-bridge-mcp");
const CREDS_PATH = join(CONFIG_DIR, "credentials.json");
const CA_PATH = join(CONFIG_DIR, "bridge-ca.pem");

// Created lazily inside main() — not at module scope — so importing this file
// (e.g. a CI linking check) doesn't attach a stdin listener and hang.
let rl;

function ask(question, { defaultValue } = {}) {
  const suffix = defaultValue ? ` (${defaultValue})` : "";
  return new Promise((resolve) => {
    rl.question(`${question}${suffix}: `, (answer) => resolve(answer.trim() || defaultValue || ""));
  });
}

// Masked input so the Bridge password isn't echoed to the terminal/scrollback.
// Falls back to plain (unmasked) input when stdin isn't a TTY — e.g. piped
// input, some CI/Docker contexts — where raw mode isn't available at all.
function askHidden(question) {
  if (!process.stdin.isTTY) {
    console.log("(non-interactive input detected — this value will not be masked)");
    return ask(question);
  }
  return new Promise((resolve) => {
    const stdin = process.stdin;
    process.stdout.write(`${question}: `);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    let value = "";
    const onData = (char) => {
      if (char === "\n" || char === "\r" || char === "") {
        stdin.setRawMode(false);
        stdin.pause();
        stdin.removeListener("data", onData);
        process.stdout.write("\n");
        resolve(value);
        return;
      }
      if (char === "") process.exit(1); // Ctrl+C
      if (char === "") {
        // backspace
        value = value.slice(0, -1);
        return;
      }
      value += char;
    };
    stdin.on("data", onData);
  });
}

function derToPem(der) {
  const b64 = der.toString("base64").match(/.{1,64}/g).join("\n");
  return `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`;
}

// Fetch Bridge's cert by performing the real IMAP STARTTLS upgrade by hand
// (plain connect -> read greeting -> STARTTLS -> TLS handshake), so setup has
// no dependency on an external `openssl` binary being installed.
// NOTE on rejectUnauthorized: false below — this is the trust-on-first-use
// step: we have no pinned cert yet, so there is nothing to validate against
// (same as SSH's first-connection host-key prompt). The actual security
// boundary is verifyLogin() further down, which connects again and validates
// strictly against the cert pinned here via `ca` + does a real auth handshake.
// Bridge also only listens on loopback, so this step can't be intercepted
// over the network — only by another process already running as this user.
function fetchStartTlsCertificate(host, port) {
  return new Promise((resolve, reject) => {
    const socket = netConnect({ host, port });
    let stage = "greeting";
    let buf = "";

    socket.setEncoding("utf8");
    socket.on("error", reject);
    socket.on("data", (chunk) => {
      buf += chunk;
      if (stage === "greeting" && buf.includes("\r\n")) {
        buf = "";
        stage = "starttls";
        socket.write("A1 STARTTLS\r\n");
        return;
      }
      if (stage === "starttls" && /A1 OK/i.test(buf)) {
        stage = "upgrading";
        const tlsSocket = tlsConnect(
          { socket, rejectUnauthorized: false },
          () => {
            const cert = tlsSocket.getPeerCertificate(true);
            tlsSocket.end();
            socket.destroy();
            if (!cert || !cert.raw) {
              reject(new Error("Bridge did not present a certificate."));
              return;
            }
            resolve({ pem: derToPem(cert.raw), fingerprint256: cert.fingerprint256 });
          }
        );
        tlsSocket.on("error", reject);
      }
    });
    socket.on("timeout", () => reject(new Error("Timed out talking to Bridge.")));
    socket.setTimeout(10_000);
  });
}

async function verifyLogin({ host, port, user, password, caPem }) {
  const client = new ImapFlow({
    host,
    port,
    secure: false,
    tls: { ca: [caPem], checkServerIdentity: () => undefined },
    auth: { user, pass: password },
    logger: false,
  });
  await client.connect();
  await client.logout();
}

function parsePort(input) {
  const n = Number(input);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`Invalid port "${input}": expected an integer between 1 and 65535.`);
  return n;
}

// Bridge's SMTP listener uses the same self-signed cert as IMAP, so verify it
// against the cert we just pinned. verify() authenticates without sending.
async function verifySmtp({ host, smtpPort, user, password, caPem }) {
  const transport = nodemailer.createTransport({
    host,
    port: smtpPort,
    secure: false,
    requireTLS: true,
    tls: { ca: [caPem], checkServerIdentity: () => undefined },
    auth: { user, pass: password },
  });
  try {
    await transport.verify();
  } finally {
    transport.close();
  }
}

async function main() {
  rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  console.log("Proton Bridge MCP setup\n");
  console.log("Have Proton Mail Bridge running and unlocked before continuing.");
  console.log("You'll need the Bridge-specific password shown in Bridge, NOT your Proton account password.\n");

  const host = await ask("Bridge IMAP host", { defaultValue: "127.0.0.1" });
  const port = parsePort(await ask("Bridge IMAP port", { defaultValue: "1143" }));
  const smtpPort = parsePort(await ask("Bridge SMTP port (for sending)", { defaultValue: "1025" }));
  const user = await ask("Proton Mail address");
  const password = await askHidden("Bridge password");

  console.log(`\nConnecting to ${host}:${port} to fetch and pin Bridge's certificate...`);
  const cert = await fetchStartTlsCertificate(host, port);
  console.log(`Pinned certificate SHA-256 fingerprint: ${cert.fingerprint256}`);
  console.log("This is expected to differ per machine/install — Bridge listens only on");
  console.log("loopback, so this fingerprint cannot be observed or swapped over the network.\n");

  console.log("Verifying IMAP login...");
  await verifyLogin({ host, port, user, password, caPem: cert.pem });
  console.log("IMAP login succeeded.");
  console.log("Verifying SMTP login (no mail is sent)...");
  await verifySmtp({ host, smtpPort, user, password, caPem: cert.pem });
  console.log("SMTP login succeeded.\n");

  if (!existsSync(CONFIG_DIR)) mkdirSync(CONFIG_DIR, { recursive: true });
  chmodSync(CONFIG_DIR, 0o700);

  writeFileSync(CREDS_PATH, JSON.stringify({ host, port, smtpPort, user, password }, null, 2), { mode: 0o600 });
  chmodSync(CREDS_PATH, 0o600);
  writeFileSync(CA_PATH, cert.pem, { mode: 0o600 });
  chmodSync(CA_PATH, 0o600);

  console.log(`Wrote credentials to ${CREDS_PATH}`);
  console.log(`Wrote pinned certificate to ${CA_PATH}\n`);
  console.log("Register the server with Claude Code:");
  console.log("  claude mcp add proton-mail -s user -- npx -y @alpharomercoma/proton-bridge-mcp\n");
  console.log("Or add to a Claude Desktop / other MCP client config:");
  console.log(
    JSON.stringify(
      {
        mcpServers: {
          "proton-mail": { command: "npx", args: ["-y", "@alpharomercoma/proton-bridge-mcp"] },
        },
      },
      null,
      2
    )
  );

  rl.close();
}

// Guarded so this module can be imported (e.g. by CI, to catch ESM linking
// errors like bad import specifiers) without kicking off the interactive
// wizard as a side effect.
// Compares resolved real paths, not raw strings: when this file is invoked
// via its npm-generated bin symlink (node_modules/.bin/..., which is how
// npx and every real install run it), process.argv[1] is the symlink path
// while import.meta.url resolves through the symlink to the real file — a
// naive string comparison never matches and main() silently never runs.
if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  main().catch((err) => {
    console.error(`\nSetup failed: ${err.message}`);
    rl.close();
    process.exit(1);
  });
}
