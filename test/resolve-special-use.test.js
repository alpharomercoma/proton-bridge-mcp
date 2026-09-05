import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveSpecialUse } from "../src/server.js";

const boxes = [
  { path: "INBOX", specialUse: null },
  { path: "Archive", specialUse: "\\Archive" },
  { path: "Trash", specialUse: "\\Trash" },
  { path: "Folders/Receipts", specialUse: null },
];

test("prefers the special-use attribute over the folder name", () => {
  const renamed = [{ path: "Bin", specialUse: "\\Trash" }, { path: "Trash", specialUse: null }];
  assert.equal(resolveSpecialUse(renamed, "\\Trash", "Trash"), "Bin");
});

test("falls back to a case-insensitive name match", () => {
  const noAttr = [{ path: "INBOX", specialUse: null }, { path: "archive", specialUse: null }];
  assert.equal(resolveSpecialUse(noAttr, "\\Archive", "Archive"), "archive");
});

test("resolves Trash and Archive from a Bridge-like listing", () => {
  assert.equal(resolveSpecialUse(boxes, "\\Trash", "Trash"), "Trash");
  assert.equal(resolveSpecialUse(boxes, "\\Archive", "Archive"), "Archive");
});

test("throws a clear error when nothing matches", () => {
  assert.throws(() => resolveSpecialUse(boxes, "\\Junk", "Spam"), /No mailbox with special-use \\Junk/);
});

import { resolveDestination } from "../src/server.js";

test("resolveDestination maps aliases through special-use", () => {
  const renamed = [{ path: "INBOX", specialUse: "\\Inbox" }, { path: "Bin", specialUse: "\\Trash" }, { path: "Archive", specialUse: "\\Archive" }];
  assert.equal(resolveDestination(renamed, "trash"), "Bin");
  assert.equal(resolveDestination(renamed, "TRASH"), "Bin");
  assert.equal(resolveDestination(renamed, "inbox"), "INBOX");
});

test("resolveDestination accepts an exact path and rejects unknown ones", () => {
  assert.equal(resolveDestination(boxes, "Folders/Receipts"), "Folders/Receipts");
  assert.throws(() => resolveDestination(boxes, "Nope"), /Unknown destination mailbox "Nope"/);
});

import { buildReplyContext } from "../src/server.js";

test("buildReplyContext sets threading headers, recipient, and Re: subject", () => {
  const env = { messageId: "<c@x>", subject: "Hello", from: [{ name: "Ann", address: "ann@x" }] };
  const ctx = buildReplyContext(env, "References: <a@x>\r\n <b@x>\r\nSubject: Hello\r\n");
  assert.deepEqual(ctx, { inReplyTo: "<c@x>", references: "<a@x> <b@x> <c@x>", to: [{ name: "Ann", address: "ann@x" }], subject: "Re: Hello" });
});

test("buildReplyContext prefers Reply-To, keeps an existing Re:, and copes with no References", () => {
  const env = { messageId: "<c@x>", subject: "RE: Hello", from: [{ address: "ann@x" }], replyTo: [{ address: "list@x" }] };
  const ctx = buildReplyContext(env, "");
  assert.deepEqual(ctx, { inReplyTo: "<c@x>", references: "<c@x>", to: [{ name: "", address: "list@x" }], subject: "RE: Hello" });
  assert.equal(buildReplyContext({}, "").references, undefined);
});

test("buildReplyContext keeps hostile display names as data, never as extra recipients", () => {
  const env = { messageId: "<c@x>", subject: "s", from: [{ name: 'Eve" <eve@evil>, Victim', address: "real@x" }, { name: "no addr" }] };
  assert.deepEqual(buildReplyContext(env, "").to, [{ name: 'Eve" <eve@evil>, Victim', address: "real@x" }]);
});

import { assertManagedPath } from "../src/server.js";

test("assertManagedPath allows only Folders/ and Labels/ namespaces", () => {
  assert.equal(assertManagedPath("Folders/Receipts"), "Folders/Receipts");
  assert.equal(assertManagedPath("Labels/Work"), "Labels/Work");
  for (const bad of ["INBOX", "Trash", "Folders/", "Labels", "All Mail", "Starred"]) {
    assert.throws(() => assertManagedPath(bad), /must start with "Folders\/" or "Labels\/"/, bad);
  }
});

test("resolveDestination knows sent and drafts, and lists all aliases in its error", () => {
  const bridge = [
    { path: "INBOX", specialUse: "\\Inbox" },
    { path: "Sent", specialUse: "\\Sent" },
    { path: "Drafts", specialUse: "\\Drafts" },
  ];
  assert.equal(resolveDestination(bridge, "sent"), "Sent");
  assert.equal(resolveDestination(bridge, "Drafts"), "Drafts");
  assert.throws(() => resolveDestination(bridge, "nope"), /inbox, trash, archive, spam, sent, drafts/);
});

import { createServer } from "../src/server.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

async function connectedClient() {
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await createServer().connect(serverT);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientT);
  return client;
}

test("every tool carries explicit annotations and the read tools are read-only", async () => {
  const client = await connectedClient();
  const { tools } = await client.listTools();
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
  const readOnly = ["list_mailboxes", "list_messages", "search_messages", "get_message"];
  const writes = ["move_messages", "flag_messages", "send_message", "create_draft", "delete_messages", "manage_mailbox"];
  assert.deepEqual(Object.keys(byName).sort(), [...readOnly, ...writes].sort());
  for (const name of readOnly) assert.equal(byName[name].annotations.readOnlyHint, true, name);
  for (const name of writes) {
    assert.equal(byName[name].annotations.readOnlyHint, false, name);
    assert.equal(typeof byName[name].annotations.destructiveHint, "boolean", name);
    assert.equal(typeof byName[name].annotations.idempotentHint, "boolean", name);
  }
  for (const name of ["send_message", "create_draft"]) assert.equal(byName[name].annotations.destructiveHint, false, name);
  for (const name of ["move_messages", "delete_messages", "manage_mailbox", "flag_messages"]) assert.equal(byName[name].annotations.destructiveHint, true, name);
  await client.close();
});

test("schemas reject out-of-range UIDs and empty recipient lists before touching the network", async () => {
  const client = await connectedClient();
  for (const [name, args] of [
    ["get_message", { uid: 0 }],
    ["get_message", { uid: 2 ** 32 }],
    ["move_messages", { uids: [], destination: "trash" }],
    ["send_message", { to: "", text: "x" }],
    ["send_message", { to: ["a@x", "not-an-address"], text: "x" }],
    ["manage_mailbox", { action: "create", path: "" }],
    ["list_messages", { mailbox: "INBOX\r\nX" }],
    ["search_messages", { subject: "a\nb" }],
  ]) {
    const res = await client.callTool({ name, arguments: args });
    assert.equal(res.isError, true, `${name} ${JSON.stringify(args)}`);
    assert.match(res.content[0].text, /Invalid arguments|invalid|must/i, name);
  }
  await client.close();
});

test("manage_mailbox refuses system mailboxes without opening a connection", async () => {
  const client = await connectedClient();
  const res = await client.callTool({ name: "manage_mailbox", arguments: { action: "delete", path: "INBOX" } });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /must start with "Folders\/" or "Labels\/"/);
  await client.close();
});
