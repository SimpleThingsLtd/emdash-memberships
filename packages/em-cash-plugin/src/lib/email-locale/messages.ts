/**
 * The typed key set for the ten core membership emails (five events, member
 * and owner) in a locale other than English. English keeps its own,
 * hand-written implementation in `../membership-email-templates.js`
 * (`buildMembershipEmail`), unchanged byte for byte; `buildLocalizedCoreEmail`
 * in `./build.ts` delegates to it for `"en"` and uses one of these tables for
 * every other locale.
 *
 * Every string may hold `{site}`, `{plan}`, `{price}`, `{date}`, `{who}` or
 * `{name}` tokens, filled in by `interpolate()` from
 * `../ui/locale/format.js`. A translation writes whole, natural sentences;
 * it does not need to match English's word order or sentence breaks.
 */
export interface CoreEmailMessages {
	/** "Hello," */
	greeting: string;
	/** "Your account" (the member's own link label) */
	accountLinkLabel: string;
	/** "Members' account page" (the owner's link label) */
	ownerAccountLinkLabel: string;
	/** "Start here" (the welcome link, when a welcome page is configured) */
	startHereLabel: string;
	/** "Not given in Stripe" (shown in the facts table for a missing name or email) */
	notGivenInStripe: string;
	/** Row labels for the facts table under the message. */
	labels: {
		name: string;
		email: string;
		plan: string;
		price: string;
		freeTrialEnds: string;
		nextPayment: string;
		accessUntil: string;
		accessEnded: string;
		accessEnds: string;
		joinedOn: string;
	};
	/**
	 * The owner-notice footer. EM_CASH_OWNER_EMAILS and EM_CASH_EMAILS are
	 * environment variable names and stay exactly as written in every
	 * locale; translate only the surrounding words.
	 */
	ownerFooter: string;
	member: {
		/** "Welcome to {site}" */
		joinedSubject: string;
		/** "Thank you for joining {site}. Your free trial has started." */
		joinedTrialIntro: string;
		/** "Thank you for joining {site}. Your membership is now active." */
		joinedIntro: string;
		/** "Your first payment is taken when the trial ends, unless you cancel before then." */
		joinedTrialNote: string;
		/** "On your account page you can change your card or cancel at any time. To sign in on another device, ask for a sign-in link there with this email address." */
		joinedClosing: string;
		/** "Your payment to {site} did not go through" */
		paymentFailedSubject: string;
		/** "We could not take the payment for your {plan} membership of {site}. Stripe will try your card again." */
		paymentFailedIntro: string;
		/** "To keep your access after that date, update your card from your account page." */
		paymentFailedClosing: string;
		/** "Your {site} membership is cancelled" */
		cancelledSubject: string;
		/** "Your {plan} membership of {site} has been cancelled. You keep your access until {date}, and nothing more will be charged." */
		cancelledFuture: string;
		/** "Your {plan} membership of {site} has been cancelled, and your access has ended." */
		cancelledPast: string;
		/** "If you change your mind before then, you can keep your membership from your account page." */
		cancelledResumeNote: string;
		/** "Your {site} membership has ended" */
		endedSubject: string;
		/** "Your {plan} membership of {site} has ended because the payment for it did not go through. Your access stopped on {date}." */
		endedUnpaid: string;
		/** "Your {plan} membership of {site} has been paused. Your access stopped on {date}." */
		endedPaused: string;
		/** "Your {plan} membership of {site} has ended. Your access stopped on {date}." */
		endedDefault: string;
		/** "Thank you for being a member. You are welcome back at any time." */
		endedClosing: string;
		/** "Payment received for your {site} membership" */
		renewalPaidSubject: string;
		/** "Thank you. We have received your payment for your {plan} membership of {site}." */
		renewalPaidIntro: string;
	};
	owner: {
		/** "A member" (sentence case, for the body) */
		anonymousMember: string;
		/** "a member" (lower case, for the subject line) */
		anonymousMemberSubject: string;
		/** "New member on {site}: {who}" */
		joinedSubject: string;
		/** "{who} has joined {site} on a free trial." */
		joinedTrial: string;
		/** "{who} has joined {site}." */
		joined: string;
		/** "Renewal failed on {site}: {who}" */
		paymentFailedSubject: string;
		/** "Stripe could not take the renewal payment from {who}. Stripe will try again. They keep access until {date} unless the payment goes through." */
		paymentFailed: string;
		/** "Member cancelled on {site}: {who}" */
		cancelledSubject: string;
		/** "{who} has cancelled their membership. They keep access until {date}." */
		cancelledFuture: string;
		/** "{who} has cancelled their membership. Their access has ended." */
		cancelledPast: string;
		/** "Membership ended on {site}: {who}" */
		endedSubject: string;
		/** "The membership of {who} has ended because the renewal was not paid. Their access stopped on {date}." */
		endedUnpaid: string;
		/** "The membership of {who} has been paused. Their access stopped on {date}." */
		endedPaused: string;
		/** "The membership of {who} has ended. Their access stopped on {date}." */
		endedDefault: string;
		/** "Renewal paid on {site}: {who}" */
		renewalPaidSubject: string;
		/** "{who} has paid their renewal." */
		renewalPaid: string;
	};
}
