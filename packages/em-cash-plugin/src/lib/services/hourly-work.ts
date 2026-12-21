import { getRequestContext, type PluginContext } from "emdash";
import { MEMBER_DELIVERY_TASK } from "../member-tools/delivery.js";
import { runtimePlatform } from "./connections.js";
import { GIFT_TASK } from "./gifts.js";
import { LIFECYCLE_EMAIL_TASK } from "./lifecycle-delivery.js";
import { MAILCHIMP_SYNC_TASK } from "./mailchimp.js";
import { BILLING_CHANGES_TASK } from "./retention.js";

// Only borrow the existing minute timer for our own five-minute tasks.
// A gift can enqueue an email, so check gifts before the mail queue.
const catchUp = [BILLING_CHANGES_TASK, GIFT_TASK, LIFECYCLE_EMAIL_TASK, MAILCHIMP_SYNC_TASK];
type Cron = NonNullable<PluginContext["cron"]>;
type Tick = { tasks: ReturnType<Cron["list"]>; busy: boolean };
const schedules = new WeakMap<object, Tick>();
// On a new site EmDash had already issued 11 queries before calling a
// plugin, or 16 after a restart. The tested ordinary tick starts below ten.
const setupQueries = 10;

function registrations(cron: Cron) {
	// All registered callbacks share one EmDash tick. Keep the pre-tick
	// schedule for that invocation only, even as the host changes lastRunAt.
	const scope = getRequestContext();
	const saved = scope && schedules.get(scope);
	if (saved) return saved;
	const tick = { busy: (scope?.metrics?.dbCount ?? 0) >= setupQueries, tasks: cron.list() };
	if (scope) schedules.set(scope, tick);
	return tick;
}

/** EmDash runs hourly cleanup alongside the plugin hooks on Workers.
 * Leave queued records intact at :00. The minute task checks them at
 * :01–:04. If that tick is missed the original :05 task still runs.
 */
export async function hourlyWork(name: string, cron: PluginContext["cron"], now = new Date()): Promise<string[]> {
	const ordinary = [name];
	const minute = now.getUTCMinutes();
	const member = name === MEMBER_DELIVERY_TASK;
	if (!cron || runtimePlatform() !== "worker" || minute > catchUp.length ||
		(!member && (minute !== 0 || !catchUp.includes(name)))) return ordinary;

	const tick = registrations(cron);
	const tasks = await tick.tasks;
	const driver = tasks.find(task => task.name === MEMBER_DELIVERY_TASK);
	if (driver?.schedule !== "*/1 * * * *") return ordinary;
	const previous = driver.lastRunAt && new Date(driver.lastRunAt);
	if (previous && !(previous < now)) return ordinary;
	const candidate = minute === 0 ? name : catchUp[minute - 1];
	const task = candidate === MEMBER_DELIVERY_TASK ? driver :
		tasks.find(item => item.name === candidate && item.schedule === "*/5 * * * *");
	if (!task) return ordinary;
	const hour = Math.floor(+now / 3_600_000);
	if (minute === 0) {
		if (!previous || previous.getUTCMinutes() !== 0 || tick.busy) return [];
		// If consecutive invocations only arrive on the hour, :01 may
		// never come. Alternate the two groups at the observed interval.
		const gap = hour - Math.floor(+previous / 3_600_000);
		if (!gap) return [];
		if (!tasks.some(item => item.schedule === "*/5 * * * *" && catchUp.includes(item.name))) return ordinary;
		const memberTurn = Math.floor(hour / gap) % 2 === 0;
		return member === memberTurn ? ordinary : [];
	}
	// No extra poll when a task was disabled or has not yet run this hour.
	const last = task.lastRunAt && new Date(task.lastRunAt);
	if (last && last.getUTCMinutes() === 0 && Math.floor(+last / 3_600_000) === hour) {
		return [name, task.name];
	}
	return ordinary;
}

/** Leave room for the rest of the tick. Four simple notices alone broke
 * the 50-call limit. Even two plus a webhook broke it on a fresh install,
 * even when the Worker was already warm. Reserve more on the hour.
 * The host counts logical queries, so use it only to shrink a bounded batch.
 */
export function scheduledMailLimit(): number {
	if (runtimePlatform() !== "worker") return 10;
	const used = getRequestContext()?.metrics?.dbCount;
	return used !== undefined && used < setupQueries && new Date().getUTCMinutes() !== 0 ? 2 : 1;
}
