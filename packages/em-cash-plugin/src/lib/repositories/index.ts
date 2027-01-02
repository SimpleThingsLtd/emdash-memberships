import type { MemberPlanState, PlanRefresh } from "../member-tools/plan-events.js";
import { publishMemberEvent } from "../member-tools/outbox.js";
import { createGiftOffersRepository, type GiftOffersRepository } from "./gift-offers.js";
import type { KVAccess, StorageCollection } from "emdash";
import { createOfferRepository, type OfferRepository } from "../offers/repository.js";
import type { BillingChange } from "../services/retention-policy.js";
import type { LifecycleJob } from "./lifecycle-delivery.js";

import type {
	AnalyticsEventRecord,
	EntitlementRecord,
	MembershipRequestRecord,
	ReaderRecord,
	RuleRecord,
	SubscriptionRecord,
} from "../types.js";
import {
	createMcpAuditRepository,
	type McpAuditRecord,
	type McpAuditRepository,
} from "./mcp-audit.js";
import {
	createAnalyticsRepository,
	type AnalyticsRepository,
} from "./analytics.js";
import {
	createMembershipRequestsRepository,
	type MembershipRequestsRepository,
} from "./membership-requests.js";
import {
	createEntitlementsRepository,
	type EntitlementsRepository,
} from "./entitlements.js";
import {
	createImportRepository,
	type ImportChunkRecord,
	type ImportRepository,
} from "./imports.js";
import {
	createMembershipEmailRepository,
	type MembershipEmailRepository,
} from "./membership-emails.js";
import { createMeterRepository, type MeterRepository } from "./meter.js";
import { createPlanSeedsRepository, type PlanSeedsRepository } from "./plan-seeds.js";
import { createReadersRepository, type ReadersRepository } from "./readers.js";
import { createRefundsRepository, type RefundsRepository } from "./refunds.js";
import { createCheckoutAttemptRepository, type CheckoutAttemptRepository } from "./checkout-attempts.js";
import { createRulesRepository, type RulesRepository } from "./rules.js";
import { createSessionRepository, type SessionRepository } from "./session.js";
import {
	createSignInTokenRepository,
	type SignInTokenRepository,
} from "./sign-in-tokens.js";
import {
	createSubscriptionsRepository,
	type SubscriptionsRepository,
} from "./subscriptions.js";

import { paymentHistory } from "../member-tools/erased-payments.js";
import { recordMemberEvent, standingMailbox, type EventInput, type StoredEvent, type IntegrationDelivery } from "../member-tools/events.js";

export interface EmCashRepositories {
	offers: OfferRepository;
	paymentHistory: ReturnType<typeof paymentHistory>;
	memberEvent(event: EventInput): Promise<unknown>;
	refreshMemberPlans(email: string, options?: PlanRefresh): Promise<void>;
	giftOffers: GiftOffersRepository;
	lifecycleJobs: StorageCollection<LifecycleJob>;
	retentionChanges: StorageCollection<BillingChange>;
	entitlements: EntitlementsRepository;
	rules: RulesRepository;
	readers: ReadersRepository;
	analytics: AnalyticsRepository;
	sessions: SessionRepository;
	meter: MeterRepository;
	subscriptions: SubscriptionsRepository;
	refunds: RefundsRepository;
	checkoutAttempts: CheckoutAttemptRepository;
	signInTokens: SignInTokenRepository;
	/** The Restrict Content Pro import: one job in KV, and chunks of the members to import. */
	imports: ImportRepository;
	/** Which EM_CASH_SEED_PLANS plans were already created, in one KV value. */
	planSeeds: PlanSeedsRepository;
	/** Membership emails: one claim per email per occurrence, and recent sending problems, in KV. */
	membershipEmails: MembershipEmailRepository;
	/** Plans on request: readers' applications for a plan that needs approval. */
	membershipRequests: MembershipRequestsRepository;
	/** Native MCP tool call audit records (who, which tool, outcome, when). */
	mcpAudit: McpAuditRepository;
}

export function createRepositories(input: {
	storage: {
		member_plan_state?: StorageCollection<MemberPlanState>;
		member_events?: StorageCollection<StoredEvent>;
		member_event_deliveries?: StorageCollection<IntegrationDelivery>;
		lifecycle_jobs: StorageCollection<LifecycleJob>;
		retention_changes: StorageCollection<BillingChange>;
		entitlements: StorageCollection<EntitlementRecord>;
		rules: StorageCollection<RuleRecord>;
		readers: StorageCollection<ReaderRecord>;
		analytics_events: StorageCollection<AnalyticsEventRecord>;
		subscriptions: StorageCollection<SubscriptionRecord>;
		import_chunks: StorageCollection<ImportChunkRecord>;
		membership_requests?: StorageCollection<MembershipRequestRecord>;
		mcp_audit_log?: StorageCollection<McpAuditRecord>;
	};
	kv: KVAccess;
}): EmCashRepositories {
	const repos: EmCashRepositories = {
		offers: createOfferRepository(input.kv),
		paymentHistory: paymentHistory(input.kv),
		memberEvent: async (event) => {
			const { member_events, member_event_deliveries } = input.storage;
			if (!member_events) return;
			const id = member_event_deliveries ? await publishMemberEvent({ member_events, member_event_deliveries }, input.kv, event) : await recordMemberEvent(member_events, event);
			const email = standingMailbox(event);
			if (email) await repos.refreshMemberPlans(email);
			return id;
		},
		refreshMemberPlans: async (email, options) => {
			if (!input.storage.member_plan_state) return;
			const { refreshMemberPlans } = await import("../member-tools/plan-events.js");
			await refreshMemberPlans(input.storage.member_plan_state, repos, email, options);
		},
		giftOffers: createGiftOffersRepository(input.kv),
		lifecycleJobs: input.storage.lifecycle_jobs,
		retentionChanges: input.storage.retention_changes,
		entitlements: createEntitlementsRepository(input.storage.entitlements),
		rules: createRulesRepository(input.storage.rules, input.kv),
		readers: createReadersRepository(input.storage.readers),
		analytics: createAnalyticsRepository(input.storage.analytics_events),
		sessions: createSessionRepository(input.kv),
		meter: createMeterRepository(input.kv),
		subscriptions: createSubscriptionsRepository(input.storage.subscriptions),
		refunds: createRefundsRepository(input.kv),
		checkoutAttempts: createCheckoutAttemptRepository(input.kv),
		signInTokens: createSignInTokenRepository(input.kv),
		imports: createImportRepository({ kv: input.kv, chunks: input.storage.import_chunks }),
		planSeeds: createPlanSeedsRepository(input.kv),
		membershipEmails: createMembershipEmailRepository(input.kv),
		membershipRequests: membershipRequestsRepository(input.storage.membership_requests),
		// `site.ts`'s lighter theme-side context does not declare this
		// collection (no MCP tools run there), so calling it falls back to a
		// no-op rather than throwing.
		mcpAudit: input.storage.mcp_audit_log
			? createMcpAuditRepository(input.storage.mcp_audit_log)
			: { record: async () => {}, listRecent: async () => [], pruneExpired: async () => 0 },
	};
	return repos;
}

/**
 * Older hosts and test fixtures may omit the `membership_requests`
 * collection. Without it, requests behave as if none exist: applying fails
 * closed and every read is empty, rather than throwing on a missing table.
 */
function membershipRequestsRepository(
	collection?: StorageCollection<MembershipRequestRecord>,
): MembershipRequestsRepository {
	if (!collection) {
		return {
			apply() {
				throw new Error("Plan requests are not available on this host.");
			},
			async get() {
				return null;
			},
			async getVersioned() {
				return null;
			},
			async saveIfUnchanged() {
				return false;
			},
			async listPendingForEmail() {
				return [];
			},
			async listApprovedForEmail() { return []; },
			async findApproved() {
				return null;
			},
			async listPending() {
				return { items: [] };
			},
			async listIdsForEmail() {
				return [];
			},
		};
	}
	return createMembershipRequestsRepository(collection);
}
