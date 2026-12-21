import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// 공개된 localhost 테스트 전용 인증서이며 운영 인증서로 사용하지 않는다.
// OpenSSL CLI 설치 여부와 무관하게 TLS 검증을 켠 상태로 테스트한다.
export function createTlsFixture(t) {
  const { cert, key } = JSON.parse(
    readFileSync(
      new URL("./fixtures/localhost-tls.json", import.meta.url),
      "utf8",
    ),
  );
  const directory = mkdtempSync(join(tmpdir(), "lct-test-tls-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const keyFile = join(directory, "key.pem");
  const certFile = join(directory, "cert.pem");
  writeFileSync(keyFile, key, { mode: 0o600 });
  writeFileSync(certFile, cert);
  return { keyFile, certFile, cert, key };
}
