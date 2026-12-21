import { blocks, elements } from "@emdash-cms/blocks";
import type { PluginContext, RouteContext } from "emdash";
import type Stripe from "stripe";

import { classifyStripeSecretKeyMode, getStripeClient, type StripeSecretKeyMode } from "../payments/stripe.js";
import { sha256Hex } from "../rate-limit.js";
import { createMembershipEmailRepository } from "../repositories/membership-emails.js";
import { isLocalHostname, resolveSiteBaseUrl } from "../site-url.js";
import { EM_CASH_PLUGIN_ID, type AdminInteraction, type BlockResponse, type EmCashConfig } from "../types.js";

const STRIPE_READ_OPTIONS = { timeout: 5_000, maxNetworkRetries: 0 };
const QUEUE_SCHEDULER_CHECK = "queue_scheduler_check";
const SCHEDULER_TASK_PREFIX = "connections-check-";
const SCHEDULER_DELAY_WARNING_MS = 2 * 60_000;
const HEARTBEAT_SCHEDULE = "*/15 * * * *";
const SCHEDULER_STALE_MS = 30 * 60_000;
const DELIVERY_STALE_MS = 72 * 60 * 60_000;

type WebhookContext = Pick<RouteContext, "kv" | "request" | "site">;
type ConnectionsContext = WebhookContext & Pick<RouteContext<AdminInteraction>, "cron" | "email" | "input">;

interface SignedDelivery {
	eventId: string;
	eventType: string;
	eventCreated: number;
	objectId: string | null;
	live: boolean;
	receivedAt: string;
}

function baseUrlFor(ctx: WebhookContext, config: EmCashConfig): string | undefined {
	return resolveSiteBaseUrl({ publicSiteUrl: config.publicSiteUrl, request: ctx.request }).baseUrl;
}

export function webhookUrlFor(baseUrl: string, trailingSlash: WebhookContext["site"]["trailingSlash"]): URL {
	const url = new URL(baseUrl);
	const suffix = trailingSlash === "always" ? "/" : "";
	url.pathname = `${url.pathname.replace(/\/+$/, "")}/_emdash/api/plugins/${EM_CASH_PLUGIN_ID}/stripe-webhook${suffix}`;
	return url;
}

function signingSecretConfigured(config: EmCashConfig): boolean {
	return Boolean(config.stripeWebhookSecret?.startsWith("whsec_") && config.stripeWebhookSecret.length > 6);
}

async function deliveryKey(config: EmCashConfig, url: URL): Promise<string> {
	// A secret, key, or endpoint change invalidates the previous evidence. The
	// digest and credentials stay on the server. The event body is never stored.
	const fingerprint = await sha256Hex(JSON.stringify([
		config.stripeSecretKey,
		config.stripeWebhookSecret,
		url.href,
	]));
	return `state:connections:webhook:${fingerprint}`;
}

export function eventObjectId(event: Stripe.Event): string | null {
	const object = event.data?.object;
	return object && typeof object === "object" && "id" in object && typeof object.id === "string"
		? object.id
		: null;
}

function elapsedLabel(ms: number): string {
	const minutes = Math.floor(ms / 60_000);
	if (minutes < 1) return "less than a minute ago";
	const relative = new Intl.RelativeTimeFormat("en");
	const hours = Math.floor(minutes / 60);
	if (hours >= 24) return relative.format(-Math.floor(hours / 24), "day");
	if (hours >= 1) return relative.format(-hours, "hour");
	return relative.format(-minutes, "minute");
}

function matchingEndpoint(ctx: WebhookContext, config: EmCashConfig): URL | undefined {
	const baseUrl = baseUrlFor(ctx, config);
	if (!baseUrl) return;
	const endpoint = webhookUrlFor(baseUrl, ctx.site?.trailingSlash);
	const requestUrl = new URL(ctx.request.url);
	// Astro's standalone adapter can normalize the public Host to localhost.
	// Compare Host to the configured URL; never build an endpoint from it here.
	const matchesNodeHost = runtimePlatform() === "node" && isLocalHostname(requestUrl.hostname) &&
		ctx.request.headers.get("host")?.toLowerCase() === endpoint.host;
	if ((requestUrl.origin === endpoint.origin || matchesNodeHost) &&
		requestUrl.pathname.replace(/\/$/, "") === endpoint.pathname.replace(/\/$/, "")) return endpoint;
}

/** Called only after the public webhook handler has verified the raw request signature. */
export async function recordSignedDelivery(
	ctx: WebhookContext,
	config: EmCashConfig,
	event: Stripe.Event,
): Promise<void> {
	const mode = classifyStripeSecretKeyMode(config.stripeSecretKey);
	if ((mode !== "live" && mode !== "test") || event.livemode !== (mode === "live")) return;
	if (
		!signingSecretConfigured(config) ||
		event.object !== "event" ||
		!/^evt_[A-Za-z0-9]{1,250}$/.test(event.id) ||
		typeof event.type !== "string" ||
		!Number.isSafeInteger(event.created)
	) return;
	const endpoint = matchingEndpoint(ctx, config);
	if (!endpoint) return;
	const delivery: SignedDelivery = {
		eventId: event.id,
		eventType: event.type,
		eventCreated: event.created,
		objectId: eventObjectId(event),
		live: event.livemode,
		receivedAt: new Date().toISOString(),
	};
	await ctx.kv.set(await deliveryKey(config, endpoint), delivery);
}

/** A rejected signature has no authenticated source. Keep just a timestamp, separately from receipts. */
export async function recordRejectedSignature(ctx: WebhookContext, config: EmCashConfig): Promise<void> {
	const endpoint = matchingEndpoint(ctx, config);
	if (!endpoint) return;
	const key = await deliveryKey(config, endpoint);
	const rejectionKey = `${key}:rejected`;
	const previous = await ctx.kv.getVersioned<string>(rejectionKey);
	const now = new Date();
	// Repeated failures need only one write a minute, unless a valid receipt intervened.
	if (previous && now.getTime() - Date.parse(previous.value) < 60_000) {
		const signed = await ctx.kv.get<SignedDelivery>(key);
		if (!signed || previous.value > signed.receivedAt) return;
	}
	await ctx.kv.compareAndSet(rejectionKey, previous?.revision ?? null, now.toISOString());
}

async function checkPriceAccess(stripe: Stripe | null, mode: StripeSecretKeyMode): Promise<string> {
	if (!stripe) return "Unchecked. Set STRIPE_SECRET_KEY on the host or choose Set up or recover Stripe for site-managed credentials.";
	try {
		const prices = await stripe.prices.list({ limit: 1 }, STRIPE_READ_OPTIONS);
		if (
			prices.object !== "list" ||
			!Array.isArray(prices.data) ||
			prices.data.some((price) => price.livemode !== (mode === "live"))
		) {
			return "Unexpected Prices API response. Check Stripe’s mode and the key, then refresh.";
		}
		return "Prices API read succeeded with the current key.";
	} catch (error) {
		const status = (error as { statusCode?: unknown } | null)?.statusCode;
		if (status === 401) return "Stripe rejected the key. Replace it in Set up or recover Stripe, or update STRIPE_SECRET_KEY if the host manages it. Then refresh.";
		if (status === 403) return "Stripe refused the Prices API read. Grant Prices read access to the restricted key and check any IP restrictions.";
		if (status === 429) return "Stripe rate-limited the Prices API check. Wait a moment, then refresh.";
		return "Prices API read failed. Check outbound access to api.stripe.com and Stripe’s status, then refresh.";
	}
}

async function checkSignedDelivery(
	ctx: WebhookContext,
	config: EmCashConfig,
	stripe: Stripe | null,
	endpoint: URL | undefined,
): Promise<string> {
	if (!endpoint) return "Unknown. Set PUBLIC_SITE_URL to the public HTTPS base URL of this site.";
	if (!stripe || !signingSecretConfigured(config)) {
		return "Unverified. Configure the key and endpoint signing secret for the same account and mode in Set up or recover Stripe or the host environment.";
	}
	try {
		const key = await deliveryKey(config, endpoint);
		const [delivery, rejectedAt] = await Promise.all([
			ctx.kv.get<SignedDelivery>(key),
			ctx.kv.get<string>(`${key}:rejected`),
		]);
		const result = await describeSignedDelivery(stripe, delivery);
		if (rejectedAt && (!delivery || rejectedAt > delivery.receivedAt)) {
			return `${result} An unauthenticated request failed signature verification at ${rejectedAt}. Check Stripe Workbench for a corresponding failed delivery.`;
		}
		return result;
	} catch {
		return "Stored delivery evidence could not be read. Check the site database and refresh.";
	}
}

async function describeSignedDelivery(stripe: Stripe, delivery: SignedDelivery | null): Promise<string> {
	const nextStep = "In Stripe Workbench for this mode, resend a recent event to this endpoint, then refresh.";
	if (!delivery) {
		const proxyHint = runtimePlatform() === "node"
			? " Behind a Node reverse proxy, preserve the public Host and check Astro’s security.allowedDomains."
			: "";
		return `No signed delivery recorded for this configuration. Check the endpoint URL and signing secret. ${nextStep}${proxyHint}`;
	}
	const age = Date.now() - Date.parse(delivery.receivedAt);
	if (!Number.isFinite(age) || age < 0) return `The receipt timestamp could not be verified. Check the site clock. ${nextStep}`;
	const received = `${delivery.receivedAt} (${elapsedLabel(age)})`;
	if (age >= DELIVERY_STALE_MS) {
		return `Delivery evidence is stale. The last signed request arrived at ${received}. A receipt within 72 hours is needed to check current delivery. ${nextStep}`;
	}
	try {
		// A request signed with a copied secret can contain a synthetic event.
		// Corroborate the event with a read from Stripe in the current key's account and mode.
		const event = await stripe.events.retrieve(delivery.eventId, STRIPE_READ_OPTIONS);
		if (
			event.object === "event" &&
			event.id === delivery.eventId &&
			event.type === delivery.eventType &&
			event.livemode === delivery.live &&
			event.created === delivery.eventCreated &&
			eventObjectId(event) === delivery.objectId
		) {
			return `Signature verified at ${received}. The Stripe Events API confirmed the event in this account and mode.`;
		}
		return `Signed request received, but its event did not match Stripe’s record. ${nextStep}`;
	} catch (error) {
		const status = (error as { statusCode?: unknown } | null)?.statusCode;
		if (status === 401 || status === 403) {
			return "Signed request received. Stripe event unconfirmed. Check the key and grant Events read access to a restricted key, then refresh.";
		}
		if (status === 404) return `Signed request received. Stripe could not find the event with this key. ${nextStep}`;
		return "Signed request received. The Stripe Events API could not be checked. Check outbound access to api.stripe.com, then refresh.";
	}
}

export function runtimePlatform(): "worker" | "node" {
	return globalThis.navigator?.userAgent === "Cloudflare-Workers" ? "worker" : "node";
}

function schedulerPrefix() {
	return `${SCHEDULER_TASK_PREFIX}${runtimePlatform()}-`;
}

function schedulerKey(name: string) {
	return `state:connections:scheduler:${name}`;
}

export async function recordSchedulerCheck(event: { name: string }, ctx: Pick<PluginContext, "kv">): Promise<void> {
	if (event.name.startsWith(schedulerPrefix())) {
		// EmDash also updates a recurring task's lastRunAt when its hook fails.
		// Only this hook records a completed check, for both manual and recurring runs.
		await ctx.kv.set(schedulerKey(event.name.replace(/-heartbeat$/, "")), new Date().toISOString());
	}
}

function describeSchedulerRun(lastRun: string | null): string {
	if (!lastRun) return "No scheduler execution recorded for this site.";
	const age = Date.now() - Date.parse(lastRun);
	if (!Number.isFinite(age) || age < 0) return "The scheduler timestamp could not be verified. Check the site clock.";
	const time = `${lastRun} (${elapsedLabel(age)})`;
	if (age >= SCHEDULER_STALE_MS) return `Scheduler evidence is stale. Last check executed at ${time}.`;
	return `Last check executed at ${time}.`;
}

async function checkScheduler(ctx: ConnectionsContext, baseUrl: string | undefined): Promise<string> {
	const nextStep = runtimePlatform() === "worker"
		? "Check the Worker’s Cron Trigger and EmDash scheduled handler, then refresh."
		: "Check that the EmDash Node server is running and inspect its scheduler logs, then refresh.";
	if (!ctx.cron) return `EmDash scheduler access is unavailable. ${nextStep}`;
	try {
		const name = `${schedulerPrefix()}${await sha256Hex(baseUrl ?? new URL(ctx.request.url).origin)}`;
		const tasks = await ctx.cron.list();
		const heartbeatName = `${name}-heartbeat`;
		const heartbeat = tasks.find((task) => task.name === heartbeatName);
		if (!heartbeat && ctx.request.method === "POST") {
			await ctx.cron.schedule(heartbeatName, { schedule: HEARTBEAT_SCHEDULE });
		}
		let pending = tasks.find((task) => task.name === name)?.nextRunAt;
		if (
			!pending &&
			ctx.request.method === "POST" &&
			ctx.input.type === "block_action" &&
			ctx.input.action_id === QUEUE_SCHEDULER_CHECK
		) {
			pending = new Date(Date.now() + 1_000).toISOString();
			await ctx.cron.schedule(name, { schedule: pending });
		}
		const lastRun = await ctx.kv.get<string>(schedulerKey(name));
		const evidence = describeSchedulerRun(lastRun);
		const overdue = [pending, heartbeat?.nextRunAt].some(
			(due) => due && Date.now() - Date.parse(due) > SCHEDULER_DELAY_WARNING_MS,
		);
		if (overdue) return `${evidence} A scheduled check is overdue. ${nextStep}`;
		if (pending) return `${evidence} A check is queued. Refresh after the next scheduler run.`;
		if (!heartbeat && ctx.request.method !== "POST") return `${evidence} Select Queue scheduler check to start checking.`;
		return `${evidence} Automatic checks are scheduled every 15 minutes. Select Queue scheduler check to check sooner.`;
	} catch {
		return `The scheduler check could not be read or queued. Check the site database and scheduler logs. ${nextStep}`;
	}
}

async function checkEmail(ctx: ConnectionsContext): Promise<string> {
	const status = ctx.email
		? "Available to Memberships."
		: "Unavailable. Install and select an email provider in EmDash, then refresh.";
	const mail = createMembershipEmailRepository(ctx.kv);
	try {
		const [attempt, problems] = await Promise.all([mail.lastSignInAttempt(), mail.listProblems()]);
		const details = [status];
		if (attempt?.errorName) {
			details.push(`The last sign-in email failed at ${attempt.at} (${attempt.errorName}). Check the provider’s sender configuration and logs.`);
		} else if (attempt) {
			details.push(`EmDash accepted the last sign-in email at ${attempt.at}. Check the inbox to confirm delivery.`);
		} else if (ctx.email) {
			details.push("Sending and inbox delivery are untested here. Request a sign-in link for an address you control and check the inbox.");
		}
		const problem = problems[0];
		if (problem) details.push(`Latest membership email problem at ${problem.at} (${problem.kind}, ${problem.reason}). See Memberships status for details.`);
		return details.join(" ");
	} catch {
		return `${status} Email history is unavailable. Check the site database and refresh.`;
	}
}

export async function buildConnectionsPage(ctx: ConnectionsContext, config: EmCashConfig): Promise<BlockResponse> {
	const mode = classifyStripeSecretKeyMode(config.stripeSecretKey);
	const modeLabel = {
		missing: "No key configured",
		unknown: "Unrecognized key format",
		test: "Test (from the key prefix)",
		live: "Live (from the key prefix)",
	}[mode];
	const baseUrl = baseUrlFor(ctx, config);
	const endpoint = baseUrl ? webhookUrlFor(baseUrl, ctx.site?.trailingSlash) : undefined;
	const stripe = getStripeClient(config);
	const [prices, delivery, scheduler, email] = await Promise.all([
		checkPriceAccess(stripe, mode),
		checkSignedDelivery(ctx, config, stripe, endpoint),
		checkScheduler(ctx, baseUrl),
		checkEmail(ctx),
	]);
	return {
		blocks: [
			blocks.header("Connections"),
			blocks.section(config.stripeAccountId ? "Site-managed Stripe account · " + config.stripeAccountId : "Stripe connection settings", {
				accessory: elements.link("Set up or recover Stripe", { kind: "plugin-page", path: "/stripe-setup" }),
			}),
			blocks.fields([
				{ label: "Stripe key mode", value: modeLabel },
				{ label: "Stripe Prices API", value: prices },
				{ label: "Webhook endpoint", value: endpoint?.href ?? "Set PUBLIC_SITE_URL to show the endpoint address." },
				{
					label: "Webhook signing secret",
					value: signingSecretConfigured(config)
						? "Configured (Stripe signing-secret format)"
						: "Missing or invalid. Set STRIPE_WEBHOOK_SECRET on the host or enter the current endpoint signing secret in Set up or recover Stripe.",
				},
				{ label: "Stripe webhook delivery", value: delivery },
				{ label: "EmDash email sender", value: email },
				{ label: "Sign-in bot check", value: config.turnstileSiteKey && config.turnstileSecretKey ? "Cloudflare Turnstile configured" :
					config.turnstileSiteKey || config.turnstileSecretKey ? "Incomplete. Set both Turnstile keys on the host." : "Honeypot and rate limits active" },
				{ label: "EmDash scheduler", value: scheduler },
			]),
			blocks.actions([
				elements.button("refresh_connections", "Refresh checks"),
				elements.button(QUEUE_SCHEDULER_CHECK, "Queue scheduler check"),
			]),
		],
	};
}
