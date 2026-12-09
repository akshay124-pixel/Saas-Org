import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";

const origin = new URL(process.argv[2]);
if (origin.protocol !== "https:" || origin.href !== origin.origin + "/") {
  throw new Error("Pass the HTTPS dashboard origin without a path, credentials, query, or fragment");
}
const password = randomBytes(32).toString("hex");
const env = [
  "NODE_ENV=production", "POSTGRES_USER=hq", "POSTGRES_DB=start_now_hq",
  "POSTGRES_PASSWORD=" + password, "POSTGRES_PORT=5433", "REDIS_PORT=6380",
  "DATABASE_URL=postgres://hq:" + password + "@127.0.0.1:5433/start_now_hq",
  "REDIS_URL=redis://127.0.0.1:6380", "HQ_MASTER_KEY=" + randomBytes(32).toString("base64"),
  "HQ_BOOTSTRAP_TOKEN=" + randomBytes(32).toString("hex"), "APP_ORIGIN=" + origin.origin,
  "COOKIE_SECURE=true", "HQ_ENABLE_TEST_PROVIDER=false", "WORKER_CONCURRENCY=1",
  "HQ_WORKSPACES_DIR=./var/workspaces", "",
];
await writeFile(".env", env.join("\n"), { flag: "wx", mode: 0o600 });
console.log("Created .env for " + origin.origin + ". Keep a private backup of the vault key.");
