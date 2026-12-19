import { open, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import type { PrivateDownloadStorage } from "./lib/services/downloads.js";

/** Use a dedicated directory outside the web root, owned by the site operator. */
export function privateNodeStorage(directory: string): PrivateDownloadStorage {
	return {
		async get(key) {
			try {
				const root = await realpath(directory);
				const path = await realpath(resolve(root, key));
				const within = relative(root, path);
				if (!within || within === ".." || within.startsWith(".." + sep) || isAbsolute(within)) return null;
				const file = await open(path, "r");
				try {
					const info = await file.stat();
					if (!info.isFile()) { await file.close(); return null; }
					const body = Readable.toWeb(file.createReadStream()) as ReadableStream<Uint8Array>;
					return { body, size: info.size };
				} catch (error) {
					await file.close();
					throw error;
				}
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
				throw error;
			}
		},
	};
}
