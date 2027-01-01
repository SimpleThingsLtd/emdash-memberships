import { describe, expect, it } from "vitest";

import { createReadersRepository } from "./readers.js";
import { InMemoryStorageCollection } from "../test-utils.js";
import type { ReaderRecord } from "../types.js";

function createRepository() {
	return createReadersRepository(new InMemoryStorageCollection<ReaderRecord>());
}

describe("createReadersRepository", () => {
	it("reuses wallet identities for repeat x402 buyers", async () => {
		const readers = createRepository();

		await readers.recordPurchase({
			email: null,
			stripeCustomerId: null,
			wallet: "0xpayer",
			amountUsd: 0.01,
		});
		await readers.recordPurchase({
			email: null,
			stripeCustomerId: null,
			wallet: "0xpayer",
			amountUsd: 0.02,
		});

		await expect(readers.listAll()).resolves.toEqual([
			expect.objectContaining({
				wallets: ["0xpayer"],
				grantsCount: 2,
				totalSpentUsd: 0.03,
			}),
		]);
	});

	it("reuses Stripe customer identities when no email is present", async () => {
		const readers = createRepository();

		await readers.recordPurchase({
			email: null,
			stripeCustomerId: "cus_123",
			wallet: null,
			amountUsd: 0.01,
		});
		await readers.recordPurchase({
			email: null,
			stripeCustomerId: "cus_123",
			wallet: null,
			amountUsd: 0.04,
		});

		await expect(readers.listAll()).resolves.toEqual([
			expect.objectContaining({
				stripeCustomerId: "cus_123",
				grantsCount: 2,
				totalSpentUsd: 0.05,
			}),
		]);
	});

	it("keeps two Stripe customers who typed the same email as two readers", async () => {
		const readers = createRepository();

		await readers.recordPurchase({
			email: "owner@example.com",
			stripeCustomerId: "cus_owner",
			wallet: null,
			amountUsd: 9,
		});
		// Someone else types the owner's email at Checkout.
		await readers.recordPurchase({
			email: "owner@example.com",
			stripeCustomerId: "cus_other",
			wallet: null,
			amountUsd: 0.5,
		});
		// The owner buys again.
		await readers.recordPurchase({
			email: "owner@example.com",
			stripeCustomerId: "cus_owner",
			wallet: null,
			amountUsd: 9,
		});

		const all = await readers.listAll();
		expect(all).toHaveLength(2);
		expect(all.find((reader) => reader.stripeCustomerId === "cus_owner")).toMatchObject({
			email: "owner@example.com",
			grantsCount: 2,
			totalSpentUsd: 18,
		});
		expect(all.find((reader) => reader.stripeCustomerId === "cus_other")).toMatchObject({
			email: "owner@example.com",
			grantsCount: 1,
			totalSpentUsd: 0.5,
		});
	});

	it("never merges by email alone", async () => {
		const readers = createRepository();

		await readers.recordPurchase({
			email: "reader@example.com",
			stripeCustomerId: null,
			wallet: null,
			amountUsd: 0.01,
		});
		await readers.recordPurchase({
			email: "reader@example.com",
			stripeCustomerId: null,
			wallet: null,
			amountUsd: 0.02,
		});
		await readers.recordPurchase({
			email: "reader@example.com",
			stripeCustomerId: null,
			wallet: "0xpayer",
			amountUsd: 0.03,
		});

		const all = await readers.listAll();
		expect(all).toHaveLength(3);
		expect(all.map((reader) => reader.totalSpentUsd).sort()).toEqual([0.01, 0.02, 0.03]);
	});

	it("joins a customer and a wallet that paid together, but never two customers", async () => {
		const readers = createRepository();

		await readers.recordPurchase({
			email: null,
			stripeCustomerId: null,
			wallet: "0xpayer",
			amountUsd: 0.02,
		});
		await readers.recordPurchase({
			email: "reader@example.com",
			stripeCustomerId: "cus_123",
			wallet: "0xpayer",
			amountUsd: 0.03,
		});
		await readers.recordPurchase({
			email: null,
			stripeCustomerId: "cus_456",
			wallet: "0xpayer",
			amountUsd: 0.05,
		});

		const all = await readers.listAll();
		expect(all).toHaveLength(2);
		expect(all.find((reader) => reader.stripeCustomerId === "cus_123")).toMatchObject({
			wallets: ["0xpayer"],
			grantsCount: 2,
			totalSpentUsd: 0.05,
		});
		expect(all.find((reader) => reader.stripeCustomerId === "cus_456")).toMatchObject({
			grantsCount: 1,
			totalSpentUsd: 0.05,
		});
	});

	it("stores a normalised email key and finds every record for an address, newest first, without merging them", async () => {
		const collection = new InMemoryStorageCollection<ReaderRecord>();
		const readers = createReadersRepository(collection);

		await readers.recordPurchase({
			email: " Reader@Example.com",
			stripeCustomerId: "cus_one",
			wallet: null,
			amountUsd: 1,
		});
		await readers.recordPurchase({
			email: "reader@example.com",
			stripeCustomerId: "cus_two",
			wallet: null,
			amountUsd: 2,
		});
		await readers.recordPurchase({
			email: "other@example.com",
			stripeCustomerId: "cus_three",
			wallet: null,
			amountUsd: 3,
		});

		const found = await readers.listByEmailKey("READER@example.com");
		expect(found.map((reader) => reader.stripeCustomerId).sort()).toEqual(["cus_one", "cus_two"]);
		expect(found.every((reader) => reader.emailKey === "reader@example.com")).toBe(true);
		expect(await readers.listAll()).toHaveLength(3);
		expect(await readers.listByEmailKey("not an address")).toEqual([]);
	});

	it("recordLocale sets the locale on every record sharing the proved address", async () => {
		const readers = createRepository();
		await readers.recordPurchase({ email: "reader@example.com", stripeCustomerId: "cus_one", wallet: null, amountUsd: 3 });
		await readers.recordPurchase({ email: "reader@example.com", stripeCustomerId: "cus_two", wallet: null, amountUsd: 3 });

		await readers.recordLocale("reader@example.com", "fr");

		const found = await readers.listByEmailKey("reader@example.com");
		expect(found).toHaveLength(2);
		expect(found.every((reader) => reader.locale === "fr")).toBe(true);
	});

	it("recordLocale does nothing for an address with no record", async () => {
		const readers = createRepository();
		await expect(readers.recordLocale("nobody@example.com", "fr")).resolves.toBeUndefined();
		expect(await readers.listAll()).toEqual([]);
	});

	it("recordLocale overwrites an older locale as the reader signs in again", async () => {
		const readers = createRepository();
		await readers.recordPurchase({ email: "reader@example.com", stripeCustomerId: "cus_one", wallet: null, amountUsd: 3 });
		await readers.recordLocale("reader@example.com", "fr");
		await readers.recordLocale("reader@example.com", "de");
		const [reader] = await readers.listByEmailKey("reader@example.com");
		expect(reader?.locale).toBe("de");
	});

	it("finds a record written before email keys existed when its email is already normal", async () => {
		const collection = new InMemoryStorageCollection<ReaderRecord>();
		await collection.put("old", {
			id: "old",
			wallets: [],
			stripeCustomerId: "cus_old",
			email: "reader@example.com",
			grantsCount: 1,
			totalSpentUsd: 1,
			createdAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-01T00:00:00.000Z",
		});
		const readers = createReadersRepository(collection);
		expect((await readers.listByEmailKey("reader@example.com")).map((reader) => reader.id)).toEqual([
			"old",
		]);
	});
});

