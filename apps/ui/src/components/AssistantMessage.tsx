import { useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { UiEntry } from "../store";

export function AssistantMessage({ entry }: { entry: Extract<UiEntry, { kind: "assistant" }> }) {
	const [showThinking, setShowThinking] = useState(false);
	return (
		<div className="message assistant">
			{entry.thinking && (
				<div className="thinking">
					<button className="ghost small" onClick={() => setShowThinking(!showThinking)}>
						{showThinking ? "▾" : "▸"} Thinking
					</button>
					{showThinking && <div className="thinking-body">{entry.thinking}</div>}
				</div>
			)}
			{entry.text && (
				<div className="markdown">
					<ReactMarkdown remarkPlugins={[remarkGfm]}>{entry.text}</ReactMarkdown>
				</div>
			)}
			{entry.streaming && !entry.text && !entry.thinking && <span className="cursor">▍</span>}
			{entry.streaming && entry.text && <span className="cursor">▍</span>}
		</div>
	);
}
