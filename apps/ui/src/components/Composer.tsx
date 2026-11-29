import { useMemo, useState, type KeyboardEvent } from "react";
import type { RpcSlashCommandInfo } from "@harness/protocol";

interface ComposerProps {
	busy: boolean;
	commands: RpcSlashCommandInfo[];
	actions: {
		prompt: (message: string, mode: "prompt" | "steer" | "followUp") => Promise<void>;
		abort: () => Promise<void>;
	};
}

export function Composer({ busy, commands, actions }: ComposerProps) {
	const [text, setText] = useState("");
	const [selected, setSelected] = useState(0);

	const slashQuery = text.startsWith("/") && !text.includes(" ") ? text.slice(1).toLowerCase() : null;
	const matches = useMemo(() => {
		if (slashQuery === null) return [];
		return commands.filter((c) => c.name.toLowerCase().startsWith(slashQuery)).slice(0, 8);
	}, [slashQuery, commands]);
	const showAutocomplete = slashQuery !== null && matches.length > 0;

	const send = async (mode: "prompt" | "steer" | "followUp") => {
		const message = text.trim();
		if (!message) return;
		setText("");
		await actions.prompt(message, mode);
	};

	const complete = (name: string) => {
		setText(`/${name} `);
	};

	const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
		if (showAutocomplete) {
			if (e.key === "ArrowDown") {
				e.preventDefault();
				setSelected((s) => Math.min(s + 1, matches.length - 1));
				return;
			}
			if (e.key === "ArrowUp") {
				e.preventDefault();
				setSelected((s) => Math.max(s - 1, 0));
				return;
			}
			if (e.key === "Tab" || (e.key === "Enter" && matches[selected])) {
				e.preventDefault();
				complete(matches[selected].name);
				setSelected(0);
				return;
			}
			if (e.key === "Escape") {
				e.preventDefault();
				setText(text + " ");
				return;
			}
		}
		if (e.key === "Enter" && !e.shiftKey) {
			e.preventDefault();
			if (!busy) void send("prompt");
		}
		if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
			e.preventDefault();
			void send(busy ? "steer" : "prompt");
		}
	};

	return (
		<div className="composer">
			<div className="composer-input-wrap">
				{showAutocomplete && (
					<div className="autocomplete">
						{matches.map((c, index) => (
							<button
								key={c.name}
								className={`autocomplete-item ${index === selected ? "selected" : ""}`}
								onMouseEnter={() => setSelected(index)}
								onClick={() => {
									complete(c.name);
									setSelected(0);
								}}
							>
								<span className="mono">/{c.name}</span>
								{c.description && <span className="muted small">{c.description}</span>}
							</button>
						))}
					</div>
				)}
				<textarea
					value={text}
					onChange={(e) => {
						setText(e.target.value);
						setSelected(0);
					}}
					onKeyDown={onKeyDown}
					placeholder={busy ? "Steer the agent… (⌘⏎ to steer)" : "Message pi… (Enter to send, / for commands)"}
					rows={3}
					spellCheck={false}
				/>
			</div>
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
