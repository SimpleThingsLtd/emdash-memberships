import * as React from "react";
import { memberColumns, memberCsvRow, paidMemberColumns, paidMemberCsvRow, type PaidMemberRow, type MemberRow, type TransferRow } from "./transfer-format.js";

export async function adminRequest<T>(path: string, input?: unknown): Promise<T> {
	const response = await fetch("/_emdash/api/plugins/em-cash/" + path, {
		method: input === undefined ? "GET" : "POST", cache: "no-store",
		headers: { "X-EmDash-Request": "1", ...(input === undefined ? {} : { "Content-Type": "application/json" }) },
		body: input === undefined ? undefined : JSON.stringify(input),
	});
	const result = await response.json();
	if (!response.ok) throw new Error(result.error?.message ?? "The request failed. Check your administrator session.");
	return result.data;
}

type Download = "csv" | "json" | "rules" | "paid";
export async function makeDownload(format: Download, read = adminRequest) {
	const parts: string[] = [format === "csv" || format === "paid" ? "\uFEFF" + (format === "paid" ? paidMemberColumns : memberColumns).join(",") + "\r\n" : '{"version":1,"' + (format === "rules" ? "rules" : "members") + '":['];
	let count = 0;
	let questions: unknown[] = [];
	let freeCapabilities: string[] = [], giftOffers: unknown[] = [];
	for (const section of format === "rules" ? ["rules"] : format === "paid" ? ["paid_members"] : ["readers", "subscriptions", "entitlements", "team_seats"]) {
		let cursor: string | null = null;
		do {
			const query = new URLSearchParams({ section, ...(cursor ? { cursor } : {}) });
			const page: { rows: TransferRow[]; cursor: string | null; questions?: unknown[]; freeCapabilities?: string[]; giftOffers?: unknown[] } = await read("members-export?" + query);
			if (page.questions) questions = page.questions;
			if (page.freeCapabilities) freeCapabilities = page.freeCapabilities;
			if (page.giftOffers) giftOffers = page.giftOffers;
			for (const row of page.rows) {
				parts.push(format === "paid" ? paidMemberCsvRow(row as PaidMemberRow) : format === "csv" ? memberCsvRow(row as MemberRow) : (count ? "," : "") + JSON.stringify(row));
				count++;
			}
			cursor = page.cursor;
		} while (cursor);
	}
	if (format === "rules") {
		parts.push('],"questions":' + JSON.stringify(questions) + ',"freeCapabilities":' + JSON.stringify(freeCapabilities) + ',"giftOffers":' + JSON.stringify(giftOffers) + "}\n");
	} else if (format === "json") parts.push("]}\n");
	return new Blob(parts, { type: format === "csv" || format === "paid" ? "text/csv;charset=utf-8" : "application/json" });
}

export function MemberDownloads() {
	const [busy, setBusy] = React.useState(false);
	const [message, setMessage] = React.useState("");
	async function download(format: Download) {
		setBusy(true);
		setMessage("Preparing download…");
		try {
			const url = URL.createObjectURL(await makeDownload(format));
			const link = document.createElement("a");
			link.href = url;
			link.download = format === "paid" ? "paid-members.csv" : format === "rules" ? "membership-plans-and-rules.json" : "members." + format;
			link.click();
			setTimeout(() => URL.revokeObjectURL(url), 1000);
			setMessage("Download ready.");
		} catch (error) {
			setMessage(error instanceof Error ? error.message : "The download failed.");
		} finally {
			setBusy(false);
		}
	}
	return <section><h2>Download members</h2>
		<p>Each file contains private member and billing details. Store it securely.</p>
		{(["paid", "csv", "json", "rules"] as const).map((format) => <button key={format} type="button" disabled={busy} onClick={() => void download(format)}>
			{format === "paid" ? "Paid members (CSV)" : format === "rules" ? "Plans and rules (JSON)" : `Members (${format.toUpperCase()})`}
		</button>)}<p role="status">{message}</p></section>;
}
