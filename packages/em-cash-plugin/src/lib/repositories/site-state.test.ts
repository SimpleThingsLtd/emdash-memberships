import { OptionsRepository } from "emdash";
import { createDialect } from "emdash/db/sqlite";
import { Kysely, sql } from "kysely";
import { beforeEach, describe, expect, it } from "vitest";
import { siteState } from "./site-state.js";

describe("server-rendered Memberships state", () => {
	let options: OptionsRepository;
	beforeEach(async () => {
		const db: ConstructorParameters<typeof OptionsRepository>[0] =
			new Kysely({ dialect: createDialect({ url: ":memory:" }) });
		await sql`CREATE TABLE options (name text primary key, value text, revision text)`.execute(db);
		options = new OptionsRepository(db);
		return async () => { await db.destroy(); };
	});

	it("reads the existing namespace and restricts listing to the download catalogue", async () => {
		const kv = siteState(options);
		const prefix = "state:download:definition:";
		await options.set("plugin:other:" + prefix + "other", { private: true });
		await options.set("plugin:em-cash:" + prefix.toUpperCase() + "wrong", { private: true });
		await options.set("plugin:em-cash:" + prefix + "book", { id: "book" });
		await options.set("plugin:em-cash:state:download:definitions:other", { id: "book.v2" });
		await options.set("plugin:em-cash:session:reader", { subjects: [] });
		expect(await kv.get("session:reader")).toEqual({ subjects: [] });
		expect(await kv.list(prefix)).toEqual([
			{ key: prefix + "book", value: { id: "book" } },
		]);
		await expect(kv.list()).rejects.toThrow();
		await expect(kv.list("session:")).rejects.toThrow();
	});

	it("reserves the remaining use exactly once using the existing revision", async () => {
		const kv = siteState(options);
		const key = "state:download:usage:" + "a".repeat(64);
		const name = "plugin:em-cash:" + key;
		await options.set(name, { count: 4 });
		const current = await kv.getVersioned(key);
		const take = () => kv.compareAndSet(key, current!.revision, { count: 5 });
		const attempts = await Promise.all([take(), take()]);
		expect(attempts.filter(result => result.applied)).toHaveLength(1);
		expect(await kv.compareAndSet(key, null, { count: 1 })).toEqual({ applied: false });
		expect(await options.get(name)).toEqual({ count: 5 });
	});

	it("cannot inspect encrypted settings, overwrite a session or delete records", async () => {
		const kv = siteState(options);
		for (const key of ["", "settings:key", "s".repeat(1025)]) {
			await expect(kv.get(key)).rejects.toThrow();
			await expect(kv.getVersioned(key)).rejects.toThrow();
		}
		for (const key of ["state:download:usage:broken", "settings:key", "session:token", "state:download:definition:book"]) {
			await expect(kv.compareAndSet(key, null, {})).rejects.toThrow();
			await expect(kv.set(key, {})).rejects.toThrow();
			await expect(kv.delete(key)).rejects.toThrow();
			await expect(kv.compareAndDelete(key, "revision")).rejects.toThrow();
		}
		expect((await options.getAll()).size).toBe(0);
	});
});
