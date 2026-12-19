import * as React from "react";
import { adminRequest } from "./download.js";
import type { Destination } from "./destinations.js";
import type { Question } from "./profile.js";

type Item = Omit<Destination, "credential" | "generation">;
export interface DestinationList { items: Item[]; revision: string | null }
interface Row { id: string; type: string; occurredAt: string; attempts: number; delivery: string; lastStatus?: number }
export function DestinationsPanel({ data, events, questions, reload }: { data: DestinationList; events: string[]; questions: Question[]; reload: () => Promise<void> }) {
	const [selected, select] = React.useState("");
	const [notice, setNotice] = React.useState(""), [secret, showSecret] = React.useState(""), [busy, setBusy] = React.useState(false);
	const [rows, setRows] = React.useState<Row[]>([]), [cursor, setCursor] = React.useState<string | null>(null);
	const item = data.items.find(d => d.id === selected);
	async function history(next?: string) {
		const page = await adminRequest<{ rows: Row[]; cursor: string | null }>("member-operations", { action: "destination-history", id: selected, cursor: next });
		setRows(old => next ? [...old, ...page.rows] : page.rows); setCursor(page.cursor);
	}
	async function save(input: Record<string, unknown>) {
		setBusy(true); showSecret("");
		try {
			const result = await adminRequest<{ secret?: string; id?: string }>("member-operations", { ...input, revision: data.revision });
			if (result.secret) showSecret(result.secret);
			if (result.id) select(input.action === "destination-remove" ? "" : result.id);
			setRows([]); setCursor(null); await reload(); setNotice("Saved.");
		} catch (e) { setNotice((e as Error).message); } finally { setBusy(false); }
	}
	return <section><h2>Integration destinations</h2>
		<label>Destination <select value={selected} onChange={e => { select(e.target.value); setRows([]); setCursor(null); showSecret(""); setNotice(""); }}>
			<option value="">Add a destination</option>{data.items.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
		</select></label>
		<form key={selected + data.revision} onSubmit={e => {
			e.preventDefault(); const f = new FormData(e.currentTarget);
			void save({ action: item ? "destination-edit" : "destination-add", id: item?.id, name: f.get("name"), url: f.get("url") || null,
				enabled: f.has("enabled"), types: f.getAll("types"), profileFields: f.getAll("fields") });
		}}><fieldset disabled={busy}>
			<label>Name <input name="name" required maxLength={100} defaultValue={item?.name} /></label>
			<label>Webhook HTTPS URL <input name="url" type="url" readOnly={!!item} defaultValue={item?.url ?? ""} /></label>
			<p>Leave the URL empty to let a subscriber read and acknowledge events through the member event feed.</p>
			<label>Event types (empty delivers all) <select name="types" multiple defaultValue={item?.types ?? []}>{events.map(t => <option key={t}>{t}</option>)}</select></label>
			{questions.length > 0 && <label>Profile answers to share on signup and profile updates <select name="fields" multiple defaultValue={item?.profileFields ?? []}>
				{questions.map(q => <option key={q.key} value={q.key}>{q.label}</option>)}
			</select></label>}
			<label><input name="enabled" type="checkbox" defaultChecked={item?.enabled ?? true} /> Enabled</label>
			{item && <p>Disabling this destination or changing its filters retires its outstanding deliveries.</p>}
			<button>{item ? "Save destination" : "Create destination"}</button>
		</fieldset></form>
		{item && <><p>Destination ID <code>{item.id}</code></p>
			<button type="button" disabled={busy} onClick={() => void save({ action: "destination-rotate", id: item.id })}>Rotate {item.url ? "signing" : "subscriber"} key</button>
			<button type="button" disabled={busy} onClick={() => void save({ action: "destination-remove", id: item.id })}>Remove destination</button>
			<button type="button" disabled={busy} onClick={() => void history().catch(e => setNotice(e.message))}>View deliveries</button></>}
		{secret && <p role="status">Copy this {item?.url ? "signing" : "subscriber"} key now. It is shown once. <code>{secret}</code></p>}
		{rows.length > 0 && <table><thead><tr><th>Event</th><th>Time</th><th>Delivery</th><th>Attempts</th><th>HTTP status</th></tr></thead><tbody>
			{rows.map(row => <tr key={row.id}><td>{row.type}</td><td>{row.occurredAt}</td><td>{row.delivery}</td><td>{row.attempts}</td><td>{row.lastStatus === 0 ? "No HTTP response" : row.lastStatus ?? "—"}
				{row.delivery === "failed" && <button type="button" disabled={busy} onClick={() => void save({ action: "redeliver", destination: selected, id: row.id })}>Replay</button>}</td></tr>)}
		</tbody></table>}
		{cursor && <button type="button" onClick={() => void history(cursor).catch(e => setNotice(e.message))}>More deliveries</button>}
		<p role="status">{notice}</p></section>;
}
