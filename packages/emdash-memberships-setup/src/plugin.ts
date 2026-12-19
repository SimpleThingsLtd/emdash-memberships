import type { SandboxedPlugin } from "emdash/plugin";

import { renderSetupGuide } from "./guide.js";

const plugin: SandboxedPlugin = {
	routes: {
		admin: {
			handler: async (routeCtx) => {
				const input = routeCtx.input;
				if (
					typeof input !== "object" ||
					input === null ||
					(input as { type?: unknown }).type !== "page_load"
				) {
					return { blocks: [] };
				}
				return renderSetupGuide();
			},
		},
	},
};

export default plugin;
