import { stripVTControlCharacters } from "node:util";
import terminalEvidence from "./terminalEvidence.cjs";
const { terminalErrorLines, compactTerminalOutput } = terminalEvidence;

// 외부 전송 전 학생 데이터를 다시 마스킹한다.
export function safeText(value, limit) {
  const sanitized = stripVTControlCharacters(String(value ?? ""))
    .replace(
      /-----BEGIN [^-\n]*(?:PRIVATE KEY|OPENSSH PRIVATE KEY)-----[\s\S]*?(?:-----END [^-\n]*PRIVATE KEY-----|$)/gi,
      "[REDACTED]",
    )
    .replace(
      /\b(?:Authorization|Proxy-Authorization|Set-Cookie|Cookie|X-Api-Key|X-Auth-Token)\s*:\s*[^\r\n]*/gi,
      "[REDACTED]",
    )
    .replace(
      /\b(?:AccountKey|SharedAccessSignature|ClientSecret|client_secret|refresh_token|session_id|sessionid|accessToken)\s*[=:]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s;,]+)/gi,
      "[REDACTED]",
    )
    .replace(
      /\b(?:password|passwd|passphrase|secret|token|api[_ -]?key|credential)\s*[:=]\s*(?:["']{3}[\s\S]*?["']{3}|["'][^"']*(?:\n[^"']*)+["'])/gi,
      "[REDACTED]",
    )
    .replace(/\b(?:ssh-rsa|ssh-ed25519)\s+[A-Za-z0-9+/=]+/gi, "[REDACTED]")
    .replace(
      /\b(?:vault_token|client_assertion|id_token|connection_string|database_url)\s*[:=]\s*[^\r\n]+/gi,
      "[REDACTED]",
    )
    .replace(
      /\b(?:aws_secret_access_key|aws_session_token|azure_storage_key|signing_key|webhook_secret|client_assertion|sas_token)\s*[=:]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s;,]+)/gi,
      "[REDACTED]",
    )
    .replace(
      /\b(?:whsec_|pat_|sb_secret_|lin_api_|gsk_|r8_|tvly-)[A-Za-z0-9_-]{12,}\b/g,
      "[REDACTED]",
    )
    .replace(
      /\b(?:bearer|basic)\s+[A-Za-z0-9._~+/-]{8,}={0,2}(?=\s|$|[,;"'])/gi,
      "[REDACTED]",
    )
    .replace(
      /\b(?:sk-[\w-]{8,}|gh[pousr]_[\w]+|github_pat_[\w]+|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[\w-]{30,}|xox[baprs]-[\w-]+|npm_[\w]{20,}|hf_[\w]{20,})\b/gi,
      "[REDACTED]",
    )
    .replace(
      /\b(?:glpat-[\w-]{15,}|sk_live_[\w]{12,}|rk_live_[\w]{12,}|SG\.[\w-]{15,}\.[\w-]{15,}|xapp-[\w-]{15,})\b/g,
      "[REDACTED]",
    )
    .replace(/\b(?:[A-Za-z0-9+/_-]{32,}={0,2})\b/g, (candidate) =>
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        candidate,
      ) &&
      /[A-Za-z]/.test(candidate) &&
      /\d/.test(candidate) &&
      new Set(candidate).size >= 16
        ? "[REDACTED]"
        : candidate,
    )
    .replace(
      /\b(?:ya29\.[\w.-]+|1\/\/[\w-]{15,}|ATATT[\w=-]{15,}|sq0atp-[\w-]{15,}|dop_v1_[\w]{20,}|pypi-[\w-]{20,})\b/gi,
      "[REDACTED]",
    )
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+\b/g, "[REDACTED]")
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+:[^\s/@]+@/gi, "$1[REDACTED]@")
    .replace(
      /([?&](?:token|key|api_key|password|signature|sig|access_token|code)=)[^\s&#"'<>]+/gi,
      "$1[REDACTED]",
    )
    // JSON 및 camelCase 자격 증명 필드도 값만 제거한다.
    .replace(
      /(["']?\b(?:accessToken|refreshToken|clientSecret|apiKey|privateKey|sessionToken|authToken|secretKey|connectionString)["']?\s*[:=]\s*)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/gi,
      "$1[REDACTED]",
    )
    // 변수명과 표현식을 보존하고 실제 자격 증명 값만 마스킹한다.
    .replace(
      /(["']?\b(?:[\w.-]*[_-])?(?:api[_-]?key|password|passwd|passphrase|secret|token|authorization|credential|private[_-]?key|access[_-]?key|cookie)["']?\s*[:=]\s*)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/gi,
      "$1[REDACTED]",
    )
    // 로그의 따옴표 없는 비밀번호도 보존하지 않는다.
    .replace(
      /(\b(?:password|passwd|passphrase)\s*[:=]\s*)([a-z0-9_.@!#$%+-]+)(?=\s*(?:$|[\r\n;,]))/gim,
      "$1[REDACTED]",
    )
    .replace(
      /(\b[A-Z_]*(?:PASSWORD|PASSWD|SECRET|TOKEN|API_KEY|CREDENTIAL)\s*=\s*)([^\s;,"']+)/g,
      "$1[REDACTED]",
    )
    .replace(
      /(?:--(?:password|passwd|token|api-key|secret|credential|user|header)|(?:^|\s)-[pHu])(?:\s+|=)(?:"[^"]*"|'[^']*'|\S+)/gim,
      "[REDACTED]",
    )
    .replace(
      /((?:[A-Z]:[\\/]Users[\\/]|\/(?:home|Users)\/))[^\\/\s"']+/gi,
      "$1[USER]",
    )
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[EMAIL]")
    .replace(/(?<!\d)\d{6}-[1-8]\d{6}(?!\d)/g, "[PERSONAL_ID]")
    .replace(
      /(?<!\d)(?:\+82[- ]?10|010)[- ]?\d{4}[- ]?\d{4}(?!\d)/g,
      "[PHONE]",
    );
  return limit === undefined ? sanitized : sanitized.slice(0, limit);
}

const sensitiveKey =
  /^(?:accessToken|refreshToken|clientSecret|sessionToken|authToken|secretKey|connectionString|databaseUrl|idToken|clientAssertion|__proto__|constructor|prototype|env|(?:[\w.-]*[_-])?(?:password|passwd|passphrase|secret|credential|authorization|api.?key|token|cookie|private.?key|session.?id|account.?key|shared.?access.?signature))$/i;
const sensitivePath =
  /(?:^|[\\/])(?:\.env(?:\.[^\\/]*)?|\.ssh|\.aws|\.git|\.npmrc|\.pypirc|\.netrc|\.docker|\.kube|node_modules|[^\\/]*(?:credential|secret|password|private[_-]?key|token)[^\\/]*)(?:[\\/]|$)|\.(?:pem|key|pfx|p12|lock)$/i;

export function sanitizeToolResult(value, depth = 0) {
  if (depth > 12) return null;
  if (typeof value === "string") return safeText(value, 24000);
  if (value === null || typeof value === "boolean" || typeof value === "number")
    return value;
  if (Array.isArray(value))
    return value
      .slice(0, 200)
      .map((item) => sanitizeToolResult(item, depth + 1));
  if (value && typeof value === "object") {
    if (value.encoding === "base64" || /^image\//i.test(value.mime ?? ""))
      return { omitted: "binary output" };
    if (
      [value.file, value.path, value.uri, value.fsPath].some(
        (path) => typeof path === "string" && sensitivePath.test(path),
      )
    )
      return { omitted: "sensitive file" };
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !sensitiveKey.test(key))
        .slice(0, 100)
        .map(([key, item]) => [
          safeText(key, 200),
          sanitizeToolResult(item, depth + 1),
        ]),
    );
  }
  return null;
}

const notebookErrorMime = "application/vnd.code.notebook.error";
const notebookItems = (cell) =>
  (cell?.outputs ?? []).flatMap((output) =>
    Array.isArray(output.items) ? output.items : [output],
  );
const notebookFailed = (cell) =>
  cell?.executionSummary?.success === false ||
  (cell?.executionSummary?.success !== true &&
    notebookItems(cell).some((item) => item.mime === notebookErrorMime));

// 대시보드가 수집한 근거 중 오류 관련 데이터만 재사용한다.

export function buildEventEvidence(snapshot, expectedEventAt = null) {
  if (!snapshot || snapshot.dashboardVersion !== 1) return null;
  const target = snapshot.analysisTarget ?? null;
  const trigger = target?.kind ?? snapshot.trigger;
  const triggerFile = target?.file ?? snapshot.triggerFile;
  const explicitTarget =
    ["diagnostic_error", "notebook_error"].includes(trigger) && triggerFile;
  const diagnostics = (snapshot.diagnostics ?? [])
    .filter(
      (item) =>
        item.severity === "errors" &&
        (!explicitTarget || item.file === triggerFile) &&
        (!target ||
          (trigger === "diagnostic_error" &&
            item.diagnosticId === target.diagnosticId)),
    )
    .sort(
      (first, second) =>
        Number(second.file === triggerFile) -
        Number(first.file === triggerFile),
    )
    .slice(0, 12)
    .map((item) => ({
      ...item,
      message: safeText(item.message, 1000),
      messageTruncated:
        item.messageTruncated === true ||
        String(item.message ?? "").length > 1000,
    }));
  // 동일 파일의 다른 진단은 대상 오류와 구분하여 교차 검증에만 사용한다.
  const relatedDiagnostics =
    explicitTarget && target
      ? (snapshot.diagnostics ?? [])
          .filter(
            (item) =>
              item.severity === "errors" &&
              item.file === triggerFile &&
              !diagnostics.some(
                (diagnostic) => diagnostic.diagnosticId === item.diagnosticId,
              ),
          )
          .slice(0, 12)
          .map((item) => ({
            ...item,
            message: safeText(item.message, 1000),
            messageTruncated:
              item.messageTruncated === true ||
              String(item.message ?? "").length > 1000,
          }))
      : [];
  const terminalCandidates = snapshot.terminalErrorExecution
    ? [snapshot.terminalErrorExecution]
    : (snapshot.terminalExecutions ?? []);
  const relatedTaskExecution =
    trigger === "task_error" &&
    target?.terminalAssociation === "matched_command_cwd_time_exit"
      ? target.relatedExecutionId
      : null;
  const terminalExecutions = (
    trigger === "terminal_error" || relatedTaskExecution
      ? terminalCandidates
      : []
  )
    .filter(
      (item) =>
        (!target ||
          item.executionId === (relatedTaskExecution ?? target.executionId)) &&
        (!relatedTaskExecution || item.exitCode === target.exitCode) &&
        Number.isInteger(item.exitCode) &&
        item.exitCode !== 0 &&
        !item.transcript &&
        item.at <= snapshot.capturedAt &&
        Date.parse(snapshot.capturedAt) - Date.parse(item.at) <= 60_000,
    )
    .sort((first, second) => second.at.localeCompare(first.at))
    .slice(0, 1)
    .map((item) => {
      const selected = compactTerminalOutput(safeText(item.output), 8000);
      return {
        executionId: item.executionId,
        at: item.at,
        exitCode: item.exitCode,
        command: safeText(item.command, 4000),
        ...(typeof item.cwd === "string"
          ? { cwd: safeText(item.cwd, 2000) }
          : {}),
        output: selected.output,
        truncated: item.truncated === true || selected.truncated,
        outputIncomplete: item.outputIncomplete,
        transcript: false,
      };
    });
  const relatedFiles = new Set(diagnostics.map((item) => item.file));
  if (triggerFile && (!target || target.file)) relatedFiles.add(triggerFile);
  const terminalFocusLines = new Map();
  if (terminalExecutions.length && (snapshot.sources ?? []).length) {
    const normalizePath = (value) =>
      String(value ?? "")
        .replace(/\\/g, "/")
        .replace(/^\.\//, "");
    const terminalText = terminalExecutions
      .map((item) => `${item.command ?? ""}\n${item.output ?? ""}`)
      .join("\n");
    const referencedPaths = [];
    for (const match of terminalText.matchAll(
      /File\s+"([^"\r\n]+)",\s+line\s+(\d+)/g,
    )) {
      referencedPaths.push({
        path: normalizePath(match[1]),
        line: Number(match[2]),
      });
    }
    for (const match of terminalText.matchAll(
      /(?:^|[\s"'(\[])((?:[A-Za-z]:[\\/]|[\\/]|\.\/)?[\w./\\-]+\.[A-Za-z0-9]{1,8})(?::(\d+))?/gm,
    )) {
      referencedPaths.push({
        path: normalizePath(match[1]),
        line: match[2] ? Number(match[2]) : null,
      });
    }
    for (const source of snapshot.sources ?? []) {
      if (!source?.file || sensitivePath.test(source.file)) continue;
      const sourcePath = normalizePath(source.file);
      const sourceWithoutRoot = sourcePath.includes("/")
        ? sourcePath.slice(sourcePath.indexOf("/") + 1)
        : sourcePath;
      const matched = referencedPaths.find(
        ({ path }) =>
          path === sourcePath ||
          path === sourceWithoutRoot ||
          path.endsWith(`/${sourcePath}`) ||
          path.endsWith(`/${sourceWithoutRoot}`),
      );
      if (matched) {
        relatedFiles.add(source.file);
        if (Number.isInteger(matched.line) && matched.line > 0)
          terminalFocusLines.set(source.file, matched.line);
      }
    }
  }
  const sources = (snapshot.sources ?? [])
    .filter(
      (item) => relatedFiles.has(item.file) && !sensitivePath.test(item.file),
    )
    .sort(
      (first, second) =>
        Number(second.file === triggerFile) -
        Number(first.file === triggerFile),
    )
    .slice(0, 4)
    .map((item) => {
      const lines = safeText(item.content).split("\n");
      const firstLine = item.startLine ?? 1;
      const focusLine =
        diagnostics.find(
          (diagnostic) =>
            diagnostic.file === item.file &&
            diagnostic.line >= firstLine &&
            diagnostic.line < firstLine + lines.length,
        )?.line ?? terminalFocusLines.get(item.file);
      const offset = focusLine
        ? Math.max(0, focusLine - firstLine - 12)
        : 0;
      const selectedContent = lines.slice(offset, offset + 30).join("\n");
      return {
        file: item.file,
        startLine: firstLine + offset,
        content: selectedContent.slice(0, 4000),
        truncated: Boolean(
          item.truncated ||
          offset ||
          lines.length > 30 ||
          selectedContent.length > 4000,
        ),
        totalLines: item.totalLines,
      };
    });
  const notebooks = [...(snapshot.notebooks ?? [])]
    .sort(
      (first, second) =>
        Number(second.file === triggerFile) -
        Number(first.file === triggerFile),
    )
    .flatMap((notebook) =>
      (explicitTarget && notebook.file !== triggerFile ? [] : notebook.cells)
        .filter(
          (cell) =>
            (!target ||
              (target.kind === "notebook_error" &&
                notebook.file === target.file &&
                cell.index === target.cellIndex &&
                cell.failureId === target.id)) &&
            (notebookFailed(cell) ||
              diagnostics.some(
                (diagnostic) =>
                  diagnostic.file === notebook.file &&
                  diagnostic.cellIndex === cell.index,
              )),
        )
        .slice(0, 3)
        .map((cell) => ({
          file: notebook.file,
          index: cell.index,
          failureId: cell.failureId,
          executionSummary: cell.executionSummary,
          source: safeText(cell.document?.source, 2000),
          sourceTruncated:
            cell.sourceTruncated === true ||
            String(cell.document?.source ?? "").length > 2000,
          outputsLimited:
            cell.outputsLimited === true || notebookItems(cell).length > 3,
          outputs: notebookItems(cell)
            .filter(
              (item) =>
                item.encoding === "utf8" && !/^image\//i.test(item.mime),
            )
            .sort(
              (first, second) =>
                Number(second.mime === notebookErrorMime) -
                Number(first.mime === notebookErrorMime),
            )
            .slice(0, 3)
            .map((item) => ({
              mime: item.mime,
              data: safeText(item.data).slice(-2000),
              truncated:
                item.truncated === true ||
                String(item.data ?? "").length > 2000,
            })),
        })),
    )
    .slice(0, 3);
  // 정확한 오류 이벤트가 없으면 최신 스냅샷은 후속 관측으로만 사용한다.
  const observation =
    expectedEventAt && expectedEventAt !== snapshot.capturedAt
      ? "later_snapshot"
      : "event_associated_snapshot";
  const projected = {
    evidenceId: "S1",
    observation,
    expectedEventAt,
    trigger,
    capturedAt: snapshot.capturedAt,
    analysisTarget: target,
    triggerFile,
    collectionStatus: snapshot.collectionStatus,
    collectionIssues: (snapshot.collectionIssues ?? []).slice(0, 12),
    diagnostics,
    relatedDiagnostics,
    sources,
    terminalExecutions,
    terminalCoverage: snapshot.terminalCoverage,
    notebooks,
    selectionLimited: true,
  };
  const sanitized = sanitizeToolResult(projected);
  if (
    JSON.stringify(projected, (_, value) =>
      value === undefined ? null : value,
    ) !== JSON.stringify(sanitized)
  ) {
    sanitized.sanitizedOrLimited = true;
  }
  return sanitized;
}

// 모델에 전송한 마스킹된 오류 이벤트에서 분석 대상을 결정한다.

export function createEvidenceContext(event, fallbackTrigger) {
  const trigger =
    event?.analysisTarget?.kind ?? event?.trigger ?? fallbackTrigger;
  const triggerFile = event?.triggerFile ?? null;
  const explicitTarget =
    ["diagnostic_error", "notebook_error"].includes(trigger) && triggerFile;
  const diagnostics = (event?.diagnostics ?? []).filter(
    (item) =>
      item.severity === "errors" &&
      (!explicitTarget || item.file === triggerFile),
  );
  const diagnosticFiles = [
    ...new Set(diagnostics.map((item) => item.file).filter(Boolean)),
  ];
  return {
    trigger,
    target: event?.analysisTarget ?? null,
    capturedAt: event?.capturedAt ?? null,
    expectedEventAt: event?.expectedEventAt ?? null,
    observation: event?.observation ?? null,
    collectionStatus: event?.collectionStatus ?? null,
    collectionIssues: rows(event?.collectionIssues),
    terminalCoverage: event?.terminalCoverage ?? null,
    selectionLimited: event?.selectionLimited ?? null,
    targetFiles: explicitTarget
      ? [triggerFile]
      : diagnosticFiles.length
        ? diagnosticFiles
        : [triggerFile].filter(Boolean),
    triggerFile: event?.triggerFile ?? null,
    diagnostics,
    terminalExecutions: event?.terminalExecutions ?? [],
    notebooks: event?.notebooks ?? [],
  };
}

const rows = (value) => (Array.isArray(value) ? value : []);
const isFailure = (item) =>
  Number.isInteger(item?.exitCode) &&
  item.exitCode !== 0 &&
  item.transcript !== true;
const isError = (item) => item?.severity === "errors";
const sameCell = (first, second) => (first ?? null) === (second ?? null);
const sameFile = (first, second) =>
  typeof first === "string" && first === second;
const isText = (value) => typeof value === "string" && Boolean(value.trim());

function sameMessage(first, second) {
  return (
    isText(first) &&
    isText(second) &&
    (first === second ||
      (Math.min(first.length, second.length) >= 20 &&
        (first.startsWith(second) || second.startsWith(first))))
  );
}

function diagnosticAnchor(item, context, captured) {
  if (!isError(item) || !isText(item.file)) return false;
  // 터미널 실패의 주요 근거는 실제 실패 실행의 출력이다.
  if (context.trigger === "terminal_error") return false;
  if (["debug_error", "task_error", "notebook_error"].includes(context.trigger))
    return false;
  if (context.target)
    return (
      context.target.kind === "diagnostic_error" &&
      sameFile(item.file, context.target.file) &&
      item.diagnosticId === context.target.diagnosticId
    );
  if (context.targetFiles.length && !context.targetFiles.includes(item.file))
    return false;
  if (!captured && context.diagnostics.length) {
    return context.diagnostics.some(
      (previous) =>
        sameFile(previous.file, item.file) &&
        sameCell(previous.cellIndex, item.cellIndex) &&
        (previous.line == null ||
          item.line == null ||
          previous.line === item.line) &&
        (previous.column == null ||
          item.column == null ||
          previous.column === item.column) &&
        sameMessage(previous.message, item.message),
    );
  }
  return true;
}

function terminalAnchor(item, context, captured) {
  if (!isFailure(item)) return false;
  if (context.target) {
    if (context.target.kind === "terminal_error")
      return item.executionId === context.target.executionId;
    // 작업 이름만으로 연결하지 않고 관련 실행 ID 및 실패 종료 코드를 확인한다.

    return (
      context.target.kind === "task_error" &&
      context.target.terminalAssociation === "matched_command_cwd_time_exit" &&
      isText(context.target.relatedExecutionId) &&
      item.executionId === context.target.relatedExecutionId &&
      item.exitCode === context.target.exitCode
    );
  }
  if (
    [
      "diagnostic_error",
      "notebook_error",
      "debug_error",
      "task_error",
    ].includes(context.trigger)
  )
    return false;
  if (!captured && context.terminalExecutions.length) {
    return context.terminalExecutions.some(
      (previous) =>
        isText(previous.executionId) &&
        previous.executionId === item.executionId,
    );
  }
  if (!captured && context.trigger === "terminal_error" && context.capturedAt) {
    const elapsed = Date.parse(context.capturedAt) - Date.parse(item.endedAt);
    return Number.isFinite(elapsed) && elapsed >= 0 && elapsed <= 60_000;
  }
  return true;
}

function notebookAnchor(file, cell, context, captured) {
  if (!notebookFailed(cell) || !isText(file)) return false;
  if (context.target)
    return (
      context.target.kind === "notebook_error" &&
      sameFile(file, context.target.file) &&
      cell.index === context.target.cellIndex &&
      cell.failureId === context.target.id
    );
  if (
    [
      "terminal_error",
      "diagnostic_error",
      "debug_error",
      "task_error",
    ].includes(context.trigger)
  )
    return false;
  if (context.triggerFile && !sameFile(file, context.triggerFile)) return false;
  if (!captured && context.notebooks.length) {
    return context.notebooks.some(
      (previous) =>
        sameFile(previous.file, file) &&
        previous.index === cell.index &&
        notebookFailed(previous) &&
        (previous.executionSummary?.executionOrder == null ||
          previous.executionSummary.executionOrder ===
            cell.executionSummary?.executionOrder),
    );
  }
  return true;
}

// 문서화된 Tool 필드만 등록하며 소스 자체는 오류 발생의 확정 증거가 아니다.

function evidenceLimitations(item) {
  return Object.fromEntries(
    [
      "truncated",
      "outputIncomplete",
      "messageTruncated",
      "sourceTruncated",
      "outputsLimited",
      "sanitizedOrLimited",
      "selectionLimited",
      "searchLimited",
    ]
      .filter((key) => typeof item?.[key] === "boolean")
      .map((key) => [key, item[key]]),
  );
}

function observationQuery(requested = {}) {
  return Object.fromEntries(
    ["file", "executionId", "offset", "startLine", "lineCount", "directory"]
      .filter((key) => Object.hasOwn(requested, key))
      .map((key) => [key, requested[key]]),
  );
}

// 실패한 조회는 근거 인용이 아닌 검증용 수집 제한으로만 보존한다.
export function registerFailedObservation(
  registry,
  id,
  toolName,
  requested,
  failureReason,
  completedAt,
) {
  registry[id] = {
    source: toolName,
    observedAt: null,
    completedAt,
    status: "unavailable",
    failureReason,
    query: observationQuery(requested),
    summary: null,
    entries: [],
    contextOnlyEntries: [],
    limitations: { observationUnavailable: true },
  };
}

export function registerEvidence(
  registry,
  id,
  toolName,
  data,
  context = createEvidenceContext(),
  observedAt = null,
  resultMetadata = {},
) {
  const entries = [];
  const contextOnlyEntries = [];
  const add = (text, anchor, metadata) => {
    if (isText(text)) entries.push({ text, anchor, ...metadata });
  };
  // 명시된 스칼라 값만 보조 근거로 사용하고 필드명과 함께 비교한다.

  let nextRecordIndex = 0;
  const addContextFields = (item, fieldNames, kind) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return;
    const fields = Object.fromEntries(
      fieldNames
        .filter((fieldName) => Object.hasOwn(item, fieldName))
        .map((fieldName) => [fieldName, item[fieldName]])
        .filter(
          ([, value]) =>
            isText(value) ||
            typeof value === "boolean" ||
            (typeof value === "number" && Number.isFinite(value)),
        ),
    );
    // 같은 도구 응답 내 객체별 식별자와 허용된 필드만 보존한다.
    const record = {
      index: ++nextRecordIndex,
      kind,
      fields: Object.fromEntries(
        Object.entries(fields).map(([name, value]) => [
          name,
          typeof value === "string" ? value.slice(0, 1000) : value,
        ]),
      ),
      limited: Object.values(fields).some(
        (value) => typeof value === "string" && value.length > 1000,
      ),
    };
    for (const [fieldName, fieldValue] of Object.entries(fields)) {
      const metadata = { kind, field: fieldName, record };
      if (isText(fieldValue)) add(fieldValue, false, metadata);

      add(
        `${JSON.stringify(fieldName)}:${JSON.stringify(fieldValue)}`,
        false,
        metadata,
      );
    }
  };
  const addContextStrings = (items, kind) =>
    rows(items).forEach((item) => add(item, false, { kind }));

  const addDiagnostic = (item, captured) => {
    if (!isError(item)) return;
    const matchesTarget = diagnosticAnchor(item, context, captured);
    const metadata = {
      file: item.file,
      line: item.line,
      column: item.column,
      cellIndex: item.cellIndex,
      diagnosticId: item.diagnosticId,
      code: item.code,
      diagnosticSource: item.source,
      kind: "diagnostic",
      limitations: evidenceLimitations(item),
    };
    // 다른 오류는 인용 가능한 직접 근거로 승격하지 않고 독립 검증에만 전달한다.
    if (
      !matchesTarget &&
      (context.target ||
        (["diagnostic_error", "notebook_error"].includes(context.trigger) &&
          context.targetFiles.length &&
          !context.targetFiles.includes(item.file)))
    ) {
      if (isText(item.message))
        contextOnlyEntries.push({
          text: item.message,
          anchor: false,
          contextOnly: true,
          targetMatched: false,
          sameTargetFile: context.targetFiles.includes(item.file),
          ...metadata,
        });
      return;
    }
    add(item.message, matchesTarget, metadata);
  };
  const addSource = (item) =>
    add(item?.content, false, {
      file: item?.file,
      line: item?.startLine,
      kind: "source",
      sameTargetFile: context.targetFiles.includes(item?.file),
      totalLines: item?.totalLines,
      dirty: item?.dirty,
      limitations: evidenceLimitations(item),
    });
  const addTerminal = (item, captured) => {
    if (!isFailure(item)) return;
    const matchesTarget = terminalAnchor(item, context, captured);
    if (context.target && !matchesTarget) return;
    const metadata = {
      kind: "terminal",
      exitCode: item.exitCode,
      executionId: item.executionId,
      executionAt: item.at,
      endedAt: item.endedAt,
      ...(isText(item.command) ? { command: item.command } : {}),
      ...(isText(item.cwd) ? { cwd: item.cwd } : {}),
      limitations: evidenceLimitations(item),
    };
    add(item.output, false, metadata);
    // 실행 명령과 작업 디렉터리는 동일 실행의 보조 근거로만 인정한다.
    add(item.command, false, {
      ...metadata,
      kind: "terminal_context",
      field: "command",
    });
    add(item.cwd, false, {
      ...metadata,
      kind: "terminal_context",
      field: "cwd",
    });
    if (matchesTarget) {
      for (const errorLine of terminalErrorLines(item.output)) {
        // 오류 줄만 핵심 근거로 인정하고 주변 출력을 문맥으로 사용한다.

        add(errorLine.text, true, {
          ...metadata,
          executionOutput: item.output,
          executionOffset: errorLine.offset,
        });
      }
    }
  };
  const addNotebook = (file, cell, captured) => {
    add(cell?.document?.source ?? cell?.source, false, {
      file,
      cellIndex: cell?.index,
      sameTargetFile: context.targetFiles.includes(file),
      kind: "source",
      limitations: evidenceLimitations(cell),
    });
    if (!notebookFailed(cell)) return;
    const matchesTarget = notebookAnchor(file, cell, context, captured);
    if (context.target && !matchesTarget) return;
    for (const output of captured
      ? rows(cell.outputs)
      : rows(cell.outputs).flatMap((item) => rows(item.items))) {
      if (
        typeof output?.mime !== "string" ||
        /^image\//i.test(output.mime) ||
        (!captured && output.encoding !== "utf8")
      )
        continue;
      // 일반 출력은 보조 문맥으로만 사용한다.
      const isErrorOutput = output.mime === notebookErrorMime;
      add(output.data, isErrorOutput && matchesTarget, {
        file,
        cellIndex: cell.index,
        kind: "notebook",
        limitations: {
          ...evidenceLimitations(cell),
          ...evidenceLimitations(output),
        },
      });
    }
  };

  const addRuntimeFailure = (item) => {
    // 종료 코드는 실패를 식별하지만 원인 자체를 확정하지 않는다.
    if (
      !context.target ||
      item?.id !== context.target.id ||
      item.kind !== context.target.kind
    )
      return;
    if (item.kind === "debug_error") {
      add(item.description, true, { kind: "debug" });
      add(item.message, true, { kind: "debug" });
    }
    if (item.kind === "task_error")
      add(item.name, false, { kind: "task", exitCode: item.exitCode });
  };

  switch (toolName) {
    case "snapshot":
      rows(data?.diagnostics).forEach((item) => addDiagnostic(item, true));
      rows(data?.relatedDiagnostics).forEach((item) =>
        addDiagnostic(item, true),
      );
      rows(data?.sources).forEach(addSource);
      rows(data?.terminalExecutions).forEach((item) => addTerminal(item, true));
      rows(data?.notebooks).forEach((cell) =>
        addNotebook(cell.file, cell, true),
      );
      addRuntimeFailure(data?.analysisTarget);
      break;
    case "get_diagnostics":
      rows(data?.items).forEach((item) => addDiagnostic(item, false));
      break;
    case "read_source_file":
      addSource(data);
      break;
    case "get_terminal_execution":
      rows(data?.records).forEach((item) => addTerminal(item, false));
      break;
    case "get_debug_execution":
      rows(data?.failures).forEach(addRuntimeFailure);
      break;
    case "get_task_execution":
      rows(data?.failures).forEach(addRuntimeFailure);
      rows(data?.running).forEach((item) =>
        addContextFields(item, ["name", "type"], "task_context"),
      );
      break;
    case "get_notebook_cells":
    case "get_notebook_execution":
      rows(data?.cells).forEach((cell) => addNotebook(data.file, cell, false));
      break;
    case "get_active_document":
      addContextFields(data, ["file", "language", "line", "column"], "editor");
      break;
    case "get_open_documents":
      addContextStrings(data?.tabs, "editor");
      addContextStrings(data?.notebooks, "notebook_context");
      rows(data?.documents).forEach((item) =>
        addContextFields(
          item,
          ["file", "language", "dirty", "lines"],
          "editor",
        ),
      );
      break;
    case "get_terminal_status":
      rows(data?.terminals).forEach((item) =>
        addContextFields(
          item,
          ["name", "shellIntegration"],
          "terminal_context",
        ),
      );
      break;
    case "get_workspace_info":
      addContextFields(data, ["trusted"], "workspace");
      rows(data?.folders).forEach((item) =>
        addContextFields(item, ["name"], "workspace"),
      );
      break;
    case "find_workspace_files":
      addContextStrings(data?.files, "workspace");
      break;
    case "read_directory":
      rows(data?.entries).forEach((item) =>
        addContextFields(item, ["name", "type"], "workspace"),
      );
      break;
    case "get_notebook_documents":
      rows(data).forEach((item) =>
        addContextFields(
          item,
          ["file", "notebookType", "cellCount"],
          "notebook_context",
        ),
      );
      break;
    case "get_debug_session":
      addContextFields(data, ["name", "type"], "debug_context");
      break;
    case "get_environment_info":
      addContextFields(
        data,
        ["vscodeVersion", "language", "appName", "remoteName"],
        "environment",
      );
      break;
    case "get_workspace_configuration": {
      const scopeFields = {
        ...(data?.scope === "file" || data?.scope === "unscoped"
          ? { scope: data.scope }
          : {}),
        ...(typeof data?.file === "string" ? { file: data.file } : {}),
      };
      if (data?.editor)
        addContextFields(
          { ...data.editor, ...scopeFields },
          ["scope", "file", "tabSize", "insertSpaces", "wordWrap"],
          "configuration",
        );
      break;
    }
    case "get_extension_info":
      rows(data?.items).forEach((item) =>
        addContextFields(item, ["id", "version", "active"], "extension"),
      );
      break;
  }
  // 빈 조회도 현재 상태의 관찰 결과이며, 오류 해소나 정보 누락을 구분하는 데 사용한다.
  const requested = resultMetadata.requested ?? {};
  const query = observationQuery(requested);
  let summary = null;
  if (toolName === "get_diagnostics")
    summary = {
      returnedCount: rows(data?.items).length,
      targetMatched: entries.some((entry) => entry.anchor),
      nextOffset: data?.nextOffset ?? null,
    };
  if (toolName === "get_terminal_execution")
    summary = {
      targetReturned: rows(data?.records).some((item) =>
        terminalAnchor(item, context, false),
      ),
      returnedCount: rows(data?.records).length,
      nextOffset: data?.nextOffset ?? null,
    };
  if (["get_notebook_cells", "get_notebook_execution"].includes(toolName)) {
    const cells = rows(data?.cells);
    const pageOffset = requested.offset ?? 0;
    const cellCount =
      Number.isSafeInteger(data?.cellCount) && data.cellCount >= 0
        ? data.cellCount
        : null;
    // 전체 셀 수를 알 수 없거나 일부 페이지인 경우 완전한 조회로 간주하지 않는다.
    summary = {
      file: data?.file,
      pageOffset,
      cellCount,
      returnedCount: cells.length,
      nextOffset: data?.nextOffset ?? null,
      pageLimited:
        cellCount === null ||
        pageOffset > 0 ||
        data?.nextOffset != null ||
        cells.length < cellCount,
      cells: cells.map((cell) => ({
        index: cell.index,
        ...(toolName === "get_notebook_execution"
          ? {
              failureId: cell.failureId,
              success: cell.executionSummary?.success ?? null,
              executionOrder: cell.executionSummary?.executionOrder ?? null,
            }
          : {}),
      })),
    };
  }
  if (toolName === "get_debug_execution" || toolName === "get_task_execution")
    summary = {
      targetMatched: rows(data?.failures).some(
        (item) => item.id === context.target?.id,
      ),
      ...(typeof data?.exceptionObserved === "boolean"
        ? { exceptionObserved: data.exceptionObserved }
        : {}),
      ...(typeof data?.latestObservedFailure === "boolean"
        ? { latestObservedFailure: data.latestObservedFailure }
        : {}),
    };
  registry[id] = {
    source: toolName,
    observedAt,
    entries,
    contextOnlyEntries,
    query,
    summary,
    limitations: {
      ...evidenceLimitations(data),
      ...evidenceLimitations(resultMetadata),
    },
    ...(typeof data?.coverage === "string" ? { coverage: data.coverage } : {}),
    ...(toolName === "snapshot"
      ? {
          expectedEventAt: data?.expectedEventAt ?? null,
          collectionStatus: data?.collectionStatus ?? null,
          collectionIssues: rows(data?.collectionIssues),
          terminalCoverage: data?.terminalCoverage ?? null,
        }
      : {}),
    ...(toolName === "snapshot" && data?.observation === "later_snapshot"
      ? { observation: "later_snapshot" }
      : {}),
  };
}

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
          .map((entry) => `${entry.executionId ?? ""}:${entry.executionAt ?? ""}`),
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

// 인용 선택과 독립적으로 이미 확보한 허용 필드의 관찰 정보를 전달한다.
export function buildVerificationSupplement(
  registry,
  { maxTotalChars = 200000 } = {},
) {
  const MAX_TOTAL_CHARS = Math.max(
    4096,
    Math.min(1000000, Math.floor(maxTotalChars) || 200000),
  );
  const MAX_OBSERVATION_CHARS = Math.min(
    MAX_TOTAL_CHARS,
    Math.max(64000, Math.floor(MAX_TOTAL_CHARS * 0.32)),
  );
  const textScale = Math.max(1, MAX_TOTAL_CHARS / 200000);
  let remaining = MAX_TOTAL_CHARS;
  const groups = [];
  const deliveredCritical = new Set();
  const missingCritical = [];
  const coverageKey = (group, item) =>
    group.observation.observedAt == null
      ? null
      : JSON.stringify([
          group.observation.source,
          group.observation.observedAt,
          group.observation.observation,
          item.record ? group.observation.query : null,
          originalItems.get(item) ?? item,
        ]);
  const identicalObservations = new Map();
  const originalItems = new WeakMap();
  for (const [id, evidence] of Object.entries(registry)) {
    // 완전히 동일한 관찰만 합치고 시점·범위·제한이 다른 근거는 보존한다.
    const observationKey = JSON.stringify(evidence);
    const existingGroup = identicalObservations.get(observationKey);
    if (existingGroup) {
      (existingGroup.observation.equivalentIds ??= []).push(id);
      continue;
    }
    const observation = {
      id,
      source: evidence.source,
      observedAt: evidence.observedAt ?? null,
      ...(evidence.observation ? { observation: evidence.observation } : {}),
      ...(evidence.status === "unavailable"
        ? {
            status: evidence.status,
            failureReason: evidence.failureReason,
            completedAt: evidence.completedAt,
          }
        : {}),
      query: evidence.query,
      summary: evidence.summary,
      limitations: evidence.limitations,
      ...(evidence.coverage ? { coverage: evidence.coverage } : {}),
      items: [],
      omittedItems: 0,
      criticalItemsLimited: 0,
      contextLimited:
        evidence.status === "unavailable" ||
        evidence.summary?.pageLimited === true ||
        Object.values(evidence.limitations ?? {}).some(Boolean),
    };
    const candidates = [];
    const recordIds = new Set();
    const seen = new Set();
    for (const entry of [
      ...evidence.entries,
      ...(evidence.contextOnlyEntries ?? []),
    ]) {
      const {
        text,
        record,
        executionOutput,
        executionOffset,
        anchor,
        command,
        cwd,
        ...metadata
      } = entry;
      if (record) {
        const recordKey = `${entry.kind}:${record.index}`;
        if (recordIds.has(recordKey)) continue;
        recordIds.add(recordKey);
        candidates.push({
          record,
          anchor: Boolean(entry.anchor),
          kind: entry.kind,
        });
        continue;
      }
      // 전체 실패 실행 출력은 한 번만 포함하여 반복 오류나 중간 복구 메시지도 확인한다.
      if (
        executionOutput !== undefined &&
        evidence.entries.some(
          (candidate) =>
            candidate.kind === entry.kind &&
            candidate.executionId === entry.executionId &&
            candidate.executionAt === entry.executionAt &&
            candidate.text === executionOutput,
        )
      )
        continue;
      const fullText = executionOutput ?? text;
      const maxLength = Math.floor(
        (entry.kind === "terminal"
          ? 32000
          : entry.kind === "terminal_context"
            ? 6000
            : 24000) * textScale,
      );
      const selected = compactTerminalOutput(fullText, maxLength);
      const item = {
        ...metadata,
        anchor,
        text: selected.output,
        textLimited: selected.truncated || fullText.length > maxLength,
      };
      const key = JSON.stringify(item);
      if (!seen.has(key)) {
        seen.add(key);
        candidates.push(item);
        originalItems.set(item, {
          ...item,
          text: fullText,
          textLimited: false,
        });
      }
    }
    const group = {
      observation,
      candidates,
      used: JSON.stringify(observation).length,
    };
    groups.push(group);
    identicalObservations.set(observationKey, group);
  }
  for (const group of groups)
    group.used = JSON.stringify(group.observation).length;
  remaining -= JSON.stringify({
    observations: groups.map((group) => group.observation),
    contextLimited: false,
  }).length;
  // 복구·재시도 및 다른 진단을 직접 오류와 같은 우선순위로 보존한다.
  const priority = (item) =>
    item.anchor ||
    item.contextOnly === true ||
    (item.kind === "source" && item.sameTargetFile === true) ||
    (typeof item.text === "string" &&
      /\b(?:recover(?:ed|y)|retry|retried|resolved|success(?:ful(?:ly)?)?|handled|fallback|passed|exit code)\b|복구|재시도|성공|해결/i.test(
        item.text,
      ))
      ? 0
      : item.kind === "terminal" ||
          item.kind === "source" ||
          item.kind === "notebook" ||
          item.kind === "diagnostic" ||
          item.kind === "terminal_context"
        ? 1
        : 2;
  // 전체 조회에서 직접 오류와 실행 맥락을 먼저 확보하고, 같은 우선순위에서는 각 도구에 기회를 나눈다.
  for (let rank = 0; rank <= 2; rank++) {
    const queues = groups.map((group) =>
      group.candidates
        .filter((item) => priority(item) === rank)
        .sort(
          (left, right) =>
            Number(Boolean(right.anchor)) - Number(Boolean(left.anchor)),
        ),
    );
    for (let index = 0; queues.some((queue) => index < queue.length); index++) {
      for (const [groupIndex, group] of groups.entries()) {
        const item = queues[groupIndex][index];
        if (!item) continue;
        const length = JSON.stringify(item).length + 1;
        if (group.used + length > MAX_OBSERVATION_CHARS || length > remaining) {
          group.observation.contextLimited = true;
          group.observation.omittedItems++;
          if (rank === 0) {
            group.observation.criticalItemsLimited++;
            missingCritical.push({ group, key: coverageKey(group, item) });
          }
          // 큰 텍스트 항목도 남은 공간에 맞춰 일부 문맥을 보존한다.
          const available = Math.min(
            MAX_OBSERVATION_CHARS - group.used,
            remaining,
          );
          if (typeof item.text === "string" && available > 512) {
            const overhead =
              JSON.stringify({ ...item, text: "", textLimited: true }).length +
              1;
            const compacted = compactTerminalOutput(
              item.text,
              Math.max(0, Math.floor((available - overhead) / 2)),
            );
            const partial = {
              ...item,
              text: compacted.output,
              textLimited: true,
            };
            const partialLength = JSON.stringify(partial).length + 1;
            if (partialLength <= available && compacted.output.length > 0) {
              group.observation.items.push(partial);
              group.observation.contextLimited = true;
              group.used += partialLength;
              remaining -= partialLength;
              group.observation.omittedItems--;
            }
          }
          continue;
        }
        group.observation.items.push(item);
        if (!item.textLimited && !item.record?.limited) {
          const key = coverageKey(group, item);
          if (key !== null) deliveredCritical.add(key);
        }
        group.used += length;
        remaining -= length;
        if (item.textLimited || item.record?.limited) {
          group.observation.contextLimited = true;
          if (rank === 0) {
            group.observation.criticalItemsLimited++;
            if (item.textLimited && !item.record?.limited)
              missingCritical.push({ group, key: coverageKey(group, item) });
          }
        }
      }
    }
  }
  // 동일 시점의 완전한 관찰이 실제로 전달된 경우에만 중복 누락을 해제한다.
  for (const { group, key } of missingCritical) {
    if (key !== null && deliveredCritical.has(key))
      group.observation.criticalItemsLimited--;
  }
  const observations = groups.map((group) => group.observation);
  return {
    observations,
    contextLimited:
      remaining < 0 ||
      observations.some((observation) => observation.contextLimited),
    criticalContextLimited:
      remaining < 0 ||
      observations.some((observation) => observation.criticalItemsLimited > 0),
  };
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
