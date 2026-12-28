// 원형 차트의 실제 비율은 반올림한 퍼센트가 아닌 응답 수로 계산한다.
const colors = [
  "#6650b3",
  "#327fba",
  "#208f80",
  "#e2a13c",
  "#d36a87",
  "#8c9b42",
  "#8c72ce",
  "#36a5c0",
  "#d57d45",
  "#64748b",
  "#b05ba2",
  "#2e9e65",
  "#435a9a",
  "#c5a247",
  "#9a6a53",
  "#55a6a3",
  "#b84f66",
  "#7e87c7",
  "#517e48",
  "#b290c0",
  "#577e89",
  "#a56d30",
  "#c58c9d",
  "#718096",
];
export const emptyColor = "#e5e7eb";

export function surveySegments(options, total) {
  let offset = 0;
  return options.map((option, index) => {
    const fraction = total > 0 ? option.count / total : 0;
    const segment = {
      ...option,
      color:
        option.label === "미응답" ? "#a9a5b4" : colors[index % colors.length],
      fraction,
      offset,
    };
    offset += fraction;
    return segment;
  });
}

export function donutCircles(segments) {
  // pathLength=100을 사용하여 동일한 비율을 모든 SVG 크기에 적용한다.
  return segments
    .filter(({ fraction }) => fraction > 0)
    .map(({ color, fraction, offset }) => ({
      stroke: color,
      "stroke-dasharray": `${fraction * 100} ${(1 - fraction) * 100}`,
      "stroke-dashoffset": String(-offset * 100),
    }));
}
