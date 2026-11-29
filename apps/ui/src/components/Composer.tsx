import { useState, type KeyboardEvent } from "react";

interface ComposerProps {
	busy: boolean;
	actions: {
		prompt: (message: string, mode: "prompt" | "steer" | "followUp") => Promise<void>;
		abort: () => Promise<void>;
	};
}

export function Composer({ busy, actions }: ComposerProps) {
	const [text, setText] = useState("");

	const send = async (mode: "prompt" | "steer" | "followUp") => {
		const message = text.trim();
		if (!message) return;
		setText("");
		await actions.prompt(message, mode);
	};

	const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
		if (e.key === "Enter" && !e.shiftKey) {
			e.preventDefault();
			if (!busy) void send("prompt");
		}
	};

	return (
		<div className="composer">
			<textarea
				value={text}
				onChange={(e) => setText(e.target.value)}
				onKeyDown={onKeyDown}
				placeholder={busy ? "Steer the agent… (Enter to queue)" : "Message pi… (Enter to send)"}
				rows={3}
				spellCheck={false}
			/>
			<div className="composer-actions">
				{busy ? (
					<>
						<button className="secondary" onClick={() => void send("steer")} disabled={!text.trim()}>
							Steer
						</button>
						<button className="secondary" onClick={() => void send("followUp")} disabled={!text.trim()}>
							Queue
						</button>
						<button className="primary" onClick={() => void actions.abort()}>
							■ Stop
						</button>
					</>
				) : (
					<button className="primary" onClick={() => void send("prompt")} disabled={!text.trim()}>
						Send ↵
					</button>
				)}
			</div>
		</div>
	);
}
