// Response shapes of the HQ API (kept loose where the UI only displays values).

export type Role = "owner" | "admin" | "member" | "viewer";

export interface AuthState {
  bootstrapRequired: boolean;
  bootstrapTokenRequired?: boolean;
  user: { id: string; email: string; name: string; role: Role | null } | null;
  csrfToken?: string;
  organization: {
    id: string;
    name: string;
    slug: string;
    onboardingStep: number;
    onboardingCompletedAt: string | null;
    killSwitchEngaged: boolean;
    timezone: string;
  } | null;
}

export interface Organization {
  id: string;
  name: string;
  mission: string | null;
  vision: string | null;
  goals: string[];
  timezone: string;
  onboardingStep: number;
  onboardingCompletedAt: string | null;
  killSwitchEngaged: boolean;
  settings: {
    defaultAutonomyLevel?: number;
    maxDelegationDepth?: number;
    maxTasksPerMission?: number;
    maxParallelExecutions?: number;
    maxTaskAttempts?: number;
    executionTimeoutSec?: number;
    allowPaidApiFallback?: boolean;
  };
}

export interface Mission {
  id: string;
  title: string;
  objective: string;
  status: string;
  priority: string;
  source: string;
  productId: string | null;
  summary: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  budgetUsd: string | null;
  plan?: { title?: string; summary?: string; risks?: string[]; tasks?: { key: string; title: string }[] } | null;
  report?: Record<string, unknown> | null;
  progress?: { total: number; completed: number; running: number; problems: number };
}

export interface Task {
  id: string;
  planKey: string;
  title: string;
  description: string;
  status: string;
  requiredRole: string | null;
  assignedAgentId: string | null;
  attempt: number;
  maxAttempts: number;
  dependsOn: string[];
  output: Record<string, unknown> | null;
  resultSummary: string | null;
  acceptanceCriteria: string[] | null;
  lastError: string | null;
  startedAt: string | null;
  completedAt: string | null;
}

export interface Execution {
  resources?: { memory: number; vercel: boolean; web: boolean; commit?: string | null } | null;
  id: string;
  agentId: string | null;
  agentTitle?: string | null;
  missionId?: string | null;
  missionTitle?: string | null;
  taskId: string | null;
  taskTitle?: string | null;
  purpose: string;
  status: string;
  providerKey: string | null;
  model: string | null;
  mode: string | null;
  attempt?: number;
  queuedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd?: string | null;
  costKind?: string | null;
  error: { code?: string; message?: string } | null;
}

export interface Approval {
  id: string;
  actionType: string;
  title: string;
  reason: string | null;
  expectedBenefit: string | null;
  estimatedCostUsd: string | null;
  status: string;
  riskLevel: string;
  missionId: string | null;
  missionTitle?: string | null;
  agentTitle?: string | null;
  actionParams: Record<string, unknown>;
  affectedResources: string[] | null;
  alternatives: string[] | null;
  rollbackPlan: string | null;
  evidence?: unknown;
  expiresAt: string | null;
  createdAt: string;
  decidedAt: string | null;
  decisionNote: string | null;
}

export interface Agent {
  id: string;
  name: string;
  title: string;
  templateKey: string;
  status: string;
  runtimeState: string;
  autonomyLevel: number;
  department: string | null;
  departmentKey: string | null;
  model: string | null;
  reasoningTier: string;
  providerConfigId: string | null;
  toolAllowlist: string[];
  reportsToAgentId: string | null;
  dailyBudgetUsd: string | null;
  responsibilities?: string[];
  stats?: { executions: number; succeeded: number; failed: number; successRate: number | null; lastActiveAt: string | null; avgDurationSec: number | null };
}

export interface ProviderConfig {
  id: string;
  providerKey: string;
  label: string;
  enabled: boolean;
  priority: number;
  health: string;
  healthDetail: Record<string, unknown> | null;
  limitedUntil: string | null;
  lastHealthCheckAt: string | null;
  effectiveMode: string;
  settings: { tierModels?: { economy?: string; standard?: string; strong?: string }; baseUrl?: string };
  credential: { hint: string } | null;
}

export interface Product {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  liveUrl: string | null;
  stagingUrl: string | null;
  deploymentProvider: string | null;
  objectives: string[];
  techStack: { name: string; evidence: string }[];
  onboarding: Record<string, { status: string; at: string; detail?: string }>;
  environment: { liveCheck?: { status: number; ok: boolean; durationMs: number; finalUrl: string; retrievedAt: string; securityHeaders: Record<string, boolean> } };
  integrations?: { kind: string; status: string; lastCheckedAt: string | null; lastError: string | null }[];
}

export interface EventRow {
  id: number;
  type: string;
  summary: string;
  subjectType: string | null;
  subjectId: string | null;
  actorType: string;
  createdAt: string;
  payload?: Record<string, unknown>;
}
