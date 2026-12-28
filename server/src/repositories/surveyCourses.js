// 기존 설문 강의명과 별칭을 동일한 설문 식별자로 연결한다.
const courses = {
  "data-intelligence": [
    "데이터 인텔리전스",
    "데이터 분석",
    "인공지능 기반 데이터 인텔리전스 실무 전략",
  ],
  "ai-agents": [
    "AI 에이전트",
    "업무 자동화",
    "바로 사용하는 AI 에이전트 실무 집중 교육",
    "AI Agent",
    "AI Agents",
  ],
  chatgpt: ["ChatGPT 활용", "생성형 AI", "ChatGPT 활용 마스터"],
};

export function resolveSurveyCourse(lectureName) {
  const normalize = (name) => name.trim().toLowerCase().replace(/\s+/g, " ");
  const name = normalize(lectureName ?? "");
  return Object.entries(courses).find(([slug, aliases]) =>
    [slug, ...aliases].some((alias) => normalize(alias) === name),
  )?.[0];
}
