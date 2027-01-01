import type { CoreEmailMessages } from "./messages.js";

/** French. Formal address ("vous"), matching the reader-facing copy. */
export const fr = {
	greeting: "Bonjour,",
	accountLinkLabel: "Votre compte",
	ownerAccountLinkLabel: "Page de compte des membres",
	startHereLabel: "Commencer ici",
	notGivenInStripe: "Non renseigné dans Stripe",
	labels: {
		name: "Nom",
		email: "E-mail",
		plan: "Formule",
		price: "Prix",
		freeTrialEnds: "Fin de l’essai gratuit",
		nextPayment: "Prochain paiement",
		accessUntil: "Accès jusqu’au",
		accessEnded: "Accès terminé",
		accessEnds: "Accès jusqu’au",
		joinedOn: "Inscrit le",
	},
	ownerFooter:
		"EmDash Memberships envoie cette notification aux adresses figurant dans EM_CASH_OWNER_EMAILS. Choisissez les notifications envoyées avec EM_CASH_EMAILS.",
	member: {
		joinedSubject: "Bienvenue sur {site}",
		joinedTrialIntro: "Merci de rejoindre {site}. Votre essai gratuit a commencé.",
		joinedIntro: "Merci de rejoindre {site}. Votre adhésion est maintenant active.",
		joinedTrialNote: "Votre premier paiement est prélevé à la fin de l’essai, sauf si vous résiliez avant cette date.",
		joinedClosing:
			"Depuis votre page de compte, vous pouvez changer de carte ou résilier à tout moment. Pour vous connecter sur un autre appareil, demandez-y un lien de connexion avec cette adresse e-mail.",
		paymentFailedSubject: "Votre paiement à {site} n’a pas abouti",
		paymentFailedIntro:
			"Nous n’avons pas pu prélever le paiement de votre adhésion {plan} à {site}. Stripe réessaiera votre carte.",
		paymentFailedClosing: "Pour conserver votre accès après cette date, mettez à jour votre carte depuis votre page de compte.",
		cancelledSubject: "Votre adhésion à {site} est résiliée",
		cancelledFuture:
			"Votre adhésion {plan} à {site} a été résiliée. Vous conservez votre accès jusqu’au {date}, et rien d’autre ne sera prélevé.",
		cancelledPast: "Votre adhésion {plan} à {site} a été résiliée, et votre accès a pris fin.",
		cancelledResumeNote: "Si vous changez d’avis avant cette date, vous pouvez conserver votre adhésion depuis votre page de compte.",
		endedSubject: "Votre adhésion à {site} a pris fin",
		endedUnpaid:
			"Votre adhésion {plan} à {site} a pris fin car le paiement n’a pas abouti. Votre accès s’est arrêté le {date}.",
		endedPaused: "Votre adhésion {plan} à {site} a été mise en pause. Votre accès s’est arrêté le {date}.",
		endedDefault: "Votre adhésion {plan} à {site} a pris fin. Votre accès s’est arrêté le {date}.",
		endedClosing: "Merci d’avoir été membre. Vous êtes toujours le bienvenu.",
		renewalPaidSubject: "Paiement reçu pour votre adhésion à {site}",
		renewalPaidIntro: "Merci. Nous avons bien reçu votre paiement pour votre adhésion {plan} à {site}.",
	},
	owner: {
		anonymousMember: "Un membre",
		anonymousMemberSubject: "un membre",
		joinedSubject: "Nouveau membre sur {site} : {who}",
		joinedTrial: "{who} a rejoint {site} avec un essai gratuit.",
		joined: "{who} a rejoint {site}.",
		paymentFailedSubject: "Échec du renouvellement sur {site} : {who}",
		paymentFailed:
			"Stripe n’a pas pu prélever le paiement de renouvellement de {who}. Stripe réessaiera. L’accès est conservé jusqu’au {date}, sauf si le paiement aboutit.",
		cancelledSubject: "Membre résilié sur {site} : {who}",
		cancelledFuture: "{who} a résilié son adhésion. L’accès est conservé jusqu’au {date}.",
		cancelledPast: "{who} a résilié son adhésion. L’accès a pris fin.",
		endedSubject: "Adhésion terminée sur {site} : {who}",
		endedUnpaid: "L’adhésion de {who} a pris fin car le renouvellement n’a pas été payé. L’accès s’est arrêté le {date}.",
		endedPaused: "L’adhésion de {who} a été mise en pause. L’accès s’est arrêté le {date}.",
		endedDefault: "L’adhésion de {who} a pris fin. L’accès s’est arrêté le {date}.",
		renewalPaidSubject: "Renouvellement payé sur {site} : {who}",
		renewalPaid: "{who} a payé son renouvellement.",
	},
} satisfies CoreEmailMessages;
