import { describe, expect, it } from "vitest";

import { buildCheckoutRequest, selectPostResponseBlocks } from "./site.js";
import type { ContentReference } from "./lib/types.js";

const protectedSentinel = "POST_PAYMENT_SENTINEL_4f2bcf59";
const fullContent: ContentReference["content"] = [
	{
		_type: "block",
		_key: "preview",
		style: "normal",
		children: [{ _type: "span", _key: "preview-span", text: "Public preview." }],
	},
	{
		_type: "block",
		_key: "protected",
		style: "normal",
		children: [{ _type: "span", _key: "protected-span", text: protectedSentinel }],
	},
];
const previewBlocks = fullContent.slice(0, 1);

describe("protected post response boundary", () => {
	it("keeps post-payment blocks and checkout authority out of the complete unpaid projection", () => {
		const responseBody = JSON.stringify({
			blocks: selectPostResponseBlocks({
				hasAccess: false,
				content: fullContent,
				previewBlocks,
			}),
			checkout: buildCheckoutRequest({
				collection: "posts",
				entryId: "01J00000000000000000000000",
				slug: "demo-post",
			}),
		});

		expect(responseBody).not.toContain(protectedSentinel);
			expect(JSON.parse(responseBody).checkout).toEqual({
				action: "create",
				collection: "posts",
				entryId: "01J00000000000000000000000",
				slug: "demo-post",
		});
		for (const forbidden of ["content", "rule", "priceUsd", "title", "url", "scopeType", "model"]) {
			expect(JSON.parse(responseBody).checkout).not.toHaveProperty(forbidden);
		}
	});

	it("returns the complete content after server-side access is granted", () => {
		const responseBody = JSON.stringify(
			selectPostResponseBlocks({
				hasAccess: true,
				content: fullContent,
				previewBlocks,
			}),
		);

		expect(responseBody).toContain(protectedSentinel);
	});
});
