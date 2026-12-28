// 테스트 전용: registerEvidence의 anchor/entries 분류 결과를 검증하기 위한 어서션 헬퍼
const MAX_MATCHING_RECORDS = 8;

function matchingEvidenceEntries(evidence, quote) {
  return evidence.entries.filter(
    (entry) =>
      entry.text.includes(quote) &&
      (quote.length >= 8 || quote === entry.text.trim()),
  );
}

function matchingEvidenceEntry(evidence, quote, recordIndex) {
  const entries = matchingEvidenceEntries(evidence, quote).filter(
    (entry) => recordIndex === undefined || entry.record?.index === recordIndex,
  );
  // 동일 실행의 전체 출력과 오류 줄은 같은 관찰로 취급한다.
  const identities = new Set(
    entries.map((entry) =>
      JSON.stringify([
        entry.kind,
        entry.file,
        entry.line,
        entry.column,
        entry.cellIndex,
        entry.executionId,
        entry.executionAt,
        entry.diagnosticId,
        entry.record?.index,
      ]),
    ),
  );
  if (identities.size > 1) {
    // 동일 스냅샷(S1)에서 트레이스백과 소스 본문에 같은 코드 줄이 함께 나타나는 경우는 모호한 인용으로 거부하지 않는다.
    if (
      evidence.source === "snapshot" &&
      entries.every(
        (entry) =>
          !entry.anchor &&
          (entry.kind === "source" || entry.kind === "terminal"),
      )
    ) {
      const sourceFiles = new Set(
        entries
          .filter((entry) => entry.kind === "source")
          .map((entry) => entry.file),
      );
      const terminalIds = new Set(
        entries
          .filter((entry) => entry.kind === "terminal")
          .map(
            (entry) => `${entry.executionId ?? ""}:${entry.executionAt ?? ""}`,
          ),
      );
      if (sourceFiles.size === 1 && terminalIds.size === 1) {
        return entries.find((entry) => entry.kind === "source");
      }
    }
    return undefined;
  }
  return entries.find((entry) => entry.anchor) ?? entries[0];
}

// 같은 값이 여러 객체에 있으면 첫 번째 객체에 임의로 귀속하지 않는다.
function matchingRecords(evidence, quote, recordIndex) {
  const records = new Map();
  for (const entry of matchingEvidenceEntries(evidence, quote)) {
    if (
      !entry.record ||
      (recordIndex !== undefined && entry.record.index !== recordIndex)
    )
      continue;
    const { index, kind, fields, limited } = entry.record;
    if (!records.has(index))
      records.set(index, { index, kind, fields, limited, matchedFields: [] });
    const match = records.get(index);
    if (!match.matchedFields.includes(entry.field))
      match.matchedFields.push(entry.field);
  }
  return [...records.values()];
}

// 인용된 필드와 동일 관측의 제한된 문맥만 검증기에 전달한다.

export function buildVerificationEvidence(references, registry) {
  return references.map((reference) => {
    const evidence = registry[reference.id];
    const entry = matchingEvidenceEntry(
      evidence,
      reference.quote,
      reference.recordIndex,
    );
    const {
      text,
      anchor,
      executionOutput,
      executionOffset,
      limitations,
      record,
      ...metadata
    } = entry;
    const records = matchingRecords(
      evidence,
      reference.quote,
      reference.recordIndex,
    );
    const recordMatches = records.slice(0, MAX_MATCHING_RECORDS);
    const contextText = executionOutput ?? text;
    const quoteOffset = (executionOffset ?? 0) + text.indexOf(reference.quote);
    const start = Math.max(0, quoteOffset - 1800);
    const end = Math.min(
      contextText.length,
      quoteOffset + reference.quote.length + 1800,
    );
    const excerpt = contextText.slice(start, end);
    // 멀리 떨어진 복구 결과는 같은 실행의 제한된 후반부에서 보존한다.

    const tailStart = Math.max(end, contextText.length - 1800);
    const executionTail =
      executionOutput && end < contextText.length
        ? {
            text: contextText.slice(tailStart),
            gapBeforeTail: tailStart > end,
          }
        : null;
    const declaredLimits = { ...evidence.limitations, ...limitations };
    for (const [key, limited] of Object.entries(evidence.limitations ?? {})) {
      if (limited) declaredLimits[key] = true;
    }
    return {
      ...reference,
      ...metadata,
      anchor,
      observedAt: evidence.observedAt ?? null,
      ...(evidence.source === "snapshot"
        ? {
            expectedEventAt: evidence.expectedEventAt,
            collectionStatus: evidence.collectionStatus,
            collectionIssues: evidence.collectionIssues,
            terminalCoverage: evidence.terminalCoverage,
          }
        : {}),
      ...(evidence.coverage ? { coverage: evidence.coverage } : {}),
      limitations: declaredLimits,

      redactionMarkerObserved:
        /\[(?:REDACTED|USER|EMAIL|PERSONAL_ID|PHONE)\]/.test(
          excerpt +
            (executionTail?.text ?? "") +
            JSON.stringify(recordMatches) +
            JSON.stringify(metadata),
        ),
      context: excerpt,
      contextLimited:
        start > 0 ||
        end < contextText.length ||
        recordMatches.some((item) => item.limited) ||
        records.length > MAX_MATCHING_RECORDS ||
        evidence.summary?.pageLimited === true,
      ...(evidence.summary?.pageLimited !== undefined
        ? { query: evidence.query, summary: evidence.summary }
        : {}),
      ...(records.length
        ? {
            recordMatches,
            recordMatchCount: records.length,
            recordMatchesLimited: records.length > MAX_MATCHING_RECORDS,
          }
        : {}),
      ...(executionTail ? { executionTail } : {}),
    };
  });
}

// 인용은 허용 필드의 원문이어야 하며 오류 대상 근거를 반드시 포함한다.

export function verifyEvidence(references, registry) {
  if (
    !Array.isArray(references) ||
    references.length < 1 ||
    references.length > 4
  )
    return null;
  const verified = [];
  let hasErrorAnchor = false;
  for (const reference of references) {
    const id = reference?.id;
    const quote =
      typeof reference?.quote === "string" ? reference.quote.trim() : null;
    if (
      typeof id !== "string" ||
      !Object.hasOwn(registry, id) ||
      typeof quote !== "string" ||
      quote.length < 3 ||
      quote.length > 300 ||
      /^\[.*\]$/.test(quote)
    )
      return null;
    const evidence = registry[id];
    const recordIndex = reference.recordIndex;
    if (
      recordIndex !== undefined &&
      (!Number.isSafeInteger(recordIndex) || recordIndex < 1)
    )
      return null;
    // 반복 값은 다른 인용이 동일 레코드를 유일하게 식별할 때만 허용한다.
    let resolvedIndex = recordIndex;
    if (
      resolvedIndex === undefined &&
      !matchingEvidenceEntry(evidence, quote)
    ) {
      const records = matchingRecords(evidence, quote);
      const identified = new Set(
        references
          .filter(
            (other) =>
              other !== reference &&
              other?.id === id &&
              typeof other.quote === "string",
          )
          .flatMap((other) => {
            const matches = matchingRecords(
              evidence,
              other.quote.trim(),
              other.recordIndex,
            );
            return matches.length === 1 ? [matches[0].index] : [];
          }),
      );
      const candidates = records.filter((record) =>
        identified.has(record.index),
      );
      if (
        records.length <= MAX_MATCHING_RECORDS &&
        candidates.length === 1 &&
        matchingEvidenceEntries(evidence, quote).every((entry) => entry.record)
      )
        resolvedIndex = candidates[0].index;
    }
    const match = matchingEvidenceEntry(evidence, quote, resolvedIndex);
    if (
      !match ||
      matchingRecords(evidence, quote, recordIndex).length >
        MAX_MATCHING_RECORDS
    )
      return null;
    hasErrorAnchor ||= match.anchor;
    verified.push({
      id,
      source: evidence.source,
      quote,
      ...(resolvedIndex !== undefined ? { recordIndex: resolvedIndex } : {}),
      ...(evidence.observation ? { observation: evidence.observation } : {}),
    });
  }
  return hasErrorAnchor ? verified : null;
}
