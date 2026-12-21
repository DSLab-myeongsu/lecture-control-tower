import test from "node:test";
import assert from "node:assert/strict";
import { parseMarkdown } from "../../src/features/studentWork/utils/markdown.ts";

test("Markdown 제목, 본문, 목록, 코드 블록을 분리한다", () => {
  assert.deepEqual(
    parseMarkdown(
      '## 실습 준비\n예제를 실행합니다.\n\n- Python\n- Jupyter\n\n```python\nprint("hello")\n```\n### 실행 순서\n1. 실행',
    ),
    [
      { kind: "heading", text: "실습 준비" },
      { kind: "paragraph", text: "예제를 실행합니다." },
      { kind: "list", ordered: false, start: 1, items: ["Python", "Jupyter"] },
      { kind: "code", language: "python", text: 'print("hello")' },
      { kind: "heading", text: "실행 순서" },
      { kind: "list", ordered: true, start: 1, items: ["실행"] },
    ],
  );
});

test("닫히지 않은 코드 블록과 HTML 문자열을 텍스트로 보존한다", () => {
  assert.deepEqual(
    parseMarkdown("<script>alert(1)</script>\n```js\n  const value = 1;"),
    [
      { kind: "paragraph", text: "<script>alert(1)</script>" },
      { kind: "code", language: "js", text: "  const value = 1;" },
    ],
  );
});

test("일반 번호 목록의 시작 번호와 굵은 글씨를 보존한다", () => {
  assert.deepEqual(
    parseMarkdown(
      "**실습 목표**\n\n3. 첫 번째 항목\n4. 두 번째 항목\n\n- 다음 항목",
    ),
    [
      { kind: "paragraph", text: "**실습 목표**" },
      {
        kind: "list",
        ordered: true,
        start: 3,
        items: ["첫 번째 항목", "두 번째 항목"],
      },
      { kind: "list", ordered: false, start: 1, items: ["다음 항목"] },
    ],
  );
});

test("특정 문구가 일반 Markdown 문법을 덮어쓰지 않는다", () => {
  assert.deepEqual(
    parseMarkdown("**오류 요약**\n\n1. 가능한 원인과 발생 경로\n2. 검증 방법"),
    [
      { kind: "paragraph", text: "**오류 요약**" },
      {
        kind: "list",
        ordered: true,
        start: 1,
        items: ["가능한 원인과 발생 경로", "검증 방법"],
      },
    ],
  );
});
