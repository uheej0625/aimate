const value = (item) => (item == null ? "unknown" : Number(item.toFixed(2)));
const ratio = (item) =>
  item.value == null
    ? "unknown"
    : `${value(item.value * 100)}% (${item.numerator}/${item.denominator})`;
export function formatMetrics(report) {
  const lines = [
    `운영 지표: ${report.window.since} ~ ${report.window.until} (시작 포함, 끝 제외)`,
    `범위: 캐릭터=${report.scope.character ?? "전체"}, 채널(DB id)=${report.scope.channel ?? "전체"}`,
    `조회 ${report.scan.scanned}건${report.scan.truncated ? " — 최대 조회 제한 도달: 부분 보고서" : ""}${report.scan.empty ? " — 기록 없는 구간" : ""}`,
    "시간(ms): API 시간은 DECISION 성공 호출만. 생성→출력/완료는 준비·도구·전송 등을 포함하며 사용자 입력부터의 지연이 아닙니다.",
    "FAILED/CANCELLED는 생성 상태입니다. API 성공과 행동 적용·메시지 전달 성공은 다릅니다. unknown은 0이 아닙니다.",
    "토큰은 알려진 합계(전체 사용량이 아님), 실제 통화 비용은 unknown입니다.",
  ];
  function append(types) {
    for (const [type, data] of Object.entries(types)) {
      lines.push(
        `${type}: ${data.count}건, 상태=${JSON.stringify(data.statuses)}, API 성공=${data.api.succeeded}, API 결과 unknown=${data.api.unknown}, 철회=${data.withdrawn}`,
      );
      for (const [name, stats] of Object.entries(data.duration)) {
        lines.push(
          `  ${name}: 평균=${value(stats.average)}, p50=${value(stats.p50)}, p95=${value(stats.p95)}, 표본=${stats.samples}, 미측정=${stats.missing}`,
        );
      }
      lines.push(
        `  시작 복구=${data.recovery.count}, 복구 사유=${JSON.stringify(data.recovery.reasons)}, 복구 전 상태=${JSON.stringify(data.recovery.previousStatuses)}`,
      );
      lines.push(
        `  토큰: 완전=${data.tokens.complete}, 부분=${data.tokens.partial}, 누락=${data.tokens.missing}; ${Object.entries(
          data.tokens.fields,
        )
          .map(
            ([key, field]) =>
              `${key}=${value(field.knownSum)} (알려진 ${field.knownRecords}, 누락 ${field.missingRecords})`,
          )
          .join(", ")}`,
      );
      if (data.decision) {
        const d = data.decision;
        lines.push(
          `  판단 적용=${d.applied}, 미적용=${d.notApplied}, 적용 unknown=${d.unknownApplication}; 사유=${JSON.stringify(d.reasons)}`,
          `  행동=${JSON.stringify(d.actions)}, 적용 행동=${JSON.stringify(d.appliedActions)}`,
          `  재평가 비율=${ratio(d.recheckRatio)}, API 성공 중 폐기 비율=${ratio(d.discardRatio)}`,
        );
      }
    }
  }
  append(report.types);
  for (const group of report.groups) {
    lines.push(`캐릭터=${group.character}, 채널(DB id)=${group.channel}`);
    append(group.types);
  }
  return lines.join("\n");
}
