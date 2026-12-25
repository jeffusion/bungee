import { WEBSOCKET_MESSAGE_SIZE_MIGRATION } from './websocket-message-size';
import { WEBSOCKET_CONNECTIONS_MIGRATION } from './websocket-connections';
import { SERVICE_REFERENCES_MIGRATION } from './service-references';
import type { Database } from 'bun:sqlite';
import { MANAGEMENT_PROTECTION_MIGRATION } from './management-protection';
import { UI_MENUS_MIGRATION } from './ui-menus';
import { CONFIG_BASELINE } from './baseline';
import { PUBLICATION_RETIREMENT_MIGRATION } from './publication-retirement';
import { PUBLICATION_TARGET_MIGRATION } from './publication-targets';
import { REQUEST_LOGS_DEFAULT_MIGRATION } from './request-logs-default';
import { WORKER_LAUNCH_CAPACITY_MIGRATION } from './worker-launch-capacity';
import { RUNTIME_CUTOVER_MIGRATION } from './runtime-cutover';
import { PREPARED_WORKER_ALLOCATION_MIGRATION } from './prepared-worker-allocation';
import { IN_PLACE_PUBLICATION_MIGRATION } from './in-place-publication';
import { INTERRUPTED_PUBLICATION_CUTOVER_MIGRATION } from './interrupted-publication-cutover';
import { PUBLICATION_INGRESS_FENCE_MIGRATION } from './publication-ingress-fence';
import { PUBLICATION_HOST_RECOVERY_MIGRATION } from './publication-host-recovery';
import { LIVE_INGRESS_BINDING_MIGRATION } from './live-ingress-binding';
import { REDACTION_RULE_CATALOG_MIGRATION } from './redaction-rule-catalog';
import { ENDPOINT_PROVIDERS_MIGRATION } from './endpoint-providers';
import { LLM_TPS_GLOBAL_MIGRATION } from './llm-tps';
import { SERVICE_REFERENCE_CONDITION_MIGRATION } from './service-reference-condition';

export interface ConfigMigration {
  readonly version: number;
  readonly name: string;
  readonly up: (db: Database) => void;
}

/** Frozen baseline. Append future migrations starting at 2; never rewrite applied entries. */
export const CONFIG_MIGRATIONS: readonly ConfigMigration[] = [CONFIG_BASELINE, PUBLICATION_RETIREMENT_MIGRATION, UI_MENUS_MIGRATION, MANAGEMENT_PROTECTION_MIGRATION, SERVICE_REFERENCES_MIGRATION, WEBSOCKET_CONNECTIONS_MIGRATION, WEBSOCKET_MESSAGE_SIZE_MIGRATION, PUBLICATION_TARGET_MIGRATION, REQUEST_LOGS_DEFAULT_MIGRATION, WORKER_LAUNCH_CAPACITY_MIGRATION, RUNTIME_CUTOVER_MIGRATION, PREPARED_WORKER_ALLOCATION_MIGRATION, IN_PLACE_PUBLICATION_MIGRATION, INTERRUPTED_PUBLICATION_CUTOVER_MIGRATION, PUBLICATION_INGRESS_FENCE_MIGRATION, PUBLICATION_HOST_RECOVERY_MIGRATION, LIVE_INGRESS_BINDING_MIGRATION, REDACTION_RULE_CATALOG_MIGRATION, ENDPOINT_PROVIDERS_MIGRATION, LLM_TPS_GLOBAL_MIGRATION, SERVICE_REFERENCE_CONDITION_MIGRATION];
export const CONFIG_SCHEMA_VERSION = CONFIG_MIGRATIONS.at(-1)!.version;
