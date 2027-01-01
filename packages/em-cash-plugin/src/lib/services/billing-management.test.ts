import { beforeEach, expect, it, vi } from "vitest";
import { createTestConfig, createTestRepositories } from "../test-utils.js";
import { EM_CASH_SESSION_COOKIE, type SubscriptionRecord } from "../types.js";
import { billingMembershipKey } from "./billing-memberships.js";
import { getMembershipStatus } from "./membership-status.js";
import { openBillingPortal } from "./subscriptions.js";

const mocked = vi.hoisted(() => ({ portal: vi.fn() }));
vi.mock("../payments/stripe-subscriptions.js", async (original) => ({
  ...await original<typeof import("../payments/stripe-subscriptions.js")>(),
  createStripeBillingPortalSession: mocked.portal,
}));

const now = new Date("2026-11-17T12:00:00Z");
const config = createTestConfig({ stripeSecretKey: "sk_test_review", publicSiteUrl: "https://example.com" });
const subscription = (id: string, customer: string, overrides: Partial<SubscriptionRecord> = {}): SubscriptionRecord => ({
  id, stripeCustomerId: customer, email: "private@example.com", ruleId: "yoga",
  ruleScopeType: "collection", ruleScopeKey: "videos", interval: "month", priceUsd: 20,
  currency: "gbp", status: "past_due", currentPeriodEnd: "2026-12-01T00:00:00Z",
  paidThrough: "2026-11-01T00:00:00Z", cancelAtPeriodEnd: false, endedAt: null,
  createdAt: "2026-10-01T00:00:00Z", updatedAt: now.toISOString(), ...overrides,
});
async function browser(repositories: ReturnType<typeof createTestRepositories>, ...customers: string[]) {
  const { token } = await repositories.sessions.create({
    subjects: customers.map((customer) => ({ subjectType: "user" as const, subjectId: "stripe:" + customer })),
    expiresAt: null,
  });
  return new Request("https://example.com/account", { headers: { cookie: EM_CASH_SESSION_COOKIE + "=" + token } });
}
beforeEach(() => {
  mocked.portal.mockReset();
  mocked.portal.mockResolvedValue({ enabled: true, url: "https://billing.stripe.com/mock" });
});

it.each(["past_due", "unpaid", "paused", "incomplete"] as const)(
  "keeps %s billing manageable with no paid access or entitlement",
  async (status) => {
    const repositories = createTestRepositories();
    await repositories.subscriptions.upsert(subscription("sub_overdue", "cus_overdue", { status, paidThrough: null }));
    const request = await browser(repositories, "cus_overdue");
    const view = await getMembershipStatus({ repositories, request, now });
    expect(view).toMatchObject({ signedIn: true, isMember: false, memberships: [] });
    expect(view.billingMemberships).toHaveLength(1);
    expect(view.billingMemberships[0]).toMatchObject({ status, hasAccess: false, price: 20 });
    expect(view.billingMemberships[0]!.membershipKey).toMatch(/^[a-f0-9]{64}$/);
    const result = await openBillingPortal({
      repositories, config, request, now, membershipKey: view.billingMemberships[0]!.membershipKey,
    });
    expect(result.url).toBeTruthy();
    expect(mocked.portal).toHaveBeenCalledWith(expect.objectContaining({ customerId: "cus_overdue" }));
    for (const secret of ["private@example.com", "sub_overdue", "cus_overdue"]) {
      expect(JSON.stringify(view)).not.toContain(secret);
    }
  },
);

it("opens each same-plan customer's own portal and refuses a guessed unowned selector", async () => {
  const repositories = createTestRepositories();
  await repositories.subscriptions.upsert(subscription("sub_old", "cus_old"));
  await repositories.subscriptions.upsert(subscription("sub_new", "cus_new", { priceUsd: 25, createdAt: now.toISOString() }));
  await repositories.subscriptions.upsert(subscription("sub_other", "cus_other"));
  const request = await browser(repositories, "cus_old", "cus_new");
  const view = await getMembershipStatus({ repositories, request, now });
  expect(view.billingMemberships).toHaveLength(2);
  for (const membership of view.billingMemberships) {
    await openBillingPortal({ repositories, config, request, now, ruleId: membership.ruleId, membershipKey: membership.membershipKey });
  }
  expect(mocked.portal.mock.calls.map(([input]) => input.customerId)).toEqual(["cus_new", "cus_old"]);
  mocked.portal.mockClear();
  const unowned = await openBillingPortal({
    repositories, config, request, now, membershipKey: await billingMembershipKey("sub_other"),
  });
  expect(unowned.url).toBeUndefined();
  expect(mocked.portal).not.toHaveBeenCalled();
});

it("fails closed when an old rule-only button could choose two billing customers", async () => {
  const repositories = createTestRepositories();
  await repositories.subscriptions.upsert(subscription("sub_old", "cus_old"));
  await repositories.subscriptions.upsert(subscription("sub_new", "cus_new"));
  const result = await openBillingPortal({
    repositories, config, request: await browser(repositories, "cus_old", "cus_new"), now, ruleId: "yoga",
  });
  expect(result.error).toContain("Choose the membership");
  expect(mocked.portal).not.toHaveBeenCalled();
});

it("does not give a visitor billing records or let a selector authorize itself", async () => {
  const repositories = createTestRepositories();
  await repositories.subscriptions.upsert(subscription("sub_old", "cus_old"));
  const request = new Request("https://example.com/account");
  expect(await getMembershipStatus({ repositories, request, now })).toEqual({
    isMember: false, signedIn: false, memberships: [], billingMemberships: [], pendingRequests: [],
  });
  const result = await openBillingPortal({
    repositories, config, request, now, membershipKey: await billingMembershipKey("sub_old"),
  });
  expect(result.url).toBeUndefined();
  expect(mocked.portal).not.toHaveBeenCalled();
});
