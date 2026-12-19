import path from "node:path";
import { fileURLToPath } from "node:url";
import { getViteConfig } from "astro/config";

const packageDir = path.dirname(fileURLToPath(import.meta.url));

export default getViteConfig({
	resolve: {
		alias: {
			// Components import ../dist/site.js for published builds; resolve to
			// source during tests so unit tests pass on a fresh checkout before build.
			"../dist/site.js": path.join(packageDir, "src/site.ts"),
		},
	},
});
