import { createDb } from "@hq/database";
import { providerRegistry } from "@hq/provider-adapters";
import { createLogger, loadConfig, SecretVault, type AppConfig } from "@hq/shared";
import type { HqContext } from "./context";
import { createInfra, type Infra } from "./queues";

/** Wires config, database, vault, queues and providers into a context (api/worker/scheduler). */
export function createRuntime(service: string, overrides: Partial<AppConfig> = {}): { ctx: HqContext; infra: Infra; config: AppConfig; close: () => Promise<void> } {
  const config = { ...loadConfig(), ...overrides };
  const log = createLogger(service, config.LOG_LEVEL);
  const dbh = createDb(config.DATABASE_URL);
  const vault = new SecretVault({ [config.HQ_MASTER_KEY_VERSION]: config.HQ_MASTER_KEY }, config.HQ_MASTER_KEY_VERSION);
  const infra = createInfra(config.REDIS_URL);
  const ctx: HqContext = {
    db: dbh.db,
    log,
    vault,
    queues: infra.queues,
    providers: providerRegistry({ enableTestProvider: config.HQ_ENABLE_TEST_PROVIDER && config.NODE_ENV !== "production" }),
    publish: infra.publish,
    signalCancel: infra.signalCancel,
    config: { workspacesDir: config.HQ_WORKSPACES_DIR, enableTestProvider: config.HQ_ENABLE_TEST_PROVIDER },
  };
  return {
    ctx,
    infra,
    config,
    close: async () => {
      await infra.close();
      await dbh.close();
    },
  };
}
