import { useRef, type ReactNode } from "react";
import {
  CircleAlert,
  CircleCheck,
  Inbox,
  X,
  type LucideIcon,
} from "lucide-react";
import type { Notice } from "./reportsApi";

// 리포트 한 쪽의 너비(px). A4 용지의 96dpi 기준이다.
const PAPER_WIDTH = 794;

export function PageHeading({
  icon: Icon,
  title,
  description,
  children,
}: {
  icon: LucideIcon;
  title: string;
  description: string;
  children?: ReactNode;
}) {
  return (
    <header className="lct-page-heading">
      <div className="lct-page-title">
        <span className="lct-page-icon">
          <Icon size={23} aria-hidden="true" />
        </span>
        <div>
          <h2>{title}</h2>
          <p>{description}</p>
        </div>
      </div>
      {children}
    </header>
  );
}

export function StatusLabel({ tone, text }: { tone: string; text: string }) {
  return <span className={`lct-request-status ${tone}`}>{text}</span>;
}

export function Stat({
  tone,
  label,
  count,
  unit,
  icon: Icon,
}: {
  tone: string;
  label: string;
  count: number;
  unit: string;
  icon: LucideIcon;
}) {
  return (
    <article className={`lct-card lct-stat lct-help-stat ${tone}`}>
      <span>{label}</span>
      <i className="lct-help-stat-icon">
        <Icon size={18} aria-hidden="true" />
      </i>
      <strong>
        {count}
        <small>{unit}</small>
      </strong>
    </article>
  );
}

export function EmptyList({ title, text }: { title: string; text?: string }) {
  return (
    <div className="lct-empty-history">
      <Inbox aria-hidden="true" />
      <strong>{title}</strong>
      {text && <span>{text}</span>}
    </div>
  );
}

export function NoticeMessage({
  notice,
  onClose,
}: {
  notice: Notice | null;
  onClose: () => void;
}) {
  if (!notice?.text) return null;
  const Icon = notice.failed ? CircleAlert : CircleCheck;
  return (
    <div
      className={`lct-report-notice ${notice.failed ? "failed" : ""}`}
      role={notice.failed ? "alert" : "status"}
    >
      <Icon size={20} aria-hidden="true" />
      <p>
        {notice.text}
        {notice.detail && <small>{notice.detail}</small>}
      </p>
      <button type="button" aria-label="알림 닫기" onClick={onClose}>
        <X size={16} aria-hidden="true" />
      </button>
    </div>
  );
}

// 용지 크기의 문서를 화면 너비에 맞추고 끝까지 펼쳐 표시한다.
export function Paper({ src, title }: { src: string; title: string }) {
  const ref = useRef<HTMLIFrameElement>(null);

  function fit() {
    const frame = ref.current;
    const page = frame?.contentDocument?.body;
    const paper = frame?.parentElement;
    if (!frame || !page || !paper?.clientWidth) return;
    const scale = paper.clientWidth / PAPER_WIDTH;
    frame.style.height = `${page.scrollHeight}px`;
    frame.style.transform = `scale(${scale})`;
    paper.style.height = `${page.scrollHeight * scale}px`;
  }

  function observe(paper: HTMLDivElement | null) {
    if (!paper) return;
    const observer = new ResizeObserver(fit);
    observer.observe(paper);
    return () => observer.disconnect();
  }

  return (
    <div className="lct-report-paper" ref={observe}>
      <iframe
        ref={ref}
        src={src}
        title={title}
        sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
        onLoad={() => {
          fit();
          void ref.current?.contentDocument?.fonts.ready.then(fit);
        }}
      />
    </div>
  );
}
