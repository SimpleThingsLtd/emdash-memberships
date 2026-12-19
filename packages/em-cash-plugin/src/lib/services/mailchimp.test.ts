import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryKv } from "../test-utils.js";
import { mailchimpAudience, mailingPreferenceStatus, readMailingConsent, saveMailingConsent, syncMailingConsent } from "./mailchimp.js";

const email = "reader@example.invalid";
const audience = mailchimpAudience({
	EM_CASH_MAILCHIMP_API_KEY: "test-us1",
	EM_CASH_MAILCHIMP_AUDIENCE_ID: "example",
})!;

afterEach(() => vi.unstubAllGlobals());

describe("Mailchimp marketing consent", () => {
	it("creates only after explicit consent, retries an uncertain response, and preserves a provider unsubscribe", async () => {
		const kv = new InMemoryKv();
		let status: string | null = null;
		const operations: string[] = [];
		vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
			operations.push(init.method);
			if (init.method === "GET") return status ? Response.json({ status }) : new Response(null, { status: 404 });
			expect(JSON.parse(init.body)).toEqual({ email_address: email, status_if_new: "subscribed" });
			status = "subscribed";
			throw new Error("lost acknowledgement");
		}));
		expect(await readMailingConsent(kv, audience, email)).toBeNull();
		expect(operations).toEqual([]);
		const key = await saveMailingConsent(kv, audience, email, true);
		await expect(syncMailingConsent(kv, audience, key)).rejects.toThrow();
		await syncMailingConsent(kv, audience, key);
		expect(operations).toEqual(["GET", "PUT", "GET"]);
		status = "unsubscribed";
		await syncMailingConsent(kv, audience, key);
		expect(await readMailingConsent(kv, audience, email)).toMatchObject({ enabled: false, source: "mailchimp" });
		expect(operations).toEqual(["GET", "PUT", "GET", "GET"]);
	});

	it("withdraws an existing audience contact without creating one when absent", async () => {
		const kv = new InMemoryKv();
		let status: string | null = "subscribed";
		const fetcher = vi.fn(async (_url, init) => {
			if (init.method === "GET") return status ? Response.json({ status }) : new Response(null, { status: 404 });
			expect(init.method).toBe("PATCH");
			expect(JSON.parse(init.body)).toEqual({ status: "unsubscribed" });
			status = "unsubscribed";
			return Response.json({ status });
		});
		vi.stubGlobal("fetch", fetcher);
		const key = await saveMailingConsent(kv, audience, email, false);
		await syncMailingConsent(kv, audience, key);
		await syncMailingConsent(kv, audience, key);
		status = null;
		await syncMailingConsent(kv, audience, key);
		expect(fetcher.mock.calls.map(([, init]) => init.method)).toEqual(["GET", "PATCH", "GET", "GET"]);
	});
	it("reads an imported contact and requires confirmation when a reader opts in again", async () => {
		const kv = new InMemoryKv();
		let status = "subscribed";
		const writes: string[] = [];
		vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
			if (init.method === "GET") return Response.json({ status });
			expect(init.method).toBe("PATCH");
			status = JSON.parse(init.body).status;
			writes.push(status);
			return Response.json({ status });
		}));
		expect(await mailingPreferenceStatus(kv, audience, email)).toMatchObject({ enabled: true });
		expect(await readMailingConsent(kv, audience, email)).toBeNull();
		const key = await saveMailingConsent(kv, audience, email, false);
		await syncMailingConsent(kv, audience, key);
		await saveMailingConsent(kv, audience, email, true);
		await syncMailingConsent(kv, audience, key);
		await syncMailingConsent(kv, audience, key);
		expect(writes).toEqual(["unsubscribed", "pending"]);
		expect(await mailingPreferenceStatus(kv, audience, email)).toMatchObject({ enabled: true, confirming: true });
		status = "subscribed";
		await syncMailingConsent(kv, audience, key);
		status = "unsubscribed";
		await syncMailingConsent(kv, audience, key);
		expect(writes).toEqual(["unsubscribed", "pending"]);
		expect(await mailingPreferenceStatus(kv, audience, email)).toMatchObject({ enabled: false, withdrawnAtProvider: true });
	});

});
