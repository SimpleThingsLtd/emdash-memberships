import * as React from "react";
import { adminRequest } from "./download.js";
import { DestinationsPanel, type DestinationList } from "./destinations-panel.js";
import type { Question } from "./profile.js";

interface Settings { destinations: DestinationList; questions: Question[]; revision: string | null; eventTypes: string[]; webhook: { enabled: boolean; types: string[]; host: string | null; revision: string | null } }
interface EventRow { id: string; type: string; occurredAt: string; delivery: string; attempts: number }
export function SettingsPanel() {
	const [data, setData] = React.useState<Settings | null>(null), [notice, setNotice] = React.useState(""), [busy, setBusy] = React.useState(false);
	const [events, setEvents] = React.useState<EventRow[]>([]), [cursor, setCursor] = React.useState<string | null>(null);
	async function loadEvents(next?: string) {
		const page = await adminRequest<{ rows: EventRow[]; cursor: string | null }>("member-lookup?resource=events&limit=20" + (next ? "&cursor=" + encodeURIComponent(next) : ""));
		setEvents((prev) => next ? [...prev, ...page.rows] : page.rows); setCursor(page.cursor);
	}
	async function reload() {
		setData(await adminRequest<Settings>("member-operations", { action: "settings" }));
		await loadEvents();
	}
	React.useEffect(() => { void reload().catch((e) => setNotice(e.message)); }, []);
	async function act(input: unknown) {
		setBusy(true);
		try { await adminRequest("member-operations", input); await reload(); setNotice("Saved."); }
		catch (e) { setNotice((e as Error).message); } finally { setBusy(false); }
	}
	function change(index: number, patch: Partial<Question>) {
		if (data) setData({ ...data, questions: data.questions.map((q, i) => i === index ? { ...q, ...patch } : q) });
	}
	if (!data) return <p role="status">{notice || "Loading settings…"}</p>;
	const { webhook } = data;
	return <><section><h2>Profile and signup questions</h2>
		<form onSubmit={(e) => { e.preventDefault(); void act({ action: "questions", questions: data.questions, revision: data.revision }); }}>
			{data.questions.map((q, i) => <fieldset key={i}><legend>Question {i + 1}</legend>
				<label>Field key <input required value={q.key} pattern="[a-z][a-z0-9_]*" onChange={(e) => change(i, { key: e.target.value })} /></label>
				<label>Question <input required value={q.label} onChange={(e) => change(i, { label: e.target.value })} /></label>
				<label>Answer type <select value={q.type} onChange={(e) => change(i, { type: e.target.value as Question["type"] })}>
					{["text", "textarea", "url", "checkbox", "select", "multiselect"].map((t) => <option key={t}>{t}</option>)}</select></label>
				{q.type.includes("select") && <label>Choices, one per line <textarea required value={q.options.join("\n")} onChange={(e) => change(i, { options: e.target.value.split("\n") })} /></label>}
				<label><input type="checkbox" checked={q.required} onChange={(e) => change(i, { required: e.target.checked })} /> Required</label>
				<label><input type="checkbox" checked={q.atSignup} onChange={(e) => change(i, { atSignup: e.target.checked })} /> Ask at signup</label>
				<button type="button" onClick={() => setData({ ...data, questions: data.questions.filter((_, n) => n !== i) })}>Remove question</button>
			</fieldset>)}
			<button type="button" onClick={() => setData({ ...data, questions: [...data.questions, { key: "", label: "", type: "text", required: false, atSignup: true, options: [] }] })}>Add question</button>
			<button disabled={busy}>Save questions</button>
		</form></section>
		<DestinationsPanel data={data.destinations} events={data.eventTypes} questions={data.questions} reload={reload} />
		<section><h2>Host webhook and activity log</h2>
			<p>{webhook.host ? "Destination: " + webhook.host : "No host webhook is configured."}</p>
			<label><input type="checkbox" disabled={!webhook.host} checked={Boolean(webhook.host && webhook.enabled)} onChange={(e) => setData({ ...data, webhook: { ...webhook, enabled: e.target.checked } })} /> Deliver events</label>
			<label>Event types (empty selection delivers all)
				<select multiple value={webhook.types} onChange={(e) => setData({ ...data, webhook: { ...webhook, types: Array.from(e.target.selectedOptions).map((o) => o.value) } })}>
					{data.eventTypes.map((t) => <option key={t}>{t}</option>)}</select>
			</label>
			<button type="button" disabled={busy || !webhook.host} onClick={() => void act({ action: "webhook", enabled: webhook.enabled, types: webhook.types, revision: webhook.revision })}>Save delivery settings</button>
			<button type="button" disabled={busy} onClick={() => void act({ action: "deliver" })}>Deliver queued events</button>
			<table><thead><tr><th>Event</th><th>Time</th><th>Delivery</th><th>Attempts</th></tr></thead><tbody>
				{events.map((event) => <tr key={event.id}><td>{event.type}</td><td>{event.occurredAt}</td><td>{event.delivery}</td><td>{event.attempts} {event.delivery === "failed" && <button type="button" disabled={busy} onClick={() => void act({ action: "redeliver", id: event.id })}>Replay</button>}</td></tr>)}</tbody></table>
			{cursor && <button type="button" onClick={() => void loadEvents(cursor).catch((e) => setNotice(e.message))}>More events</button>}
		</section><p role="status">{notice}</p></>;
}
