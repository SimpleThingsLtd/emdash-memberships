import "../styles/member-tools.css";
import { GiftAdminPage } from "./lib/ui/gift-admin.js";
import { apiFetch, fetchContent } from "@emdash-cms/admin";
import { StripeConnectionPage } from "./stripe-connection-admin.js";
import * as React from "react";

import { MemberRegisterPage } from "./lib/member-tools/register-panel.js";
import { MemberToolsPage } from "./lib/member-tools/admin-page.js";
import { EM_CASH_PLUGIN_ID } from "./lib/types.js";
import type { EditorAccessStatusRouteOutput, EditorProtection, EditorProtectionChange } from "./lib/types.js";

interface PostAccessStatusFieldProps {
	label?: string;
}

function extractEditorContext(pathname: string): { collection: string; id: string } | null {
	const match = pathname.match(/\/content\/([^/]+)\/([^/?#]+)/);
	if (!match) return null;

	const [, collection, id] = match;
	if (!collection || !id || id === "new") return null;
	return { collection, id };
}

function toneForState(state: EditorAccessStatusRouteOutput["state"] | "draft") {
	switch (state) {
		case "free":
			return {
				accent: "#0f766e",
				background: "rgba(20, 184, 166, 0.08)",
				badge: "rgba(13, 148, 136, 0.14)",
			};
		case "direct":
			return {
				accent: "#b45309",
				background: "rgba(245, 158, 11, 0.1)",
				badge: "rgba(217, 119, 6, 0.16)",
			};
		case "inherited_term":
		case "inherited_path":
		case "inherited_collection":
		case "inherited_site":
			return {
				accent: "#1d4ed8",
				background: "rgba(59, 130, 246, 0.08)",
				badge: "rgba(37, 99, 235, 0.14)",
			};
		default:
			return {
				accent: "#475569",
				background: "rgba(148, 163, 184, 0.08)",
				badge: "rgba(100, 116, 139, 0.14)",
			};
	}
}

async function fetchEditorAccessStatus(collection: string, id: string) {
	const item = await fetchContent(collection, id);
	if (!item.slug) {
		throw new Error("This entry needs a slug before EmDash Memberships can resolve its live access status.");
	}

	const response = await apiFetch("/_emdash/api/plugins/em-cash/editor-status", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			collection,
			entryId: id,
			slug: item.slug,
			title:
				typeof item.data?.title === "string" && item.data.title.trim().length > 0
					? item.data.title
					: item.slug,
		}),
	});

	if (!response.ok) {
		throw new Error("Unable to load the EmDash Memberships access status for this post.");
	}

	const payload = (await response.json()) as { data?: EditorAccessStatusRouteOutput };
	if (!payload.data) {
		throw new Error("EmDash Memberships returned an empty editor status response.");
	}

	return payload.data;
}

async function readProtection(
	collection: string,
	entryId: string,
	protect?: EditorProtectionChange,
): Promise<EditorProtection> {
	const response = await apiFetch("/_emdash/api/plugins/em-cash/editor-protection", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ collection, entryId, protect }),
	});
	const result = await response.json() as { data?: EditorProtection; error?: { message?: string } };
	if (!response.ok || !result.data) {
		throw new Error(result.error?.message ?? "Reader access could not be checked.");
	}
	return result.data;
}

function EntryProtection({ collection, id, onSaved }: { collection: string; id: string; onSaved: () => void }) {
	const [data, setData] = React.useState<EditorProtection | null>(null);
	const [target, setTarget] = React.useState("content");
	const [planId, setPlanId] = React.useState("");
	const [message, setMessage] = React.useState("");
	const [saving, setSaving] = React.useState(false);

	React.useEffect(() => {
		let cancelled = false;
		void readProtection(collection, id).then(
			(result) => { if (!cancelled) setData(result); },
			(error: Error) => { if (!cancelled) setMessage(error.message); },
		);
		return () => { cancelled = true; };
	}, [collection, id]);

	const term = data?.terms?.find((term) => `${term.taxonomy}/${term.id}` === target);
	const scope = term?.taxonomy ?? (target === "collection" ? "collection" : "content");
	const current = data?.protections.find((protection) => protection.scope === scope && protection.termId === term?.id);
	const scopeLabel = term ? `${scope === "tag" ? "Tag" : "Category"} “${term.label}”` : scope === "collection" ? "Collection" : "Entry";

	async function protect(nextPlanId: string | null) {
		setSaving(true);
		setMessage("");
		try {
			setData(await readProtection(collection, id, {
				scope, termId: term?.id, planId: nextPlanId, expectedPlanId: current?.planId ?? null,
			}));
			setPlanId("");
			setMessage(nextPlanId === null ? `${scopeLabel} protection removed.` : `${scopeLabel} protection saved.`);
			onSaved();
		} catch (error) {
			setMessage(error instanceof Error ? error.message : "Protection could not be saved.");
		} finally {
			setSaving(false);
		}
	}

	return (
		<div style={{ display: "grid", gap: 12 }}>
			<h3 style={{ fontWeight: 700 }}>Membership protection</h3>
			{data && <>
				{data.conflict && <p role="status">{data.conflict}</p>}
				{data.rule?.requirement && <p>
					{data.rule.requirement.kind === "signed_in" ? "A verified sign-in opens this entry." : `This entry requires the “${data.rule.requirement.name}” capability.`}
				</p>}
				<p><a href="/_emdash/admin/plugins/em-cash/access-conditions">Manage reader requirements and locked views</a></p>
				{!data.rule?.requirement && data.rule?.planId && <p>
					Effective protection ({data.rule.scope === "content" ? "entry" : data.rule.scope} rule): {data.rule.planNames?.join(" or ") || data.rule.planName || data.rule.planId}.
				</p>}
				{(data.plans.length > 0 || data.protections.length > 0) ? (
					<fieldset disabled={saving} style={{ display: "grid", gap: 8 }}>
						<label>
							Protection scope{" "}
							<select value={target} onChange={(event) => {
								setTarget(event.target.value);
								setPlanId("");
							}}>
								<option value="content">This entry</option>
								<option value="collection">The {collection} collection</option>
								{data.terms?.map((term) => <option key={`${term.taxonomy}/${term.id}`} value={`${term.taxonomy}/${term.id}`}>
									{term.taxonomy === "tag" ? "Tag" : "Category"} · {term.label}
								</option>)}
							</select>
						</label>
						{scope === "collection" && <p>This applies to existing and future entries. Entry, tag and category rules take precedence.</p>}
						{term && <p>Applies to every entry assigned this {term.taxonomy}, including future entries. An entry rule takes precedence. Any plan selected by a matching tag or category can open the entry.</p>}
						{current?.missingPlan ? (
							<p role="alert">The selected plan {current.planId} is unavailable. Choose a replacement or remove this protection. Existing covering entitlements still open the entry.</p>
						) : current && <p>Selected plan for this scope: {current.planName || current.planId}.</p>}
						{data.plans.length > 0 && <label>
							Membership plan{" "}
							<select value={planId} onChange={(event) => setPlanId(event.target.value)}>
								<option value="">Choose a plan</option>
								{data.plans.map((plan) => <option value={plan.id} key={plan.id}>{plan.label}</option>)}
							</select>
						</label>}
						{data.plans.length > 0 && <button type="button" onClick={() => void protect(planId)} disabled={!planId || planId === current?.planId || saving}
							style={{ width: "fit-content", padding: "6px 12px", borderRadius: 8, border: "1px solid currentColor" }}>
							{saving ? "Saving…" : current ? "Change selected plan" : `Protect ${scope === "content" ? "entry" : scope}`}
						</button>}
						{current && <button type="button" onClick={() => {
							if (window.confirm("Remove this editor protection? The next applicable rule takes effect. Without one, this content becomes public.")) void protect(null);
						}}>Remove {scopeLabel} protection</button>}
					</fieldset>
				) : <p>Administrators can set up verified sign-in or a named capability in Access conditions.</p>}
				<h4 style={{ fontWeight: 700 }}>Reader preview for this entry</h4>
				<dl style={{ display: "grid", gap: 8 }}>
					{data.previews.map((preview) => <div key={preview.reader}>
						<dt style={{ fontWeight: 600 }}>{preview.reader}</dt>
						<dd>{preview.body === "redirect" ? `Redirect to ${preview.redirectTo}` : preview.body === "full" ? "Full body" : preview.body === "teaser" ? "Teaser only" : "Body hidden"}</dd>
						{preview.teaser && <dd style={{ whiteSpace: "pre-line" }}>{preview.teaser}</dd>}
					</div>)}
				</dl>
				<p>{data.previewNote}</p>
				{!data.rule?.requirement && <p>The selected plan adds access. Active site and collection memberships, article grants, purchases and passes that already cover this entry still open it.</p>}
				<h4 style={{ fontWeight: 700 }}>Public coverage</h4>
				<dl style={{ display: "grid", gap: 8 }}>
					{data.coverage.map((item) => <div key={item.surface}>
						<dt style={{ fontWeight: 600 }}>{item.surface} ({item.evidence})</dt>
						<dd>{item.detail}</dd>
					</div>)}
				</dl>
			</>}
			{message && <p role="status">{message}</p>}
		</div>
	);
}

function PostAccessStatusField({ label = "Access and pricing" }: PostAccessStatusFieldProps) {
	const pathname = typeof window === "undefined" ? "" : window.location.pathname;
	const editorContext = React.useMemo(() => extractEditorContext(pathname), [pathname]);
	const [status, setStatus] = React.useState<EditorAccessStatusRouteOutput | null>(null);
	const [loading, setLoading] = React.useState(Boolean(editorContext));
	const [error, setError] = React.useState<string | null>(null);
	const [statusVersion, setStatusVersion] = React.useState(0);

	React.useEffect(() => {
		if (!editorContext) {
			setLoading(false);
			return;
		}

		let cancelled = false;
		setLoading(true);
		setError(null);

		void fetchEditorAccessStatus(editorContext.collection, editorContext.id)
			.then((next) => {
				if (cancelled) return;
				setStatus(next);
			})
			.catch((nextError: unknown) => {
				if (cancelled) return;
				setError(nextError instanceof Error ? nextError.message : "Unable to load EmDash Memberships status.");
			})
			.finally(() => {
				if (cancelled) return;
				setLoading(false);
			});

		return () => {
			cancelled = true;
		};
	}, [editorContext, statusVersion]);

	if (!editorContext) {
		const tone = toneForState("draft");
		return (
			<section
				style={{
					border: "1px solid rgba(148, 163, 184, 0.25)",
					borderRadius: 16,
					padding: 16,
					background: tone.background,
					display: "grid",
					gap: 10,
				}}
			>
				<div style={{ fontSize: 12, fontWeight: 700, letterSpacing: "0.08em", textTransform: "uppercase", color: tone.accent }}>
					{label}
				</div>
				<div style={{ fontSize: 15, fontWeight: 600, color: "#0f172a" }}>
					Save this draft once to see what readers will get.
				</div>
				<div style={{ fontSize: 13, lineHeight: 1.5, color: "#475569" }}>
					EmDash Memberships needs a saved slug before it can tell you whether this post is free, paid, or inheriting a broader site or collection price.
				</div>
			</section>
		);
	}

	const tone = toneForState(status?.state ?? "draft");

	return (
		<section
			style={{
				border: `1px solid ${tone.badge}`,
				borderRadius: 16,
				padding: 16,
				background: tone.background,
				display: "grid",
				gap: 12,
			}}
		>
			<div style={{ display: "flex", justifyContent: "space-between", gap: 12, alignItems: "center" }}>
				<div style={{ fontSize: 12, fontWeight: 700, letterSpacing: "0.08em", textTransform: "uppercase", color: tone.accent }}>
					{label}
				</div>
				<div
					style={{
						padding: "6px 10px",
						borderRadius: 999,
						background: tone.badge,
						fontSize: 12,
						fontWeight: 700,
						color: tone.accent,
					}}
				>
					{loading ? "Checking..." : status?.statusLabel ?? "Status unavailable"}
				</div>
			</div>

			<EntryProtection key={`${editorContext.collection}/${editorContext.id}`} {...editorContext}
				onSaved={() => setStatusVersion((version) => version + 1)} />
			{error ? (
				<div style={{ fontSize: 13, lineHeight: 1.5, color: "#991b1b" }}>{error}</div>
			) : loading ? (
				<div style={{ fontSize: 13, lineHeight: 1.5, color: "#475569" }}>
					Checking whether this post is free, paid, or inheriting a broader rule.
				</div>
			) : status ? (
				<>
					<div
						style={{
							display: "grid",
							gap: 8,
							padding: 14,
							borderRadius: 14,
							background: "rgba(255, 255, 255, 0.55)",
							border: "1px solid rgba(148, 163, 184, 0.18)",
						}}
					>
						<div
							style={{
								fontSize: 12,
								fontWeight: 700,
								letterSpacing: "0.06em",
								textTransform: "uppercase",
								color: "#64748b",
							}}
						>
							What readers get
						</div>
						<div style={{ fontSize: 18, fontWeight: 700, color: "#0f172a" }}>{status.summary}</div>
						<div style={{ fontSize: 13, lineHeight: 1.6, color: "#334155" }}>{status.detail}</div>
						<a href={`/_emdash/admin/plugins/em-cash/business/article/${encodeURIComponent(status.collection)}/${encodeURIComponent(status.slug)}`}>
							View signups for this entry
						</a>
					</div>

					<div style={{ display: "grid", gap: 8 }}>
						<div style={{ display: "flex", justifyContent: "space-between", gap: 12, fontSize: 13 }}>
							<span style={{ color: "#64748b" }}>Where this comes from</span>
							<strong style={{ color: "#0f172a" }}>{status.sourceLabel}</strong>
						</div>
						<div style={{ display: "flex", justifyContent: "space-between", gap: 12, fontSize: 13 }}>
							<span style={{ color: "#64748b" }}>Current price</span>
							<strong style={{ color: "#0f172a" }}>{status.priceLabel}</strong>
						</div>
						<div style={{ display: "flex", justifyContent: "space-between", gap: 12, fontSize: 13 }}>
							<span style={{ color: "#64748b" }}>Access model</span>
							<strong style={{ color: "#0f172a" }}>{status.modelLabel}</strong>
						</div>
					</div>

					<div
						style={{
							borderTop: "1px solid rgba(148, 163, 184, 0.2)",
							paddingTop: 12,
							display: "grid",
							gap: 10,
						}}
					>
						<div style={{ fontSize: 12, fontWeight: 700, letterSpacing: "0.06em", textTransform: "uppercase", color: "#475569" }}>
							Next actions
						</div>
						<div style={{ display: "grid", gap: 10 }}>
							{status.actions.map((action) => (
								<div
									key={`${action.label}:${action.rulesHref}`}
									style={{
										display: "grid",
										gap: 6,
										padding: 12,
										borderRadius: 14,
										background:
											action.tone === "primary"
												? "rgba(15, 23, 42, 0.04)"
												: "rgba(148, 163, 184, 0.08)",
									}}
								>
									<div style={{ fontSize: 14, fontWeight: 600, color: "#0f172a" }}>
										{action.label}
									</div>
									<div style={{ fontSize: 13, lineHeight: 1.5, color: "#475569" }}>
										{action.description}
									</div>
									<a
										href={action.rulesHref}
										style={{
											width: "fit-content",
											marginTop: 4,
											padding: "8px 12px",
											borderRadius: 999,
											background:
												action.tone === "primary" ? "#0f172a" : "transparent",
											border:
												action.tone === "primary"
													? "1px solid #0f172a"
													: "1px solid rgba(15, 23, 42, 0.18)",
											color:
												action.tone === "primary" ? "#f8fafc" : "#0f172a",
											fontSize: 13,
											fontWeight: 600,
											textDecoration: "none",
										}}
									>
										{action.label}
									</a>
								</div>
							))}
						</div>
					</div>
				</>
			) : null}
		</section>
	);
}

export const fields = {
	"post-access-status": PostAccessStatusField,
};

function ImportReportPage() {
	const [busy, setBusy] = React.useState(false);
	const [notice, setNotice] = React.useState("");
	async function download() {
		setBusy(true);
		setNotice("");
		try {
			const response = await fetch(`/_emdash/api/plugins/${EM_CASH_PLUGIN_ID}/import-report`, {
				headers: { "X-EmDash-Request": "1" },
			});
			if (!response.ok) {
				setNotice(response.status === 404
					? "Complete a dry run and keep its uploaded data to download a report."
					: "The report could not be downloaded. Check your administrator session and try again.");
				return;
			}
			const url = URL.createObjectURL(await response.blob());
			const link = document.createElement("a");
			link.href = url;
			link.download = "rcp-reconciliation.json";
			link.click();
			setTimeout(() => URL.revokeObjectURL(url), 1000);
		} catch {
			setNotice("The report could not be downloaded. Try again.");
		} finally {
			setBusy(false);
		}
	}
	return (
		<section>
			<h1>RCP reconciliation report</h1>
			<p>The report contains reader and billing details. Store it with your private migration records.</p>
			<button type="button" disabled={busy} onClick={() => void download()}>
				{busy ? "Preparing report…" : "Download reconciliation report"}
			</button>
			{notice && <p role="status">{notice}</p>}
		</section>
	);
}

export const pages = { "/gifts": GiftAdminPage, "/import-report": ImportReportPage, "/stripe-setup": StripeConnectionPage, "/member-tools": MemberToolsPage, "/members": MemberRegisterPage };
