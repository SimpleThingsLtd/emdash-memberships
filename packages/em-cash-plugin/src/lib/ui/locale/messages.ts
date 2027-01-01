/**
 * The typed key set for every reader-facing string `buildPaywallCopy()` and
 * the theme components (`paywall`, `subscribe`, `membership`, sign-in check,
 * billing changes, gifts, teams, purchase verification) render. One locale
 * is one object that satisfies this interface, so a locale missing a key
 * fails typecheck (`satisfies ReaderMessages`) rather than falling back to a
 * blank string at runtime.
 *
 * A string may hold `{placeholder}` tokens filled in by `interpolate()`
 * (see `./format.ts`). Where English needs a leading or trailing space to
 * read correctly when concatenated with a neighbouring sentence (see
 * `paywall.ts` and `paywall-copy.ts`), that space is part of the message:
 * a translation keeps the same concatenation shape.
 */
export interface ReaderMessages {
	/** Fragments shared by more than one component, kept consistent and translated once. */
	shared: {
		/** "Already bought this?" (followed by `signIn` as a separate link). */
		alreadyBoughtQuestion: string;
		/** "Sign in" */
		signIn: string;
		/** "Manage your membership or recover access" */
		manageOrRecover: string;
		/** "Promotion code (optional)" */
		promotionCodeLabel: string;
		/** "Creating Stripe Checkout..." */
		creatingCheckout: string;
		/** "Unable to start checkout" */
		unableToStartCheckout: string;
		/** "Unable to start Stripe checkout" */
		unableToStartStripeCheckout: string;
		/** "offer ended" (shown after a middle dot, e.g. "· offer ended") */
		offerEnded: string;
		/** "{count} places available" (shown after a middle dot) */
		placesAvailable: string;
	};

	paywall: {
		/** "Protected by EmDash Memberships" */
		eyebrowDefault: string;
		/** "You have read the first {words} words." */
		previewWords: string;
		/** "This preview includes up to {count} block." */
		previewBlocksOne: string;
		/** "This preview includes up to {count} blocks." */
		previewBlocksOther: string;
		/** "This post opens after joining" */
		dripTitle: string;
		/** "Verified members can read this post after {days} days of membership. Sign in to check your access." */
		dripSummary: string;
		/** "Become a member to keep reading" */
		membershipTitle: string;
		/** "This post is for members." */
		membershipForMembers: string;
		/** " Any of the plans below opens it." (leading space: appended directly after the preview line) */
		membershipOffersPlans: string;
		/** " First-time subscribers get a {days}-day free trial." (leading space, same reason) */
		membershipTrial: string;
		/** "You can cancel at any time." */
		membershipCancelAnytime: string;
		/** "Pay {price} by card or with crypto via x402 to keep reading." */
		offerBoth: string;
		/** "Pay {price} by card to keep reading." */
		offerStripeOnly: string;
		/** "Pay {price} with crypto via x402 to keep reading." */
		offerX402Only: string;
		/** "Unlock this post to keep reading." */
		offerNone: string;
		/** "Continue reading for {price}" */
		priceTitle: string;
		/** "Sign in to keep reading" */
		signInRequiredTitle: string;
		/** "Membership access required" */
		membershipRequiredTitle: string;
		/** "A free verified account opens this article." */
		signInRequiredSummary: string;
		/** "This article opens after {days} days with “{name}” access." */
		dripRequirementSummary: string;
		/** "This article requires “{name}” access." */
		membershipRequirementSummary: string;
		/** "Sign in or create a free account" */
		signInOrCreateAccount: string;
		/** "View memberships" */
		viewMemberships: string;
		/** "Stripe checkout was cancelled. Your preview is still here when you are ready." */
		checkoutCancelledNotice: string;
		/** "This card offer has ended." */
		cardOfferEnded: string;
		/** "Checkout closes " (followed by a formatted date/time) */
		checkoutClosesPrefix: string;
		/** "Pay with crypto" */
		payWithCrypto: string;
		/** "Pay by card" */
		payByCard: string;
		/** "Subscribe for {price} a {interval}" */
		subscribeFor: string;
		/** "Card checkout is disabled until Stripe env vars are configured." */
		cardCheckoutDisabled: string;
		/** x402 explainer paragraph. PAYMENT-REQUIRED and PAYMENT-SIGNATURE are protocol header names and stay in English in every locale. */
		x402Explainer: string;
	};

	subscribe: {
		/** "Full site membership" */
		fullSiteMembership: string;
		/** "{scope} membership" */
		scopeMembership: string;
		/** "First-time subscribers get a {days}-day free trial." */
		trial: string;
		/** "Subscribe to {name} for {price} a {interval}" */
		subscribeToPlanFor: string;
		/** "Subscribe for {price} a {interval}" */
		subscribeFor: string;
		/** " per seat" (appended directly after the interval, no extra space needed before it) */
		perSeat: string;
		/** "Seats" */
		seatsLabel: string;
		/** "Card checkout is currently unavailable." */
		cardCheckoutUnavailable: string;
		/** "Email verification is unavailable. Please use the account page." */
		crossOriginVerificationUnavailable: string;
	};

	membership: {
		/** "Manage membership" */
		manageMembership: string;
		/** "You are reading this as a member." */
		readingAsMember: string;
		/** "Opening the billing portal..." */
		openingPortal: string;
		/** "Unable to open the billing portal" */
		unableToOpenPortal: string;
		/** "Leave this plan" */
		leaveThisPlan: string;
		/** "You joined this free plan." */
		joinedThisFreePlan: string;
		/** "Leave this plan? You will lose access right away." */
		confirmLeavePlan: string;
		/** "Leaving..." */
		leavingPlan: string;
		/** "Unable to leave this plan" */
		unableToLeavePlan: string;
	};

	signInCheck: {
		/** "Website" (hidden honeypot field label) */
		websiteLabel: string;
	};

	purchaseVerification: {
		/** "Verify your email before buying a membership. Use your existing membership email if you have one." */
		defaultMessage: string;
		/** "Email address" */
		emailAddressLabel: string;
		/** "Send verification link" */
		sendVerificationLink: string;
		/** "Requesting your verification link…" */
		requestingLink: string;
		/** "Email verification is unavailable. Please try again." */
		verificationUnavailable: string;
	};

	billingChanges: {
		/** "Manage {name}" */
		manageHeading: string;
		/** "Current membership · {terms}" */
		currentMembership: string;
		/** "Review cancellation" */
		reviewCancellation: string;
		/** "Reason: {label}" */
		reasonLabel: string;
		/** "Offer to stay: {offer}" */
		offerToStay: string;
		/** "Stripe will invoice prorated charges or credits when the plan changes." */
		prorationAlwaysInvoice: string;
		/** "The publisher applies no prorated charges or credits. A new billing interval can start a new invoice." */
		prorationNone: string;
		/** "Accepting this offer will also reverse your scheduled cancellation." */
		acceptingReversesCancellation: string;
		/** "Request publisher approval" */
		requestPublisherApproval: string;
		/** "Accept offer" */
		acceptOffer: string;
		/** "End billing at the end of this period, or cancel immediately. Separately granted access follows its own expiry." */
		endBillingExplainer: string;
		/** "Cancel at period end" */
		cancelAtPeriodEnd: string;
		/** "Cancel immediately" */
		cancelImmediately: string;
		/** "Keep current membership" */
		keepCurrentMembership: string;
		/** "New membership plan" */
		newMembershipPlanLabel: string;
		/** "Choose a plan or interval" */
		choosePlanOrInterval: string;
		/** "Confirm plan change" */
		confirmPlanChange: string;
		/** "Pausing stops collection of new invoices and suspends access under this membership until you resume." */
		pausingExplainer: string;
		/** "Pause billing and access" */
		pauseBillingAndAccess: string;
		/** "This membership is set to end on {date}." */
		setToEndOn: string;
		/** "This membership ends after the current billing period." */
		endsAfterCurrentPeriod: string;
		/** "This membership is paused." */
		membershipIsPaused: string;
		/** "Resume billing at the current membership price. Restarting a Stripe-paused subscription can generate an invoice today." */
		resumeExplainer: string;
		/** "Resume membership" */
		resumeMembership: string;
		/** "Cancellation reason" */
		cancellationReasonLabel: string;
		/** "Prefer not to say" */
		preferNotToSay: string;
		/** "Review cancellation options" */
		reviewCancellationOptions: string;
		/** "Recent membership changes" */
		recentChanges: string;
		/** "Awaiting publisher approval" */
		awaitingPublisherApproval: string;
		/** "Withdraw request" */
		withdrawRequest: string;
	};

	gifts: {
		/** "Gift and founding memberships" */
		heading: string;
		/** "Buy access for someone else or claim a gift code using a verified email." */
		intro: string;
		/** "Verify your email or sign in" */
		verifyOrSignIn: string;
		/** "Membership" */
		membershipLabel: string;
		/** "Recipient email (optional)" */
		recipientEmailLabel: string;
		/** "Leave blank to receive a gift link you can share yourself." */
		recipientEmailHint: string;
		/** "Recipient name (optional)" */
		recipientNameLabel: string;
		/** "Personal message" */
		personalMessageLabel: string;
		/** "Delivery or activation date and time (optional)" */
		deliveryAtLabel: string;
		/** "Continue to payment" */
		continueToPayment: string;
		/** "Redeem a membership" */
		redeemHeading: string;
		/** "Gift code" */
		giftCodeLabel: string;
		/** "Redeem" */
		redeem: string;
		/** "Verify your email to buy or redeem this membership." */
		verificationMessage: string;
		/** "Payment received. We will email your receipt once confirmed." */
		paymentReceived: string;
		/** "Your gift details are ready. Continue to payment when you have verified your email." */
		draftReady: string;
		/** "Membership offers are unavailable at present." */
		offersUnavailable: string;
		/** "Verify your email, then return here to continue with your gift details." */
		verifyThenContinue: string;
		/** "Verify the email you will use for this membership, then return here to redeem the code." */
		verifyThenRedeem: string;
		/** "Your membership has been redeemed. Visit your account to see access details." */
		redeemed: string;
		/** "Membership request could not be completed." */
		requestFailed: string;
		/** "{name} — {price}, {duration}" */
		offerOptionLabel: string;
		/** "early access until paid launch" */
		foundingDuration: string;
		/** "{days} days" */
		daysDuration: string;
	};

	freePlan: {
		/** "Join for free" */
		joinForFree: string;
		/** "Apply to join" (the apply button's label on a free, approval-required plan) */
		applyToJoin: string;
		/** "Apply for this plan" (the apply button's label on a paid, approval-required plan) */
		applyForThisPlan: string;
		/** "Application pending. The publisher will let you know their decision." */
		applicationPending: string;
		/** "Already applied? " (followed by `shared.signIn` as a separate link) */
		alreadyAppliedQuestion: string;
		/** " to see your plans." (trailing text after the sign-in link) */
		toSeeYourPlans: string;
		/** "Joining..." */
		joining: string;
		/** "Joined" (the button's label once a one-click join has succeeded) */
		joined: string;
		/** "You have joined this plan." */
		joinedThisPlan: string;
		/** "Unable to join this plan." */
		unableToJoinPlan: string;
		/** "Sending your application..." */
		sendingApplication: string;
		/** "Your application has been received." */
		applicationReceived: string;
		/** "Unable to send your application." */
		unableToSendApplication: string;
		/** "That didn't work." (generic fallback when a response carries no message) */
		requestFailed: string;
	};

	teams: {
		/** "Teams" */
		heading: string;
		/** "Team ID" */
		teamIdLabel: string;
		/** "Join token (if supplied)" */
		joinTokenLabel: string;
		/** "Join team" */
		joinTeam: string;
		/** "Join a team" */
		joinATeam: string;
		/** "Team operation failed." */
		operationFailed: string;
		/** "Joined the team." */
		joinedTeam: string;
		/** "Complimentary team" */
		complimentaryTeam: string;
		/** "Recurring membership" */
		recurringMembership: string;
		/** "{used} of {seats} seats · {status}" */
		seatsSummary: string;
		/** "Accept invitation / join" */
		acceptInvitation: string;
		/** "Team membership confirmed." */
		membershipConfirmed: string;
		/** "Owner: {email}" */
		ownerLine: string;
		/** "Team ID: {id}" */
		teamIdLine: string;
		/** "Verified domain: {domain}" */
		verifiedDomainLine: string;
		/** " (invited)" */
		invitedSuffix: string;
		/** " · Administrator" */
		administratorSuffix: string;
		/** " · Member" */
		memberSuffix: string;
		/** "Make member" */
		makeMember: string;
		/** "Make administrator" */
		makeAdministrator: string;
		/** "Role updated." */
		roleUpdated: string;
		/** "Remove" */
		remove: string;
		/** "Removed." */
		removed: string;
		/** "Team name" (aria-label) */
		teamNameAriaLabel: string;
		/** "Verified join domain" (aria-label) */
		verifiedJoinDomainAriaLabel: string;
		/** "Save team settings" */
		saveTeamSettings: string;
		/** "Team settings updated." */
		teamSettingsUpdated: string;
		/** "Invite email" (aria-label) */
		inviteEmailAriaLabel: string;
		/** "Invite by email" */
		inviteByEmail: string;
		/** "Invitation saved." */
		invitationSaved: string;
		/** "Rotate join link" */
		rotateJoinLink: string;
		/** "Retry pending seat change" */
		retryPendingSeatChange: string;
		/** "Change seats" */
		changeSeats: string;
		/** "Awaiting Stripe payment confirmation." */
		awaitingPaymentConfirmation: string;
		/** "Seats updated." */
		seatsUpdated: string;
		/** "Seat count" (aria-label) */
		seatCountAriaLabel: string;
	};
}

/** Dot path keys, for interpolation argument typing elsewhere. */
export type ReaderMessageSection = keyof ReaderMessages;
