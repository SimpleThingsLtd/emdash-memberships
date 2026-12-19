import type { PluginDescriptor } from "emdash";

import { configureEmCash, parseEmCashOptions, type EmCashOptions } from "./lib/config.js";
import { createEmCashDescriptor, createEmCashNativePlugin } from "./lib/services/plugin.js";

export type { EmCashOptions };
export { EM_CASH_DEFAULTS } from "./lib/config.js";

/**
 * The descriptor for a site's astro.config: `plugins: [emCashPlugin({ ... })]`.
 *
 * The options are checked here, at build time, so a typo or an invalid value
 * fails the build. EmDash then writes them into the build as JSON and passes
 * them to `createPlugin` when the site starts.
 */
export function emCashPlugin(options: EmCashOptions = {}): PluginDescriptor<EmCashOptions> {
	return createEmCashDescriptor(parseEmCashOptions(options));
}

/** Called by EmDash's generated plugins module with the descriptor's options. */
export function createPlugin(options: EmCashOptions = {}) {
	configureEmCash(options);
	return createEmCashNativePlugin();
}
