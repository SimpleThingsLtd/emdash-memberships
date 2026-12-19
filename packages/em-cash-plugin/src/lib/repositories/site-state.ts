import type { KVAccess, OptionsRepository } from "emdash";
import { EM_CASH_PLUGIN_ID } from "../types.js";

export const DOWNLOAD_CATALOG = "state:download:definition:";
export const DOWNLOAD_USAGE = "state:download:usage:";
const scope = "plugin:" + EM_CASH_PLUGIN_ID + ":";

function scoped(key: string) {
	if (!key || key.length > 1024 || key.startsWith("settings:")) throw new Error("Invalid theme state key.");
	return scope + key;
}

async function refused(): Promise<never> {
	throw new Error("Only a conditional download reservation can change theme state.");
}

/**
 * Listing and serving downloads run outside a plugin route. Use EmDash's public
 * repository with the same keys and revisions as ctx.kv. The internal
 * createKVAccess export is missing on 1.4. Never handle settings here.
 */
export function siteState(options: OptionsRepository): KVAccess {
	return {
		async get<T>(key: string) { return options.get<T>(scoped(key)); },
		async getVersioned<T>(key: string) { return options.getVersioned<T>(scoped(key)); },
		async compareAndSet(key, revision, value) {
			if (!key.startsWith(DOWNLOAD_USAGE) || !/^[0-9a-f]{64}$/.test(key.slice(DOWNLOAD_USAGE.length))) return refused();
			return options.compareAndSet(scoped(key), revision, value);
		},
		async list(prefix) {
			if (prefix !== DOWNLOAD_CATALOG) throw new Error("Only the private download catalogue can be listed.");
			const name = scoped(prefix);
			const values = await options.getByPrefix(name);
			// SQLite LIKE is normally case insensitive, even for an escaped prefix.
			return [...values].filter(([key]) => key.startsWith(name))
				.map(([key, value]) => ({ key: key.slice(scope.length), value }));
		},
		set: refused, delete: refused, compareAndDelete: refused,
	};
}
