import type { CoreEmailMessages } from "./messages.js";

/**
 * English, written out for completeness and for the "every locale differs
 * from English" test, but never actually used to render: `buildLocalizedCoreEmail`
 * delegates `"en"` straight to `buildMembershipEmail` in
 * `../membership-email-templates.js`, so the words a site already sends stay
 * exactly as they are.
 */
export const en = {
	greeting: "Hello,",
	accountLinkLabel: "Your account",
	ownerAccountLinkLabel: "Members' account page",
	startHereLabel: "Start here",
	notGivenInStripe: "Not given in Stripe",
	labels: {
		name: "Name",
		email: "Email",
		plan: "Plan",
		price: "Price",
		freeTrialEnds: "Free trial ends",
		nextPayment: "Next payment",
		accessUntil: "Access until",
		accessEnded: "Access ended",
		accessEnds: "Access ends",
		joinedOn: "Joined on",
	},
	ownerFooter:
		"EmDash Memberships sends this notice to the addresses in EM_CASH_OWNER_EMAILS. Choose which notices are sent with EM_CASH_EMAILS.",
	member: {
		joinedSubject: "Welcome to {site}",
		joinedTrialIntro: "Thank you for joining {site}. Your free trial has started.",
		joinedIntro: "Thank you for joining {site}. Your membership is now active.",
		joinedTrialNote: "Your first payment is taken when the trial ends, unless you cancel before then.",
		joinedClosing:
			"On your account page you can change your card or cancel at any time. To sign in on another device, ask for a sign-in link there with this email address.",
		paymentFailedSubject: "Your payment to {site} did not go through",
		paymentFailedIntro:
			"We could not take the payment for your {plan} membership of {site}. Stripe will try your card again.",
		paymentFailedClosing: "To keep your access after that date, update your card from your account page.",
		cancelledSubject: "Your {site} membership is cancelled",
		cancelledFuture:
			"Your {plan} membership of {site} has been cancelled. You keep your access until {date}, and nothing more will be charged.",
		cancelledPast: "Your {plan} membership of {site} has been cancelled, and your access has ended.",
		cancelledResumeNote: "If you change your mind before then, you can keep your membership from your account page.",
		endedSubject: "Your {site} membership has ended",
		endedUnpaid:
			"Your {plan} membership of {site} has ended because the payment for it did not go through. Your access stopped on {date}.",
		endedPaused: "Your {plan} membership of {site} has been paused. Your access stopped on {date}.",
		endedDefault: "Your {plan} membership of {site} has ended. Your access stopped on {date}.",
		endedClosing: "Thank you for being a member. You are welcome back at any time.",
		renewalPaidSubject: "Payment received for your {site} membership",
		renewalPaidIntro: "Thank you. We have received your payment for your {plan} membership of {site}.",
	},
	owner: {
		anonymousMember: "A member",
		anonymousMemberSubject: "a member",
		joinedSubject: "New member on {site}: {who}",
		joinedTrial: "{who} has joined {site} on a free trial.",
		joined: "{who} has joined {site}.",
		paymentFailedSubject: "Renewal failed on {site}: {who}",
		paymentFailed:
			"Stripe could not take the renewal payment from {who}. Stripe will try again. They keep access until {date} unless the payment goes through.",
		cancelledSubject: "Member cancelled on {site}: {who}",
		cancelledFuture: "{who} has cancelled their membership. They keep access until {date}.",
		cancelledPast: "{who} has cancelled their membership. Their access has ended.",
		endedSubject: "Membership ended on {site}: {who}",
		endedUnpaid: "The membership of {who} has ended because the renewal was not paid. Their access stopped on {date}.",
		endedPaused: "The membership of {who} has been paused. Their access stopped on {date}.",
		endedDefault: "The membership of {who} has ended. Their access stopped on {date}.",
		renewalPaidSubject: "Renewal paid on {site}: {who}",
		renewalPaid: "{who} has paid their renewal.",
	},
} satisfies CoreEmailMessages;
