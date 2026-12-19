import { toMinorUnits } from "../money.js";
import type { StripeSubscriptionSnapshot } from "../payments/stripe-subscriptions.js";
import type { SubscriptionRecord } from "../types.js";

export interface TeamRoster {
	/** Retained with the roster so a lost response can repair its committed event. */
	lastMemberEvent?: { type: "team.member_joined" | "team.member_removed"; email: string; occurrence: string; at: string };
	name?: string;
	seats: number;
	maxSeats: number;
	domain?: string;
	members: string[];
	/** First verified acceptance of this occupied seat. Legacy rosters may have no date. */
	memberJoinedAt?: Record<string, string>;
	invites: string[];
	admins?: string[];
	inviteIds?: Record<string, string>;
	excludedMembers?: string[];
	/** Preserve removal across account erasure without keeping the former member's address. */
	excludedMailboxHashes?: string[];
	linkHash?: string;
	pending?: { quantity: number; id: string; requestedAt: string };
}

export interface TeamState extends TeamRoster {
	priceId: string;
	livemode: boolean;
	itemId: string;
	lastSeatChange?: { id: string; seats: number };
}

export interface ComplimentaryTeamRoster extends TeamRoster {
	creationDigest: string;
}

export const SEAT_CHANGE_RETRY_WINDOW_MS = 23 * 60 * 60 * 1000;

/** Stripe's immutable billing item, price, currency and mode identify the original team sale. */
export function matchesTeamBilling(record: SubscriptionRecord, snapshot: StripeSubscriptionSnapshot): boolean {
	const team = record.team;
	if (!team) return true;
	return snapshot.priceId === team.priceId &&
		snapshot.itemId === team.itemId &&
		snapshot.livemode === team.livemode &&
		snapshot.unitAmount === toMinorUnits(record.priceUsd) &&
		snapshot.currency === record.currency &&
		snapshot.interval === record.interval &&
		snapshot.intervalCount === 1 &&
		!snapshot.unsupportedFeatures?.some(feature => feature !== "quantity" && feature !== "discount" && feature !== "paused_collection") &&
		typeof snapshot.quantity === "number" && Number.isSafeInteger(snapshot.quantity) &&
		snapshot.quantity > 0 && snapshot.quantity <= team.maxSeats;
}

/** Expand capacity only when Stripe confirms the updated item and its paid invoice or trial. */
export function reconcileTeamBilling(team: TeamState, snapshot: StripeSubscriptionSnapshot, now: Date): TeamState {
	const quantity = snapshot.quantity!;
	const confirmed = snapshot.invoicePaid || snapshot.status === "trialing";
	const seats = quantity <= team.seats || confirmed ? quantity : team.seats;
	const pending = team.pending;
	// Stripe expires an unapplied pending update. Only clear an old local
	// request after seeing Stripe's current state and absence of a pending
	// update. Never replay an uncertain request past the idempotency window.
	const expired = pending && snapshot.pendingUpdate === false &&
		now.getTime() - Date.parse(pending.requestedAt) >= SEAT_CHANGE_RETRY_WINDOW_MS;
	const settled = pending && pending.quantity === seats && confirmed;
	return {
		...team, seats,
		lastSeatChange: seats === team.seats ? team.lastSeatChange : { id: pending?.id ?? crypto.randomUUID(), seats },
		pending: expired || settled || snapshot.status === "canceled" ? undefined : pending,
	};
}
