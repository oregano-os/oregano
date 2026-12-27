import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { CompanyRecordProjectionDeclaration, CompanyRecordSourceDeclaration } from "../../records/contracts.ts";
import { recordDigest } from "../../records/identity.ts";
import { InMemoryCompanyRecordsStore } from "../../records/memory-store.ts";
import { CompanyRecordsRegistry } from "../../records/registry.ts";
import { reconcileRecordSnapshot } from "../../records/reconciliation.ts";
import { CompanyRecordsService, RecordAccessDeniedError } from "../../records/service.ts";
import { normalizeRecordObject } from "../../records/normalize.ts";
import { synchronizeRecordSnapshot } from "../../records/synchronization.ts";

const source: CompanyRecordSourceDeclaration = {
  schema_version: 1,
  id: "fixture-items",
  record_type: "work-item",
  connection: "connections/board.md",
  resource_binding: "primary-board",
  delivery: "hybrid",
  identity: { source_field: "id" },
  fields: [
    { target: "title", source: "name", value_type: "string", required: true },
    { target: "status", source: "columns.status", value_type: "status" },
  ],
  access: { read_groups: ["delivery"], write_roles: ["process-owner"] },
};

const projection: CompanyRecordProjectionDeclaration = {
  schema_version: 1,
  id: "active-items",
  record_type: "work-item",
  selection: { status: "active" },
  fields: [{ name: "title", path: "title" }, { name: "status", path: "status" }],
  freshness: { max_age_minutes: 60 },
  access: { read_groups: ["delivery"] },
  materialization: { mode: "database-view" },
};

const fixture = () => {
  const registry = new CompanyRecordsRegistry();
  registry.registerSource(source);
  registry.registerProjection(projection);
  const store = new InMemoryCompanyRecordsStore();
  const service = new CompanyRecordsService({
    instanceId: "fixture-instance",
    registry,
    store,
    now: () => new Date("2030-02-01T10:00:00.000Z"),
  });
  return { registry, store, service };
};

test("Company Records normalization is deterministic and source events are idempotent", async () => {
  assert.equal(recordDigest({ b: 2, a: 1 }), recordDigest({ a: 1, b: 2 }));
  const { service, store } = fixture();
  const input = {
    event: {
      source_id: source.id,
      event_id: "event-1",
      object_id: "item-1",
      kind: "updated" as const,
      observed_at: "2030-02-01T09:59:00.000Z",
      cursor: "cursor-1",
      receipt: { delivery: "fixture" },
    },
    raw: { id: "item-1", name: "Prepare brief", columns: { status: "active" } },
  };
  const first = await service.ingest(input);
  const duplicate = await service.ingest(input);
  assert.equal(first.duplicate, false);
  assert.equal(first.projected[0], projection.id);
  assert.equal(duplicate.duplicate, true);
  assert.equal(store.sourceEvents.size, 1);
  assert.equal(store.objectVersions.size, 1);
  assert.equal(store.projectionRows.size, 1);
  assert.equal(await store.getWatermark("fixture-instance", source.id), "cursor-1");
});

test("an exact snapshot retry repairs interruption without replacing newer state", async () => {
  const { registry, service, store } = fixture();
  const raw = { id: "item-1", name: "First title", columns: { status: "active" } };
  const inventory = {
    complete: true as const,
    observed_at: "2030-02-01T09:00:00.000Z",
    objects: [raw],
    watermark: "inventory-1",
    receipt: { inventory_digest: "digest-1" },
  };
  const normalized = normalizeRecordObject({
    instanceId: "fixture-instance",
    source,
    raw,
    observedAt: inventory.observed_at,
    receipt: { operation: "sync", run_id: "sync-1", inventory_digest: "digest-1" },
  });
  await store.appendSourceEvent({
    instance_id: "fixture-instance",
    source_id: source.id,
    event_id: `sync:sync-1:${normalized.object_id}:${normalized.digest}`,
    object_id: normalized.object_id,
    kind: "created",
    observed_at: inventory.observed_at,
    receipt: { operation: "sync", run_id: "sync-1", inventory_digest: "digest-1" },
  });
  await synchronizeRecordSnapshot({
    instanceId: "fixture-instance",
    source,
    inventory,
    registry,
    store,
    runId: "sync-1",
    leaseOwner: "worker-1",
    leaseToken: "lease-1",
    leaseExpiresAt: "2030-02-01T09:15:00.000Z",
    concurrency: 1,
  });
  assert.equal(store.sourceEvents.size, 1);
  assert.equal(store.objectVersions.size, 1);
  assert.equal(store.projectionRows.size, 1);

  await service.ingest({
    event: {
      source_id: source.id,
      event_id: "event-2",
      object_id: "item-1",
      kind: "updated",
      observed_at: "2030-02-01T09:30:00.000Z",
      receipt: { delivery: "fixture" },
    },
    raw: { id: "item-1", name: "Newer title", columns: { status: "active" } },
  });
  await synchronizeRecordSnapshot({
    instanceId: "fixture-instance",
    source,
    inventory,
    registry,
    store,
    runId: "sync-1",
    leaseOwner: "worker-2",
    leaseToken: "lease-2",
    leaseExpiresAt: "2030-02-01T09:15:00.000Z",
    concurrency: 1,
  });
  assert.equal([...store.projectionRows.values()][0]?.values.title, "Newer title");
});

test("large snapshots use bounded concurrency and publish completion evidence only after every object", async () => {
  class TrackingStore extends InMemoryCompanyRecordsStore {
    activeReads = 0;
    maximumActiveReads = 0;

    override async applyProjectionMutationIfCurrent(args: Parameters<InMemoryCompanyRecordsStore["applyProjectionMutationIfCurrent"]>[0]) {
      this.activeReads += 1;
      this.maximumActiveReads = Math.max(this.maximumActiveReads, this.activeReads);
      await new Promise((resolve) => setTimeout(resolve, 2));
      try {
        return await super.applyProjectionMutationIfCurrent(args);
      } finally {
        this.activeReads -= 1;
      }
    }
  }

  const { registry } = fixture();
  const store = new TrackingStore();
  const objects = Array.from({ length: 24 }, (_, index) => ({
    id: `item-${String(index).padStart(2, "0")}`,
    name: `Item ${index}`,
    columns: { status: "active" },
  }));
  const receipt = await synchronizeRecordSnapshot({
    instanceId: "fixture-instance",
    source,
    inventory: {
      complete: true,
      observed_at: "2030-02-01T10:00:00.000Z",
      objects,
      watermark: "inventory-1",
      receipt: { inventory_digest: "digest-1" },
    },
    registry,
    store,
    runId: "sync-1",
    leaseOwner: "worker-1",
    leaseToken: "lease-1",
    leaseExpiresAt: "2030-02-01T10:15:00.000Z",
    concurrency: 4,
  });
  assert.ok(store.maximumActiveReads > 1);
  assert.ok(store.maximumActiveReads <= 4);
  assert.equal(receipt.observed, objects.length);
  assert.equal(store.sourceEvents.size, objects.length);
  assert.equal(store.projectionRows.size, objects.length);
  assert.equal(store.syncReceipts.length, 1);
  assert.equal(await store.getWatermark("fixture-instance", source.id), "inventory-1");
});

test("large reconciliation snapshots use the same bounded concurrency", async () => {
  class TrackingStore extends InMemoryCompanyRecordsStore {
    activeReads = 0;
    maximumActiveReads = 0;

    override async applyProjectionMutationIfCurrent(args: Parameters<InMemoryCompanyRecordsStore["applyProjectionMutationIfCurrent"]>[0]) {
      this.activeReads += 1;
      this.maximumActiveReads = Math.max(this.maximumActiveReads, this.activeReads);
      await new Promise((resolve) => setTimeout(resolve, 2));
      try {
        return await super.applyProjectionMutationIfCurrent(args);
      } finally {
        this.activeReads -= 1;
      }
    }
  }

  const { registry } = fixture();
  const store = new TrackingStore();
  const objects = Array.from({ length: 24 }, (_, index) => ({
    id: `item-${String(index).padStart(2, "0")}`,
    name: `Item ${index}`,
    columns: { status: "active" },
  }));
  const receipt = await reconcileRecordSnapshot({
    instanceId: "fixture-instance",
    sourceId: source.id,
    runId: "reconcile-1",
    leaseOwner: "worker-1",
    leaseToken: "lease-1",
    observedAt: "2030-02-01T10:00:00.000Z",
    leaseExpiresAt: "2030-02-01T10:15:00.000Z",
    objects,
    watermark: "inventory-1",
    registry,
    store,
    concurrency: 4,
  });
  assert.ok(store.maximumActiveReads > 1);
  assert.ok(store.maximumActiveReads <= 4);
  assert.equal(receipt.observed, objects.length);
  assert.equal(receipt.inserted, objects.length);
  assert.equal(store.sourceEvents.size, objects.length);
  assert.equal(store.projectionRows.size, objects.length);
  assert.equal(store.syncReceipts.length, 1);
  assert.equal(await store.getWatermark("fixture-instance", source.id), "inventory-1");
});

test("an interrupted snapshot has no completion evidence and its exact retry repairs materialization", async () => {
  class FailOnceStore extends InMemoryCompanyRecordsStore {
    shouldFail = true;

    override async applyProjectionMutationIfCurrent(args: Parameters<InMemoryCompanyRecordsStore["applyProjectionMutationIfCurrent"]>[0]) {
      if (args.row && this.shouldFail) {
        this.shouldFail = false;
        throw new Error("synthetic interruption");
      }
      return super.applyProjectionMutationIfCurrent(args);
    }
  }

  const { registry } = fixture();
  const store = new FailOnceStore();
  const common = {
    instanceId: "fixture-instance",
    source,
    inventory: {
      complete: true as const,
      observed_at: "2030-02-01T10:00:00.000Z",
      objects: [
        { id: "item-1", name: "First", columns: { status: "active" } },
        { id: "item-2", name: "Second", columns: { status: "active" } },
      ],
      watermark: "inventory-1",
      receipt: { inventory_digest: "digest-1" },
    },
    registry,
    store,
    runId: "sync-1",
    leaseOwner: "worker-1",
    leaseExpiresAt: "2030-02-01T10:15:00.000Z",
    concurrency: 1,
  };
  await assert.rejects(() => synchronizeRecordSnapshot({ ...common, leaseToken: "lease-1" }), /synthetic interruption/);
  assert.equal(store.syncReceipts.length, 0);
  assert.equal(await store.getWatermark("fixture-instance", source.id), undefined);

  const resumed = await synchronizeRecordSnapshot({ ...common, leaseToken: "lease-2", leaseOwner: "worker-2" });
  assert.equal(resumed.observed, 2);
  assert.equal(store.sourceEvents.size, 2);
  assert.equal(store.objectVersions.size, 2);
  assert.equal(store.projectionRows.size, 2);
  assert.equal(store.syncReceipts.length, 1);
  assert.equal(await store.getWatermark("fixture-instance", source.id), "inventory-1");
});

test("an interrupted reconciliation retry repairs only the exact current version", async () => {
  class FailOnceStore extends InMemoryCompanyRecordsStore {
    shouldFail = true;

    override async applyProjectionMutationIfCurrent(args: Parameters<InMemoryCompanyRecordsStore["applyProjectionMutationIfCurrent"]>[0]) {
      if (args.row && this.shouldFail) {
        this.shouldFail = false;
        throw new Error("synthetic reconcile interruption");
      }
      return super.applyProjectionMutationIfCurrent(args);
    }
  }

  const { registry } = fixture();
  const store = new FailOnceStore();
  const oldRaw = { id: "item-1", name: "Old title", columns: { status: "active" } };
  const common = {
    instanceId: "fixture-instance",
    sourceId: source.id,
    runId: "reconcile-1",
    leaseOwner: "worker-1",
    observedAt: "2030-02-01T09:00:00.000Z",
    leaseExpiresAt: "2030-02-01T09:15:00.000Z",
    objects: [oldRaw],
    watermark: "inventory-1",
    registry,
    store,
    concurrency: 1,
  };
  await assert.rejects(
    () => reconcileRecordSnapshot({ ...common, leaseToken: "lease-1" }),
    /synthetic reconcile interruption/,
  );
  assert.equal(store.syncReceipts.length, 0);
  assert.equal(await store.getWatermark("fixture-instance", source.id), undefined);

  const service = new CompanyRecordsService({
    instanceId: "fixture-instance",
    registry,
    store,
    now: () => new Date("2030-02-01T09:30:00.000Z"),
  });
  await service.ingest({
    event: {
      source_id: source.id,
      event_id: "newer-event",
      object_id: "item-1",
      kind: "updated",
      observed_at: "2030-02-01T09:30:00.000Z",
      receipt: { delivery: "fixture" },
    },
    raw: { id: "item-1", name: "Newer title", columns: { status: "active" } },
  });

  const resumed = await reconcileRecordSnapshot({
    ...common,
    leaseOwner: "worker-2",
    leaseToken: "lease-2",
  });
  assert.equal(resumed.unchanged, 1);
  assert.equal(store.sourceEvents.size, 2);
  assert.equal(store.objectVersions.size, 2);
  assert.equal(store.projectionRows.size, 1);
  assert.equal([...store.projectionRows.values()][0]?.values.title, "Newer title");
  assert.equal(store.syncReceipts.length, 1);
  assert.equal(await store.getWatermark("fixture-instance", source.id), "inventory-1");
});

test("a concurrent newer event cannot be overwritten by an older reconciliation projection", async () => {
  class InterleavingStore extends InMemoryCompanyRecordsStore {
    beforeOldProjection?: () => Promise<void>;

    override async applyProjectionMutationIfCurrent(args: Parameters<InMemoryCompanyRecordsStore["applyProjectionMutationIfCurrent"]>[0]) {
      if (this.beforeOldProjection) {
        const callback = this.beforeOldProjection;
        this.beforeOldProjection = undefined;
        await callback();
      }
      return super.applyProjectionMutationIfCurrent(args);
    }
  }

  const { registry } = fixture();
  const store = new InterleavingStore();
  const service = new CompanyRecordsService({
    instanceId: "fixture-instance",
    registry,
    store,
    now: () => new Date("2030-02-01T09:30:00.000Z"),
  });
  store.beforeOldProjection = () => service.ingest({
    event: {
      source_id: source.id,
      event_id: "newer-event",
      object_id: "item-1",
      kind: "updated",
      observed_at: "2030-02-01T09:30:00.000Z",
      receipt: { delivery: "fixture" },
    },
    raw: { id: "item-1", name: "Newer title", columns: { status: "active" } },
  }).then(() => undefined);

  const receipt = await reconcileRecordSnapshot({
    instanceId: "fixture-instance",
    sourceId: source.id,
    runId: "older-reconcile",
    leaseOwner: "worker-1",
    leaseToken: "lease-1",
    observedAt: "2030-02-01T09:00:00.000Z",
    leaseExpiresAt: "2030-02-01T09:15:00.000Z",
    objects: [{ id: "item-1", name: "Old title", columns: { status: "active" } }],
    watermark: "inventory-1",
    registry,
    store,
    concurrency: 1,
  });
  assert.equal(receipt.repaired_projections, 0);
  assert.equal((await store.getCurrentObjectVersion("fixture-instance", source.id, "item-1"))?.values.title, "Newer title");
  assert.equal([...store.projectionRows.values()][0]?.values.title, "Newer title");
});

test("an interrupted reconciliation retry finishes current tombstone projection removal", async () => {
  class FailOnceRemoveStore extends InMemoryCompanyRecordsStore {
    shouldFail = true;

    override async applyProjectionMutationIfCurrent(args: Parameters<InMemoryCompanyRecordsStore["applyProjectionMutationIfCurrent"]>[0]) {
      if (!args.row && this.shouldFail) {
        this.shouldFail = false;
        throw new Error("synthetic tombstone interruption");
      }
      return super.applyProjectionMutationIfCurrent(args);
    }
  }

  const { registry } = fixture();
  const store = new FailOnceRemoveStore();
  const service = new CompanyRecordsService({
    instanceId: "fixture-instance",
    registry,
    store,
    now: () => new Date("2030-02-01T09:00:00.000Z"),
  });
  await service.ingest({
    event: {
      source_id: source.id,
      event_id: "seed-event",
      object_id: "item-1",
      kind: "created",
      observed_at: "2030-02-01T09:00:00.000Z",
      receipt: { delivery: "fixture" },
    },
    raw: { id: "item-1", name: "Removed at provider", columns: { status: "active" } },
  });

  const common = {
    instanceId: "fixture-instance",
    sourceId: source.id,
    runId: "reconcile-delete-1",
    leaseOwner: "worker-1",
    observedAt: "2030-02-01T10:00:00.000Z",
    leaseExpiresAt: "2030-02-01T10:15:00.000Z",
    objects: [],
    watermark: "inventory-2",
    registry,
    store,
    concurrency: 1,
  };
  await assert.rejects(
    () => reconcileRecordSnapshot({ ...common, leaseToken: "lease-1" }),
    /synthetic tombstone interruption/,
  );
  assert.equal((await store.getCurrentObjectVersion("fixture-instance", source.id, "item-1"))?.deleted, true);
  assert.equal(store.projectionRows.size, 1);
  assert.equal(store.syncReceipts.length, 0);
  assert.equal(await store.getWatermark("fixture-instance", source.id), undefined);

  const resumed = await reconcileRecordSnapshot({
    ...common,
    leaseOwner: "worker-2",
    leaseToken: "lease-2",
  });
  assert.equal(resumed.repaired_projections, 1);
  assert.equal(store.sourceEvents.size, 2);
  assert.equal(store.objectVersions.size, 2);
  assert.equal(store.projectionRows.size, 0);
  assert.equal(store.syncReceipts.length, 1);
  assert.equal(await store.getWatermark("fixture-instance", source.id), "inventory-2");
});

test("Company Records queries enforce projection groups and return freshness evidence", async () => {
  const { service, store } = fixture();
  await service.ingest({
    event: { source_id: source.id, event_id: "event-1", object_id: "item-1", kind: "created", observed_at: "2030-02-01T09:59:00.000Z", receipt: {} },
    raw: { id: "item-1", name: "Prepare brief", columns: { status: "active" } },
  });
  const allowed = await service.query({
    query: { projection_id: projection.id, filters: { status: "active" } },
    subject: { principal_id: "human:member-1", status: "active", roles: [], group_ids: ["delivery"] },
  });
  assert.equal(allowed.rows.length, 1);
  assert.equal(allowed.rows[0].values.title, "Prepare brief");
  assert.equal(allowed.fresh_until, "2030-02-01T11:00:00.000Z");
  await assert.rejects(() => service.query({
    query: { projection_id: projection.id },
    subject: { principal_id: "human:member-2", status: "active", roles: [], group_ids: ["other"] },
  }), RecordAccessDeniedError);
  assert.deepEqual(store.accessDecisions.map((decision) => decision.allowed), [true, false]);
});

test("deleted or unselected records are removed from rebuildable projections", async () => {
  const { service, store } = fixture();
  await service.ingest({
    event: { source_id: source.id, event_id: "event-1", object_id: "item-1", kind: "created", observed_at: "2030-02-01T09:00:00.000Z", receipt: {} },
    raw: { id: "item-1", name: "Prepare brief", columns: { status: "active" } },
  });
  await service.ingest({
    event: { source_id: source.id, event_id: "event-2", object_id: "item-1", kind: "updated", observed_at: "2030-02-01T09:30:00.000Z", receipt: {} },
    raw: { id: "item-1", name: "Prepare brief", columns: { status: "closed" } },
  });
  assert.equal(store.objectVersions.size, 2);
  assert.equal(store.projectionRows.size, 0);
});

test("complete snapshots reconcile provider deletion under a durable lease", async () => {
  const { registry, store } = fixture();
  const common = {
    instanceId: "fixture-instance",
    sourceId: source.id,
    leaseOwner: "worker-1",
    leaseExpiresAt: "2030-02-01T10:05:00.000Z",
    registry,
    store,
  };
  await reconcileRecordSnapshot({
    ...common,
    runId: "run-1",
    leaseToken: "lease-1",
    observedAt: "2030-02-01T10:00:00.000Z",
    objects: [
      { id: "item-1", name: "First", columns: { status: "active" } },
      { id: "item-2", name: "Second", columns: { status: "active" } },
    ],
    watermark: "page-1",
  });
  const second = await reconcileRecordSnapshot({
    ...common,
    runId: "run-2",
    leaseToken: "lease-2",
    observedAt: "2030-02-01T10:10:00.000Z",
    leaseExpiresAt: "2030-02-01T10:15:00.000Z",
    objects: [{ id: "item-1", name: "First", columns: { status: "active" } }],
    watermark: "page-2",
  });
  assert.equal(second.missing_from_provider, 1);
  assert.equal((await store.getCurrentObjectVersion("fixture-instance", source.id, "item-2"))?.deleted, true);
  assert.equal(store.projectionRows.size, 1);
  assert.equal(store.syncLeases.size, 0);
  assert.equal(store.syncReceipts.length, 2);
  assert.equal(await store.getWatermark("fixture-instance", source.id), "page-2");
});

test("synchronization leases fail closed for an active owner", async () => {
  const { store } = fixture();
  assert.equal(await store.claimSyncLease({ instanceId: "fixture-instance", sourceId: source.id, owner: "worker-1", token: "lease-1", now: "2030-02-01T10:00:00.000Z", expiresAt: "2030-02-01T10:05:00.000Z" }), true);
  assert.equal(await store.claimSyncLease({ instanceId: "fixture-instance", sourceId: source.id, owner: "worker-2", token: "lease-2", now: "2030-02-01T10:01:00.000Z", expiresAt: "2030-02-01T10:06:00.000Z" }), false);
  assert.equal(await store.releaseSyncLease({ instanceId: "fixture-instance", sourceId: source.id, token: "wrong" }), false);
  assert.equal(await store.releaseSyncLease({ instanceId: "fixture-instance", sourceId: source.id, token: "lease-1" }), true);
});

test("the additive records schema contains durable deduplication, projection, access, and reconciliation tables", () => {
  const sql = readFileSync(new URL("../../state-postgres/records-schema.sql", import.meta.url), "utf8");
  for (const table of ["source_events", "object_versions", "current_objects", "projection_rows", "access_decisions", "sync_receipts", "source_watermarks", "sync_leases", "durable_timers", "connector_echo_receipts", "callback_replay_claims"]) {
    assert.match(sql, new RegExp(`create table if not exists companyos_records\\.${table}`));
  }
  assert.match(sql, /primary key \(instance_id, source_id, event_id\)/);
  assert.match(sql, /primary key \(instance_id, projection_id, record_id\)/);
  assert.doesNotMatch(sql, /api[_-]?key|password|database_url/i);
  const store = readFileSync(new URL("../../state-postgres/records-store.ts", import.meta.url), "utf8");
  assert.match(store, /applyProjectionMutationIfCurrent/);
  assert.match(store, /with expected_current as materialized/);
  assert.match(store, /for update/);
});

test("unchanged polls retain scan evidence and repair projections without new change events", async () => {
  const { registry, store } = fixture();
  const raw = { id: "item-1", name: "Stable", columns: { status: "active" } };
  const sync = (runId: string, observedAt: string) => synchronizeRecordSnapshot({
    instanceId: "fixture-instance", source, registry, store, runId, leaseOwner: "test", leaseToken: runId,
    leaseExpiresAt: "2030-02-01T11:00:00.000Z", inventory: {
      complete: true, observed_at: observedAt, scan_started_at: observedAt, objects: [raw], watermark: runId,
      receipt: { inventory_digest: "stable" },
    },
  });
  await sync("first", "2030-02-01T10:00:00.000Z");
  store.projectionRows.clear(); // An interrupted/removed projection still needs repair.
  const second = await sync("second", "2030-02-01T10:01:00.000Z");
  assert.equal(store.sourceEvents.size, 1);
  assert.equal(store.objectVersions.size, 1);
  assert.equal(store.projectionRows.size, 1);
  assert.equal(second.unchanged, 1);
  assert.equal(second.inserted, 0);
  assert.equal(second.scan_version_ids!.length, 1);
  assert.equal(second.completed_at, "2030-02-01T10:01:00.000Z");
  assert.equal(store.syncReceipts.length, 2);
  assert.equal(await store.getWatermark("fixture-instance", source.id), "second");
  await reconcileRecordSnapshot({ instanceId: "fixture-instance", sourceId: source.id, registry, store,
    runId: "reconcile-stable", leaseOwner: "test", leaseToken: "reconcile-stable", observedAt: "2030-02-01T10:02:00.000Z",
    leaseExpiresAt: "2030-02-01T11:00:00.000Z", objects: [raw] });
  assert.equal(store.sourceEvents.size, 1);
  raw.name = "Changed";
  await sync("third", "2030-02-01T10:03:00.000Z");
  assert.equal(store.sourceEvents.size, 2);
  assert.equal(store.objectVersions.size, 2);
});

test("an unchanged inventory is read and refreshed in bounded batches, and only changed objects take the single-object path", async () => {
  class CountingStore extends InMemoryCompanyRecordsStore {
    singleReads = 0;
    lists = 0;
    batches: number[] = [];
    firstBatch: string[] = [];
    override async getCurrentObjectVersion(instanceId: string, sourceId: string, objectId: string) {
      this.singleReads += 1;
      return super.getCurrentObjectVersion(instanceId, sourceId, objectId);
    }
    override async listCurrentObjectDigests(instanceId: string, sourceId: string) {
      this.lists += 1;
      return super.listCurrentObjectDigests(instanceId, sourceId);
    }
    override async applyProjectionMutationsIfCurrent(args: Parameters<InMemoryCompanyRecordsStore["applyProjectionMutationsIfCurrent"]>[0]) {
      if (!this.batches.length) this.firstBatch = args.mutations.slice(0, 3).map((mutation) => mutation.objectId);
      this.batches.push(args.mutations.length);
      return super.applyProjectionMutationsIfCurrent(args);
    }
  }
  const { registry } = fixture();
  const store = new CountingStore();
  const raw = (index: number, name = `Item ${index}`) => ({ id: `item-${String(index).padStart(3, "0")}`, name, columns: { status: "active" } });
  const synchronize = (run: string, observedAt: string, objects: ReturnType<typeof raw>[]) => synchronizeRecordSnapshot({
    instanceId: "fixture-instance", source, registry, store, runId: run, leaseOwner: "worker", leaseToken: run,
    leaseExpiresAt: "2030-02-01T12:00:00.000Z",
    inventory: { complete: true, observed_at: observedAt, objects, watermark: run, receipt: { inventory_digest: run } },
  });
  const objects = Array.from({ length: 450 }, (_, index) => raw(index));
  await synchronize("sync-1", "2030-02-01T10:00:00.000Z", objects);
  assert.equal(store.sourceEvents.size, 450);
  store.lists = 0; store.batches = [];

  const unchanged = await synchronize("sync-2", "2030-02-01T10:15:00.000Z", objects);
  assert.equal(unchanged.unchanged, 450); assert.equal(unchanged.inserted, 0);
  assert.equal(store.singleReads, 0); assert.equal(store.lists, 1);
  assert.deepEqual(store.batches, [90, 90, 90, 90, 90]);
  assert.deepEqual(store.firstBatch, ["item-000", "item-005", "item-010"], "neighbouring rows are spread over the batches");
  assert.equal(store.sourceEvents.size, 450, "unchanged objects are not change events");
  assert.ok([...store.projectionRows.values()].every((row) => row.projected_at === "2030-02-01T10:15:00.000Z"), "freshness evidence still advances");

  const changed = await synchronize("sync-3", "2030-02-01T10:30:00.000Z", [raw(0, "Renamed"), ...objects.slice(1)]);
  assert.equal(changed.inserted, 1); assert.equal(changed.unchanged, 449);
  assert.equal(store.sourceEvents.size, 451);
  assert.equal([...store.projectionRows.values()].filter((row) => row.values.title === "Renamed").length, 1);
});

test("a newer concurrent event survives the batched refresh of an older unchanged observation", async () => {
  class InterleavingStore extends InMemoryCompanyRecordsStore {
    beforeBatch?: () => Promise<unknown>;
    override async applyProjectionMutationsIfCurrent(args: Parameters<InMemoryCompanyRecordsStore["applyProjectionMutationsIfCurrent"]>[0]) {
      const callback = this.beforeBatch; this.beforeBatch = undefined; await callback?.();
      return super.applyProjectionMutationsIfCurrent(args);
    }
  }
  const { registry } = fixture();
  const store = new InterleavingStore();
  const args = (run: string, observedAt: string) => ({ instanceId: "fixture-instance", source, registry, store, runId: run, leaseOwner: "worker", leaseToken: run,
    leaseExpiresAt: "2030-02-01T12:00:00.000Z", inventory: { complete: true as const, observed_at: observedAt, watermark: run, receipt: { inventory_digest: run },
      objects: [{ id: "item-1", name: "Old title", columns: { status: "active" } }] } });
  await synchronizeRecordSnapshot(args("sync-1", "2030-02-01T09:00:00.000Z"));
  const service = new CompanyRecordsService({ instanceId: "fixture-instance", registry, store, now: () => new Date("2030-02-01T09:30:00.000Z") });
  store.beforeBatch = () => service.ingest({ event: { source_id: source.id, event_id: "newer-event", object_id: "item-1", kind: "updated",
    observed_at: "2030-02-01T09:30:00.000Z", receipt: { delivery: "fixture" } }, raw: { id: "item-1", name: "Newer title", columns: { status: "active" } } });
  await synchronizeRecordSnapshot(args("sync-2", "2030-02-01T09:15:00.000Z"));
  assert.equal([...store.projectionRows.values()][0]?.values.title, "Newer title");
});

test("an unchanged reconciliation uses the same batched refresh and reports every repaired projection", async () => {
  class CountingStore extends InMemoryCompanyRecordsStore {
    singleReads = 0;
    override async getCurrentObjectVersion(instanceId: string, sourceId: string, objectId: string) {
      this.singleReads += 1;
      return super.getCurrentObjectVersion(instanceId, sourceId, objectId);
    }
  }
  const { registry } = fixture();
  const store = new CountingStore();
  const objects = Array.from({ length: 30 }, (_, index) => ({ id: `item-${index}`, name: `Item ${index}`, columns: { status: "active" } }));
  const reconcile = (runId: string, observedAt: string) => reconcileRecordSnapshot({ instanceId: "fixture-instance", sourceId: source.id, runId,
    leaseOwner: "worker", leaseToken: runId, observedAt, leaseExpiresAt: "2030-02-01T12:00:00.000Z", objects, watermark: runId, registry, store });
  await reconcile("reconcile-1", "2030-02-01T10:00:00.000Z");
  store.projectionRows.clear();
  const repaired = await reconcile("reconcile-2", "2030-02-01T10:15:00.000Z");
  assert.equal(repaired.unchanged, 30); assert.equal(repaired.repaired_projections, 30); assert.equal(repaired.deleted, 0);
  assert.equal(store.projectionRows.size, 30); assert.equal(store.sourceEvents.size, 30); assert.equal(store.singleReads, 0);
});
