import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import type { DurableInferenceAccounting } from "@t3tools/contracts";
import {
  aggregateDurableUsageRecords,
  normalizeTurnUsageRecord,
  type DurableInferenceUsageRecord,
} from "./durableUsageAccounting.ts";

type ProviderTurnUsageRow = {
  readonly provider_turn_id: string;
  readonly thread_id: string;
  readonly provider_thread_id: string | null;
  readonly started_at: string | null;
  readonly completed_at: string | null;
  readonly payload_json: string;
  readonly provider_name: string | null;
  readonly provider_instance_id: string | null;
  readonly runtime_mode: string | null;
};

function parsePayload(payloadJson: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(payloadJson) as unknown;
    return typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function recordTimestamp(record: DurableInferenceUsageRecord): number | null {
  const raw = record.recordedAt;
  if (!raw) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

function startOfUtcDayMs(nowMs: number): number {
  return Math.floor(nowMs / 86_400_000) * 86_400_000;
}

function withinWindow(
  record: DurableInferenceUsageRecord,
  startMs: number,
  endMs: number,
): boolean {
  const ts = recordTimestamp(record);
  if (ts === null) return false;
  return ts >= startMs && ts <= endMs;
}

function makeWindow(records: ReadonlyArray<DurableInferenceUsageRecord>) {
  const toTotals = (rs: ReadonlyArray<DurableInferenceUsageRecord>) => {
    const t = aggregateDurableUsageRecords(rs);
    return {
      inputTokens: t.inputTokens,
      outputTokens: t.outputTokens,
      totalTokens: t.totalTokens,
      estimatedCostUsd: t.estimatedCostUsd,
      actualReportedCostUsd: t.actualReportedCostUsd,
      recordCount: t.recordCount,
      hasEstimatedCost: t.hasEstimatedCost,
      hasActualReportedCost: t.hasActualReportedCost,
      hasUnknownPricing: t.hasUnknownPricing,
      incompleteRecords: rs.filter((r) => r.usageStatus !== "complete").length,
    };
  };
  const breakdown = (keyOf: (record: DurableInferenceUsageRecord) => string) => {
    const groups = new Map<string, DurableInferenceUsageRecord[]>();
    for (const record of records) {
      const key = keyOf(record);
      const group = groups.get(key) ?? [];
      group.push(record);
      groups.set(key, group);
    }
    return [...groups.entries()]
      .map(([key, group]) => ({ key, ...toTotals(group) }))
      .sort((a, b) => b.estimatedCostUsd - a.estimatedCostUsd || b.totalTokens - a.totalTokens);
  };

  const classifyExecutionMode = (
    runtimeMode: string | null,
  ): "normal" | "persistent" | "native-goal" | "unknown" => {
    if (runtimeMode === "persistent") return "persistent";
    if (runtimeMode === "approval-required" || runtimeMode === "full-access") return "normal";
    if (runtimeMode === "native-goal") return "native-goal";
    return "unknown";
  };
  const persistent = records.filter((r) => classifyExecutionMode(r.runtimeMode) === "persistent");
  const normal = records.filter((r) => classifyExecutionMode(r.runtimeMode) === "normal");
  const nativeGoal = records.filter((r) => classifyExecutionMode(r.runtimeMode) === "native-goal");
  const unknown = records.filter((r) => classifyExecutionMode(r.runtimeMode) === "unknown");

  return {
    totals: toTotals(records),
    byProvider: breakdown((r) => r.providerName ?? "unknown"),
    byModel: breakdown((r) => r.model ?? r.pricingModel ?? "unknown"),
    byAccount: breakdown((r) => r.accountKey ?? "unknown"),
    byEnvironment: breakdown((r) => r.environmentId ?? "unknown"),
    byConversation: breakdown((r) => r.threadId),
    persistentMode: {
      persistent: toTotals(persistent),
      normal: toTotals(normal),
      nativeGoal: toTotals(nativeGoal),
      unknown: toTotals(unknown),
    },
  };
}

export const readDurableInferenceAccounting = Effect.fn(
  "UsageService.readDurableInferenceAccounting",
)(function* (input: {
  readonly timeZone: string;
  readonly nowMs?: number;
  readonly modeFilter?: "normal" | "persistent" | "native-goal" | "unknown";
}) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<ProviderTurnUsageRow>`
    SELECT
      pt.provider_turn_id,
      pt.thread_id,
      pt.provider_thread_id,
      pt.started_at,
      pt.completed_at,
      pt.payload_json,
      pth.provider AS provider_name,
      json_extract(pth.payload_json, '$.providerInstanceId') AS provider_instance_id,
      json_extract(t.payload_json, '$.runtimeMode') AS runtime_mode
    FROM orchestration_v2_projection_provider_turns pt
    LEFT JOIN orchestration_v2_projection_provider_threads pth
      ON pth.provider_thread_id = pt.provider_thread_id
    LEFT JOIN orchestration_v2_projection_threads t
      ON t.thread_id = pt.thread_id
    WHERE json_extract(pt.payload_json, '$.tokenUsage') IS NOT NULL
  `;

  const records: DurableInferenceUsageRecord[] = [];
  for (const row of rows) {
    const payload = parsePayload(row.payload_json);
    const tokenUsage = payload?.["tokenUsage"] as Record<string, unknown> | undefined;
    if (!tokenUsage || typeof tokenUsage !== "object") continue;
    const usage = tokenUsage as unknown as import("@t3tools/contracts").TurnTokenUsage;
    const model =
      asString(payload?.["model"]) ??
      asString((usage as unknown as { pricingModel?: unknown }).pricingModel) ??
      (Array.isArray(usage.models) ? asString(usage.models[0]) : null);
    const recordedAt =
      asString((usage as unknown as { updatedAt?: unknown }).updatedAt) ??
      asString(row.completed_at) ??
      asString(row.started_at);
    const runtimeMode = asString(row.runtime_mode);
    const record = normalizeTurnUsageRecord({
      inferenceId: row.provider_turn_id,
      threadId: row.thread_id,
      providerThreadId: row.provider_thread_id ?? null,
      providerName: asString(row.provider_name),
      model,
      environmentId: null,
      accountKey: asString(row.provider_instance_id),
      persistentModeSessionId: runtimeMode === "persistent" ? asString(row.thread_id) : null,
      runtimeMode,
      turnTokenUsage: usage,
      recordedAt,
    });
    if (record) records.push(record);
  }

  void input.timeZone; // period windows use UTC day boundaries for deterministic server-side accounting
  const nowMs = input.nowMs ?? Number(yield* Clock.currentTimeMillis);
  const endMs = nowMs;
  const todayStart = startOfUtcDayMs(nowMs);
  const last7Start = todayStart - 6 * 24 * 60 * 60 * 1000;
  const last30Start = todayStart - 29 * 24 * 60 * 60 * 1000;

  const classify = (runtimeMode: string | null): "normal" | "persistent" | "native-goal" | "unknown" => {
    if (runtimeMode === "persistent") return "persistent";
    if (runtimeMode === "approval-required" || runtimeMode === "full-access") return "normal";
    if (runtimeMode === "native-goal") return "native-goal";
    return "unknown";
  };
  const filteredRecords =
    input.modeFilter === undefined
      ? records
      : records.filter((r) => classify(r.runtimeMode) === input.modeFilter);

  const today = filteredRecords.filter((r) => withinWindow(r, todayStart, endMs));
  const last7Days = filteredRecords.filter((r) => withinWindow(r, last7Start, endMs));
  const last30Days = filteredRecords.filter((r) => withinWindow(r, last30Start, endMs));

  const unique = new Set<string>();
  for (const r of filteredRecords) unique.add(r.inferenceId);

  return {
    source: "projection_provider_turns" as const,
    windows: {
      today: makeWindow(today),
      last7Days: makeWindow(last7Days),
      last30Days: makeWindow(last30Days),
      allTime: makeWindow(filteredRecords),
    },
    dataCompleteness: {
      totalRecords: unique.size,
      recordsWithEstimatedCost: filteredRecords.filter((r) => r.estimatedCostUsd !== null).length,
      recordsWithActualReportedCost: filteredRecords.filter((r) => r.actualReportedCostUsd !== null).length,
      recordsWithUnknownCost: filteredRecords.filter(
        (r) => r.estimatedCostUsd === null && r.actualReportedCostUsd === null,
      ).length,
      recordsWithIncompleteUsage: filteredRecords.filter((r) => r.usageStatus !== "complete").length,
      pricingSnapshotRecords: filteredRecords.filter(
        (r) => typeof r.pricingVersion === "string" && r.pricingVersion.length > 0,
      ).length,
    },
  } satisfies DurableInferenceAccounting;
});
