import { blocks, type Block } from "@emdash-cms/blocks";
import { formatMoney } from "../money.js";
import { conversionCohorts, recurringRevenueReport } from "../services/recurring-revenue.js";
import type { ReaderRecord, SubscriptionRecord } from "../types.js";

function rate(n: number, total: number) {
	return total ? `${(100 * n / total).toFixed(1)}% (${n}/${total})` : "No starting cohort";
}

export function recurringRevenueBlocks(readers: ReaderRecord[], subscriptions: SubscriptionRecord[], since: string, through: string): Block[] {
	const { trials, free } = conversionCohorts(readers, subscriptions, since, through);
	const result: Block[] = [
		blocks.header("Subscription conversion"),
		blocks.context(`Signups from ${since.slice(0, 10)} through ${through.slice(0, 10)} UTC. A conversion requires a confirmed first payment by the end of the report.`),
		blocks.stats([
			{ label: "Free readers who became paying members", value: rate(free.converted, free.started) },
			{ label: "Trials that became paid subscriptions", value: rate(trials.converted, trials.started) },
		]),
	];
	for (const report of recurringRevenueReport(subscriptions, since, through)) {
		const monthly = (annualMinor: number) => formatMoney(annualMinor / 1200, report.currency);
		const labels = { opening: "Existing balance first observed", new: "New", expansion: "Expansion", reactivation: "Reactivation", contraction: "Contraction", churn: "Churn" } as const;
		result.push(
			blocks.header(`Recurring revenue · ${report.currency.toUpperCase()}`),
			blocks.context("Monthly values include recurring discounts and seat quantities. The first balance carried over from an earlier version or billing provider appears separately. History starts when billing is observed."),
			blocks.stats([
				{ label: "Monthly recurring revenue", value: monthly(report.annualMinor) },
				{ label: "Annual recurring revenue", value: formatMoney(report.annualMinor / 100, report.currency) },
				{ label: "Average per paying subscription", value: report.paying ? monthly(report.annualMinor / report.paying) : "—" },
				{ label: "Opening subscriptions lost during period", value: rate(report.churnedFromStart, report.startedWith) },
				...(report.unknown ? [{ label: "Subscriptions with unverified recurring price", value: report.unknown }] : []),
			]),
			blocks.table({
				blockId: `revenue-movements-${report.currency}`, pageActionId: "noop_page",
				columns: [{ key: "movement", label: "Change in period" }, { key: "value", label: "Monthly value" }],
				rows: Object.entries(labels).map(([key, movement]) => ({ movement, value: monthly(report.movements[key as keyof typeof labels]) })),
			}),
			blocks.customChart({
				blockId: `monthly-recurring-${report.currency}`,
				options: {
					tooltip: { trigger: "axis" }, xAxis: { type: "category", data: report.series.map(point => point.month) },
					yAxis: { type: "value", name: report.currency.toUpperCase() },
					series: [{ name: "Monthly recurring revenue", type: "line", data: report.series.map(point =>
						point.observed && !point.unknown ? Number((point.annualMinor / 1200).toFixed(2)) : null) }],
				},
			}),
		);
	}
	return result;
}
