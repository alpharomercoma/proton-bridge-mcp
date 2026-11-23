# proton-bridge-mcp

An [MCP](https://modelcontextprotocol.io) server that lets AI assistants (Claude Code, Claude Desktop, Codex CLI, and other MCP clients) read, search, organize, and send Proton Mail through [Proton Mail Bridge](https://proton.me/mail/bridge).

Unofficial, community project. Not affiliated with or endorsed by Proton AG.

## Why Bridge, and why this exists

Proton Mail doesn't expose a public IMAP/SMTP API directly — Proton Mail Bridge runs locally, decrypts your mail, and re-exposes it as standard IMAP/SMTP on `127.0.0.1`. That's the only supported way to speak IMAP to a Proton Mail account programmatically.

Bridge's local IMAP/SMTP listener uses a **self-signed TLS certificate** generated per install. Most quick-start IMAP MCP servers handle this by disabling certificate verification (`rejectUnauthorized: false`) — which defeats the purpose of TLS. This server instead **pins the exact certificate** Bridge presents at setup time and validates every connection against it, so a certificate swap (e.g. from another process impersonating Bridge on your machine) is still detected and rejected.

## Features

- `list_mailboxes` — list all folders/labels
- `list_messages` — list recent messages in a mailbox
- `search_messages` — search by sender, subject, or body text
- `get_message` — fetch headers, plain-text body, flags, and attachment metadata for a message by UID (does not mark it read). All read tools label returned mail as untrusted data, since a hostile email could try to instruct the model
- `move_messages` — move messages to another mailbox: trash, archive, restore to inbox, mark as spam, or file into any folder
- `flag_messages` — star/unstar or mark read/unread
- `delete_messages` — permanently delete (expunge); irreversible in Trash/Spam/Drafts, elsewhere Bridge turns it into a move to Trash
- `manage_mailbox` — create, rename, or delete a folder (`Folders/...`) or label (`Labels/...`)
- `send_message` — send an email via Bridge SMTP, optionally as a threaded reply to a UID
- `create_draft` — compose the same way but save to Drafts instead of sending

The first four tools are read-only and carry `readOnlyHint`. The rest modify your mailbox or send mail and are annotated as writes (`readOnlyHint: false`, plus `destructiveHint` on everything except `send_message` and `create_draft`, since clearing a flag or moving/deleting mail undoes existing state). Every tool carries `openWorldHint: true`. Clients use these hints differently: Codex approves reads automatically and asks before any write, while Claude Code relies on your permission rules. See [Approvals](#approvals) under each client below.

Every `mailbox` argument (and `move_messages`'s `destination`, and `reply_mailbox`) accepts either an alias (`inbox`, `trash`, `archive`, `spam`, `sent`, `drafts`) or an exact mailbox path from `list_mailboxes`. Aliases resolve through the IMAP special-use attributes Bridge advertises (`\Trash`, `\Archive`, ...), with a fallback to the conventional folder name. `flag_messages` takes `flag: "starred" | "read"` and a boolean `value`; Proton's star is the IMAP `\Flagged` flag. `move_messages`, `flag_messages`, and `delete_messages` accept a list of up to 100 UIDs (from `list_messages` or `search_messages`), so you can act on many messages in one call.

`send_message` and `create_draft` take `to`/`cc`/`bcc` (string or array), `subject`, `text`, and optional `html`. A recipient is required to send but optional for a draft. Pass `reply_to_uid` (and `reply_mailbox` if not INBOX) to reply: the recipient defaults to the original's Reply-To/From, the subject to `Re: ...`, and `In-Reply-To`/`References` are set so the reply threads correctly. Sending goes through Bridge's SMTP listener (default port `1025`, STARTTLS) validated against the same pinned certificate as IMAP.

## Prerequisites

- A Proton Mail plan that supports Bridge (Unlimited, Business, or legacy Professional/Visionary — Bridge requires a paid plan)
- [Proton Mail Bridge](https://proton.me/mail/bridge) installed, running, and logged in
- Node.js 20+
- An MCP client: [Claude Code](https://claude.com/claude-code), Claude Desktop, [Codex CLI](https://github.com/openai/codex), or any other MCP-compatible client

## Setup

The package is published on npm as [`@alpharomercoma/proton-bridge-mcp`](https://www.npmjs.com/package/@alpharomercoma/proton-bridge-mcp), so `npx` is all you need. (Prefer pip/uvx? See the [Python wrapper](https://github.com/alpharomercoma/proton-bridge-mcp-py). It runs this same server.)

### 1. Run the setup wizard

```bash
npx -y -p @alpharomercoma/proton-bridge-mcp@1.3.0 proton-bridge-mcp-setup
```

From a clone instead: `git clone https://github.com/alpharomercoma/proton-bridge-mcp.git && cd proton-bridge-mcp && npm install && npm run setup`.

You'll be asked for:

- Bridge IMAP host/port (defaults: `127.0.0.1` / `1143`) and SMTP port (default `1025`)
- Your Proton Mail address
- Your **Bridge password** — this is a Bridge-generated password shown in the Bridge app under your account, *not* your normal Proton account password

The wizard then:

1. Connects to Bridge and performs the real IMAP `STARTTLS` upgrade to fetch its certificate (no `openssl` dependency — a portable Node-native handshake)
2. Prints the certificate's SHA-256 fingerprint for your own awareness
3. Verifies login actually works, validated strictly against that same pinned certificate
4. Writes `~/.config/proton-bridge-mcp/credentials.json` and `bridge-ca.pem`, both `chmod 600`, inside a `chmod 700` directory

Nothing is written until login has been verified.

### 2. Register with your MCP client

Every example below pins an exact version (`@1.3.0`). If you've ever run `npm install -g @alpharomercoma/proton-bridge-mcp` on the same machine, an unpinned `npx` call can quietly run that old global copy instead of fetching the current release. Pinning avoids this. Change the pinned version when you upgrade. Running from a clone? Replace `npx -y @alpharomercoma/proton-bridge-mcp@1.3.0` with `node /path/to/proton-bridge-mcp/bin/proton-bridge-mcp.mjs`.

#### Claude Code

```bash
claude mcp add --scope user proton-mail -- npx -y @alpharomercoma/proton-bridge-mcp@1.3.0
claude mcp list   # proton-mail should show as connected
```

<a id="approvals"></a>**Approvals.** Claude Code tool names follow the pattern `mcp__<server name>__<tool>`, so with the name above they are `mcp__proton-mail__send_message` and so on. Since v2.1.283, interactive sessions start in [auto mode](https://code.claude.com/docs/en/permission-modes), where a classifier approves most tool calls instead of asking you. Deny rules and explicit ask rules run before the classifier. So if you want sending and deleting mail to always come to you, list them under `ask`. To skip prompts for reads in the other modes, list the read tools under `allow`. Add both to `~/.claude/settings.json`:

```json
{
  "permissions": {
    "allow": [
      "mcp__proton-mail__list_mailboxes",
      "mcp__proton-mail__list_messages",
      "mcp__proton-mail__search_messages",
      "mcp__proton-mail__get_message"
    ],
    "ask": [
      "mcp__proton-mail__send_message",
      "mcp__proton-mail__delete_messages",
      "mcp__proton-mail__manage_mailbox"
    ]
  }
}
```

Rules are checked in the order deny, ask, allow, and the first match wins. For a read-only setup, put the six write tools under `deny`. If you registered the server under a different name, change the `proton-mail` part.

#### Claude Desktop

Add to `claude_desktop_config.json` (macOS: `~/Library/Application Support/Claude/`, Windows: `%APPDATA%\Claude\`), then restart Claude Desktop:

```json
{
  "mcpServers": {
    "proton-mail": {
      "command": "npx",
      "args": ["-y", "@alpharomercoma/proton-bridge-mcp@1.3.0"]
    }
  }
}
```

If it's already set up in Claude Desktop, `claude mcp add-from-claude-desktop --scope user` copies it into Claude Code (macOS and WSL). Other MCP clients use the same `command`/`args` pair.

#### Codex CLI

```bash
codex mcp add proton-mail -- npx -y @alpharomercoma/proton-bridge-mcp@1.3.0
codex mcp get proton-mail   # should show enabled: true
```

You don't need a feature flag. `mcp_2026_07_28` only opts into a newer revision of the MCP protocol, and normal stdio servers run without it. If an earlier version of this README had you enable it, you can turn it off again with `codex features disable mcp_2026_07_28`.

**Approvals.** Codex decides from the tool annotations. The four read tools run without asking, both in interactive `codex` and in `codex exec`. Each write tool asks first, because each has `destructiveHint` or `openWorldHint` set. `codex exec` can't ask, so it declines write calls unless you pre-approve them. You can change this per tool, and hide tools completely, in `~/.codex/config.toml`:

```toml
[mcp_servers.proton-mail]
command = "npx"
args = ["-y", "@alpharomercoma/proton-bridge-mcp@1.3.0"]
# Tools Codex should never see:
disabled_tools = ["delete_messages", "manage_mailbox"]

# Let one write tool run without asking (this is also how codex exec can use it):
[mcp_servers.proton-mail.tools.flag_messages]
approval_mode = "approve"
```

`approval_mode` sets one tool and `default_tools_approval_mode` sets the whole server. Both accept `auto` (follow the annotations), `prompt` (always ask), `writes` (ask for anything not read-only), or `approve` (never ask). `enabled_tools` is the allow-list version of `disabled_tools`. These keys were checked against Codex CLI 0.167.2.

## Configuration reference

By default, config lives at `~/.config/proton-bridge-mcp/`. Override the location or individual values with environment variables (useful for multiple accounts or containers):

| Variable | Purpose | Default |
|---|---|---|
| `PROTON_BRIDGE_MCP_HOME` | Config directory | `~/.config/proton-bridge-mcp` |
| `PROTON_BRIDGE_HOST` | Bridge IMAP/SMTP host | value from `credentials.json` |
| `PROTON_BRIDGE_PORT` | Bridge IMAP port | value from `credentials.json` (default `1143`) |
| `PROTON_BRIDGE_SMTP_PORT` | Bridge SMTP port (sending) | value from `credentials.json` (default `1025`) |
| `PROTON_BRIDGE_USER` | Proton Mail address | value from `credentials.json` |
| `PROTON_BRIDGE_PASSWORD` | Bridge password | value from `credentials.json` |
| `PROTON_BRIDGE_CA_PATH` | Path to pinned cert PEM | `<config dir>/bridge-ca.pem` |

Environment variables always take precedence over the credentials file.

## Security model

- **No disabled TLS verification.** The server validates every connection against the certificate pinned during setup (`tls.ca`), not `rejectUnauthorized: false`.
- **Trust-on-first-use, like SSH.** The one moment we can't validate against anything is fetching the certificate itself during setup — the same bootstrap problem SSH solves by showing you a host-key fingerprint on first connect. Bridge only listens on `127.0.0.1`, so this step can't be intercepted over the network; only another process already running as you on the same machine could tamper with it, and at that point your credentials file is equally exposed regardless of TLS.
- **Credentials never touch the MCP client's own config.** The env-var flags `claude mcp add --env PROTON_BRIDGE_PASSWORD=...` and `codex mcp add --env ...` would write the password into `~/.claude.json` or `~/.codex/config.toml`, and into your shell history. This server doesn't use them. The password lives only in `credentials.json`, `chmod 600`, outside any repo or synced config.
- **Rotate the Bridge password if it's ever been pasted into a chat, terminal share, or committed by accident.** Bridge passwords are cheap to regenerate (Bridge app → account → "Generate new password") and don't touch your actual Proton account password.

## Troubleshooting

**`Missing Proton Bridge "host"` / `"user"` / `"password"`** — run the setup wizard first (`npx -y -p @alpharomercoma/proton-bridge-mcp@1.3.0 proton-bridge-mcp-setup`, or `npm run setup` from a clone), or set the `PROTON_BRIDGE_*` env vars.

**`No pinned Bridge certificate found`** — same as above; the setup wizard writes `bridge-ca.pem` alongside the credentials.

**Login fails during setup** — double check you're using the Bridge-generated password (visible in the Bridge app), not your Proton account password. Also confirm Bridge is running and unlocked.

**Certificate fingerprint changes unexpectedly** — this happens if you reinstall Bridge or reset its config (it regenerates its cert). Re-run `npm run setup` to re-pin. If you didn't reinstall Bridge and the fingerprint changed anyway, treat that as suspicious and investigate before continuing.

## Contributing

Issues and PRs welcome. Run `npm run lint`, `npm test`, and `npm run build` (syntax check plus a dry-run `npm pack`) before opening a PR; CI runs the same three on Node 20/22/24/26. Keep changes scoped. Anything that widens what the server can do to your mailbox (new write tools, attachments, bulk operations) should come with tests and a README note on its safety annotations.

## License

MIT — see [LICENSE](LICENSE).
