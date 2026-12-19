import * as React from "react";
import { adminRequest } from "./download.js";
import type { RetentionInput, StaffBillingMembership } from "../services/retention-policy.js";

type Command = Extract<RetentionInput, { action: "change" }>;
type Review = { command: Command; title: string; current: string; policy?: string };

function choices(member: StaffBillingMembership) {
	const direct = member.staffActions.map(action => ({ ...action, ruleId: undefined, interval: undefined }));
	const plans = member.status === "active" || member.status === "trialing" ? member.choices.map(plan => ({ choice: "switch" as const, ...plan })) : [];
	return [...(member.cancelling ? [] : plans), ...direct];
}

export function StaffBillingPanel({ email, refreshHistory }: { email: string; refreshHistory: () => Promise<void> }) {
	const [members, setMembers] = React.useState<StaffBillingMembership[] | null>(null);
	const [review, setReview] = React.useState<Review | null>(null);
	const [busy, setBusy] = React.useState(false), [notice, setNotice] = React.useState("");
	async function load() {
		const result = await adminRequest<{ memberships: StaffBillingMembership[] }>("staff-billing-changes", { email, interaction: { action: "list" } });
		setMembers(result.memberships);
	}
	async function refresh() {
		setBusy(true); setReview(null); setNotice("");
		try { await load(); } catch (error) { setNotice((error as Error).message); } finally { setBusy(false); }
	}
	async function confirm() {
		if (!review || busy) return;
		setBusy(true);
		try {
			const result = await adminRequest<{ message: string }>("staff-billing-changes", { email, interaction: review.command });
			setNotice(result.message); setReview(null);
			await Promise.all([load(), refreshHistory()]);
		} catch (error) { setNotice((error as Error).message); } finally { setBusy(false); }
	}
	return <section aria-label="Member billing changes">
		<button type="button" disabled={busy} onClick={() => void refresh()}>{members ? "Refresh billing options" : "Manage member billing"}</button>
		{members?.length === 0 && <p>No current Stripe membership with a verified billing owner was found.</p>}
		{members?.map(member => {
			const options = choices(member);
			return <form key={member.membershipKey} onSubmit={event => {
				event.preventDefault();
				const value = new FormData(event.currentTarget).get("option");
				const selected = options.find(option => option.quote === value);
				if (!selected) return;
				const policy = selected.choice === "switch" ? (member.proration === "always_invoice"
					? "Stripe invoices prorated charges or credits immediately."
					: "This change has no prorated credits or charges. A different billing interval can start an invoice.") : undefined;
				setNotice("");
				setReview({ current: member.currentTerms, title: selected.label, policy,
					command: { action: "change", membershipKey: member.membershipKey, requestId: crypto.randomUUID(), choice: selected.choice,
						ruleId: selected.ruleId, interval: selected.interval, quote: selected.quote } });
			}}>
				<label>{member.name} · {member.subscriptionId} · {member.currentTerms}
					<select name="option" required defaultValue="" onChange={() => { setReview(null); setNotice(""); }}><option value="">Choose a billing change</option>
						{options.map(option => <option key={option.quote} value={option.quote}>{option.label}</option>)}
					</select>
				</label>
				<button disabled={busy} type="submit">Review billing change</button>
			</form>;
		})}
		{review && <section aria-label="Confirm billing change">
			<h4>Confirm billing change for {email}</h4>
			<p>Current price · {review.current}</p><p>{review.title}</p>
			{review.policy && <p>{review.policy}</p>}
			{review.command.choice === "resume" && <p>Resuming can generate an invoice today at the current membership price.</p>}
			<button type="button" disabled={busy} onClick={() => void confirm()}>Confirm billing change</button>{" "}
			<button type="button" disabled={busy} onClick={() => setReview(null)}>Keep current billing</button>
		</section>}
		{notice && <p role="status">{notice}</p>}
	</section>;
}
