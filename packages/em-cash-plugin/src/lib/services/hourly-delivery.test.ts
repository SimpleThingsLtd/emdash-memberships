import { runWithContext } from "emdash";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MEMBER_DELIVERY_TASK } from "../member-tools/delivery.js";
import { createCountedTestRepositories } from "../test-utils.js";
import { hourlyWork, scheduledMailLimit } from "./hourly-work.js";
import { BILLING_CHANGES_TASK } from "./retention.js";
import { LIFECYCLE_EMAIL_TASK } from "./lifecycle-delivery.js";
import { MAILCHIMP_SYNC_TASK } from "./mailchimp.js";
import { GIFT_TASK } from "./gifts.js";
import { createEmCashNativePlugin } from "./plugin.js";

const hour = "2026-12-16T10:00:02.000Z";
const stock = "*/1 * * * *";
const name = MEMBER_DELIVERY_TASK;

async function invoke({ platform = "Cloudflare-Workers", now = hour, schedule = stock,
	lastRunAt = null, available = true }: {
	platform?: string; now?: string; schedule?: string; lastRunAt?: string | null; available?: boolean;
} = {}) {
	vi.useFakeTimers({ now: Date.parse(now) });
	vi.stubGlobal("navigator", { userAgent: platform });
	vi.stubEnv("EM_CASH_MEMBER_WEBHOOK_URL", undefined);
	const { storage, kv } = createCountedTestRepositories();
	const list = vi.fn(async () => schedule ? [{ name, schedule, lastRunAt }] : []);
	const memberPlans = vi.spyOn(storage.member_plan_state, "query");
	const deliveries = vi.spyOn(storage.member_event_deliveries, "query");
	const settings = vi.spyOn(kv, "getVersioned");
	const cron = available ? { list } : undefined;
	const hook = createEmCashNativePlugin().hooks.cron!.handler;
	// An overdue event keeps its old scheduledAt even when it runs on the hour.
	await hook({ name, scheduledAt: "2026-12-16T09:52:00.000Z" } as never, { cron, storage, kv } as never);
	expect(settings).not.toHaveBeenCalledWith("member-tools:webhook");
	return { list, memberPlans, deliveries };
}

describe("the hourly Worker maintenance window", () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
	});

	it.each([null, "2026-12-16T09:59:01.000Z", "2026-12-16T09:58:02Z", "2026-12-15T11:24:00Z"])("leaves the queues untouched on a regular minute timer after %s", async lastRunAt => {
		const run = await invoke({ lastRunAt });
		expect(run.list).toHaveBeenCalledTimes(1);
		expect(run.memberPlans).not.toHaveBeenCalled();
		expect(run.deliveries).not.toHaveBeenCalled();
	});

	it.each([
		{ now: "2026-12-16T10:05:02Z" },
		{ platform: "Node.js/24" },
		{ available: false },
	])("runs without a schedule lookup on %j", async options => {
		const run = await invoke(options);
		expect(run.list).not.toHaveBeenCalled();
		expect(run.memberPlans).toHaveBeenCalled();
		expect(run.deliveries).toHaveBeenCalled();
	});

	it.each([
		{ schedule: "0 * * * *" },
		{ schedule: "*/5 * * * *" },
		{ schedule: hour },
		{ schedule: "" },
		{ lastRunAt: "2026-12-16T09:00:02Z" },
		{ lastRunAt: "2026-12-16T10:01:02Z" },
		{ lastRunAt: "unknown" },
	])("keeps a custom run or overdue recovery on %j", async options => {
		const run = await invoke(options);
		expect(run.memberPlans).toHaveBeenCalled();
		expect(run.deliveries).toHaveBeenCalled();
	});

	it("keeps the normal five-minute tasks and borrows just one member tick per queue on the hour", async () => {
		vi.stubGlobal("navigator", { userAgent: "Cloudflare-Workers" });
		const other = [BILLING_CHANGES_TASK, GIFT_TASK, LIFECYCLE_EMAIL_TASK, MAILCHIMP_SYNC_TASK];
		const at = (minute: number) => new Date(Date.parse(hour) + minute * 60_000);
		const run = (task: string, minute: number) => hourlyWork(task, { list: async () => [
			{ name, schedule: stock, lastRunAt: at(minute - 1).toISOString() },
			...other.map(name => ({ name, schedule: "*/5 * * * *", lastRunAt: at(minute ? 0 : -5).toISOString() })),
		] } as never, at(minute));
		for (const [i, task] of other.entries()) {
			expect(await run(task, 0)).toEqual([]);
			expect(await run(name, i + 1)).toEqual([name, task]);
			expect(await run(task, 5)).toEqual([task]);
		}
		expect(await run("unrelated", 0)).toEqual(["unrelated"]);
		expect(await run(name, 5)).toEqual([name]);
	});

	it("never borrows a disabled, one-off, customised or unclaimed job", async () => {
		vi.stubGlobal("navigator", { userAgent: "Cloudflare-Workers" });
		const bill = BILLING_CHANGES_TASK;
		const at = new Date(Date.parse(hour) + 60_000);
		const driver = { name, schedule: stock, lastRunAt: hour };
		const task = { name: bill, schedule: "*/5 * * * *", lastRunAt: hour };
		for (const tasks of [
			[driver], [task], [driver, { ...task, schedule: hour }],
			[driver, { ...task, schedule: "0 * * * *" }], [driver, { ...task, lastRunAt: null }],
			[driver, { ...task, lastRunAt: "2026-12-16T09:00:02Z" }],
			[{ ...driver, schedule: "*/2 * * * *" }, task],
		]) {
			expect(await hourlyWork(name, { list: async () => tasks } as never, at)).toEqual([name]);
		}
	});

	it("keeps a single schedule snapshot within a tick and forgets it on the next one", async () => {
		vi.stubGlobal("navigator", { userAgent: "Cloudflare-Workers" });
		const list = vi.fn(async () => [
			{ name, schedule: stock, lastRunAt: null },
			{ name: BILLING_CHANGES_TASK, schedule: "*/5 * * * *", lastRunAt: null },
		]);
		const run = () => runWithContext({ editMode: false }, async () => {
			for (const job of [name, BILLING_CHANGES_TASK]) {
				expect(await hourlyWork(job, { list } as never, new Date(hour))).toEqual([]);
			}
		});
		await run();
		expect(list).toHaveBeenCalledTimes(1);
		await run();
		expect(list).toHaveBeenCalledTimes(2);
	});

	it.each([1, 2, 24])("can still service both queues when the minute driver wakes every %i hours", async interval => {
		vi.stubGlobal("navigator", { userAgent: "Cloudflare-Workers" });
		const turns = [];
		const stride = interval * 3_600_000;
		for (let i = 0; i < 2; i++) {
			const now = new Date(Date.parse(hour) + i * stride);
			const lastRunAt = new Date(+now - stride).toISOString();
			const cron = { list: async () => [
				{ name, schedule: stock, lastRunAt },
				{ name: LIFECYCLE_EMAIL_TASK, schedule: "*/5 * * * *", lastRunAt },
			] };
			const work = await Promise.all([name, LIFECYCLE_EMAIL_TASK].map(job => hourlyWork(job, cron as never, now)));
			expect(work.flat()).toHaveLength(1);
			turns.push(...work.flat());
		}
		expect(new Set(turns)).toEqual(new Set([name, LIFECYCLE_EMAIL_TASK]));
	});

	it("keeps the Node batch and reserves space for Worker startup and maintenance", () => {
		vi.useFakeTimers({ now: Date.parse(hour) });
		const withQueries = (dbCount: number) => runWithContext({ editMode: false, metrics: { dbCount } } as never, scheduledMailLimit);
		vi.stubGlobal("navigator", { userAgent: "Node.js/24" });
		expect(scheduledMailLimit()).toBe(10);
		vi.stubGlobal("navigator", { userAgent: "Cloudflare-Workers" });
		expect(withQueries(1)).toBe(1);
		vi.advanceTimersByTime(5 * 60_000);
		expect(scheduledMailLimit()).toBe(1);
		expect(withQueries(1)).toBe(2);
		expect(withQueries(11)).toBe(1);
		expect(withQueries(16)).toBe(1);
	});
});
