import * as React from "react";
import { adminRequest } from "./download.js";
import { StaffBillingPanel } from "./billing-panel.js";
import { KIND_LABELS } from "../ui/membership-emails.js";
import type { accountHistory } from "./operator.js";
type History = Awaited<ReturnType<typeof accountHistory>>;

export function MemberPanel({ initialEmail = "" }: { initialEmail?: string }) {
	const [email, setEmail] = React.useState(initialEmail), [history, setHistory] = React.useState<History | null>(null);
	const [busy, setBusy] = React.useState(false), [notice, setNotice] = React.useState("");
	const pending = React.useRef<{ request: string; id: string } | null>(null);
	const [search, setSearch] = React.useState(initialEmail ? { email: initialEmail } : null);
	React.useEffect(() => {
		if (!search) return;
		let current = true;
		setBusy(true); setHistory(null);
		void adminRequest<History>("member-operations", { action: "history", email: search.email }).then(
			result => { if (current) { setHistory(result); setNotice(result.found ? "" : "No membership records found."); } },
			(error: Error) => { if (current) setNotice(error.message); },
		).finally(() => { if (current) setBusy(false); });
		return () => { current = false; };
	}, [search]);
	async function act(input: Record<string, unknown>, form?: HTMLFormElement) {
		if (!history) return;
		setBusy(true);
		try {
			const request = JSON.stringify([history.email, input]);
			if (pending.current?.request !== request) pending.current = { request, id: crypto.randomUUID() };
			await adminRequest("member-operations", { ...input, email: history.email, operation: pending.current.id });
			pending.current = null;
			if (input.action === "erase") { setHistory(null); setNotice("Account erased."); }
			else { setHistory(await adminRequest<History>("member-operations", { action: "history", email: history.email })); setNotice("Saved."); }
			form?.reset();
		} catch (e) { setNotice((e as Error).message); } finally { setBusy(false); }
	}
	return <section><h2>Member history</h2>
		{!initialEmail && <form onSubmit={(e) => { e.preventDefault(); setSearch({ email }); }}><label>Member email <input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} /></label>
			<button disabled={busy}>Find member</button></form>}
		{history?.found && <><h3>{history.email}</h3>
			{history.erasurePending && <p>Erasure is in progress. Confirm Erase account again to finish it.</p>}
			{history.teams.map(team => <p key={team.id}>{team.kind === "complimentary" ? "Complimentary team" : "Team membership"} · {team.plan} · {team.role}</p>)}
			{history.billing.map((b) => <p key={b.subscription}>{b.plan} · {b.status} · {b.price} {b.currency.toUpperCase()} · {b.subscription} · {b.customer}</p>)}
			{!history.erasurePending && history.billing.length > 0 && <StaffBillingPanel key={history.email} email={history.email}
				refreshHistory={async () => {
					const updated = await adminRequest<History>("member-operations", { action: "history", email: history.email });
					setHistory(current => current?.email === updated.email ? updated : current);
				}} />}
			{history.access.map((g) => <p key={g.id}>{g.plan} · {g.compTime ? "Complimentary time" : g.source} · {g.status} · {g.start} to {g.end ?? "no end date"}
				{g.compTime && <> · {g.reason} · {g.grantedBy}</>}{" "}
				{g.source === "grant" && g.status !== "revoked" && <button type="button" disabled={busy} onClick={() => {
					if (window.confirm("Revoke this grant for " + history.email + "?")) void act({ action: "revoke", id: g.id });
				}}>Revoke grant</button>}{" "}
				{g.source === "grant" && (g.status === "active" || g.status === "scheduled") && <button type="button" disabled={busy} onClick={() => {
					if (window.confirm("Suspend this grant for " + history.email + "? It gives no access until resumed, but keeps its note and end date.")) void act({ action: "suspend", id: g.id });
				}}>Suspend grant</button>}{" "}
				{g.source === "grant" && g.status === "suspended" && <button type="button" disabled={busy} onClick={() => void act({ action: "resume", id: g.id })}>Resume grant</button>}</p>)}
			{Object.keys(history.profile).length > 0 && <dl>{Object.entries(history.profile).map(([key, value]) => <React.Fragment key={key}><dt>{key}</dt><dd>{String(value)}</dd></React.Fragment>)}</dl>}
			<h4>Recent email delivery</h4>
			{history.deliveries.length ? <table><thead><tr><th>Time</th><th>Email</th><th>Result</th></tr></thead><tbody>
				{history.deliveries.map((entry, i) => <tr key={i}><td>{entry.at}</td><td>{entry.kind === "sign_in" ? "Sign-in link" : KIND_LABELS[entry.kind]}</td>
					<td>{entry.status}{entry.reason ? " · " + entry.reason : ""}</td></tr>)}
			</tbody></table> : <p>No delivery results recorded for this member.</p>}
			<h4>Notes</h4>
			{history.notes.map((note) => <p key={note.id}>{note.createdAt} · {note.actor} · {note.body}{" "}
				<button type="button" disabled={busy || history.erasurePending} onClick={() => {
					if (window.confirm("Remove this private note for " + history.email + "?")) void act({ action: "remove-note", id: note.id });
				}}>Remove note</button></p>)}
			<form onSubmit={(e) => { e.preventDefault(); const f = e.currentTarget; void act({ action: "note", body: new FormData(f).get("note") }, f); }}>
				<label>Private note <textarea name="note" required maxLength={2000} /></label><button disabled={busy}>Add note</button></form>
			{history.paymentAlerts.length > 0 && <section><h4>Payment alerts</h4>
				{history.paymentAlerts.map(alert => <p key={alert.eventId}>{alert.kind} · {alert.at} · Stripe case {alert.caseId} · Charge {alert.chargeId}</p>)}
			</section>}
			<h4>Recent activity</h4>
			{history.events.rows.map((row) => "type" in row && "occurredAt" in row && <p key={String(row.id)}>{String(row.occurredAt)} · {String(row.type)}{row.actor ? " · " + row.actor : ""}</p>)}
			<button type="button" disabled={busy} onClick={() => { if (window.confirm("Sign this member out of every session and invalidate their open sign-in links?")) void act({ action: "signout" }); }}>Sign out all sessions</button>
			<details><summary>Erase account</summary><p>Erasure removes reader identities, access, profile answers and private notes. End or move ongoing Stripe billing first.</p>
				<form onSubmit={(e) => { e.preventDefault(); const f = e.currentTarget; void act({ action: "erase", confirmation: new FormData(f).get("confirmation") }); }}>
					<label>Type {history.email} to confirm <input name="confirmation" required autoComplete="off" /></label>
					<button disabled={busy}>Erase account</button></form></details>
		</>}
		<p role="status">{notice}</p></section>;
}
