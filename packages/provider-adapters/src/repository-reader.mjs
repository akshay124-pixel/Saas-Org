import { execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";

// The worker supplies this directory after validating the tenant, repo and pinned commit.
// Read blobs from Git's object database so tracked symlinks never open host files.
const cwd = process.argv[2];
const options = { cwd, windowsHide: true, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 };
const index = new Map();
const vercel = process.argv[3] ? readFileSync(process.argv[3], "utf8") : null;
const entries = cwd ? execFileSync("git", ["ls-tree", "-rz", "HEAD"], options).toString().split("\0") : [];
for (const entry of entries) {
  const separator = entry.indexOf("\t");
  const [mode, type, oid] = entry.slice(0, separator).split(" ");
  if (type === "blob" && /^(100644|100755|120000)$/.test(mode)) index.set(entry.slice(separator + 1), oid);
}
const integer = { type: "integer", minimum: 1 };
const annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const tools = cwd ? [
  { name: "list_files", annotations, description: "List tracked source paths, filtering by substring. Pages contain 200 paths.", inputSchema: { type: "object", properties: { contains: { type: "string" }, page: integer }, additionalProperties: false } },
  { name: "read_file", annotations, description: "Read up to 120 numbered source lines from an exact tracked path. For long lines continue with startColumn. Cite path:line.", inputSchema: { type: "object", properties: { path: { type: "string" }, startLine: integer, startColumn: integer }, required: ["path"], additionalProperties: false } },
] : [];
if (vercel) tools.push({ name: "vercel_deployment_info", annotations, description: "Read the authorized project's deployment status, timestamps, build details and available build logs.", inputSchema: { type: "object", properties: {}, additionalProperties: false } });
async function call(name, args) {
  if (name === "vercel_deployment_info" && vercel) return vercel;
  if (name === "list_files" && cwd) {
    const page = Number.isSafeInteger(args.page) && args.page > 0 ? args.page : 1;
    const matches = [...index.keys()].filter((p) => p.includes(String(args.contains ?? "")));
    return JSON.stringify({ total: matches.length, paths: matches.slice((page - 1) * 200, page * 200) });
  }
  if (name !== "read_file" || !index.has(args.path)) throw new Error("Unknown tool or tracked path");
  // Committed secret material stays out of agent context; the scanner reports it as a finding instead.
  const base = args.path.split("/").pop().toLowerCase();
  if ((/^\.env(\.|$)/.test(base) && !/\.(example|sample|template|dist)$/.test(base)) || /\.(pem|key|p12|pfx)$/.test(base) || /^id_(rsa|ed25519|ecdsa)$/.test(base)) {
    throw new Error("This tracked file may contain secrets and is not readable by agents");
  }
  const start = Number.isSafeInteger(args.startLine) && args.startLine > 0 ? args.startLine : 1;
  const child = spawn("git", ["cat-file", "blob", index.get(args.path)], { cwd, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const result = [];
  let n = 0;
  let size = 0;
  const column = Number.isSafeInteger(args.startColumn) && args.startColumn > 0 ? args.startColumn : 1;
  try {
    for await (const line of lines) {
      if (++n < start) continue;
      const safeLine = line.replace(/\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})/g, "[REDACTED:github_token]");
      const offset = n === start ? column - 1 : 0;
      const part = safeLine.slice(offset, offset + 8000);
      result.push(n + ": " + part);
      size += part.length;
      if (offset + part.length < safeLine.length) {
        result.push("Continue at line " + n + ", column " + (offset + part.length + 1));
        break;
      }
      if (result.length === 120 || size >= 24000) break;
    }
  } finally {
    lines.close();
    child.kill();
  }
  return args.path + "\n" + result.join("\n");
}
for await (const message of createInterface({ input: process.stdin })) {
  let request;
  try {
    request = JSON.parse(message);
    if (request.id === undefined) continue;
    let result;
    switch (request.method) {
      case "initialize": result = { protocolVersion: request.params.protocolVersion, serverInfo: { name: "hq_repository", version: "1" }, capabilities: { tools: {} } }; break;
      case "ping": result = {}; break;
      case "tools/list": result = { tools }; break;
      case "tools/call": result = { content: [{ type: "text", text: await call(request.params.name, request.params.arguments ?? {}) }] }; break;
      default: throw new Error("Unknown method");
    }
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\n");
  } catch (error) {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request?.id ?? null, error: { code: -32602, message: error.message } }) + "\n");
  }
}
