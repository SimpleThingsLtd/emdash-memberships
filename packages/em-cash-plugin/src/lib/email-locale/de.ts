import type { CoreEmailMessages } from "./messages.js";

/** German. Formal address ("Sie"), matching the reader-facing copy. */
export const de = {
	greeting: "Hallo,",
	accountLinkLabel: "Ihr Konto",
	ownerAccountLinkLabel: "Konto-Seite der Mitglieder",
	startHereLabel: "Hier starten",
	notGivenInStripe: "In Stripe nicht angegeben",
	labels: {
		name: "Name",
		email: "E-Mail",
		plan: "Tarif",
		price: "Preis",
		freeTrialEnds: "Kostenlose Testphase endet",
		nextPayment: "Nächste Zahlung",
		accessUntil: "Zugang bis",
		accessEnded: "Zugang beendet",
		accessEnds: "Zugang bis",
		joinedOn: "Beigetreten am",
	},
	ownerFooter:
		"EmDash Memberships sendet diese Mitteilung an die in EM_CASH_OWNER_EMAILS angegebenen Adressen. Wählen Sie mit EM_CASH_EMAILS, welche Mitteilungen gesendet werden.",
	member: {
		joinedSubject: "Willkommen bei {site}",
		joinedTrialIntro: "Danke, dass Sie {site} beigetreten sind. Ihre kostenlose Testphase hat begonnen.",
		joinedIntro: "Danke, dass Sie {site} beigetreten sind. Ihre Mitgliedschaft ist jetzt aktiv.",
		joinedTrialNote: "Ihre erste Zahlung wird am Ende der Testphase abgebucht, sofern Sie nicht vorher kündigen.",
		joinedClosing:
			"Auf Ihrer Kontoseite können Sie jederzeit Ihre Karte ändern oder kündigen. Um sich auf einem anderen Gerät anzumelden, fordern Sie dort mit dieser E-Mail-Adresse einen Anmeldelink an.",
		paymentFailedSubject: "Ihre Zahlung an {site} ist fehlgeschlagen",
		paymentFailedIntro:
			"Wir konnten die Zahlung für Ihre {plan}-Mitgliedschaft bei {site} nicht abbuchen. Stripe wird Ihre Karte erneut belasten.",
		paymentFailedClosing: "Um Ihren Zugang nach diesem Datum zu behalten, aktualisieren Sie Ihre Karte auf Ihrer Kontoseite.",
		cancelledSubject: "Ihre Mitgliedschaft bei {site} ist gekündigt",
		cancelledFuture:
			"Ihre {plan}-Mitgliedschaft bei {site} wurde gekündigt. Sie behalten Ihren Zugang bis {date}, und es wird nichts weiter abgebucht.",
		cancelledPast: "Ihre {plan}-Mitgliedschaft bei {site} wurde gekündigt, und Ihr Zugang ist beendet.",
		cancelledResumeNote: "Wenn Sie es sich vorher anders überlegen, können Sie Ihre Mitgliedschaft auf Ihrer Kontoseite behalten.",
		endedSubject: "Ihre Mitgliedschaft bei {site} ist beendet",
		endedUnpaid:
			"Ihre {plan}-Mitgliedschaft bei {site} ist beendet, weil die Zahlung dafür nicht abgebucht werden konnte. Ihr Zugang endete am {date}.",
		endedPaused: "Ihre {plan}-Mitgliedschaft bei {site} wurde pausiert. Ihr Zugang endete am {date}.",
		endedDefault: "Ihre {plan}-Mitgliedschaft bei {site} ist beendet. Ihr Zugang endete am {date}.",
		endedClosing: "Danke, dass Sie Mitglied waren. Sie sind jederzeit wieder willkommen.",
		renewalPaidSubject: "Zahlung für Ihre Mitgliedschaft bei {site} erhalten",
		renewalPaidIntro: "Danke. Wir haben Ihre Zahlung für Ihre {plan}-Mitgliedschaft bei {site} erhalten.",
	},
	owner: {
		anonymousMember: "Ein Mitglied",
		anonymousMemberSubject: "ein Mitglied",
		joinedSubject: "Neues Mitglied bei {site}: {who}",
		joinedTrial: "{who} ist {site} mit einer kostenlosen Testphase beigetreten.",
		joined: "{who} ist {site} beigetreten.",
		paymentFailedSubject: "Verlängerung fehlgeschlagen bei {site}: {who}",
		paymentFailed:
			"Stripe konnte die Verlängerungszahlung von {who} nicht abbuchen. Stripe wird es erneut versuchen. Der Zugang bleibt bis {date} bestehen, sofern die Zahlung nicht erfolgt.",
		cancelledSubject: "Mitglied gekündigt bei {site}: {who}",
		cancelledFuture: "{who} hat die Mitgliedschaft gekündigt. Der Zugang bleibt bis {date} bestehen.",
		cancelledPast: "{who} hat die Mitgliedschaft gekündigt. Der Zugang ist beendet.",
		endedSubject: "Mitgliedschaft beendet bei {site}: {who}",
		endedUnpaid: "Die Mitgliedschaft von {who} ist beendet, weil die Verlängerung nicht bezahlt wurde. Der Zugang endete am {date}.",
		endedPaused: "Die Mitgliedschaft von {who} wurde pausiert. Der Zugang endete am {date}.",
		endedDefault: "Die Mitgliedschaft von {who} ist beendet. Der Zugang endete am {date}.",
		renewalPaidSubject: "Verlängerung bezahlt bei {site}: {who}",
		renewalPaid: "{who} hat die Verlängerung bezahlt.",
	},
} satisfies CoreEmailMessages;
