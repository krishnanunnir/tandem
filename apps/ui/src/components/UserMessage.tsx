import type { UiEntry } from "../store";

export function UserMessage({ entry }: { entry: Extract<UiEntry, { kind: "user" }> }) {
	return (
		<div className="message user">
			<div className="bubble">{entry.text}</div>
		</div>
	);
}
