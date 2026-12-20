import { Fragment } from "react";
import { parseMarkdown } from "../utils/markdown";

function InlineText({ text }: { text: string }) {
  return (
    <>
      {text
        .split(/(`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|\*[^*\n]+\*)/g)
        .map((part, index) => {
          if (part.startsWith("`") && part.endsWith("`") && part.length > 2)
            return <code key={index}>{part.slice(1, -1)}</code>;
          if (
            (part.startsWith("**") && part.endsWith("**")) ||
            (part.startsWith("__") && part.endsWith("__"))
          )
            return <strong key={index}>{part.slice(2, -2)}</strong>;
          if (part.startsWith("*") && part.endsWith("*") && part.length > 2)
            return <em key={index}>{part.slice(1, -1)}</em>;
          return <Fragment key={index}>{part}</Fragment>;
        })}
    </>
  );
}

export default function MarkdownContent({ text }: { text: string }) {
  return (
    <div className="lct-markdown">
      {parseMarkdown(text).map((block, index) => {
        switch (block.kind) {
          case "heading":
            return (
              <h5 key={index}>
                <InlineText text={block.text} />
              </h5>
            );
          case "paragraph":
            return (
              <p key={index}>
                <InlineText text={block.text} />
              </p>
            );
          case "code":
            return (
              <div className="lct-markdown-code" key={index}>
                <div className="lct-markdown-code-label">
                  {block.language || "코드 예시"}
                </div>
                <pre tabIndex={0} aria-label="Markdown 코드 블록">
                  <code>{block.text}</code>
                </pre>
              </div>
            );
          case "list": {
            const List = block.ordered ? "ol" : "ul";
            return (
              <List key={index} start={block.ordered ? block.start : undefined}>
                {block.items.map((item, itemIndex) => (
                  <li key={itemIndex}>
                    <InlineText text={item} />
                  </li>
                ))}
              </List>
            );
          }
        }
      })}
    </div>
  );
}
