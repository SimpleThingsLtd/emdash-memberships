import * as React from "react";
import { normalizeEmail } from "../email.js";
import { adminRequest } from "./download.js";
import { MemberPanel } from "./member-panel.js";
import type { AccessKind, RegisterFilter, RegisterMember } from "./register.js";

const filters: Partial<Record<RegisterFilter, string>> = {
	all: "All members", paid: "Paid", free: "Free", founder: "Founder", complimentary: "Complimentary",
	gift: "Gift recipient", team: "Team seat", former: "Former subscriber", trial: "Trial",
};
const accessLabels: Record<AccessKind, string> = {
	paid: "Paid", complimentary: "Complimentary", gift: "Gift recipient", team: "Team seat", trial: "Trial", subscription: "Subscription access",
};
type Page = { rows: RegisterMember[]; cursor: string | null; view: string };
const toolsPath = "/_emdash/admin/plugins/em-cash/member-tools";

export function MemberRegisterPage() {
	const [text, setText] = React.useState("");
	const [query, setQuery] = React.useState({ q: "", register: "all", cursors: [] as string[] });
	const [page, setPage] = React.useState<Page | null>(null);
	const [error, setError] = React.useState("");
	const [selected, setSelected] = React.useState("");
	const view = React.useRef("new");
	function refresh() {
		view.current = "new";
		setQuery({ ...query, cursors: [] });
	}
	React.useEffect(() => {
		let current = true;
		setPage(null); setError("");
		const cursor = query.cursors.at(-1);
		const params = new URLSearchParams({ resource: "members", q: query.q, register: query.register, view: view.current,
			limit: "25", ...(normalizeEmail(query.q) ? { exactEmail: "1" } : {}), ...(cursor ? { cursor } : {}) });
		async function readPage() {
			let page = await adminRequest<Page>("member-lookup?" + params);
			while (current && !page.rows.length && page.cursor) {
				params.set("cursor", page.cursor);
				page = await adminRequest<Page>("member-lookup?" + params);
			}
			return page;
		}
		void readPage().then(
			result => { if (current) { view.current = result.view; setPage(result); } },
			(err: Error) => { if (current) setError(err.message); },
		);
		return () => { current = false; };
	}, [query]);
	return <main className="em-cash-members"><h1>Members</h1>
		<nav aria-label="Member administration"><a href="/_emdash/admin/plugins/em-cash/business">Member growth and composition</a>{" · "}
			<a href={toolsPath}>Download members and import CSV</a>{" · "}
			<a href={toolsPath + "#bulk-grants"}>Bulk complimentary grants</a>{" · "}
			<a href="/_emdash/admin/plugins/em-cash/members/grants">Give or revoke individual access</a></nav>
		{selected ? <><button type="button" onClick={() => { setSelected(""); refresh(); }}>Back to register</button>
			<MemberPanel key={selected} initialEmail={selected} /></> :
			<section><h2>Member register</h2>
				<form onSubmit={event => { event.preventDefault(); setQuery({ ...query, q: text.trim(), cursors: [] }); }}>
					<label>Search members <input type="search" value={text} placeholder="Email, customer ID or plan" onChange={event => setText(event.target.value)} /></label>
					<label><span id="em-cash-register-membership-label">Membership</span>
						<select aria-labelledby="em-cash-register-membership-label" value={query.register} onChange={event => setQuery({ q: text.trim(), register: event.target.value, cursors: [] })}>
							{Object.entries(filters).map(([value, name]) => <option key={value} value={value}>{name}</option>)}
						</select>
					</label><button>Search</button>
					{" "}<button type="button" onClick={refresh}>Refresh register</button>
				</form>
				{error ? <p role="alert">{error}</p> : !page ? <p role="status">Loading members…</p> : <>
					{page.rows.length ? <table><thead><tr><th>Member</th><th>Membership</th><th>Active plans</th><th>Confirmed join (UTC)</th></tr></thead><tbody>
						{page.rows.map(row => <tr key={row.member_id}><td><button type="button" onClick={() => setSelected(row.email)}>{row.email}</button></td>
							<td>{[...row.access.map(kind => accessLabels[kind]), ...(row.former ? ["Former subscriber"] : []),
								...(!row.access.length && !row.former ? ["Free"] : []), ...(row.founder ? ["Founder"] : [])].join(", ")}</td>
							<td>{row.plans.join(", ") || "—"}</td><td>{row.confirmed_joined_at?.slice(0, 10) ?? "Unknown"}</td></tr>)}
					</tbody></table> : <p>No members match this search.</p>}
					<nav aria-label="Register pages"><button type="button" disabled={!query.cursors.length} onClick={() => setQuery({ ...query, cursors: query.cursors.slice(0, -1) })}>Previous</button>
						{" "}Page {query.cursors.length + 1}{" "}
						<button type="button" disabled={!page.cursor} onClick={() => page.cursor && setQuery({ ...query, cursors: [...query.cursors, page.cursor] })}>Next</button></nav>
				</>}
			</section>}
	</main>;
}
