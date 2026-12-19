import { expect, it } from "vitest";

import { createTestRepositories } from "../test-utils.js";
import type { CheckoutAttempt } from "../repositories/checkout-attempts.js";
import { readCheckoutReservations, reserveCheckoutIdentities } from "./checkout-reservations.js";

it("converges after concurrent alias extension leaves two preparing candidates holding opposite mailboxes", async () => {
	const repository = createTestRepositories().checkoutAttempts;
	const identities = ["test:a@example.com", "test:b@example.com"];
	const keys = (await Promise.all(identities.map((identity) => repository.identityKey(identity)))).sort();
	const make = (id: string): CheckoutAttempt => ({
		id, createdAt: new Date().toISOString(), purchaseKey: "same-offer", processorKeyFingerprint: "fingerprint",
		processorMode: "test", params: { mode: "subscription" }, sessionId: null, identityKeys: keys, state: "preparing",
	});
	const left = make("00000000-0000-4000-8000-000000000001");
	const right = make("00000000-0000-4000-8000-000000000002");
	const leftRevision = (await repository.saveById(null, left))!;
	const rightRevision = (await repository.saveById(null, right))!;
	await repository.claim(keys[0]!, null, left.id);
	await repository.claim(keys[1]!, null, right.id);
	await Promise.all([
		reserveCheckoutIdentities({ repository, attempt: { record: left, revision: leftRevision }, identityKeys: keys, replaceableIds: new Set() }),
		reserveCheckoutIdentities({ repository, attempt: { record: right, revision: rightRevision }, identityKeys: keys, replaceableIds: new Set() }),
	]);
	const resolved = await readCheckoutReservations(repository, identities);
	// A fixed priority prevents A→B and B→A even after mailbox sets grow.
	expect(resolved.attempts).toHaveLength(1);
	expect(resolved.attempts[0]?.record.id).toBe(left.id);
	const ready = await reserveCheckoutIdentities({ repository, attempt: resolved.attempts[0]!, identityKeys: resolved.keys, replaceableIds: new Set() });
	expect(ready?.record.state).toBe("ready");
	for (const key of keys) expect((await repository.getClaim(key))?.attemptId).toBe(left.id);
	expect((await repository.getById(right.id))?.record.state).toBe("superseded");
});
