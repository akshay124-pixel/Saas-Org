import { z } from "zod";

const bool = z
  .string()
  .optional()
  .transform((v) => v === "1" || v === "true");

const EnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1).default("redis://127.0.0.1:6380"),
  /** 32-byte key, base64. Encrypts the credential vault. Generate: `node scripts/gen-key.mjs`. */
  HQ_MASTER_KEY: z.string().min(40, "HQ_MASTER_KEY must be a base64 32-byte key"),
  HQ_QA_ENABLED: bool,
  HQ_BOOTSTRAP_TOKEN: z.string().min(32).max(256).optional(),
  HQ_MASTER_KEY_VERSION: z.coerce.number().int().positive().default(1),
  API_PORT: z.coerce.number().int().default(4000),
  API_HOST: z.string().default("127.0.0.1"),
  /** Public origin of the web app; used for CSRF origin checks. */
  APP_ORIGIN: z.string().url().default("http://localhost:3000"),
  SESSION_TTL_HOURS: z.coerce.number().int().positive().default(24 * 7),
  COOKIE_SECURE: bool,
  /** Directory where isolated git worktrees for agent work are created. */
  HQ_WORKSPACES_DIR: z.string().default("./var/workspaces"),
  WORKER_CONCURRENCY: z.coerce.number().int().positive().default(2),
  /** Enables the deterministic mock provider. Never enable in production. */
  HQ_ENABLE_TEST_PROVIDER: bool,
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info"),
  // Optional API providers (prefer configuring via the UI vault).
  ANTHROPIC_API_KEY: z.string().optional(),
  OPENAI_API_KEY: z.string().optional(),
  GEMINI_API_KEY: z.string().optional(),
  OLLAMA_BASE_URL: z.string().optional(),
});

export type AppConfig = z.infer<typeof EnvSchema>;

let cached: AppConfig | undefined;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  if (cached && env === process.env) return cached;
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`).join("\n");
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }
  if (parsed.data.NODE_ENV === "production" && parsed.data.HQ_ENABLE_TEST_PROVIDER) {
    throw new Error("HQ_ENABLE_TEST_PROVIDER must not be enabled in production");
  }
  if (env === process.env) cached = parsed.data;
  return parsed.data;
}
