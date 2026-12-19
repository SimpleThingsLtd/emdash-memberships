import * as React from "react";
import { MemberDownloads } from "./download.js";
import { BulkGrantsPanel } from "./bulk-panel.js";
import { ImportPanel } from "./import-panel.js";
import { MemberPanel } from "./member-panel.js";
import { SettingsPanel } from "./settings-panel.js";

export function MemberToolsPage() {
	const [tab, setTab] = React.useState(() => typeof window !== "undefined" && window.location.hash === "#bulk-grants" ? "Bulk grants" : "Download");
	return <main className="em-cash-members"><h1>Member tools</h1>
		<nav aria-label="Member tools">{["Download", "Import CSV", "Bulk grants", "Member history", "Questions and events"].map((item) =>
			<button key={item} type="button" aria-pressed={tab === item} onClick={() => setTab(item)}>{item}</button>)}</nav>
		{tab === "Download" ? <MemberDownloads /> : tab === "Import CSV" ? <ImportPanel />
			: tab === "Bulk grants" ? <BulkGrantsPanel /> : tab === "Member history" ? <MemberPanel /> : <SettingsPanel />}
	</main>;
}
