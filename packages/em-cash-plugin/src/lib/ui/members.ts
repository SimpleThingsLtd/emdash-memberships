import { blocks, elements } from "@emdash-cms/blocks";
import type { Block } from "@emdash-cms/blocks";

import type { GrantRow } from "../services/grants.js";
import type { BlockResponse, RuleRecord } from "../types.js";

/** Grants listed with a revoke button. Older ones stay in the table only. */
export const MEMBERS_PAGE_REVOKE_LIMIT = 100;
/** Grants listed in the table. Block Kit responses are capped in size. */
export const MEMBERS_PAGE_TABLE_LIMIT = 200;

export const EMAIL_SIGNIN_UNAVAILABLE_WARNING =
	"Members cannot sign in by email until an email provider is set up. Install and select an email provider plugin in EmDash so EmDash Memberships can send sign-in links.";

function describePlan(rule: Pick<RuleRecord, "scopeType" | "scopeKey">): string {
	if (rule.scopeType === "site") return "Site-wide membership";
	if (rule.scopeType === "collection") return `${rule.scopeKey} membership`;
	return `Membership for ${rule.scopeKey}`;
}

function describeGrantPlan(row: GrantRow): string {
	if (!row.scopeType || !row.scopeKey) return "Unknown plan";
	return describePlan({ scopeType: row.scopeType, scopeKey: row.scopeKey });
}

function describeEnd(expiresAt: string | null): string {
	return expiresAt ? expiresAt.slice(0, 10) : "No end date";
}

function describeStatus(status: GrantRow["status"]): string {
	if (status === "active") return "Active";
	if (status === "scheduled") return "Scheduled";
	if (status === "revoked") return "Revoked";
	return "Ended";
}

/**
 * The owner's Members page: give a reader a membership by hand, and see and
 * revoke what has been given. Grants are held by the member's email address,
 * which the owner sees here. The reader reaches the grant by signing in with
 * an emailed link, so without an email provider a grant cannot be used.
 */
export function buildMembersPage(input: {
	membershipRules: RuleRecord[];
	grants: GrantRow[];
	emailAvailable: boolean | undefined;
	toast?: BlockResponse["toast"];
}): BlockResponse {
	const live = input.grants.filter((grant) => grant.status === "active");
	const scheduled = input.grants.filter((grant) => grant.status === "scheduled");
	const showsIntervals = input.grants.some(grant => grant.startsAt);
	const output: Block[] = [
		blocks.header("Members"),
		blocks.section("See confirmed daily joins, paying owners, complimentary members and subscription states.", {
			accessory: elements.link("Member growth and composition", { kind: "plugin-page", path: "/business" }),
		}),
		blocks.section("Export member, billing and access records, or download the membership plans and rules.", {
			accessory: elements.link("Download members", { kind: "plugin-page", path: "/member-tools" }),
		}),
		blocks.context(
			"Give someone a membership without a payment. They sign in with a link sent to the address you enter, and read what the plan covers until the end date. A grant is never counted as revenue.",
		),
	];
	if (input.emailAvailable === false) {
		output.push(
			blocks.banner({
				title: "Email sign-in is off",
				description: EMAIL_SIGNIN_UNAVAILABLE_WARNING,
				variant: "alert",
			}),
		);
	}
	output.push(
		blocks.stats([
			{ label: "Members with access you gave", value: new Set(live.map((grant) => grant.email)).size },
			{ label: "Active grants", value: live.length },
		]),
		blocks.section("Give access"),
	);
	if (input.membershipRules.length === 0) {
		output.push(
			blocks.context(
				"There is no membership plan to give yet. Create a membership rule on the EmDash Memberships page first.",
			),
		);
	} else {
		output.push(
			blocks.form({
				blockId: "grant-form",
				fields: [
					elements.textInput("email", "Member's email", {
						placeholder: "reader@example.com",
					}),
					elements.select(
						"ruleId",
						"Membership plan",
						input.membershipRules.map((rule) => ({
							// A named plan shows its name, so plans on one scope can be told apart.
							label: rule.name ? `${rule.name} (${describePlan(rule)})` : describePlan(rule),
							value: rule.id,
						})),
						{ initialValue: input.membershipRules[0]?.id },
					),
					elements.dateInput("endsOn", "End date (optional)", {
						placeholder: "Leave empty for no end date",
					}),
					elements.textInput("note", "Note (optional)", {
						placeholder: "Why they have access, for your records",
						multiline: true,
					}),
				],
				submit: { label: "Give access", actionId: "grant_access" },
			}),
			blocks.context(
				"Giving the same address the same plan again updates its end date and note instead of adding a second grant.",
			),
		);
	}

	output.push(
		blocks.divider(),
		blocks.header("Access you gave"),
		blocks.table({
			blockId: "grants-table",
			pageActionId: "noop_page",
			columns: [
				{ key: "email", label: "Member" },
				{ key: "plan", label: "Plan" },
				...(showsIntervals ? [{ key: "starts", label: "Starts" }, { key: "actor", label: "Given by" }] : []),
				{ key: "ends", label: "Ends" },
				{ key: "status", label: "Status" },
				{ key: "note", label: "Note" },
				{ key: "createdAt", label: "Given" },
			],
			rows: input.grants.slice(0, MEMBERS_PAGE_TABLE_LIMIT).map((grant) => ({
				email: grant.email,
				plan: describeGrantPlan(grant),
				ends: describeEnd(grant.expiresAt),
				...(showsIntervals ? { starts: grant.startsAt?.slice(0, 10) ?? grant.createdAt.slice(0, 10), actor: grant.grantedBy ?? "" } : {}),
				status: describeStatus(grant.status),
				note: grant.note ?? "",
				createdAt: grant.createdAt.slice(0, 10),
			})),
			emptyText: "No access given yet",
		}),
	);

	for (const grant of [...live, ...scheduled].slice(0, MEMBERS_PAGE_REVOKE_LIMIT)) {
		output.push(
			blocks.section(`${grant.email} · ${describeGrantPlan(grant)} · ${describeEnd(grant.expiresAt)}`, {
				accessory: elements.button("revoke_grant", "Revoke", {
					style: "danger",
					value: grant.id,
					confirm: {
						title: "Revoke access?",
						text: `${grant.email} will lose ${describeGrantPlan(grant).toLowerCase()} straight away.`,
						confirm: "Revoke",
						deny: "Cancel",
						style: "danger",
					},
				}),
			}),
		);
	}

	return { blocks: output, toast: input.toast };
}
