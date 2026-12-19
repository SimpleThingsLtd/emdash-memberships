import * as React from "react";
import { apiFetch } from "@emdash-cms/admin";
import type { GiftOffer } from "../services/gifts.js";

async function call(input: unknown) {
	const response = await apiFetch("/_emdash/api/plugins/em-cash/gift-admin", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(input),
	});
	const payload = await response.json();
	if (!response.ok || !payload.data)
		throw new Error(payload.error?.message ?? "Could not update gifts.");
	return payload.data;
}
type Result = {
	offers: GiftOffer[];
	plans: { id: string; name: string }[];
	gifts: {
		id: string;
		recipient: string | null;
		name: string;
		state: string;
		deliveryAt: string;
		redeemBy: string;
		deliveredAt?: string;
		deliverySuppressedAt?: string;
		redeemedAt?: string;
	}[];
};
function iso(value: FormDataEntryValue | null) {
	return value ? new Date(String(value)).toISOString() : null;
}
export function GiftAdminPage() {
	const [data, setData] = React.useState<Result | null>(null);
	const [notice, setNotice] = React.useState("");
	const [selected, setSelected] = React.useState<GiftOffer | undefined>();
	const [busy, setBusy] = React.useState(false);
	async function run(input: unknown) {
		setBusy(true);
		try {
			const result = await call(input);
			if (result.csv) {
				const url = URL.createObjectURL(new Blob([result.csv], { type: "text/csv;charset=utf-8" }));
				const link = document.createElement("a");
				link.href = url;
				link.download = "founding-members.csv";
				link.click();
				URL.revokeObjectURL(url);
				setNotice("Founder report downloaded.");
			} else if (result.code) {
				setNotice(`Gift code: ${result.code}`);
				setData(await call({ action: "list" }));
			} else {
				setData(result);
				setNotice("Saved.");
			}
		} catch (error) {
			setNotice((error as Error).message);
		} finally {
			setBusy(false);
		}
	}
	React.useEffect(() => {
		void run({ action: "list" });
	}, []);
	return (
		<main style={{ display: "grid", gap: "1rem", maxWidth: "70rem" }}>
			<h1>Gift and founding memberships</h1>
			<p aria-live="polite">{notice}</p>
			{data && (
				<>
					<h2>One-time offers</h2>
					<button disabled={busy} onClick={() => void run({ action: "export-founders" })}>
						Export founding members
					</button>
					{data.offers.map((offer) => (
						<p key={offer.id}>
							{offer.name} · {offer.kind} · {offer.price} ·{" "}
							{offer.kind === "founding" ? "early access" : `${offer.durationDays} days`} ·{" "}
							{offer.enabled ? "enabled" : "disabled"}{" "}
							<button type="button" onClick={() => setSelected(offer)}>
								Edit
							</button>
						</p>
					))}
					<button type="button" onClick={() => setSelected(undefined)}>
						New offer
					</button>
					<form
						key={selected?.id ?? "new"}
						onSubmit={(event) => {
							event.preventDefault();
							const form = new FormData(event.currentTarget);
							void run({
								action: "save",
								offer: {
									id: selected?.id ?? crypto.randomUUID(),
									planId: form.get("plan"),
									name: form.get("name"),
									kind: form.get("kind"),
									price: Number(form.get("price")),
									durationDays: Number(form.get("duration")),
									redeemDays: Number(form.get("redeem")),
									opensAt: iso(form.get("opens")),
									closesAt: iso(form.get("closes")),
									enabled: form.get("enabled") === "on",
									launchAt: iso(form.get("launch")),
									graceDays: Number(form.get("grace")),
									earlyMemberCode: String(form.get("earlyCode") ?? "").trim() || undefined,
								},
							});
						}}
						style={{ display: "grid", gap: ".75rem" }}
					>
						<label>
							Name <input name="name" defaultValue={selected?.name} required />
						</label>
						<label>
							Plan{" "}
							<select name="plan" defaultValue={selected?.planId} required>
								{data.plans.map((plan) => (
									<option key={plan.id} value={plan.id}>
										{plan.name}
									</option>
								))}
							</select>
						</label>
						<label>
							Type{" "}
							<select name="kind" defaultValue={selected?.kind}>
								<option value="gift">Gift</option>
								<option value="founding">Founding membership</option>
							</select>
						</label>
						<label>
							Price (site currency){" "}
							<input
								name="price"
								type="number"
								min="0.01"
								step=".01"
								defaultValue={selected?.price}
								required
							/>
						</label>
						<label>
							Gift access days (founding access remains until paid launch){" "}
							<input
								name="duration"
								type="number"
								min="1"
								max="3650"
								defaultValue={selected?.durationDays ?? 365}
								required
							/>
						</label>
						<label>
							Days to redeem from delivery{" "}
							<input
								name="redeem"
								type="number"
								min="1"
								max="3650"
								defaultValue={selected?.redeemDays ?? 90}
								required
							/>
						</label>
						<label>
							Available from{" "}
							<input
								name="opens"
								type="datetime-local"
								defaultValue={selected?.opensAt?.slice(0, 16)}
							/>
						</label>
						<label>
							Available until{" "}
							<input
								name="closes"
								type="datetime-local"
								defaultValue={selected?.closesAt?.slice(0, 16)}
							/>
						</label>
						<label>
							Paid launch (founding offers only){" "}
							<input
								name="launch"
								type="datetime-local"
								defaultValue={selected?.launchAt?.slice(0, 16)}
							/>
						</label>
						<label>
							Founders’ grace after launch, in days{" "}
							<input
								name="grace"
								type="number"
								min="0"
								max="365"
								defaultValue={selected?.graceDays ?? 0}
							/>
						</label>
						<label>
							Founder’s first-subscription promotion code
							<input name="earlyCode" defaultValue={selected?.earlyMemberCode} />
						</label>
						<label>
							<input type="checkbox" name="enabled" defaultChecked={selected?.enabled ?? true} />{" "}
							Enabled
						</label>
						<button disabled={busy}>Save offer</button>
					</form>
					{data.offers.some((offer) => offer.kind === "founding" && !offer.launchAt) && (
						<section>
							<h2>Start paid launch</h2>
							<p>
								Close the remaining founding offers and give their existing founders a fixed grace
								period. Their badges remain on their accounts.
							</p>
							<form
								onSubmit={(event) => {
									event.preventDefault();
									const fields = new FormData(event.currentTarget);
									void run({
										action: "start-launch",
										graceDays: Number(fields.get("graceDays")),
										...(fields.get("launchAt") ? { launchAt: iso(fields.get("launchAt")) } : {}),
									});
								}}
								style={{ display: "grid", gap: ".75rem" }}
							>
								<label>
									Grace days{" "}
									<input
										type="number"
										name="graceDays"
										min="0"
										max="365"
										defaultValue="14"
										required
									/>
								</label>
								<label>
									Launch date (leave blank to start now){" "}
									<input type="datetime-local" name="launchAt" />
								</label>
								<button disabled={busy}>Start paid launch</button>
							</form>
						</section>
					)}
					<h2>Issue a complimentary membership gift</h2>
					<form
						onSubmit={(event) => {
							event.preventDefault();
							const form = new FormData(event.currentTarget);
							void run({
								action: "issue",
								offerId: form.get("offer"),
								recipient: form.get("email"),
								message: form.get("message"),
								...(form.get("delivery") ? { deliveryAt: iso(form.get("delivery")) } : {}),
							});
						}}
						style={{ display: "grid", gap: ".75rem" }}
					>
						<label>
							Offer{" "}
							<select name="offer" required>
								{data.offers
									.filter((offer) => offer.kind === "gift")
									.map((offer) => (
										<option value={offer.id} key={offer.id}>
											{offer.name}
										</option>
									))}
							</select>
						</label>
						<label>
							Recipient <input type="email" name="email" placeholder="Optional, for a named gift" />
						</label>
						<label>
							Message <textarea name="message" maxLength={500} />
						</label>
						<label>
							Scheduled delivery <input type="datetime-local" name="delivery" />
						</label>
						<button disabled={busy || !data.offers.some((offer) => offer.kind === "gift")}>
							Issue gift code
						</button>
					</form>
					<h2>Gift delivery and redemption</h2>
					<button disabled={busy} onClick={() => void run({ action: "dispatch" })}>
						Retry due deliveries
					</button>
					<table>
						<thead>
							<tr>
								<th>Membership</th>
								<th>Recipient</th>
								<th>Status</th>
								<th>Delivery</th>
								<th>Redeem by</th>
								<th>Actions</th>
							</tr>
						</thead>
						<tbody>
							{data.gifts.map((gift) => (
								<tr key={gift.id}>
									<td>{gift.name}</td>
									<td>{gift.recipient ?? "Unassigned — first verified holder"}</td>
									<td>{gift.state}</td>
									<td>
										{gift.deliveredAt
											? `Submitted ${gift.deliveredAt}`
											: gift.deliverySuppressedAt
												? "Email disabled; share code manually"
												: gift.deliveryAt}
									</td>
									<td>{gift.redeemBy}</td>
									<td>
										{gift.state === "ready" && (
											<button
												disabled={busy}
												onClick={() => void run({ action: "code", id: gift.id })}
											>
												Copy code
											</button>
										)}{" "}
										<button
											disabled={busy || ["pending", "revoked", "refunded"].includes(gift.state)}
											onClick={() => {
												if (confirm("Revoke this gift and its access?"))
													void run({ action: "revoke", id: gift.id });
											}}
										>
											Revoke
										</button>
									</td>
								</tr>
							))}
						</tbody>
					</table>
				</>
			)}
		</main>
	);
}
