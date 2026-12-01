#!/usr/bin/env node
import { parseArgs } from "node:util";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadEnv } from "../src/config/env.js";
import { OperationalMetricsRepository } from "../src/metrics/OperationalMetricsRepository.js";
import { getOperationalMetrics } from "../src/metrics/GetOperationalMetrics.js";
import { formatMetrics } from "../src/metrics/format.js";

const HELP = `사용법: node scripts/metrics.js [--hours 24] [--character seoa] [--channel DB_ID] [--json]
  --database PATH   로컬 SQLite 파일 (생략: DATABASE_URL, prisma/ 기준 file: URL)
  --max-records N   최대 조회 건수 (기본 100000, 최대 1000000; 초과 시 부분 보고서)
  --help            도움말
읽기 전용. createdAt 기준 최근 시간 구간. 통화 비용은 계산하지 않습니다.`;
let database;
try {
  const { values } = parseArgs({
    options: {
      hours: { type: "string", default: "24" },
      character: { type: "string" },
      channel: { type: "string" },
      json: { type: "boolean" },
      database: { type: "string" },
      "max-records": { type: "string", default: "100000" },
      help: { type: "boolean" },
    },
  });
  if (values.help) console.log(HELP);
  else {
    const hours = Number(values.hours),
      maxRecords = Number(values["max-records"]);
    if (
      !Number.isFinite(hours) ||
      hours <= 0 ||
      hours > 24 * 366 ||
      !Number.isSafeInteger(maxRecords) ||
      maxRecords <= 0 ||
      maxRecords > 1000000 ||
      values.character === "" ||
      values.channel === ""
    )
      throw new Error("Invalid options");
    loadEnv();
    const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    let filename = values.database;
    if (!filename) {
      const url = process.env.DATABASE_URL;
      if (!url?.startsWith("file:") || url.includes("?") || url.includes("#"))
        throw new Error("Invalid local database");
      filename = resolve(projectRoot, "prisma", url.slice(5));
    }
    const { DatabaseSync } = await import("node:sqlite");
    database = new DatabaseSync(resolve(filename), { readOnly: true });
    database.exec("PRAGMA query_only = ON");
    database.exec("PRAGMA busy_timeout = 3000");
    const until = new Date();
    // One read transaction provides a consistent snapshot across all pages.
    database.exec("BEGIN");
    const report = await getOperationalMetrics(
      new OperationalMetricsRepository(database),
      {
        since: new Date(until.getTime() - hours * 3600000),
        until,
        character: values.character,
        channel: values.channel,
        maxRecords,
      },
    );
    database.exec("ROLLBACK");
    console.log(
      values.json ? JSON.stringify(report, null, 2) : formatMetrics(report),
    );
  }
} catch {
  // Driver errors may contain private paths, SQL or connection strings.
  console.error(
    "운영 지표 조회 실패: 옵션, 로컬 DB 경로·읽기 권한·스키마 및 Node.js(node:sqlite 지원)를 확인하세요. --help",
  );
  process.exitCode = 1;
} finally {
  database?.close();
}
