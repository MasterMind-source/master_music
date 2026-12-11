import type { ReactNode } from "react";
function inline(text: string) {
  return text
    .split(/(\*\*[^*]+\*\*|`[^`]+`)/g)
    .map((s, i) =>
      s.startsWith("**") ? (
        <strong key={i}>{s.slice(2, -2)}</strong>
      ) : s.startsWith("`") ? (
        <code key={i}>{s.slice(1, -1)}</code>
      ) : (
        s
      ),
    );
}
export function Markdown({ text }: { text: string }) {
  const lines = text.split("\n"),
    out: ReactNode[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i],
      key = i;
    if (line.startsWith("```")) {
      const body = [];
      while (++i < lines.length && !lines[i].startsWith("```"))
        body.push(lines[i]);
      out.push(
        <pre key={key}>
          <code>{body.join("\n")}</code>
        </pre>,
      );
    } else if (/^[-*] /.test(line)) {
      const items = [line];
      while (/^[-*] /.test(lines[i + 1] ?? "")) items.push(lines[++i]);
      out.push(
        <ul key={key}>
          {items.map((s, j) => (
            <li key={j}>{inline(s.slice(2))}</li>
          ))}
        </ul>,
      );
    } else if (/^#{1,6} /.test(line))
      out.push(<h3 key={key}>{inline(line.replace(/^#+ /, ""))}</h3>);
    else if (line) out.push(<p key={key}>{inline(line)}</p>);
  }
  return <>{out}</>;
}
