import type { StorageCollection } from "emdash";
import { ulid } from "emdash";

import { sha256Hex } from "../rate-limit.js";
import { normalizeEmail } from "../email.js";
import type { ReaderRecord } from "../types.js";

/**
 * The site owner's list of paying readers.
 *
 * A reader record is identified by what paid: a Stripe customer or a
 * wallet. The email is an attribute of the record, never a key. Stripe does
 * not verify the email typed at Checkout, so matching on it would let anyone
 * merge their purchases into another reader's record. Two Stripe customers
 * with the same email are therefore two records.
 *
 * Every record written with an email also stores `emailKey`, the address
 * trimmed and lower-cased, so sign-in by emailed link can find the records
 * for an address it has just proved. That lookup reads; it never merges.
 */
export interface ReadersRepository {
	/** Keep the accepted seat's original join after removal or transfer, independently of billing. */
	recordTeamJoin(email: string, joinedAt: string): Promise<void>;
	recordVerifiedFree(email: string, now: Date, origin?: string, imported?: { portableId?: string; importedAt?: string; membershipJoinedAt?: string }): Promise<ReaderRecord>;
	findByStripeCustomerId(stripeCustomerId: string): Promise<ReaderRecord | null>;
	listByStripeCustomerId(stripeCustomerId: string): Promise<ReaderRecord[]>;
	findByWallet(wallet: string): Promise<ReaderRecord | null>;
	recordPurchase(input: {
		email: string | null;
		stripeCustomerId: string | null;
		wallet: string | null;
		amountUsd: number;
	}): Promise<void>;
	/**
	 * Makes sure a record exists for a Stripe customer without counting a
	 * purchase. The importer uses it for a member whose subscription it
	 * adopted: the record is how sign-in by emailed link finds the member's
	 * customer, but the import is not a sale, so `grantsCount` and
	 * `totalSpentUsd` start at zero. An existing record for the customer is
	 * left as it is, except that it gains the email if it had none.
	 */
	recordIdentity(input: {
		csvStripeAccount?: ReaderRecord["csvStripeAccount"];
		portableId?: string;
		email: string;
		stripeCustomerId: string;
		now?: Date;
	}): Promise<ReaderRecord>;
	listAll(): Promise<ReaderRecord[]>;
	/**
	 * Every record whose email normalises to `emailKey`, newest first. Used
	 * only after the reader has proved the address (or, to decide whether to
	 * send a link at all, without revealing the answer).
	 */
	listByEmailKey(emailKey: string): Promise<ReaderRecord[]>;
	/**
	 * Records the locale the reader most recently signed in with, on every
	 * record for a proved address (there can be more than one, decision 18).
	 * Best-effort: a race loses to whichever write lands last, and is never
	 * retried, because this is a display preference, not an accounting
	 * figure. Does nothing for an address with no record yet.
	 */
	recordLocale(emailKey: string, locale: string): Promise<void>;
}

/** The record with `emailKey` brought in line with its `email`. */
function withEmailKey(reader: ReaderRecord): ReaderRecord {
	return { ...reader, emailKey: reader.email ? normalizeEmail(reader.email) : null };
}

export function createReadersRepository(collection: StorageCollection<ReaderRecord>): ReadersRepository {
	async function queryAll(options?: Parameters<StorageCollection<ReaderRecord>["query"]>[0]) {
		const items: ReaderRecord[] = [];
		let cursor: string | undefined;

		do {
			const result = await collection.query({
				...options,
				limit: 1000,
				cursor,
			});
			items.push(...result.items.map((item) => item.data));
			cursor = result.cursor;
		} while (cursor);

		return items;
	}

	/** Records that share a payment identity with the purchase. Email is not one. */
	async function findMatches(input: {
		stripeCustomerId: string | null;
		wallet: string | null;
	}): Promise<ReaderRecord[]> {
		if (!input.stripeCustomerId && !input.wallet) return [];
		const records = await queryAll({
			orderBy: { updatedAt: "desc" },
		});
		return records.filter((reader) => {
			if (input.stripeCustomerId && reader.stripeCustomerId === input.stripeCustomerId) return true;
			// A wallet never pulls in a record that belongs to another customer.
			const otherCustomer =
				input.stripeCustomerId !== null &&
				reader.stripeCustomerId !== null &&
				reader.stripeCustomerId !== input.stripeCustomerId;
			if (input.wallet && reader.wallets.includes(input.wallet) && !otherCustomer) return true;
			return false;
		});
	}

	// A later card or wallet purchase can change the contact email on a payment profile.
	// Keep confirmed membership dates on a record belonging to the proved mailbox.
	const mailboxRecord = (record: ReaderRecord) => !record.stripeCustomerId && record.wallets.length === 0;
	async function preserveEarlierJoin(existing: ReaderRecord, joinedAt: string): Promise<ReaderRecord> {
		for (let attempt = 0; attempt < 4; attempt++) {
			const stored = await collection.getVersioned(existing.id);
			if (!stored || normalizeEmail(stored.value.email) !== normalizeEmail(existing.email)) break;
			const known = stored.value.membershipJoinedAt ?? (stored.value.id.startsWith("free:") ? stored.value.createdAt : null);
			if (known && known <= joinedAt) return stored.value;
			// A member imported before this confirmation already belonged to the site.
			if (!known && stored.value.importedAt && stored.value.importedAt < joinedAt) return stored.value;
			const updated = { ...stored.value, membershipJoinedAt: joinedAt };
			if ((await collection.compareAndSet(existing.id, stored.revision, updated)).applied) return updated;
		}
		throw new Error("The member changed. Try again.");
	}

	return {
		async recordTeamJoin(email, joinedAt) {
			const existing = (await this.listByEmailKey(email)).find(mailboxRecord);
			if (existing) {
				await preserveEarlierJoin(existing, joinedAt);
				return;
			}
			// A team acceptance remains in reporting after seat removal without creating a free signup.
			const id = "team:" + await sha256Hex(email);
			const reader: ReaderRecord = {
				id, email, emailKey: email, wallets: [], stripeCustomerId: null, grantsCount: 0, totalSpentUsd: 0,
				membershipJoinedAt: joinedAt, createdAt: joinedAt, updatedAt: joinedAt,
			};
			if (!(await collection.compareAndSet(id, null, reader)).applied) await preserveEarlierJoin(reader, joinedAt);
		},
		async recordVerifiedFree(email, now, origin, imported) {
			const matches = await this.listByEmailKey(email);
			if (matches[0] && !imported?.membershipJoinedAt) return matches[0];
			const existing = matches.find(mailboxRecord);
			if (existing && imported?.membershipJoinedAt) return preserveEarlierJoin(existing, imported.membershipJoinedAt);
			const id = `${imported ? "import" : "free"}:${await sha256Hex(email)}`;
			const at = now.toISOString();
			const reader: ReaderRecord = {
				id, email, emailKey: email, stripeCustomerId: null, wallets: [],
				...(origin ? { freeSignupOrigin: origin } : {}), ...(imported ? { importedAt: at, ...imported } : {}),
				grantsCount: 0, totalSpentUsd: 0, createdAt: at, updatedAt: at,
			};
			if ((await collection.compareAndSet(id, null, reader)).applied) return reader;
			const winner = await collection.get(id);
			if (!winner) throw new Error("The member changed. Try again.");
			return imported?.membershipJoinedAt ? preserveEarlierJoin(winner, imported.membershipJoinedAt) : winner;
		},
		async findByStripeCustomerId(stripeCustomerId) {
			const result = await collection.query({
				where: { stripeCustomerId },
				orderBy: { updatedAt: "desc" },
				limit: 1,
			});
			return result.items[0]?.data ?? null;
		},
		listByStripeCustomerId(stripeCustomerId) {
			return queryAll({ where: { stripeCustomerId } });
		},

		async findByWallet(wallet) {
			const records = await queryAll({
				orderBy: { updatedAt: "desc" },
			});
			return records.find((reader) => reader.wallets.includes(wallet)) ?? null;
		},

		/**
		 * Adds a purchase to the record for its Stripe customer or wallet, or
		 * starts a new record. A purchase with neither (a card purchase where
		 * Stripe returned no customer) always gets a record of its own.
		 *
		 * A purchase that names both a customer and a wallet joins the records
		 * holding either, because both identities paid together, but never
		 * merges two different Stripe customers.
		 */
		async recordPurchase({ email, stripeCustomerId, wallet, amountUsd }) {
			const nowIso = new Date().toISOString();
			const matches = await findMatches({ stripeCustomerId, wallet });
			const [primary, ...duplicates] = matches;
			let reader: ReaderRecord;
			if (!primary) {
				reader = {
					id: ulid(),
					wallets: wallet ? [wallet] : [],
					stripeCustomerId,
					email,
					grantsCount: 1,
					totalSpentUsd: amountUsd,
					createdAt: nowIso,
					updatedAt: nowIso,
				};
			} else {
				const mergedWallets = new Set<string>();
				for (const match of matches) {
					for (const existingWallet of match.wallets) {
						mergedWallets.add(existingWallet);
					}
				}
				if (wallet) mergedWallets.add(wallet);

				reader = {
					...primary,
					wallets: Array.from(mergedWallets),
					stripeCustomerId:
						stripeCustomerId ??
						matches.find((match) => match.stripeCustomerId)?.stripeCustomerId ??
						null,
					// The latest email typed for this customer, kept for the owner.
					email: email ?? matches.find((match) => match.email)?.email ?? null,
					grantsCount:
						matches.reduce((total, match) => total + match.grantsCount, 0) + 1,
					totalSpentUsd: Number(
						(
							matches.reduce((total, match) => total + match.totalSpentUsd, 0) + amountUsd
						).toFixed(2),
					),
					createdAt: matches.reduce(
						(earliest, match) => (match.createdAt < earliest ? match.createdAt : earliest),
						primary.createdAt,
					),
					updatedAt: nowIso,
				};
			}
			reader = withEmailKey(reader);
			await collection.put(reader.id, reader);
			for (const duplicate of duplicates) {
				await collection.delete(duplicate.id);
			}
		},

		async recordIdentity({ email, stripeCustomerId, csvStripeAccount, portableId, now }) {
			const nowIso = (now ?? new Date()).toISOString();
			const candidate = withEmailKey({
				id: `stripe:${stripeCustomerId}`, wallets: [], stripeCustomerId, email,
				grantsCount: 0, totalSpentUsd: 0, createdAt: nowIso, updatedAt: nowIso,
				...(csvStripeAccount ? { csvStripeAccount } : {}), ...(portableId ? { portableId } : {}),
			});
			for (let attempt = 0; attempt < 4; attempt++) {
				const existing = await this.findByStripeCustomerId(stripeCustomerId);
				if (!existing) {
					if ((await collection.compareAndSet(candidate.id, null, candidate)).applied) return candidate;
					continue;
				}
				if (existing.email && normalizeEmail(existing.email) !== normalizeEmail(email)) return existing;
				if (existing.csvStripeAccount && csvStripeAccount && (existing.csvStripeAccount.id !== csvStripeAccount.id ||
					existing.csvStripeAccount.mode !== csvStripeAccount.mode)) throw new Error("The linked Stripe account differs.");
				if (existing.email && (!csvStripeAccount || existing.csvStripeAccount)) return existing;
				const stored = await collection.getVersioned(existing.id);
				if (!stored || stored.value.email !== existing.email || stored.value.csvStripeAccount?.id !== existing.csvStripeAccount?.id) continue;
				const updated = withEmailKey({ ...stored.value, email, updatedAt: nowIso, ...(csvStripeAccount ? { csvStripeAccount } : {}) });
				if ((await collection.compareAndSet(existing.id, stored.revision, updated)).applied) return updated;
			}
			throw new Error("The customer identity changed. Retry the link.");
		},

		async listAll() {
			return queryAll({
				orderBy: { updatedAt: "desc" },
			});
		},

		async listByEmailKey(emailKey) {
			const key = normalizeEmail(emailKey);
			if (!key) return [];
			// Records written before `emailKey` existed are found by their
			// stored email when it was already in normal form. Anything else
			// written earlier gains its key the next time it is written.
			const [byKey, byEmail] = await Promise.all([
				queryAll({ where: { emailKey: key }, orderBy: { updatedAt: "desc" } }),
				queryAll({ where: { email: key }, orderBy: { updatedAt: "desc" } }),
			]);
			const seen = new Set<string>();
			const records: ReaderRecord[] = [];
			for (const record of [...byKey, ...byEmail]) {
				if (seen.has(record.id)) continue;
				// Checked again in case storage ever matched loosely.
				if (!record.email || normalizeEmail(record.email) !== key) continue;
				seen.add(record.id);
				records.push(record);
			}
			// Newest first. IDs are ULIDs, so they break a tie in time order too.
			return records.sort(
				(left, right) =>
					right.updatedAt.localeCompare(left.updatedAt) || right.id.localeCompare(left.id),
			);
		},

		async recordLocale(emailKey, locale) {
			for (const record of await this.listByEmailKey(emailKey)) {
				if (record.locale === locale) continue;
				const stored = await collection.getVersioned(record.id);
				if (!stored || stored.value.locale === locale) continue;
				// A lost race leaves the other writer's locale in place, which is
				// fine: both are a real browser the reader just used.
				await collection.compareAndSet(record.id, stored.revision, { ...stored.value, locale });
			}
		},
	};
}
