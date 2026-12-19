import * as React from "react";
import { adminRequest } from "./download.js";

interface Review { line: number; status: string; detail: string; email?: string }
interface Batch { review: Review[]; reviewedAt: string; reviewKey: string; nextOffset: number | null; total: number }
export function ImportPanel() {
	const [csv, setCsv] = React.useState(""), [link, setLink] = React.useState(false);
	const [batches, setBatches] = React.useState<Batch[]>([]), [rows, setRows] = React.useState<Review[]>([]);
	const [busy, setBusy] = React.useState(false), [notice, setNotice] = React.useState("");
	function reset() { setRows([]); setBatches([]); setNotice(""); }
	async function run(apply: boolean) {
		setBusy(true); setNotice(apply ? "Applying reviewed rows…" : "Reviewing CSV…"); setRows([]);
		const reviewed: Batch[] = [];
		try {
			let offset: number | null = 0;
			while (offset !== null) {
				const previous = batches[reviewed.length];
				const result: Batch = await adminRequest("member-import", { action: apply ? "apply" : "preview", csv, linkStripe: link, offset,
					...(apply ? { reviewKey: previous.reviewKey, reviewedAt: previous.reviewedAt } : reviewed.length ? { reviewedAt: reviewed[0]!.reviewedAt } : {}) });
				reviewed.push(result);
				setRows((old) => [...old, ...result.review]);
				offset = result.nextOffset;
			}
			setBatches(apply ? [] : reviewed);
			const ready = reviewed.flatMap((b) => b.review).filter((r) => r.status === (apply ? "applied" : "ready")).length;
			setNotice(apply ? `${ready} rows applied.` : `${ready} rows ready. Check the report before applying.`);
		} catch (error) {
			setBatches([]); setNotice((error as Error).message + " Review again to resume. Completed rows are recognized.");
		} finally { setBusy(false); }
	}
	return <section><h2>Import member CSV</h2>
		<p>Use an email column. Include a plan for complimentary access, a start or end date, or an external ID for distinct grants. Review the file before applying it.</p>
		<input aria-label="Member CSV" disabled={busy} type="file" accept=".csv,text/csv" onChange={async (e) => {
			reset(); setCsv(""); const file = e.target.files?.[0];
			if (!file) return;
			if (file.size > 512_000) { setNotice("Split the file into parts of up to 512 KB and 2,000 rows, each with a header."); return; }
			try { setCsv(await file.text()); } catch { setNotice("The file could not be read."); }
		}} />
		<label><input type="checkbox" checked={link} disabled={busy} onChange={(e) => { setLink(e.target.checked); reset(); }} /> Verify and link existing Stripe customers and subscriptions</label>
		<button type="button" disabled={!csv || busy} onClick={() => void run(false)}>Preview import</button>
		{batches.length > 0 && rows.some((r) => r.status === "ready") && <button type="button" disabled={busy} onClick={() => void run(true)}>Apply reviewed rows</button>}
		<p role="status">{notice}</p>
		{rows.length > 0 && <table><thead><tr><th>CSV row</th><th>Member</th><th>Status</th><th>Result</th></tr></thead><tbody>
			{rows.map((r) => <tr key={r.line}><td>{r.line}</td><td>{r.email ?? "—"}</td><td>{r.status}</td><td>{r.detail}</td></tr>)}</tbody></table>}
	</section>;
}
