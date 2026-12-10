import { writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExecutionRequest } from "./types";

export async function resourceTools(req: ExecutionRequest, tmp: string) {
  const repository = req.tools.workspaceRead && req.cwd ? req.cwd : "";
  const names = repository ? ["list_files", "read_file"] : [];
  const args = [fileURLToPath(new URL("./repository-reader.mjs", import.meta.url)), repository];
  if (req.vercelSnapshot) {
    const file = path.join(tmp, "vercel.json");
    await writeFile(file, req.vercelSnapshot, { mode: 0o600 });
    args.push(file);
    names.push("vercel_deployment_info");
  }
  return { names, args, command: process.execPath };
}
