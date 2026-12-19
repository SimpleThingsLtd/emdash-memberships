import { PluginRouteError, type KVAccess } from "emdash";
import type { EmCashStorageCollections } from "../services/plugin.js";

export interface MemberToolsContext {
	storage: EmCashStorageCollections;
	kv: KVAccess;
	user?: { role: number; id: string };
	log: { info(message: string): void };
}

export function requireAdministrator(ctx: Pick<MemberToolsContext, "user">) {
	if (ctx.user?.role !== 50 || !ctx.user.id) {
		throw new PluginRouteError("FORBIDDEN", "An EmDash administrator is required.", 403);
	}
	return ctx.user.id;
}
