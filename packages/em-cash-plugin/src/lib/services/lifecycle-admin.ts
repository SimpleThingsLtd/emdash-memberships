import { blocks, elements } from "@emdash-cms/blocks";
import { PluginRouteError, type RouteContext } from "emdash";
import { normalizeEmail } from "../email.js";
import { CORE_EMAIL_LOCALES, isSupportedCoreEmailLocale } from "../email-locale/index.js";
import { parseEmailTemplate, renderLifecycleEmail, TEMPLATE_FIELDS, type EmailTemplate } from "../lifecycle-templates.js";
import { membershipEmailKinds, type MembershipEmailKind } from "../membership-email-config.js";
import { withEmailSupport, type MembershipEmailFacts } from "../membership-email-templates.js";
import { emailErrorName, type MembershipEmailRepository } from "../repositories/membership-emails.js";
import type { AdminInteraction, BlockResponse, EmCashConfig } from "../types.js";
import { KIND_LABELS, LOCALE_LABELS } from "../ui/membership-emails.js";
import { formatEmailDate, membershipEmailOrigin } from "./membership-emails.js";
import { signInSiteName } from "./sign-in.js";

const BUILT_IN = { subject: "", body: "" };
const operations = [
	{ label: "Preview draft", value: "preview" },
	{ label: "Save changes", value: "save" },
	{ label: "Send test to my admin address", value: "test" },
	{ label: "Restore built-in wording", value: "reset" },
];

export async function lifecycleAdminPage(
	ctx: Pick<RouteContext, "user" | "email" | "site">,
	interaction: AdminInteraction,
	config: EmCashConfig,
	repository: MembershipEmailRepository,
): Promise<BlockResponse> {
	if (ctx.user?.role !== 50) throw new PluginRouteError("FORBIDDEN", "Only administrators can manage membership emails.", 403);
	const values = interaction.values ?? {};
	const editing = interaction.type === "form_submit" ? interaction.action_id?.match(/^lifecycle_edit:([^:]+):([^:]+):(.+)$/) : null;
	const selection = editing?.[1] ?? (interaction.type === "form_submit" && interaction.action_id === "lifecycle_choose" ? values.kind : "member.joined");
	if (!membershipEmailKinds.includes(selection as MembershipEmailKind)) throw new PluginRouteError("INVALID_TEMPLATE", "Choose a membership email.", 400);
	const kind = selection as MembershipEmailKind;
	const localeSelection = editing?.[2] ?? (interaction.type === "form_submit" && interaction.action_id === "lifecycle_choose" ? values.locale : "en");
	// An edit saved before locale support existed is under the "en" key, so an
	// unrecognised selection reads and writes the English wording too.
	const locale = typeof localeSelection === "string" && isSupportedCoreEmailLocale(localeSelection) ? localeSelection : "en";
	let saved = await repository.template(kind, locale);
	let draft: EmailTemplate = saved?.value ?? BUILT_IN;
	let toast: BlockResponse["toast"];
	const site = membershipEmailOrigin(config.publicSiteUrl);
	const origin = "origin" in site ? site.origin : "https://example.invalid";
	const siteName = signInSiteName(ctx.site?.name, origin);
	const now = new Date();
	const facts: MembershipEmailFacts = {
		siteName, planName: "Example membership", price: "£5 a month", memberName: "Example reader", memberEmail: "reader@example.invalid",
		accountUrl: new URL(config.signInPath, origin).href, welcomeUrl: null, date: formatEmailDate(new Date(now.getTime() + 3 * 86_400_000).toISOString()),
		today: formatEmailDate(now.toISOString()), dateHasPassed: false, trial: kind === "member.trial_ending", endReason: "cancelled",
	};
	const render = () => {
		const message = renderLifecycleEmail(kind, facts, draft, undefined, locale);
		return kind.startsWith("member.") ? withEmailSupport(message, siteName, config.supportEmails) : message;
	};
	if (editing) {
		const operation = values.operation;
		let valid = false;
		try {
			if (!operations.some((item) => item.value === operation)) throw new Error("Choose an email action.");
			draft = operation === "reset" ? BUILT_IN : parseEmailTemplate(values.subject ?? "", values.body ?? "");
			valid = true;
		} catch (error) {
			toast = { type: "error", message: (error as Error).message };
		}
		if (valid && (operation === "save" || operation === "reset")) {
			const revision = editing[3] === "-" ? null : editing[3]!;
			if (await repository.saveTemplate(kind, revision, draft, locale)) {
				toast = { type: "success", message: operation === "save" ? "Email template saved." : "Built-in wording restored." };
			} else {
				toast = { type: "error", message: "Another administrator changed this template. Review the saved version before editing again." };
			}
			saved = await repository.template(kind, locale);
			draft = saved?.value ?? BUILT_IN;
		} else if (valid && operation === "test") {
			const recipient = normalizeEmail(ctx.user.email);
			if (!ctx.email || !recipient || "problem" in site) {
				toast = { type: "error", message: "A test requires an email provider, your admin email address and a valid PUBLIC_SITE_URL." };
			} else {
				const preview = render();
				let status: "accepted" | "unconfirmed" = "accepted";
				let reason: string | undefined;
				try {
					await ctx.email.send({ to: recipient, ...preview, subject: `[Test] ${preview.subject}` });
					toast = { type: "success", message: "EmDash accepted the test for your admin email address." };
				} catch (error) {
					status = "unconfirmed";
					reason = emailErrorName(error);
					toast = { type: "error", message: "EmDash could not confirm the test send. Check your email provider." };
				}
				await repository.recordDelivery({ at: now.toISOString(), kind, status, test: true, ...(reason ? { reason } : {}) });
			}
		}
	}
	const preview = render();
	const history = await repository.history();
	return {
		...(toast && { toast }),
		blocks: [
			blocks.header("Membership emails"),
			blocks.form({
				blockId: "lifecycle_templates", fields: [
					elements.select("kind", "Email", membershipEmailKinds.map((value) => ({ value, label: KIND_LABELS[value] })), { initialValue: kind }),
					elements.select("locale", "Locale", CORE_EMAIL_LOCALES.map((value) => ({ value, label: LOCALE_LABELS[value] ?? value })), { initialValue: locale }),
				], submit: { actionId: "lifecycle_choose", label: "Open template" },
			}),
			blocks.header(`${KIND_LABELS[kind]} — ${LOCALE_LABELS[locale] ?? locale}`),
			blocks.context(
				locale === "en"
					? `Leave a field blank to use the built-in wording. You can insert ${TEMPLATE_FIELDS.map((field) => "{{" + field + "}}").join(", ")}. Account and preference links are included when needed.`
					: `Leave a field blank to use EmDash Memberships' built-in ${LOCALE_LABELS[locale] ?? locale} wording (where one is shipped; otherwise the English wording). You can insert ${TEMPLATE_FIELDS.map((field) => "{{" + field + "}}").join(", ")}. Account and preference links are included when needed. Edits you make here apply to readers in this locale only; the English wording is unaffected.`,
			),
			blocks.form({
				blockId: "lifecycle_template_" + kind.replace(".", "_") + "_" + locale,
				fields: [
					elements.textInput("subject", "Subject", { initialValue: draft.subject, placeholder: "Use built-in subject" }),
					elements.textInput("body", "Body", { initialValue: draft.body, placeholder: "Use built-in body", multiline: true }),
					elements.select("operation", "Action", operations, { initialValue: "preview" }),
				], submit: { actionId: `lifecycle_edit:${kind}:${locale}:${saved?.revision ?? "-"}`, label: "Apply" },
			}),
			blocks.header("Preview with sample member details"),
			blocks.code({ blockId: "lifecycle_preview", code: `${preview.subject}\n\n${preview.text}` }),
			blocks.header("Recent delivery history"),
			blocks.context("Accepted means EmDash accepted the message. Inbox delivery depends on the selected email provider."),
			blocks.table({
				blockId: "lifecycle_history", pageActionId: "noop_page", emptyText: "No membership email attempts recorded.",
				columns: [{ key: "at", label: "Time" }, { key: "kind", label: "Email" }, { key: "status", label: "Outcome" }, { key: "reason", label: "Detail" }],
				rows: history.map((entry) => ({
					at: entry.at, kind: (entry.test ? "Test · " : "") + KIND_LABELS[entry.kind], status: entry.status, reason: entry.reason?.replaceAll("_", " ") ?? "",
				})),
			}),
		],
	};
}
