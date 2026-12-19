import * as React from "react";
import type { GrantBatch, batchSummary } from "./bulk-grants.js";
import { adminRequest } from "./download.js";

type BatchList = { batches: ReturnType<typeof batchSummary>[]; cursor: string | null };
type Plan = { id: string; name?: string; scopeType: string; scopeKey: string };
const route = "member-bulk-grants";

export function BulkGrantsPanel() {
	const [plans, setPlans] = React.useState<Plan[] | null>(null);
	const [saved, setSaved] = React.useState<BatchList>({ batches: [], cursor: null });
	const [batch, setBatch] = React.useState<GrantBatch | null>(null);
	const [busy, setBusy] = React.useState(false), [running, setRunning] = React.useState(false);
	const [message, setMessage] = React.useState("");
	const stop = React.useRef(false);
	const previewKey = React.useRef<{ payload: string; id: string } | null>(null);
	React.useEffect(() => {
		let current = true;
		void Promise.all([adminRequest<{ plans: Plan[] }>("entitlement-operations", { action: "list" }),
			adminRequest<BatchList>(route, { action: "list" })]).then(([catalog, list]) => {
			if (current) { setPlans(catalog.plans); setSaved(list); }
		}, (error: Error) => { if (current) setMessage(error.message); });
		return () => { current = false; stop.current = true; };
	}, []);

	async function review(form: HTMLFormElement) {
		const fields = new FormData(form);
		const addresses = String(fields.get("addresses") ?? "").trimEnd().split(/\r?\n/);
		const input = { addresses, planId: fields.get("plan"), days: Number(fields.get("days")), reason: fields.get("reason") };
		const payload = JSON.stringify(input);
		if (previewKey.current?.payload !== payload) previewKey.current = { payload, id: crypto.randomUUID() };
		setBusy(true); setMessage("");
		try { setBatch(await adminRequest<GrantBatch>(route, { action: "preview", id: previewKey.current.id, ...input })); }
		catch (error) { setMessage((error as Error).message); } finally { setBusy(false); }
	}

	async function open(id: string) {
		setBusy(true); setMessage("");
		try { setBatch(await adminRequest<GrantBatch>(route, { action: "get", id })); }
		catch (error) { setMessage((error as Error).message); } finally { setBusy(false); }
	}

	async function apply(review: GrantBatch) {
		setBusy(true); setRunning(true); setMessage(""); stop.current = false;
		try {
			let next = review;
			while (!stop.current && next.rows.some(row => row.status === "ready")) {
				next = await adminRequest<GrantBatch>(route, { action: "apply", id: review.id });
				setBatch(next);
			}
			setMessage(next.rows.some(row => row.status === "ready") ? "Paused. Resume this saved batch when ready." : "Batch complete.");
		} catch (error) { setMessage((error as Error).message + " Reopen this saved batch to resume."); }
		finally { setRunning(false); setBusy(false); }
	}

	async function list(more = false) {
		setBusy(true); setMessage("");
		try {
			const result = await adminRequest<BatchList>(route, { action: "list", ...(more && saved.cursor ? { cursor: saved.cursor } : {}) });
			setSaved(more ? { ...result, batches: [...saved.batches, ...result.batches] } : result);
			if (!more) { setBatch(null); previewKey.current = null; }
		} catch (error) { setMessage((error as Error).message); } finally { setBusy(false); }
	}

	const ready = batch?.rows.filter(row => row.status === "ready").length ?? 0;
	return <section><h2>Bulk complimentary grants</h2>
		{batch ? <>
			<h3>Review grants for {batch.planName}</h3>
			<p>{batch.days} days per member · {batch.reason}</p>
			<p>Reviewed by {batch.reviewedBy} on {batch.createdAt}. {batch.approvedBy && <>Approved by {batch.approvedBy}.</>}</p>
			<p>{ready} ready · {batch.rows.filter(row => row.status === "applied").length} applied</p>
			<table><thead><tr><th>Line</th><th>Email</th><th>Result</th><th>Starts</th><th>Ends</th></tr></thead><tbody>
				{batch.rows.map(row => <tr key={row.line}><td>{row.line}</td><td>{row.address || "—"}</td><td>{row.status}</td>
					<td>{row.startsAt ?? "—"}</td><td>{row.expiresAt ?? "—"}</td></tr>)}
			</tbody></table>
			{ready > 0 && <button type="button" disabled={busy} onClick={() => void apply(batch)}>{batch.approvedBy ? "Resume reviewed grants" : "Apply reviewed grants"}</button>}
			{running && <button type="button" onClick={() => { stop.current = true; }}>Pause after this recipient</button>}
			<button type="button" disabled={busy} onClick={() => void list()}>Back to saved batches</button>
		</> : <>
			<form onSubmit={event => { event.preventDefault(); void review(event.currentTarget); }}>
				<label>Member emails <textarea required name="addresses" rows={6} placeholder="One address per line, up to 200" /></label>
				<label>Membership plan <select required name="plan">{plans?.map(plan => <option key={plan.id} value={plan.id}>{plan.name || plan.id} ({plan.scopeType} · {plan.scopeKey})</option>)}</select></label>
				<label>Duration in days <input required type="number" min={1} max={3650} name="days" defaultValue={30} /></label>
				<label>Staff reason <input required maxLength={500} name="reason" /></label>
				<button disabled={busy || !plans?.length}>Preview grants</button>
				{plans?.length === 0 && <p>Create a membership plan before reviewing grants.</p>}
			</form>
			<h3>Saved batches</h3>
			{saved.batches.length ? <ul>{saved.batches.map(item => <li key={item.id}><button type="button" disabled={busy} onClick={() => void open(item.id)}>
				{item.plan} · {item.days} days · {item.createdAt} · {item.ready} ready, {item.applied} applied</button></li>)}</ul> : <p>No saved batches.</p>}
			{saved.cursor && <button type="button" disabled={busy} onClick={() => void list(true)}>Older batches</button>}
		</>}
		<p role="status">{message}</p>
	</section>;
}
