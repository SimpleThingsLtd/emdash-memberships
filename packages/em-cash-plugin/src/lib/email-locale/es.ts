import type { CoreEmailMessages } from "./messages.js";

/** Spanish. Formal/polite register, matching the reader-facing copy. */
export const es = {
	greeting: "Hola,",
	accountLinkLabel: "Su cuenta",
	ownerAccountLinkLabel: "Página de cuenta de los miembros",
	startHereLabel: "Empiece aquí",
	notGivenInStripe: "No indicado en Stripe",
	labels: {
		name: "Nombre",
		email: "Correo electrónico",
		plan: "Plan",
		price: "Precio",
		freeTrialEnds: "La prueba gratuita termina",
		nextPayment: "Próximo pago",
		accessUntil: "Acceso hasta",
		accessEnded: "Acceso finalizado",
		accessEnds: "Acceso hasta",
		joinedOn: "Se unió el",
	},
	ownerFooter:
		"EmDash Memberships envía este aviso a las direcciones de EM_CASH_OWNER_EMAILS. Elija qué avisos se envían con EM_CASH_EMAILS.",
	member: {
		joinedSubject: "Bienvenido a {site}",
		joinedTrialIntro: "Gracias por unirse a {site}. Su prueba gratuita ha comenzado.",
		joinedIntro: "Gracias por unirse a {site}. Su suscripción ya está activa.",
		joinedTrialNote: "Su primer pago se cobrará cuando termine la prueba, a menos que cancele antes.",
		joinedClosing:
			"Desde su página de cuenta puede cambiar de tarjeta o cancelar en cualquier momento. Para iniciar sesión en otro dispositivo, solicite allí un enlace de inicio de sesión con este correo electrónico.",
		paymentFailedSubject: "Su pago a {site} no se ha podido completar",
		paymentFailedIntro:
			"No hemos podido cobrar el pago de su suscripción {plan} a {site}. Stripe volverá a intentar cobrar su tarjeta.",
		paymentFailedClosing: "Para conservar su acceso después de esa fecha, actualice su tarjeta desde su página de cuenta.",
		cancelledSubject: "Su suscripción a {site} está cancelada",
		cancelledFuture:
			"Su suscripción {plan} a {site} ha sido cancelada. Conserva su acceso hasta el {date}, y no se le cobrará nada más.",
		cancelledPast: "Su suscripción {plan} a {site} ha sido cancelada, y su acceso ha finalizado.",
		cancelledResumeNote: "Si cambia de opinión antes de esa fecha, puede conservar su suscripción desde su página de cuenta.",
		endedSubject: "Su suscripción a {site} ha finalizado",
		endedUnpaid:
			"Su suscripción {plan} a {site} ha finalizado porque el pago no se pudo completar. Su acceso terminó el {date}.",
		endedPaused: "Su suscripción {plan} a {site} se ha pausado. Su acceso terminó el {date}.",
		endedDefault: "Su suscripción {plan} a {site} ha finalizado. Su acceso terminó el {date}.",
		endedClosing: "Gracias por haber sido miembro. Siempre será bienvenido de nuevo.",
		renewalPaidSubject: "Pago recibido para su suscripción a {site}",
		renewalPaidIntro: "Gracias. Hemos recibido su pago por su suscripción {plan} a {site}.",
	},
	owner: {
		anonymousMember: "Un miembro",
		anonymousMemberSubject: "un miembro",
		joinedSubject: "Nuevo miembro en {site}: {who}",
		joinedTrial: "{who} se ha unido a {site} con una prueba gratuita.",
		joined: "{who} se ha unido a {site}.",
		paymentFailedSubject: "Renovación fallida en {site}: {who}",
		paymentFailed:
			"Stripe no ha podido cobrar el pago de renovación de {who}. Stripe lo intentará de nuevo. Conservará el acceso hasta el {date} a menos que el pago se complete.",
		cancelledSubject: "Miembro cancelado en {site}: {who}",
		cancelledFuture: "{who} ha cancelado su suscripción. Conserva el acceso hasta el {date}.",
		cancelledPast: "{who} ha cancelado su suscripción. Su acceso ha finalizado.",
		endedSubject: "Suscripción finalizada en {site}: {who}",
		endedUnpaid: "La suscripción de {who} ha finalizado porque la renovación no se pagó. Su acceso terminó el {date}.",
		endedPaused: "La suscripción de {who} se ha pausado. Su acceso terminó el {date}.",
		endedDefault: "La suscripción de {who} ha finalizado. Su acceso terminó el {date}.",
		renewalPaidSubject: "Renovación pagada en {site}: {who}",
		renewalPaid: "{who} ha pagado su renovación.",
	},
} satisfies CoreEmailMessages;
