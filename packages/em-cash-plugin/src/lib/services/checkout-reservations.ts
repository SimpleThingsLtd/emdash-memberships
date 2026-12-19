import type { CheckoutAttempt, CheckoutAttemptRepository, VersionedCheckoutAttempt } from "../repositories/checkout-attempts.js";

/** Follow persisted links, including aliases learnt in earlier browsers and interrupted reservations. */
export async function readCheckoutReservations(repository: CheckoutAttemptRepository, identities: string[]) {
	const keys = new Set(await Promise.all(identities.map((identity) => repository.identityKey(identity))));
	const attempts = new Map<string, VersionedCheckoutAttempt>();
	const seen = new Set<string>();
	const visiting = new Set<string>();
	const load = async (id: string): Promise<void> => {
		if (visiting.has(id)) throw new Error("Checkout reservations contain a cycle.");
		if (seen.has(id)) return;
		seen.add(id);
		visiting.add(id);
		const attempt = await repository.getById(id);
		if (!attempt) throw new Error("A checkout reservation is missing its sale record.");
		for (const key of attempt.record.identityKeys) keys.add(key);
		if (attempt.record.state === "superseded") {
			if (!attempt.record.supersededBy) throw new Error("A checkout reservation has no successor.");
			await load(attempt.record.supersededBy);
		} else attempts.set(id, attempt);
		visiting.delete(id);
	};
	// Set iteration includes keys added while a reservation's aliases are read.
	for (const key of keys) {
		const claim = await repository.getClaim(key);
		if (claim) await load(claim.attemptId);
	}
	return { keys: [...keys].sort(), attempts: [...attempts.values()] };
}

/**
 * Mailboxes are claimed in sorted order, with no network write until all are
 * held. A competing PREPARING attempt can be superseded; a READY attempt can
 * never be discarded because Stripe may already have accepted its request.
 * A crash leaves durable work which another request can finish safely.
 */
export async function reserveCheckoutIdentities(input: {
	repository: CheckoutAttemptRepository;
	attempt: VersionedCheckoutAttempt;
	identityKeys: string[];
	replaceableIds: ReadonlySet<string>;
	onSuperseded?: (record: CheckoutAttempt) => Promise<void>;
}): Promise<VersionedCheckoutAttempt | null> {
	const { repository } = input;
	for (let retry = 0; retry < 8; retry += 1) {
		let current = await repository.getById(input.attempt.record.id);
		if (current?.record.state === "superseded") {
			await input.onSuperseded?.(current.record);
			return null;
		}
		if (!current || current.record.state === "price_unavailable") return null;
		const keys = [...new Set([...current.record.identityKeys, ...input.identityKeys])].sort();
		if (JSON.stringify(keys) !== JSON.stringify(current.record.identityKeys)) {
			const record = { ...current.record, identityKeys: keys };
			const revision = await repository.saveById(current.revision, record);
			if (!revision) continue;
			current = { record, revision };
		}
		let retryReservation = false;
		for (const key of keys) {
			const claim = await repository.getClaim(key);
			if (claim?.attemptId === current.record.id) continue;
			let claimant = claim ? await repository.getById(claim.attemptId) : null;
			const followed = new Set<string>();
			while (claimant?.record.state === "superseded" && claimant.record.supersededBy) {
				if (followed.has(claimant.record.id)) throw new Error("Checkout reservations contain a cycle.");
				followed.add(claimant.record.id);
				claimant = await repository.getById(claimant.record.supersededBy);
			}
			if (claim && !claimant) throw new Error("A checkout reservation is missing its sale record.");
			if (claimant && claimant.record.state !== "price_unavailable" && claimant.record.id !== current.record.id && !input.replaceableIds.has(claimant.record.id)) {
				if (current.record.state === "ready" && claimant.record.state === "ready") return null;
				// READY always wins; otherwise a fixed ID ordering prevents cycles
				// even when another browser adds an earlier-sorting mailbox midway.
				const currentWins = current.record.state === "ready" ||
					(claimant.record.state !== "ready" && current.record.id < claimant.record.id);
				const winner = currentWins ? current : claimant;
				const loser = currentWins ? claimant : current;
				const merged = [...new Set([...winner.record.identityKeys, ...loser.record.identityKeys])].sort();
				// Carry every required alias to the winner before disabling the
				// losing candidate. Its in-flight READY compare-and-set then fails.
				const winnerRevision = await repository.saveById(winner.revision, { ...winner.record, identityKeys: merged });
				if (!winnerRevision) { retryReservation = true; break; }
				const retired = await repository.saveById(loser.revision, {
					...loser.record, state: "superseded", supersededBy: winner.record.id,
				});
				if (!retired) { retryReservation = true; break; }
				await input.onSuperseded?.(loser.record);
				return null;
			}
			if (!await repository.claim(key, claim?.revision ?? null, current.record.id)) {
				retryReservation = true;
				break;
			}
		}
		if (retryReservation) continue;
		if (current.record.state === "ready") return current;
		const record = { ...current.record, state: "ready" as const };
		const revision = await repository.saveById(current.revision, record);
		if (revision) return { record, revision };
		// An alias was added concurrently: include it before declaring ready.
	}
	return null;
}
