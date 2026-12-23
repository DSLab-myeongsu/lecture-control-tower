// 기존 설문 문항과 응답 선택지 정의.
export const SEAT_LIMIT = 32;
export const SEAT = {
  key: "seat",
  title: "좌석 번호",
  options: [],
  required: true,
  hint: "좌석에 표시된 번호를 숫자로 입력해 주세요. 예 12",
  scored: false,
};
export const LEGACY_PACE = {
  key: "pace",
  title: "어떤 진행 속도가 편하신가요?",
  options: [
    "매우 천천히 · 한 단계씩 함께 따라가고 싶어요",
    "조금 천천히 · 새 기능을 실습할 시간을 넉넉히 갖고 싶어요",
    "보통 · 핵심 단계에서 잠시 멈추면 좋겠어요",
    "조금 빠르게 · 익숙한 부분은 간단히 지나가도 좋아요",
    "빠르게 · 핵심 위주로 진행해도 괜찮아요",
  ],
  required: true,
  hint: "",
  scored: false,
};
export const COURSES = [
  {
    slug: "data-intelligence",
    tag: "데이터 분석",
    title: "인공지능 기반 데이터 인텔리전스 실무 전략",
    description:
      "AI로 데이터를 정리하고 분석해 봅니다. 논문과 특허에서 기술 동향을 살피는 방법도 다룹니다.",
    questions: [
      {
        key: "seat",
        title: "좌석 번호",
        options: [],
        required: true,
        hint: "좌석에 표시된 번호를 숫자로 입력해 주세요. 예 12",
        scored: false,
      },
      {
        key: "age",
        title: "연령대를 알려주세요.",
        options: ["19세 이하", "20대", "30대", "40대", "50대", "60세 이상"],
        required: false,
        hint: "",
        scored: false,
      },
      {
        key: "experience",
        title: "엑셀이나 구글 스프레드시트로 데이터를 얼마나 다뤄보셨나요?",
        options: [
          "거의 써본 적이 없어요",
          "표에 데이터를 입력한 정도예요",
          "정렬이나 필터로 필요한 데이터를 찾아봤어요",
          "함수나 차트를 써서 데이터를 요약해 봤어요",
          "피벗 테이블이나 여러 함수를 조합해 분석해 봤어요",
        ],
        required: true,
        hint: "",
        scored: false,
      },
      {
        key: "skills",
        title: "Python으로 데이터를 분석해 보신 적이 있나요?",
        options: [
          "Python을 써본 적이 없어요",
          "Python을 써봤지만 데이터 분석은 처음이에요",
          "안내를 보며 데이터 분석 예제 코드를 실행해 봤어요",
          "기존 분석 코드를 고쳐 내 데이터로 실행해 봤어요",
          "Python으로 직접 분석 코드를 작성해 봤어요",
        ],
        required: true,
        hint: "",
        scored: false,
      },
      {
        key: "difficulty",
        title: "어느 정도의 난이도를 원하시나요?",
        options: [
          "입문 · 기본 개념과 용어부터 설명해 주세요",
          "초급 · 쉬운 예제를 안내에 따라 해보고 싶어요",
          "기본 · 기초는 짧게 짚고 실습을 많이 하고 싶어요",
          "중급 · 배운 기능을 직접 다른 예제에 적용해 보고 싶어요",
          "심화 · 응용 방법이나 실무 사례까지 다루고 싶어요",
        ],
        required: true,
        hint: "",
        scored: false,
      },
      {
        key: "interest",
        title: "이번 강의에서 가장 배우고 싶은 내용은 무엇인가요?",
        options: [
          "표에서 패턴을 찾고 차트로 표현하기",
          "빈칸이나 중복이 있는 데이터 정리하기",
          "AI로 분류·예측 모델 만들기",
          "논문·특허에서 기술 동향 파악하기",
          "아직 잘 모르겠어요",
        ],
        required: true,
        hint: "가장 관심 있는 주제 하나를 골라주세요.",
        scored: false,
      },
    ],
  },
  {
    slug: "ai-agents",
    tag: "업무 자동화",
    title: "바로 사용하는 AI 에이전트 실무 집중 교육",
    description:
      "반복 업무를 자동화하고, 역할을 나눠 함께 일하는 AI 에이전트를 설계해 봅니다.",
    questions: [
      {
        key: "seat",
        title: "좌석 번호",
        options: [],
        required: true,
        hint: "좌석에 표시된 번호를 숫자로 입력해 주세요. 예 12",
        scored: false,
      },
      {
        key: "age",
        title: "연령대를 알려주세요.",
        options: ["19세 이하", "20대", "30대", "40대", "50대", "60세 이상"],
        required: false,
        hint: "",
        scored: false,
      },
      {
        key: "experience",
        title: "여러 단계로 이뤄진 반복 업무를 자동화해 보신 적이 있나요?",
        options: [
          "자동화해 본 적이 없어요",
          "자동화가 작동하는 모습을 보거나 완성된 예제를 써봤어요",
          "예제를 따라 자동화를 만들어 봤어요",
          "기존 자동화를 수정해 실제 업무에 적용해 봤어요",
          "여러 도구를 연결해 실제 업무에 필요한 자동화를 직접 설계해 봤어요",
        ],
        required: true,
        hint: "예를 들어 새 요청이 들어오면 내용을 요약해 기록하고 알림을 보내는 작업입니다.",
        scored: false,
      },
      {
        key: "skills",
        title: "Python 코드를 실행해 보신 적이 있나요?",
        options: [
          "실행해 본 적이 없어요",
          "안내를 보며 예제 코드를 실행해 봤어요",
          "예제 코드의 입력값이나 간단한 조건을 바꿔 실행해 봤어요",
          "필요한 패키지를 설치하고 코드를 직접 수정해 실행할 수 있어요",
          "필요한 코드를 직접 작성하고 실행 오류도 해결할 수 있어요",
        ],
        required: true,
        hint: "",
        scored: false,
      },
      {
        key: "difficulty",
        title: "어느 정도의 난이도를 원하시나요?",
        options: [
          "입문 · 기본 개념과 용어부터 설명해 주세요",
          "초급 · 쉬운 예제를 안내에 따라 해보고 싶어요",
          "기본 · 기초는 짧게 짚고 실습을 많이 하고 싶어요",
          "중급 · 배운 기능을 직접 다른 예제에 적용해 보고 싶어요",
          "심화 · 응용 방법이나 실무 사례까지 다루고 싶어요",
        ],
        required: true,
        hint: "",
        scored: false,
      },
      {
        key: "interest",
        title: "이번 강의에서 가장 배우고 싶은 내용은 무엇인가요?",
        options: [
          "AI에 목표와 조건을 정해 일을 맡기기",
          "Make로 반복 업무 자동화하기",
          "CrewAI로 역할이 다른 AI 에이전트 연결하기",
          "결과를 검증하고 실제 업무에 안전하게 적용하기",
          "아직 잘 모르겠어요",
        ],
        required: true,
        hint: "가장 관심 있는 주제 하나를 골라주세요.",
        scored: false,
      },
    ],
  },
  {
    slug: "chatgpt",
    tag: "생성형 AI",
    title: "ChatGPT 활용 마스터",
    description:
      "질문 작성의 기초부터 자료 제작, 엑셀·데이터 활용, 웹페이지 만들기까지 실습합니다.",
    questions: [
      {
        key: "seat",
        title: "좌석 번호",
        options: [],
        required: true,
        hint: "좌석에 표시된 번호를 숫자로 입력해 주세요. 예 12",
        scored: false,
      },
      {
        key: "age",
        title: "연령대를 알려주세요.",
        options: ["19세 이하", "20대", "30대", "40대", "50대", "60세 이상"],
        required: false,
        hint: "",
        scored: false,
      },
      {
        key: "experience",
        title:
          "최근 한 달 동안 ChatGPT나 비슷한 생성형 AI를 얼마나 자주 사용하셨나요?",
        options: [
          "사용한 적이 없어요",
          "한 달에 1~3일 정도 사용했어요",
          "보통 일주일에 1~2일 사용했어요",
          "보통 일주일에 3~5일 사용했어요",
          "거의 매일 사용했어요",
        ],
        required: true,
        hint: "",
        scored: false,
      },
      {
        key: "skills",
        title: "AI에게 원하는 답을 얻기 위해 질문을 어떻게 써보셨나요?",
        options: [
          "질문을 써본 적이 없어요",
          "키워드나 짧은 질문을 입력해 봤어요",
          "어떤 상황에서 왜 필요한 답인지 덧붙여 봤어요",
          "원하는 답변 형식이나 예시까지 함께 제시해 봤어요",
          "나온 답을 비교하면서 질문이나 예시를 여러 번 수정해 봤어요",
        ],
        required: true,
        hint: "",
        scored: false,
      },
      {
        key: "difficulty",
        title: "어느 정도의 난이도를 원하시나요?",
        options: [
          "입문 · 기본 개념과 용어부터 설명해 주세요",
          "초급 · 쉬운 예제를 안내에 따라 해보고 싶어요",
          "기본 · 기초는 짧게 짚고 실습을 많이 하고 싶어요",
          "중급 · 배운 기능을 직접 다른 예제에 적용해 보고 싶어요",
          "심화 · 응용 방법이나 실무 사례까지 다루고 싶어요",
        ],
        required: true,
        hint: "",
        scored: false,
      },
      {
        key: "interest",
        title: "이번 강의에서 가장 배우고 싶은 내용은 무엇인가요?",
        options: [
          "원하는 답을 얻기 위한 질문 작성",
          "문서나 발표 자료 만들기",
          "이미지나 영상 콘텐츠 만들기",
          "엑셀 자동화나 데이터 시각화",
          "AI로 간단한 웹페이지 만들기",
          "아직 잘 모르겠어요",
        ],
        required: true,
        hint: "가장 관심 있는 주제 하나를 골라주세요.",
        scored: false,
      },
    ],
  },
];
export const COURSE_BY_SLUG = new Map(
  COURSES.map((course) => [course.slug, course]),
);
const EVALUATION_RATINGS = [
  {
    key: "satisfaction",
    title: "강의 전반에 얼마나 만족하셨나요?",
    options: [
      "1 · 매우 불만족",
      "2 · 불만족",
      "3 · 보통",
      "4 · 만족",
      "5 · 매우 만족",
    ],
    required: true,
    hint: "",
    scored: true,
  },
  {
    key: "clarity",
    title: "강의 설명과 예시는 이해하기 쉬웠나요?",
    options: [
      "1 · 전혀 그렇지 않음",
      "2 · 그렇지 않음",
      "3 · 보통",
      "4 · 그렇다",
      "5 · 매우 그렇다",
    ],
    required: true,
    hint: "",
    scored: true,
  },
  {
    key: "usefulness",
    title: "배운 내용을 업무나 학습에 활용할 수 있을 것 같나요?",
    options: [
      "1 · 전혀 그렇지 않음",
      "2 · 그렇지 않음",
      "3 · 보통",
      "4 · 그렇다",
      "5 · 매우 그렇다",
    ],
    required: true,
    hint: "",
    scored: true,
  },
  {
    key: "pace",
    title: "실제 강의 속도는 어땠나요?",
    options: [
      "매우 느렸다",
      "조금 느렸다",
      "적절했다",
      "조금 빨랐다",
      "매우 빨랐다",
    ],
    required: true,
    hint: "",
    scored: false,
  },
  {
    key: "difficulty",
    title: "실제 강의 난이도는 어땠나요?",
    options: [
      "매우 쉬웠다",
      "조금 쉬웠다",
      "적절했다",
      "조금 어려웠다",
      "매우 어려웠다",
    ],
    required: true,
    hint: "",
    scored: false,
  },
];
const EVALUATION_EXAMPLES = {
  "data-intelligence": [
    "데이터 정리, Python 분석, 기술 동향 조사 등 기억나는 내용을 적어주세요.",
    "예를 들어 Python 실습 실행 순서를 한 장으로 정리해 주면 좋겠다는 식으로 적어주세요.",
  ],
  "ai-agents": [
    "반복 업무 자동화, Make, CrewAI 등 기억나는 사례나 실습을 적어주세요.",
    "예를 들어 Make 연결 오류를 함께 해결할 시간이 더 필요했다는 식으로 적어주세요.",
  ],
  chatgpt: [
    "질문 작성, 발표 자료, 엑셀, 웹페이지 만들기 등 기억나는 실습을 적어주세요.",
    "예를 들어 프롬프트를 바꾸기 전후의 결과를 비교해 보면 좋겠다는 식으로 적어주세요.",
  ],
};
export function evaluationQuestions(course) {
  const [helpful, improvement] = EVALUATION_EXAMPLES[course.slug];
  return [
    ...EVALUATION_RATINGS,
    {
      key: "helpful",
      title: "가장 도움이 된 내용은 무엇이며, 왜 도움이 되었나요?",
      options: [],
      required: false,
      hint: helpful,
      scored: false,
    },
    {
      key: "improvement",
      title:
        "다음 강의에서 한 가지를 바꾼다면, 어느 부분을 어떻게 바꾸면 좋을까요?",
      options: [],
      required: false,
      hint: improvement,
      scored: false,
    },
  ];
}
