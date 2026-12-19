import {
	decodePluginSettingValue, encryptPluginSetting, isEncryptedPluginSetting, PluginRouteError,
	resolvePluginEncryptionKeys, type EncryptedPluginSetting, type KVAccess, type RouteContext,
} from "emdash";
import type Stripe from "stripe";
import { z } from "zod";

import { classifyStripeSecretKeyMode, getStripeClient, STRIPE_API_VERSION } from "../payments/stripe.js";
import { MEMBERSHIP_WEBHOOK_EVENTS } from "../payments/stripe-events.js";
import { isLocalHostname, resolveSiteBaseUrl } from "../site-url.js";
import { EM_CASH_PLUGIN_ID, type EmCashConfig } from "../types.js";
import { webhookUrlFor } from "./connections.js";

const STATE = "state:stripe-connection";
const REQUEST = { timeout: 8_000, maxNetworkRetries: 0 };
const SIGNING_SECRET = /^whsec_[A-Za-z0-9]+$/;
const modeSchema = z.enum(["test", "live"]);
export const stripeConnectionInput = z.discriminatedUnion("action", [
	z.object({ action: z.literal("status") }),
	z.object({ action: z.literal("verify-environment") }),
	z.object({ action: z.literal("environment"), revision: z.string().nullable() }),
	z.object({
		action: z.literal("connect"), revision: z.string().nullable(), accountId: z.string().regex(/^acct_[A-Za-z0-9]+$/),
		mode: modeSchema, key: z.string().trim().max(512).optional(),
		signingSecret: z.string().trim().max(512).optional(),
	}),
]);
type Input = z.infer<typeof stripeConnectionInput>;
type Owner = { accountId: string; mode: "test" | "live" };
type Destination = Owner & { url: string };
type Active = Destination & { endpointId: string; credentials: EncryptedPluginSetting; verifyEvents: boolean };
type Pending = Destination & { token: string; startedAt: number };
interface State { active?: Active; pending?: Pending }
type Context = Pick<RouteContext, "kv" | "request" | "site" | "user">;
export interface StripeConnectionStatus {
	source: "site" | "environment";
	accountId: string | null;
	mode: "test" | "live" | null;
	endpointId: string | null;
	canEncrypt: boolean;
	needsHostKey: boolean;
	revision: string | null;
}

function problem(message: string, status = 400) {
	return new PluginRouteError("STRIPE_CONNECTION", message, status);
}
const changed = () => problem("The Stripe connection changed. Refresh its settings and try again.", 409);

function credentialsField(active: Destination & { endpointId: string; verifyEvents: boolean }): string {
	// Authenticate the public destination along with the encrypted pair.
	return JSON.stringify(["stripe-connection", active.accountId, active.mode, active.url, active.endpointId, active.verifyEvents]);
}

async function decrypt(active: Active) {
	const field = credentialsField(active);
	if (!isEncryptedPluginSetting(active.credentials)) throw problem("The host could not read the encrypted Stripe connection.", 503);
	const raw = await decodePluginSettingValue<string>(EM_CASH_PLUGIN_ID, field, active.credentials, {
		[field]: { type: "secret", label: "Stripe connection" },
	});
	const pair = JSON.parse(raw) as { key: string; signingSecret: string };
	if (classifyStripeSecretKeyMode(pair.key) !== active.mode || !SIGNING_SECRET.test(pair.signingSecret)) {
		throw problem("The stored Stripe connection is incomplete.", 503);
	}
	return pair;
}

/** Resolve per request. A lost host key closes Stripe without switching the account behind the owner's back. */
export async function effectiveStripeConfig(kv: KVAccess, environment: EmCashConfig): Promise<EmCashConfig> {
	const active = (await kv.get<State>(STATE))?.active;
	if (!active) return environment;
	try {
		const pair = await decrypt(active);
		return {
			...environment, stripeSecretKey: pair.key, stripeWebhookSecret: pair.signingSecret,
			stripeAccountId: active.accountId, stripeVerifyEventAccount: active.verifyEvents,
			checkoutEnabled: environment.checkoutEnabledOverride ?? (active.mode === "test"),
		};
	} catch {
		return { ...environment, stripeSecretKey: null, stripeWebhookSecret: null, checkoutEnabled: false };
	}
}

async function encryptionKeys() {
	try { return await resolvePluginEncryptionKeys(); } catch { return null; }
}

function status(record: State | undefined, revision: string | null, keys: Awaited<ReturnType<typeof encryptionKeys>>): StripeConnectionStatus {
	const active = record?.active;
	return {
		source: active ? "site" : "environment", accountId: active?.accountId ?? null,
		mode: active?.mode ?? null, endpointId: active?.endpointId ?? null, revision, canEncrypt: !!keys?.length,
		needsHostKey: !!active && (!isEncryptedPluginSetting(active.credentials) || !keys?.some(key => key.kid === active.credentials.kid)),
	};
}

export async function verifiedStripeOwner(stripe: Stripe, mode: Owner["mode"]): Promise<Owner> {
	const [account, balance] = await Promise.all([stripe.accounts.retrieve({}, REQUEST), stripe.balance.retrieve({}, REQUEST)]);
	if (!/^acct_[A-Za-z0-9]+$/.test(account.id) || balance.livemode !== (mode === "live")) {
		throw problem("Stripe returned a different account or mode. Check the account ID and key in Stripe Workbench.");
	}
	return { accountId: account.id, mode };
}

async function confirmAccount(stripe: Stripe, expected: Owner) {
	const owner = await verifiedStripeOwner(stripe, expected.mode);
	if (owner.accountId !== expected.accountId) {
		throw problem("Stripe returned a different account or mode. Check the account ID and key in Stripe Workbench.");
	}
}

function clientFor(config: EmCashConfig, key: string | null, expected: Owner) {
	if (classifyStripeSecretKeyMode(key) !== expected.mode) {
		throw problem("Enter a Stripe secret or restricted key for the selected mode.");
	}
	const client = getStripeClient({ ...config, stripeSecretKey: key });
	if (!client) throw problem("A Stripe key is required.");
	return client;
}

function checkEndpoint(endpoint: Stripe.WebhookEndpoint, destination: Destination) {
	if (endpoint.url !== destination.url || endpoint.livemode !== (destination.mode === "live") ||
		endpoint.application || endpoint.status !== "enabled" || !/^we_[A-Za-z0-9]+$/.test(endpoint.id) ||
		!endpoint.enabled_events.includes("*") && !MEMBERSHIP_WEBHOOK_EVENTS.every(type => endpoint.enabled_events.includes(type))) {
		throw problem("Check the existing endpoint in Stripe Workbench. Use the exact site URL, enable delivery for this account and select the Memberships events.");
	}
}

async function findEndpoint(stripe: Stripe, destination: Destination) {
	let match: Stripe.WebhookEndpoint | undefined;
	let cursor: string | undefined;
	for (;;) {
		const page = await stripe.webhookEndpoints.list({ limit: 100, ...(cursor ? { starting_after: cursor } : {}) }, REQUEST);
		for (const item of page.data) {
			if (item.url.replace(/\/$/, "") !== destination.url.replace(/\/$/, "")) continue;
			if (match) throw problem("Multiple endpoints target this site. Reconcile them in Stripe Workbench and retry.");
			checkEndpoint(item, destination);
			match = item;
		}
		if (!page.has_more) return match;
		const next = page.data.at(-1)?.id;
		if (!next || next === cursor) throw problem("Stripe endpoint pagination could not be completed. Retry the connection.", 503);
		cursor = next;
	}
}

function sameDestination(a: Destination, b: Destination) {
	return a.accountId === b.accountId && a.mode === b.mode && a.url === b.url;
}

export async function manageStripeConnection(ctx: Context, input: Input, environment: EmCashConfig): Promise<StripeConnectionStatus> {
	if (ctx.user?.role !== 50) throw new PluginRouteError("FORBIDDEN", "Only administrators can change the Stripe connection.", 403);
	if (ctx.request.method !== "POST") throw problem("Use POST to manage the Stripe connection.", 405);
	const current = await ctx.kv.getVersioned<State>(STATE);
	let revision = current?.revision ?? null;
	const state = current?.value;
	const keys = await encryptionKeys();
	if (input.action === "status") return status(state, revision, keys);
	try {
		if (input.action === "verify-environment") {
			const mode = classifyStripeSecretKeyMode(environment.stripeSecretKey);
			const stripe = getStripeClient(environment);
			if (!stripe || (mode !== "test" && mode !== "live")) throw problem("Set STRIPE_SECRET_KEY on the host for the intended account and mode.");
			const owner = await verifiedStripeOwner(stripe, mode);
			if (state?.active && (owner.mode !== state.active.mode || owner.accountId !== state.active.accountId)) {
				throw problem("Environment credentials belong to a different Stripe account or mode.");
			}
			return { ...status(state, revision, keys), ...owner };
		}
		if (input.revision !== revision) throw changed();
		if (input.action === "environment") {
			if (state?.active) {
				if (!SIGNING_SECRET.test(environment.stripeWebhookSecret ?? "")) throw problem("Set the endpoint’s STRIPE_WEBHOOK_SECRET on the host first.");
				await confirmAccount(clientFor(environment, environment.stripeSecretKey, state.active), state.active);
			}
			if (revision && !(await ctx.kv.compareAndDelete(STATE, revision)).applied) throw changed();
			return status(undefined, null, keys);
		}
		if (!keys?.length) throw problem("Configure EMDASH_ENCRYPTION_KEY on the host, or use environment secrets.", 503);
		const base = resolveSiteBaseUrl({ publicSiteUrl: environment.publicSiteUrl, request: ctx.request });
		if (!base.fromConfig || !base.baseUrl.startsWith("https://") || isLocalHostname(new URL(base.baseUrl).hostname)) {
			throw problem("Set PUBLIC_SITE_URL to the site's public HTTPS address before registering its endpoint.");
		}
		const destination: Destination = { accountId: input.accountId, mode: input.mode, url: webhookUrlFor(base.baseUrl, ctx.site?.trailingSlash).href };
		const owner = state?.active ?? state?.pending;
		if (owner && (owner.accountId !== destination.accountId || owner.mode !== destination.mode)) {
			throw problem("Reconnect the Stripe account and mode already registered for this site.");
		}
		const active = state?.active;
		// A replacement key and signing secret can recover the same destination even after a lost host key.
		const existing = active ? await decrypt(active).catch(() => null) : null;
		const key = input.key || existing?.key;
		if (!key) throw problem("Enter the Stripe key for this account.");
		const stripe = clientFor(environment, key, destination);
		if (input.signingSecret && !SIGNING_SECRET.test(input.signingSecret)) throw problem("Enter the endpoint signing secret from Stripe Workbench.");
		await confirmAccount(stripe, destination);
		if (!owner && environment.stripeSecretKey && environment.stripeSecretKey !== key) {
			await confirmAccount(clientFor(environment, environment.stripeSecretKey, destination), destination);
		}
		let endpoint = await findEndpoint(stripe, destination);
		let pending = state?.pending;
		let signingSecret: string | undefined;
		let verifyEvents = false;
		if (endpoint) {
			if (input.signingSecret) {
				signingSecret = input.signingSecret;
				verifyEvents = true;
			} else if (active && sameDestination(active, destination) && active.endpointId === endpoint.id) {
				signingSecret = existing?.signingSecret;
				verifyEvents = active.verifyEvents;
			}
			// Only replay our own interrupted create. Stripe omits the signing secret from list/retrieve.
			if (!signingSecret && (!pending || !sameDestination(pending, destination) ||
				endpoint.metadata?.em_cash_registration !== pending.token || Date.now() - pending.startedAt >= 23 * 3_600_000)) {
				throw problem("This endpoint already exists. Enter its current signing secret from Stripe Workbench to reuse it.");
			}
		}
		if (!signingSecret) {
			if (!pending || !sameDestination(pending, destination) || Date.now() - pending.startedAt >= 23 * 3_600_000) {
				pending = { ...destination, token: crypto.randomUUID(), startedAt: Date.now() };
				const claim = await ctx.kv.compareAndSet(STATE, revision, { ...state, pending });
				if (!claim.applied) throw changed();
				revision = claim.revision;
			}
			const created = await stripe.webhookEndpoints.create({
				url: destination.url, enabled_events: MEMBERSHIP_WEBHOOK_EVENTS, connect: false,
				api_version: STRIPE_API_VERSION as Stripe.WebhookEndpointCreateParams.ApiVersion,
				metadata: { em_cash_registration: pending.token },
			}, { ...REQUEST, idempotencyKey: "em-cash-webhook:" + pending.token });
			checkEndpoint(created, destination);
			if (endpoint && created.id !== endpoint.id || !SIGNING_SECRET.test(created.secret ?? "")) {
				throw problem("Stripe could not return the signing secret. Reopen this connection and enter the secret from Stripe Workbench.", 409);
			}
			// A replay returns the original create response. Check where that endpoint
			// actually sends events today before activating its signing secret.
			endpoint = await stripe.webhookEndpoints.retrieve(created.id, REQUEST);
			checkEndpoint(endpoint, destination);
			if (endpoint.id !== created.id) throw problem("Stripe returned a different webhook endpoint.", 409);
			signingSecret = created.secret;
		}
		if (!endpoint || !signingSecret) throw problem("The Stripe endpoint could not be verified.", 503);
		const metadata = { ...destination, endpointId: endpoint.id, verifyEvents };
		const credentials = await encryptPluginSetting(EM_CASH_PLUGIN_ID, credentialsField(metadata), JSON.stringify({ key, signingSecret }), keys);
		const next: State = { active: { ...metadata, credentials } };
		const saved = await ctx.kv.compareAndSet(STATE, revision, next);
		if (!saved.applied) throw changed();
		return status(next, saved.revision, keys);
	} catch (error) {
		if (error instanceof PluginRouteError) throw error;
		// Stripe's authentication errors can contain part of the key.
		const code = (error as { statusCode?: number } | null)?.statusCode;
		if (code === 401) throw problem("Stripe rejected the key. Replace it with a current key for the same account and mode.");
		if (code === 403) throw problem("Stripe refused this operation. Check account, balance and webhook endpoint permissions and IP restrictions.");
		throw problem("The connection could not be saved. Check Stripe access and the host database, refresh and retry with the same account.", 503);
	}
}
