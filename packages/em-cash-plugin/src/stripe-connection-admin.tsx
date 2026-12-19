import { apiFetch } from "@emdash-cms/admin";
import * as React from "react";
import type { StripeConnectionStatus } from "./lib/services/stripe-connection.js";

async function requestConnection(input: Record<string, unknown>): Promise<StripeConnectionStatus> {
	const response = await apiFetch("/_emdash/api/plugins/em-cash/stripe-connection", {
		method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input),
	});
	const result = await response.json() as { data?: StripeConnectionStatus; error?: { message?: string } };
	if (!response.ok || !result.data) throw new Error(result.error?.message || "Stripe settings could not be loaded.");
	return result.data;
}

export function StripeConnectionPage() {
	const [status, setStatus] = React.useState<StripeConnectionStatus | null>(null);
	const [notice, setNotice] = React.useState("");
	const [busy, setBusy] = React.useState(false);

	React.useEffect(() => {
		let open = true;
		void requestConnection({ action: "status" }).then(
			data => { if (open) setStatus(data); },
			() => { if (open) setNotice("Stripe settings could not be loaded. Check your administrator session and refresh."); },
		);
		return () => { open = false; };
	}, []);

	async function submit(input: Record<string, unknown>) {
		if (!status) return;
		setBusy(true);
		setNotice("");
		try {
			const next = await requestConnection({ ...input, revision: status.revision });
			setStatus(next);
			setNotice(input.action === "verify-environment" ? "Verified environment account " + next.accountId + " in " + next.mode + " mode."
				: next.source === "site" ? "Connection saved. Resend a Stripe event and check its delivery in Connections." : "Environment credentials selected.");
		} catch (error) {
			setNotice(error instanceof Error ? error.message : "The connection could not be saved.");
			// A lost response or interrupted registration can change the stored revision.
			const next = await requestConnection({ action: "status" }).catch(() => null);
			if (next) setStatus(next);
		} finally { setBusy(false); }
	}

	function connect(event: React.FormEvent<HTMLFormElement>) {
		event.preventDefault();
		const data = new FormData(event.currentTarget);
		event.currentTarget.querySelectorAll<HTMLInputElement>("input[type=password]").forEach(field => { field.value = ""; });
		void submit({ action: "connect", accountId: data.get("accountId"), mode: data.get("mode"),
			key: data.get("key"), signingSecret: data.get("signingSecret") });
	}

	return <section style={{ display: "grid", gap: 16, maxWidth: "48rem" }}>
		<h1>Stripe connection</h1>
		{status && <>
			<p>{status.source === "site" ? "Site-managed connection · " + status.accountId + " · " + status.mode + " · " + status.endpointId
				: "This site uses STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET from the host environment."}</p>
			{status.source === "environment" && <button type="button" disabled={busy} onClick={() => void submit({ action: "verify-environment" })}>Verify environment account and mode</button>}
			{status.needsHostKey && <p role="alert">Stripe is unavailable. Restore the original host encryption key, reconnect with the account key and current endpoint signing secret, or return to verified environment credentials.</p>}
			{status.canEncrypt ? <form onSubmit={connect} autoComplete="off">
				<fieldset disabled={busy} style={{ display: "grid", gap: 12 }}>
					<legend>Connect or recover a site-managed account</legend>
					<label>Stripe account ID <input name="accountId" defaultValue={status.accountId ?? ""} placeholder="acct_…" required /></label>
					<label>Stripe mode <select name="mode" defaultValue={status.mode ?? "test"}><option value="test">Test</option><option value="live">Live</option></select></label>
					<label>Stripe restricted or secret key <input name="key" type="password" autoComplete="new-password" required={status.source !== "site"} /></label>
					<label>Existing endpoint signing secret <input name="signingSecret" type="password" autoComplete="new-password" /></label>
					<p>A new endpoint supplies its own signing secret. To adopt an existing endpoint or recover after rotation, enter its current secret from Stripe Workbench. Leave the key blank to reuse the saved key.</p>
					<button type="submit">{busy ? "Saving…" : "Verify account and connect"}</button>
				</fieldset>
			</form> : <p>To enable site-managed credentials, generate a host key with <code>emdash secrets generate</code>, set <code>EMDASH_ENCRYPTION_KEY</code> as a host secret and restart the site. To recover stored credentials, restore their original encryption key.</p>}
			{(status.source === "site" || status.revision) && <div>
				<p>To return to environment configuration, set both Stripe secrets on the host for the same account, mode and endpoint. This removes the stored site credentials.</p>
				<button type="button" disabled={busy} onClick={() => void submit({ action: "environment" })}>Use environment credentials</button>
			</div>}
		</>}
		{notice && <p role="status">{notice}</p>}
	</section>;
}
