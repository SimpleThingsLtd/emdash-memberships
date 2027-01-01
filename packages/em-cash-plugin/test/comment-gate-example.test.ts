import { experimental_AstroContainer as AstroContainer } from "astro/container";
import { beforeEach, describe, expect, it, vi } from "vitest";

/*
 * README.md > "Comments for members only" documents gating a comment form
 * and list with memberOnlyAccess() (built on hasMembershipCapability() and
 * getMembershipStatus()). This renders the actual fixture that section's
 * code is copied from, through the two routes those helpers call, so the
 * documented pattern cannot silently stop working.
 */
const capabilitiesResponse = vi.hoisted(() => ({ value: { capabilities: [] as string[] } }));
const membershipResponse = vi.hoisted(() => ({ value: { signedIn: false } as Record<string, unknown> }));

const handleRouteMock = vi.hoisted(() => vi.fn(async (_id: string, _method: string, path: string) => {
	if (path === "/capabilities") return { success: true, data: capabilitiesResponse.value };
	if (path === "/membership") return { success: true, data: membershipResponse.value };
	throw new Error(`Unexpected route in test: ${path}`);
}));
vi.mock("emdash/middleware", () => ({
	withEmDashRuntime: async (run: (runtime: { handlePluginApiRoute: typeof handleRouteMock }) => unknown) =>
		run({ handlePluginApiRoute: handleRouteMock }),
}));

const { default: CommentGateExample } = await import("./fixtures/CommentGateExample.astro");

async function render(props: Record<string, unknown> = {}) {
	const container = await AstroContainer.create();
	return container.renderToString(CommentGateExample, {
		props,
		request: new Request("https://example.com/posts/demo-post"),
		slots: { default: "<form>the real comment form and list go here</form>" },
	});
}

describe("the comments-for-members theme example", () => {
	beforeEach(() => {
		handleRouteMock.mockClear();
		capabilitiesResponse.value = { capabilities: [] };
		membershipResponse.value = { signedIn: false };
	});

	it("shows the comment form and list to a reader whose membership grants the capability", async () => {
		capabilitiesResponse.value = { capabilities: ["comments"] };
		const html = await render();
		expect(html).toContain("the real comment form and list go here");
		expect(html).not.toContain("em-cash-comment-gate-message");
	});

	it("hides them, with a sign-in prompt, from a reader with no session at all", async () => {
		membershipResponse.value = { signedIn: false };
		const html = await render();
		expect(html).not.toContain("the real comment form and list go here");
		expect(html).toContain("Sign in with a membership that includes this to continue.");
		expect(html).toContain('href="/membership"');
	});

	it("hides them, with an upgrade prompt, from a signed-in reader whose membership lacks the capability", async () => {
		capabilitiesResponse.value = { capabilities: ["archive"] };
		membershipResponse.value = { signedIn: true };
		const html = await render();
		expect(html).not.toContain("the real comment form and list go here");
		expect(html).toContain("Your membership does not include this. See /membership to find a plan that does.");
	});

	it("checks whichever named capability the page configures, not only \"comments\"", async () => {
		capabilitiesResponse.value = { capabilities: ["video-comments"] };
		const html = await render({ capability: "video-comments" });
		expect(html).toContain("the real comment form and list go here");
	});

	it("sends Cache-Control: private, no-store, since the response depends on the reader", async () => {
		capabilitiesResponse.value = { capabilities: ["comments"] };
		const container = await AstroContainer.create();
		const response = await container.renderToResponse(CommentGateExample, {
			request: new Request("https://example.com/posts/demo-post"),
			slots: { default: "<form></form>" },
		});
		expect(response.headers.get("Cache-Control")).toBe("private, no-store");
	});
});
