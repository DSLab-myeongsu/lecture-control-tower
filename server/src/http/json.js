import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";

const INLINE_JSON_BYTES = 256 * 1024;

// 검증된 요청 오류만 HTTP 4xx 응답으로 처리한다.
export class RequestBodyError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = "RequestBodyError";
    this.code = code;
    this.status = status;
  }
}

export function processUpload(workerData) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./uploadWorker.js", import.meta.url), {
      workerData,
    });
    let answered = false;
    worker.once("message", (message) => {
      answered = true;
      if (message.error)
        reject(
          Object.assign(new Error(message.error), {
            code: message.code ?? "UPLOAD_WORKER_FAILED",
            stage: message.stage,
          }),
        );
      else resolve(message.result);
    });
    worker.once("error", (error) =>
      reject(Object.assign(error, { stage: "worker_runtime" })),
    );
    worker.once("exit", (code) => {
      if (code !== 0 || !answered)
        reject(
          Object.assign(new Error("Upload worker exited"), {
            code: "UPLOAD_WORKER_FAILED",
            stage: "worker_runtime",
          }),
        );
    });
  });
}

export function sendJson(response, status, body) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(JSON.stringify(body));
}

function validate(data) {
  if (!data || typeof data !== "object" || Array.isArray(data))
    throw new RequestBodyError("INVALID_JSON_OBJECT", "JSON object required");
  return data;
}

function parseBody(bytes) {
  let data;
  try {
    data = JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    if (error instanceof SyntaxError)
      throw new RequestBodyError("INVALID_JSON", "Invalid JSON");
    throw error;
  }
  return validate(data);
}

// 부분 쓰기를 고려하여 명시적인 파일 오프셋을 사용한다.
async function writeChunk(file, chunk, position) {
  let written = 0;
  while (written < chunk.length) {
    const { bytesWritten } = await file.write(
      chunk,
      written,
      chunk.length - written,
      position + written,
    );
    if (!bytesWritten)
      throw Object.assign(new Error("Upload file write stalled"), {
        code: "UPLOAD_WRITE_FAILED",
      });
    written += bytesWritten;
  }
}

// 신뢰할 수 없는 선언 길이로 메모리를 할당하지 않는다.
export async function readBinary(request, maxBytes) {
  const tooLarge = () =>
    new RequestBodyError("REQUEST_TOO_LARGE", "Request too large", 413);
  if (Number(request.headers["content-length"]) > maxBytes) throw tooLarge();
  const chunks = [];
  let receivedBytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    receivedBytes += chunk.length;
    if (receivedBytes > maxBytes) throw tooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, receivedBytes);
}

export async function readJson(
  request,
  maxBytes = 8192,
  { spool = false } = {},
) {
  const tooLarge = () =>
    new RequestBodyError("REQUEST_TOO_LARGE", "Request too large", 413);
  if (Number(request.headers["content-length"]) > maxBytes) throw tooLarge();
  const chunks = [];
  let receivedBytes = 0;
  let directory,
    file,
    stage = "read_body";
  try {
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      receivedBytes += chunk.length;
      if (receivedBytes > maxBytes) throw tooLarge();
      if (spool && !file && receivedBytes > INLINE_JSON_BYTES) {
        stage = "spool_open";
        directory = await mkdtemp(join(tmpdir(), "lct-upload-"));
        file = await open(join(directory, "body.json"), "wx", 0o600);
        stage = "spool_write";
        let position = 0;
        for (const previousChunk of chunks) {
          await writeChunk(file, previousChunk, position);
          position += previousChunk.length;
        }
        chunks.length = 0;
      }
      if (file) {
        stage = "spool_write";
        await writeChunk(file, chunk, receivedBytes - chunk.length);
      } else chunks.push(chunk);
      stage = "read_body";
    }
    stage = "parse_body";
    if (!file) return parseBody(Buffer.concat(chunks));
    stage = "spool_close";
    await file.close();
    file = null;
    stage = "parse_body";
    try {
      return validate(
        await processUpload({ path: join(directory, "body.json") }),
      );
    } catch (error) {
      if (error.code === "INVALID_JSON")
        throw new RequestBodyError("INVALID_JSON", "Invalid JSON");
      throw error;
    }
  } catch (error) {
    error.stage ??= stage;
    throw error;
  } finally {
    // 정리 실패가 본래의 업로드 결과를 덮어쓰지 않도록 한다.
    if (file) await file.close().catch(() => {});
    if (directory)
      await rm(directory, {
        recursive: true,
        force: true,
        maxRetries: 3,
        retryDelay: 100,
      }).catch(() => {});
  }
}
