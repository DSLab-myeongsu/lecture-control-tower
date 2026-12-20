import {
  MousePointer2,
  MousePointerClick,
  Move,
  Scan,
  Hand,
} from "lucide-react";

export default function SeatEditingGuide() {
  return (
    <ul className="lct-edit-guide" aria-label="좌석 편집 방법">
      <li>
        <span className="lct-guide-icon">
          <MousePointer2 size={19} aria-hidden="true" />
        </span>
        <div>
          <strong>좌석 추가</strong>
          <span className="lct-guide-gesture">빈 칸 클릭</span>
        </div>
      </li>
      <li>
        <span className="lct-guide-icon">
          <Move size={19} aria-hidden="true" />
        </span>
        <div>
          <strong>개별·다중 이동 및 교환</strong>
          <span className="lct-guide-gesture">미접속 좌석 드래그</span>
        </div>
      </li>
      <li>
        <span className="lct-guide-icon">
          <Scan size={19} aria-hidden="true" />
        </span>
        <div>
          <strong>영역·다중 선택</strong>
          <span className="lct-guide-gesture">
            배치도 빈 공간·여백 드래그 또는 좌석 오른쪽 클릭
          </span>
        </div>
      </li>
      <li>
        <span className="lct-guide-icon">
          <MousePointerClick size={19} aria-hidden="true" />
        </span>
        <div>
          <strong>좌석 삭제</strong>
          <span className="lct-guide-gesture">기존 좌석 클릭</span>
        </div>
      </li>
      <li>
        <span className="lct-guide-icon">
          <Hand size={19} aria-hidden="true" />
        </span>
        <div>
          <strong>화면 이동</strong>
          <span className="lct-guide-gesture">오른쪽 버튼 드래그</span>
        </div>
      </li>
    </ul>
  );
}
