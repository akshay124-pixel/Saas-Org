import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import path from "node:path";
import { runProcess } from "@hq/provider-adapters";

export interface StackItem {
  name: string;
  evidence: string;
}

const DEP_SIGNALS: [RegExp, string][] = [
  [/^next$/, "Next.js"],
  [/^react$/, "React"],
  [/^vue$/, "Vue"],
  [/^nuxt$/, "Nuxt"],
  [/^svelte$|^@sveltejs\/kit$/, "Svelte/SvelteKit"],
  [/^express$/, "Express"],
  [/^fastify$/, "Fastify"],
  [/^@nestjs\/core$/, "NestJS"],
  [/^prisma$|^@prisma\/client$/, "Prisma"],
  [/^drizzle-orm$/, "Drizzle ORM"],
  [/^mongoose$/, "MongoDB (Mongoose)"],
  [/^@supabase\/supabase-js$/, "Supabase"],
  [/^firebase$|^firebase-admin$/, "Firebase"],
  [/^pg$|^postgres$/, "PostgreSQL driver"],
  [/^tailwindcss$/, "Tailwind CSS"],
  [/^next-auth$|^@auth\/core$/, "Auth.js / NextAuth"],
  [/^@clerk\//, "Clerk"],
  [/^stripe$/, "Stripe"],
  [/^razorpay$/, "Razorpay"],
  [/^@vercel\//, "Vercel SDK"],
  [/^zod$/, "Zod"],
  [/^vitest$/, "Vitest"],
  [/^jest$/, "Jest"],
  [/^@playwright\/test$/, "Playwright"],
  [/^cypress$/, "Cypress"],
  [/^typescript$/, "TypeScript"],
  [/^redux|^@reduxjs\/toolkit$/, "Redux"],
  [/^@tanstack\/react-query$/, "TanStack Query"],
  [/^cloudinary$/, "Cloudinary"],
  [/^nodemailer$|^resend$/, "Transactional email"],
];

/**
 * Deterministic stack discovery from the repository tree and package manifests. Every item
 * carries the file that proves it. Nothing is assumed.
 */
export function analyzeRepository(paths: string[], manifests: Record<string, string>) {
  const stack = new Map<string, StackItem>();
  for (const [file, content] of Object.entries(manifests)) {
    if (!file.endsWith("package.json")) continue;
    try {
      const pkg = JSON.parse(content) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
      for (const [dep, ver] of Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })) {
        for (const [re, label] of DEP_SIGNALS) if (re.test(dep) && !stack.has(label)) stack.set(label, { name: label, evidence: `${file} → ${dep}@${ver}` });
      }
    } catch {
      /* invalid manifest */
    }
  }
  const has = (re: RegExp) => paths.find((p) => re.test(p));
  const fileSignals: [RegExp, string][] = [
    [/(^|\/)vercel\.json$/, "Vercel config"],
    [/(^|\/)Dockerfile$/, "Docker"],
    [/^\.github\/workflows\/.+\.ya?ml$/, "GitHub Actions"],
    [/(^|\/)schema\.prisma$/, "Prisma schema"],
    [/(^|\/)supabase\/migrations\//, "Supabase migrations"],
    [/(^|\/)middleware\.(ts|js)$/, "Next.js middleware"],
    [/(^|\/)app\/.*page\.(tsx|jsx|ts|js)$/, "Next.js App Router"],
    [/(^|\/)pages\/.*\.(tsx|jsx)$/, "Next.js Pages Router"],
    [/requirements\.txt$|pyproject\.toml$/, "Python"],
  ];
  for (const [re, label] of fileSignals) {
    const hit = has(re);
    if (hit && !stack.has(label)) stack.set(label, { name: label, evidence: hit });
  }
  const testFiles = paths.filter((p) => /(\.|\/)(test|spec)\.(t|j)sx?$|(^|\/)__tests__\//.test(p));
  const docs = paths.filter((p) => /(^|\/)(README|CONTRIBUTING|ARCHITECTURE|CHANGELOG)(\.md)?$/i.test(p) || /^docs\//.test(p)).slice(0, 30);
  const envExamples = paths.filter((p) => /\.env\.(example|sample|template)$/.test(p));
  const committedEnv = paths.filter((p) => /(^|\/)\.env(\.local|\.production|\.development)?$/.test(p));
  const topDirs = [...new Set(paths.map((p) => p.split("/")[0]!).filter(Boolean))].slice(0, 40);
  return {
    stack: [...stack.values()],
    fileCount: paths.length,
    topLevel: topDirs,
    testFileCount: testFiles.length,
    sampleTests: testFiles.slice(0, 10),
    docs,
    envExamples,
    /** Committed .env files are a security finding (secrets in source control). */
    committedEnvFiles: committedEnv,
    hasCi: Boolean(has(/^\.github\/workflows\//)),
  };
}

/**
 * Shallow, read-only checkout for agent analysis. The token is passed through git's
 * environment-based config (never in argv or the remote URL, so it is not persisted).
 */
export async function syncCheckout(opts: { workspacesDir: string; repoId: string; owner: string; name: string; branch: string; token: string }): Promise<{ path: string; commit: string }> {
  if (!/^[a-zA-Z0-9_-]+$/.test(opts.repoId)) throw new Error("Invalid repository id");
  const root = path.resolve(opts.workspacesDir, "snapshots", opts.repoId);
  await mkdir(root, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_1: "credential.helper",
    GIT_CONFIG_VALUE_1: "",
    GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${opts.token}`).toString("base64")}`,
  };
  const ctrl = new AbortController();
  const url = `https://github.com/${opts.owner}/${opts.name}.git`;
  const git = (args: string[], cwd?: string) => runProcess({ command: "git", args, cwd, env, timeoutMs: 300_000, signal: ctrl.signal });
  const staging = await mkdtemp(path.join(root, "checkout-"));
  try {
    const clone = await git(["clone", "--depth", "1", "--branch", opts.branch, "--single-branch", "--", url, staging]);
    if (clone.exitCode !== 0) throw new Error("Repository clone failed. Check branch and repository access.");
    const head = await git(["rev-parse", "--verify", "HEAD"], staging);
    const commit = head.stdout.trim();
    if (head.exitCode !== 0 || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) throw new Error("Cannot identify checkout commit");
    const destination = path.join(root, commit);
    // Publish a complete tree atomically. Concurrent clones of the same commit converge.
    try {
      await rename(staging, destination);
    } catch (error) {
      if (!existsSync(path.join(destination, ".git", "HEAD"))) throw error;
    }
    return { path: destination, commit };
  } finally {
    await rm(staging, { force: true, recursive: true });
  }
}
