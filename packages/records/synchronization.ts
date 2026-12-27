import type { JsonValue } from "../capabilities/contracts.ts";
import type { CompanyRecordsStore, RecordProjectionMutation } from "../state-store/records.ts";
import type { CompanyRecordSourceDeclaration } from "./contracts.ts";
import { projectionRecordId } from "./identity.ts";
import { projectRecord } from "./projection.ts";
import type { CompanyRecordsRegistry } from "./registry.ts";
import { CompanyRecordsService } from "./service.ts";
import type { RecordSourceInventory } from "./source-connector.ts";
import { sha256 } from "../runtime/canonical.ts";
import { MAX_RECORD_QUERY_ROWS, recordQueryInstant } from "./query.ts";

export const DEFAULT_RECORD_SNAPSHOT_CONCURRENCY = 8;
export const MAX_RECORD_SNAPSHOT_CONCURRENCY = 32;
/** Bounds one statement's row locks and payload while an unchanged inventory is refreshed. */
export const RECORD_PROJECTION_BATCH_SIZE = 100;

export async function applyProjectionMutationBatches(args: {
  store: CompanyRecordsStore; instanceId: string; sourceId: string; mutations: RecordProjectionMutation[];
}): Promise<number> {
  let applied = 0;
  // Neighbouring mutations usually share database pages. Spreading them over the
  // batches lets each statement reuse the row space released by the previous one;
  // contiguous batches would rewrite indexes and multiply write volume.
  const batches = Math.ceil(args.mutations.length / RECORD_PROJECTION_BATCH_SIZE);
  for (let batch = 0; batch < batches; batch += 1) {
    applied += await args.store.applyProjectionMutationsIfCurrent({ instanceId: args.instanceId, sourceId: args.sourceId,
      mutations: args.mutations.filter((_, index) => index % batches === batch) });
  }
  return applied;
}

export async function mapRecordSnapshotWithBoundedConcurrency<T, R>(
  values: readonly T[],
  concurrency: number,
  operation: (value: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > MAX_RECORD_SNAPSHOT_CONCURRENCY) {
    throw new Error(`Record snapshot concurrency must be between 1 and ${MAX_RECORD_SNAPSHOT_CONCURRENCY}`);
  }
  const results = new Array<R>(values.length);
  let nextIndex = 0;
  let failure: unknown;
  const workers = Array.from({ length: Math.min(concurrency, values.length) }, async () => {
    while (nextIndex < values.length && failure === undefined) {
      const index = nextIndex++;
      try {
        results[index] = await operation(values[index]!, index);
      } catch (error) {
        failure ??= error;
      }
    }
  });
  await Promise.all(workers);
  if (failure !== undefined) throw failure;
  return results;
}

/** Append one complete source inventory without inferring deletion from absence. */
export async function synchronizeRecordSnapshot(args: {
  instanceId: string;
  source: CompanyRecordSourceDeclaration;
  inventory: RecordSourceInventory;
  registry: CompanyRecordsRegistry;
  store: CompanyRecordsStore;
  runId: string;
  leaseOwner: string;
  leaseToken: string;
  leaseExpiresAt: string;
  concurrency?: number;
}) {
  const { instanceId, source, inventory, registry, runId, leaseOwner, leaseToken, leaseExpiresAt } = args;
  const store = registry.scopeStore(args.store);
  if (inventory.complete !== true) throw new Error("A partial inventory cannot be synchronized as complete");
  if (sha256(source) !== sha256(registry.source(source.id))) throw new Error("Synchronization source differs from its registered declaration");
  const sourceDigest = registry.sourceDigest(source.id);
  registry.assertSourceInstance(source.id, instanceId);
  const bindingDigest = registry.sourceBindingDigest(source.id);
  if (bindingDigest && inventory.binding_digest !== bindingDigest) throw new Error("Record inventory does not prove the registered Instance binding");
  const observedAt = recordQueryInstant(inventory.observed_at, "Inventory observation");
  if (inventory.synced_through !== undefined && recordQueryInstant(inventory.synced_through, "Source completeness") > observedAt) {
    throw new Error("Source completeness must be an instant no later than the inventory observation");
  }
  if (inventory.scan_started_at !== undefined) {
    if (recordQueryInstant(inventory.scan_started_at, "Scan start") > observedAt) throw new Error("Scan start cannot exceed inventory observation");
    if (!inventory.watermark) throw new Error("Current scan requires a non-empty inventory watermark");
  }
  const versionIds: string[] = [];
  // Reject conflicting/repeated identities before any source event or projection mutation.
  const objectIds = new Set<string>();
  for (const raw of inventory.objects) {
    const version = registry.normalize({ instanceId, source, raw, observedAt: inventory.observed_at });
    if (objectIds.has(version.object_id)) throw new Error("Record inventory contains a repeated object identity");
    objectIds.add(version.object_id);
    versionIds.push(version.version_id);
  }
  const concurrency = args.concurrency ?? DEFAULT_RECORD_SNAPSHOT_CONCURRENCY;
  const claimed = await store.claimSyncLease({
    instanceId,
    sourceId: source.id,
    owner: leaseOwner,
    token: leaseToken,
    now: inventory.observed_at,
    expiresAt: leaseExpiresAt,
  });
  if (!claimed) throw new Error(`Record source '${source.id}' already has an active synchronization lease`);
  const service = new CompanyRecordsService({ instanceId, registry, store, now: () => new Date(inventory.observed_at) });
  try {
    // One digest listing replaces a read per object. The version fence on every
    // mutation, not this listing, decides whether an observation is still current.
    const currentDigests = new Map((await store.listCurrentObjectDigests(instanceId, source.id)).map((entry) => [entry.objectId, entry.digest]));
    const projections = registry.projectionsForRecordType(source.record_type);
    const refreshed: RecordProjectionMutation[] = [];
    const outcomes = await mapRecordSnapshotWithBoundedConcurrency(inventory.objects, concurrency, async (raw) => {
      const receipt: Record<string, JsonValue> = { operation: "sync", run_id: runId, inventory_digest: inventory.receipt.inventory_digest ?? "unavailable" };
      const normalized = registry.normalize({ instanceId, source, raw, observedAt: inventory.observed_at, receipt });
      const currentDigest = currentDigests.get(normalized.object_id);
      // Complete scan receipts evidence unchanged observations; they are not new source changes.
      if (currentDigest === normalized.digest) {
        for (const projection of projections) {
          const row = projectRecord({ projection, version: normalized, projectedAt: inventory.observed_at });
          refreshed.push({ objectId: normalized.object_id, expectedVersionId: normalized.version_id, projectionId: projection.id,
            recordId: projectionRecordId(projection.id, normalized.source_id, normalized.object_id), ...(row ? { row } : {}) });
        }
        return "unchanged" as const;
      }
      const ingested = await service.ingest({
        event: {
          source_id: source.id,
          event_id: `sync:${runId}:${normalized.object_id}:${normalized.digest}`,
          object_id: normalized.object_id,
          kind: currentDigest !== undefined ? "updated" : "created",
          observed_at: inventory.observed_at,
          receipt,
        },
        raw,
        receipt,
      });
      if (ingested.duplicate) {
        await store.putObjectVersion(normalized);
        for (const projection of projections) {
          const row = projectRecord({ projection, version: normalized, projectedAt: inventory.observed_at });
          await store.applyProjectionMutationIfCurrent({
            instanceId,
            sourceId: normalized.source_id,
            objectId: normalized.object_id,
            expectedVersionId: normalized.version_id,
            projectionId: projection.id,
            recordId: projectionRecordId(projection.id, normalized.source_id, normalized.object_id),
            ...(row ? { row } : {}),
          });
        }
      }
      return "inserted" as const;
    });
    await applyProjectionMutationBatches({ store, instanceId, sourceId: source.id, mutations: refreshed });
    const inserted = outcomes.filter((outcome) => outcome === "inserted").length;
    const unchanged = outcomes.length - inserted;
    await store.setWatermark(instanceId, source.id, inventory.watermark, inventory.observed_at);
    const receipt = {
      instance_id: instanceId,
      source_id: source.id,
      run_id: runId,
      started_at: inventory.observed_at,
      completed_at: inventory.observed_at,
      watermark: inventory.watermark,
      ...(inventory.synced_through ? { synced_through: inventory.synced_through } : {}),
      source_digest: sourceDigest,
      ...(inventory.scan_started_at ? { scan_started_at: inventory.scan_started_at,
        ...(versionIds.length <= MAX_RECORD_QUERY_ROWS ? { scan_version_ids: versionIds.sort() } : {}),
      } : {}),
      projection_digests: Object.fromEntries(registry.projectionsForRecordType(source.record_type)
        .map((projection) => [projection.id, sha256(projection)])),
      provider_evidence: structuredClone(inventory.receipt),
      observed: inventory.objects.length,
      inserted,
      unchanged,
      deleted: 0,
      errors: 0,
    };
    await store.appendSyncReceipt(receipt);
    return receipt;
  } finally {
    await store.releaseSyncLease({ instanceId, sourceId: source.id, token: leaseToken });
  }
}
