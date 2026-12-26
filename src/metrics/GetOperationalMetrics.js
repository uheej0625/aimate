const TYPES = ["CHAT", "IMAGE", "DECISION"];
const ACTIONS = ["respond", "wait", "ignore", "keep", "restart", "stop"];
const REASONS = [
  "new_input",
  "assistant_changed",
  "cancelled",
  "channel_disabled",
  "apply_failed",
  "failed",
  "timeout",
  "shutdown",
];
const TOKEN_KEYS = ["inputTokens", "outputTokens", "totalTokens"];
const parse = (value) => {
  if (typeof value !== "string") return value ?? null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
};
const number = (value) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
const token = (value) =>
  number(typeof value === "object" && value !== null ? value.total : value);
const time = (value) =>
  value == null
    ? null
    : number(typeof value === "number" ? value : Date.parse(value));
const ratio = (numerator, denominator) => ({
  numerator,
  denominator,
  value: denominator ? numerator / denominator : null,
});
const increment = (counts, key) => {
  counts[key] = (counts[key] ?? 0) + 1;
};

function bucket() {
  return {
    count: 0,
    statuses: {},
    api: { succeeded: 0, unknown: 0 },
    withdrawn: 0,
    recovery: { count: 0, reasons: {}, previousStatuses: {} },
    duration: {
      apiMs: [],
      generationToOutputMs: [],
      generationToCompletionMs: [],
      decisionFailureElapsedMs: [],
    },
    tokens: {
      complete: 0,
      partial: 0,
      missing: 0,
      fields: Object.fromEntries(
        TOKEN_KEYS.map((key) => [
          key,
          { knownSum: null, knownRecords: 0, missingRecords: 0 },
        ]),
      ),
    },
    decision: {
      applied: 0,
      notApplied: 0,
      unknownApplication: 0,
      successfulDiscarded: 0,
      reasons: {},
      actions: {},
      appliedActions: {},
      rechecks: 0,
      knownRecheck: 0,
    },
  };
}

function usages(response, metadata, type) {
  if (type === "DECISION" && metadata?.usage) return [metadata.usage];
  const responses = Array.isArray(response) ? response : [response];
  return responses.map((item) => {
    if (item?.totalUsage) return item.totalUsage;
    // Step usage is additive; result.usage is only the final step in CHAT.
    if (type === "CHAT" && item?.steps?.length) {
      return Object.fromEntries(
        TOKEN_KEYS.map((key) => {
          const values = item.steps.map((step) => token(step?.usage?.[key]));
          return [
            key,
            values.every((value) => value !== null)
              ? values.reduce((a, b) => a + b, 0)
              : null,
          ];
        }),
      );
    }
    return item?.usage;
  });
}

function add(bucket, row) {
  bucket.count++;
  increment(
    bucket.statuses,
    [
      "PENDING",
      "PROCESSING",
      "GENERATED",
      "COMPLETED",
      "CANCELLED",
      "FAILED",
    ].includes(row.status)
      ? row.status
      : "UNKNOWN",
  );
  if (row.discardedAt != null) bucket.withdrawn++;
  const metadata = parse(row.metadata);
  if (metadata?.recovery && typeof metadata.recovery === "object") {
    bucket.recovery.count++;
    increment(
      bucket.recovery.reasons,
      metadata.recovery.reason === "startup_interrupted"
        ? "startup_interrupted"
        : "unknown",
    );
    increment(
      bucket.recovery.previousStatuses,
      ["PENDING", "PROCESSING", "GENERATED"].includes(
        metadata.recovery.previousStatus,
      )
        ? metadata.recovery.previousStatus
        : "unknown",
    );
  }
  const response = parse(row.apiResponse);
  // CHAT can finish the API and then fail/cancel while delivering its output.
  const apiSucceeded =
    row.type === "DECISION" || row.type === "IMAGE"
      ? row.status === "COMPLETED"
      : ["GENERATED", "COMPLETED"].includes(row.status) ||
        Boolean(
          response &&
            (Array.isArray(response)
              ? response.some((item) => item?.finishReason)
              : response.finishReason),
        );
  bucket.api[apiSucceeded ? "succeeded" : "unknown"]++;
  const createdAt = time(row.createdAt);
  for (const [field, target] of [
    ["generatedAt", "generationToOutputMs"],
    ["completedAt", "generationToCompletionMs"],
  ]) {
    const end = time(metadata?.timings?.[field]);
    if (createdAt !== null && end !== null && end >= createdAt)
      bucket.duration[target].push(end - createdAt);
  }
  if (row.type === "DECISION" && number(metadata?.durationMs) !== null) {
    bucket.duration[apiSucceeded ? "apiMs" : "decisionFailureElapsedMs"].push(
      metadata.durationMs,
    );
  }
  const usage = usages(response, metadata, row.type);
  let known = 0;
  for (const key of TOKEN_KEYS) {
    const values = usage.map((item) => token(item?.[key]));
    const field = bucket.tokens.fields[key];
    if (values.length && values.every((value) => value !== null)) {
      known++;
      field.knownRecords++;
      field.knownSum =
        (field.knownSum ?? 0) + values.reduce((a, b) => a + b, 0);
    } else field.missingRecords++;
  }
  bucket.tokens[known === 3 ? "complete" : known ? "partial" : "missing"]++;
  if (row.type !== "DECISION") return;
  const decision = bucket.decision;
  const applied = metadata?.application?.applied;
  decision[
    applied === true
      ? "applied"
      : applied === false
        ? "notApplied"
        : "unknownApplication"
  ]++;
  if (apiSucceeded && applied === false) decision.successfulDiscarded++;
  if (applied === false) {
    const reason = metadata?.application?.reason;
    increment(decision.reasons, REASONS.includes(reason) ? reason : "unknown");
  }
  const action = parse(row.output)?.action;
  increment(decision.actions, ACTIONS.includes(action) ? action : "unknown");
  if (applied === true)
    increment(
      decision.appliedActions,
      ACTIONS.includes(action) ? action : "unknown",
    );
  const recheck = number(parse(row.input)?.state?.recheckCount);
  if (recheck !== null) {
    decision.knownRecheck++;
    if (recheck > 0) decision.rechecks++;
  }
}

function finish(bucket, type) {
  const duration = Object.fromEntries(
    Object.entries(bucket.duration).map(([key, values]) => {
      values.sort((a, b) => a - b);
      return [
        key,
        {
          samples: values.length,
          missing: bucket.count - values.length,
          average: values.length
            ? values.reduce((a, b) => a + b, 0) / values.length
            : null,
          p50: values.length
            ? values[Math.ceil(values.length * 0.5) - 1]
            : null,
          p95: values.length
            ? values[Math.ceil(values.length * 0.95) - 1]
            : null,
        },
      ];
    }),
  );
  const { decision, ...rest } = bucket;
  return {
    ...rest,
    duration,
    ...(type === "DECISION"
      ? {
          decision: {
            ...decision,
            recheckRatio: ratio(decision.rechecks, decision.knownRecheck),
            discardRatio: ratio(
              decision.successfulDiscarded,
              bucket.api.succeeded,
            ),
          },
        }
      : {}),
  };
}

export async function getOperationalMetrics(
  repository,
  { since, until, character, channel, pageSize = 500, maxRecords = 100000 },
) {
  if (
    !(since instanceof Date) ||
    !(until instanceof Date) ||
    !Number.isFinite(since.getTime()) ||
    !Number.isFinite(until.getTime()) ||
    since >= until
  )
    throw new Error("Invalid time window");
  if (
    ![pageSize, maxRecords].every(
      (value) => Number.isSafeInteger(value) && value > 0,
    ) ||
    pageSize > 1000 ||
    maxRecords > 1000000
  )
    throw new Error("Invalid scan limits");
  const total = Object.fromEntries(TYPES.map((type) => [type, bucket()]));
  const groups = new Map();
  let scanned = 0,
    afterId = 0,
    truncated = false;
  while (true) {
    const rows = await repository.page({
      since,
      until,
      character,
      channel,
      afterId,
      limit: Math.min(pageSize, maxRecords - scanned + 1),
    });
    if (!rows.length) break;
    for (const row of rows) {
      if (scanned === maxRecords) {
        truncated = true;
        break;
      }
      scanned++;
      afterId = row.id;
      if (!TYPES.includes(row.type)) continue;
      add(total[row.type], row);
      const key = JSON.stringify([row.characterId, row.channelId]);
      if (!groups.has(key))
        groups.set(key, {
          character: row.characterId,
          channel: row.channelId,
          types: Object.fromEntries(TYPES.map((type) => [type, bucket()])),
        });
      add(groups.get(key).types[row.type], row);
    }
    if (truncated) break;
  }
  const finishTypes = (types) =>
    Object.fromEntries(TYPES.map((type) => [type, finish(types[type], type)]));
  return {
    window: {
      since: since.toISOString(),
      until: until.toISOString(),
      basis: "createdAt [since, until)",
    },
    scope: { character: character ?? null, channel: channel ?? null },
    scan: { scanned, maxRecords, truncated, empty: scanned === 0 },
    currencyCost: null,
    types: finishTypes(total),
    groups: [...groups.values()].map((group) => ({
      ...group,
      types: finishTypes(group.types),
    })),
  };
}
