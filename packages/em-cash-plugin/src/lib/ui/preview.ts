import type { PortableTextBlock } from "emdash";
import { MAX_TEASER_BLOCKS } from "../access-rules.js";
import type { LockedView } from "../types.js";

function takeWords(text: string, remaining: number): { text: string; wordsUsed: number; truncated: boolean } {
	if (remaining <= 0) {
		return { text: "", wordsUsed: 0, truncated: true };
	}
	const words = text.trim().split(/\s+/).filter(Boolean);
	if (words.length <= remaining) {
		return { text, wordsUsed: words.length, truncated: false };
	}
	return {
		text: `${words.slice(0, remaining).join(" ")}…`,
		wordsUsed: remaining,
		truncated: true,
	};
}

export function truncatePortableText(
	blocks: PortableTextBlock[] | undefined,
	wordLimit: number,
): PortableTextBlock[] {
	if (!blocks?.length || wordLimit <= 0) return [];

	let remaining = wordLimit;
	const output: PortableTextBlock[] = [];

	for (const block of blocks) {
		if (remaining <= 0) break;
		// A word budget cannot bound the payload of embeds, custom blocks or
		// mark definitions. Teasers contain only visible text spans.
		if (block?._type !== "block" || !Array.isArray(block.children)) continue;

		const nextChildren: unknown[] = [];
		let blockTruncated = false;

		for (const child of block.children) {
			if (remaining <= 0) {
				blockTruncated = true;
				break;
			}
			if (child?._type !== "span" || typeof child.text !== "string") continue;

			const taken = takeWords(child.text, remaining);
			remaining -= taken.wordsUsed;

			if (taken.text) {
				nextChildren.push({ _type: "span", _key: child._key, text: taken.text, marks: [] });
			}

			if (taken.truncated) {
				blockTruncated = true;
				break;
			}
		}

		if (nextChildren.length > 0) {
			output.push({ _type: "block", _key: block._key, style: "normal", children: nextChildren, markDefs: [] });
		}

		if (blockTruncated) break;
	}

	return output;
}

export function blocksForAccess(
	content: PortableTextBlock[] | undefined,
	hasAccess: boolean,
	previewWords = 0,
	lockedView?: LockedView,
): PortableTextBlock[] {
	if (hasAccess === true) return content ?? [];
	if (!lockedView) return truncatePortableText(content, previewWords);
	if (lockedView.kind !== "teaser" || !Number.isInteger(lockedView.blocks)) return [];
	const limit = Math.max(0, Math.min(lockedView.blocks, MAX_TEASER_BLOCKS));
	return truncatePortableText(content?.slice(0, limit), Infinity);
}
