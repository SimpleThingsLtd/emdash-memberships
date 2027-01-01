import type { CoreEmailMessages } from "./messages.js";

/** Italian. Formal/polite register, matching the reader-facing copy. */
export const it = {
	greeting: "Salve,",
	accountLinkLabel: "Il tuo account",
	ownerAccountLinkLabel: "Pagina account dei membri",
	startHereLabel: "Inizia qui",
	notGivenInStripe: "Non indicato in Stripe",
	labels: {
		name: "Nome",
		email: "Email",
		plan: "Piano",
		price: "Prezzo",
		freeTrialEnds: "La prova gratuita termina",
		nextPayment: "Prossimo pagamento",
		accessUntil: "Accesso fino al",
		accessEnded: "Accesso terminato",
		accessEnds: "Accesso fino al",
		joinedOn: "Iscritto il",
	},
	ownerFooter:
		"EmDash Memberships invia questo avviso agli indirizzi indicati in EM_CASH_OWNER_EMAILS. Scelga quali avvisi inviare con EM_CASH_EMAILS.",
	member: {
		joinedSubject: "Benvenuto su {site}",
		joinedTrialIntro: "Grazie per esserti iscritto a {site}. La tua prova gratuita è iniziata.",
		joinedIntro: "Grazie per esserti iscritto a {site}. Il tuo abbonamento è ora attivo.",
		joinedTrialNote: "Il primo pagamento verrà addebitato alla fine della prova, salvo disdetta prima di allora.",
		joinedClosing:
			"Dalla tua pagina account puoi cambiare carta o disdire in qualsiasi momento. Per accedere da un altro dispositivo, richiedi lì un link di accesso con questo indirizzo email.",
		paymentFailedSubject: "Il pagamento a {site} non è andato a buon fine",
		paymentFailedIntro:
			"Non siamo riusciti ad addebitare il pagamento del tuo abbonamento {plan} a {site}. Stripe riproverà con la tua carta.",
		paymentFailedClosing: "Per mantenere l’accesso dopo quella data, aggiorna la tua carta dalla pagina account.",
		cancelledSubject: "Il tuo abbonamento a {site} è stato disdetto",
		cancelledFuture:
			"Il tuo abbonamento {plan} a {site} è stato disdetto. Mantieni l’accesso fino al {date}, e non ti verrà addebitato altro.",
		cancelledPast: "Il tuo abbonamento {plan} a {site} è stato disdetto, e il tuo accesso è terminato.",
		cancelledResumeNote: "Se cambi idea prima di quella data, puoi mantenere il tuo abbonamento dalla pagina account.",
		endedSubject: "Il tuo abbonamento a {site} è terminato",
		endedUnpaid:
			"Il tuo abbonamento {plan} a {site} è terminato perché il pagamento non è andato a buon fine. Il tuo accesso è terminato il {date}.",
		endedPaused: "Il tuo abbonamento {plan} a {site} è stato sospeso. Il tuo accesso è terminato il {date}.",
		endedDefault: "Il tuo abbonamento {plan} a {site} è terminato. Il tuo accesso è terminato il {date}.",
		endedClosing: "Grazie per essere stato un membro. Sei sempre il benvenuto.",
		renewalPaidSubject: "Pagamento ricevuto per il tuo abbonamento a {site}",
		renewalPaidIntro: "Grazie. Abbiamo ricevuto il tuo pagamento per l’abbonamento {plan} a {site}.",
	},
	owner: {
		anonymousMember: "Un membro",
		anonymousMemberSubject: "un membro",
		joinedSubject: "Nuovo membro su {site}: {who}",
		joinedTrial: "{who} si è iscritto a {site} con una prova gratuita.",
		joined: "{who} si è iscritto a {site}.",
		paymentFailedSubject: "Rinnovo non riuscito su {site}: {who}",
		paymentFailed:
			"Stripe non è riuscito ad addebitare il pagamento di rinnovo di {who}. Stripe riproverà. L’accesso resta valido fino al {date}, salvo che il pagamento vada a buon fine.",
		cancelledSubject: "Membro disdetto su {site}: {who}",
		cancelledFuture: "{who} ha disdetto il proprio abbonamento. L’accesso resta valido fino al {date}.",
		cancelledPast: "{who} ha disdetto il proprio abbonamento. L’accesso è terminato.",
		endedSubject: "Abbonamento terminato su {site}: {who}",
		endedUnpaid: "L’abbonamento di {who} è terminato perché il rinnovo non è stato pagato. L’accesso è terminato il {date}.",
		endedPaused: "L’abbonamento di {who} è stato sospeso. L’accesso è terminato il {date}.",
		endedDefault: "L’abbonamento di {who} è terminato. L’accesso è terminato il {date}.",
		renewalPaidSubject: "Rinnovo pagato su {site}: {who}",
		renewalPaid: "{who} ha pagato il rinnovo.",
	},
} satisfies CoreEmailMessages;
