import type { EmailTemplate } from "../lifecycle-templates.js";
import type { ScheduledEmailKind } from "../membership-email-config.js";
import { CORE_EMAIL_LOCALES, type CoreEmailLocale } from "./build.js";

/**
 * Translations of the scheduled member emails that are not one of the ten
 * core events: the trial-ending reminder, the win-back offer, the
 * access-ending reminder and the plan-approval notice (plans on request).
 * Gift, team and founding notices stay English in every locale for now (see
 * `docs/MEMBERSHIPS_0_7_LOCALE.md`): a locale missing here simply means
 * `lifecycle-templates.ts`'s own English `DEFAULTS` is used, exactly as
 * before locale support existed.
 *
 * Same `{{site}}`, `{{plan}}`, `{{price}}`, `{{date}}`, `{{account_url}}`
 * placeholders as the English defaults (`TEMPLATE_FIELDS` in
 * `lifecycle-templates.ts`), substituted by the same `renderLifecycleEmail`.
 */
type TranslatableScheduledKind = Extract<
	ScheduledEmailKind,
	"member.trial_ending" | "member.win_back" | "member.access_ending" | "member.plan_approved"
>;

export const SCHEDULED_EMAIL_LOCALE_DEFAULTS: Partial<
	Record<CoreEmailLocale, Partial<Record<TranslatableScheduledKind, EmailTemplate>>>
> = {
	fr: {
		"member.trial_ending": {
			subject: "Votre essai sur {{site}} se termine le {{date}}",
			body: "Votre essai gratuit de la formule {{plan}} se termine le {{date}}. Le prix de l’adhésion est {{price}}. Consultez votre compte pour revoir vos informations de facturation ou résilier avant la fin de l’essai.",
		},
		"member.win_back": {
			subject: "Souhaitez-vous rejoindre {{site}} à nouveau ?",
			body: "Vous aviez auparavant une adhésion {{plan}} sur {{site}}. Si vous souhaitez redevenir membre, consultez votre compte pour voir les formules disponibles.",
		},
		"member.access_ending": {
			subject: "Votre accès à {{site}} se termine le {{date}}",
			body: "Votre adhésion {{plan}} doit se terminer le {{date}}, et votre accès prendra fin avec elle. Si vous souhaitez la conserver, consultez votre compte pour la reprendre avant cette date.",
		},
		"member.plan_approved": {
			subject: "Votre candidature pour {{plan}} sur {{site}} a été approuvée",
			body: "Votre candidature pour {{plan}} a été approuvée. Vous pouvez désormais la rejoindre depuis la page d’adhésion.",
		},
	},
	de: {
		"member.trial_ending": {
			subject: "Ihre Testphase bei {{site}} endet am {{date}}",
			body: "Ihre kostenlose Testphase des Tarifs {{plan}} endet am {{date}}. Der Mitgliedschaftspreis beträgt {{price}}. Besuchen Sie Ihr Konto, um Ihre Zahlungsdaten zu prüfen oder vor Ende der Testphase zu kündigen.",
		},
		"member.win_back": {
			subject: "Möchten Sie {{site}} wieder beitreten?",
			body: "Sie hatten zuvor eine {{plan}}-Mitgliedschaft bei {{site}}. Wenn Sie wieder Mitglied werden möchten, besuchen Sie Ihr Konto, um die Mitgliedschaftsoptionen zu sehen.",
		},
		"member.access_ending": {
			subject: "Ihr Zugang zu {{site}} endet am {{date}}",
			body: "Ihre {{plan}}-Mitgliedschaft soll am {{date}} enden, und Ihr Zugang endet damit. Wenn Sie ihn behalten möchten, besuchen Sie Ihr Konto, um vorher fortzusetzen.",
		},
		"member.plan_approved": {
			subject: "Ihre Bewerbung für {{plan}} bei {{site}} wurde genehmigt",
			body: "Ihre Bewerbung für {{plan}} wurde genehmigt. Sie können nun über die Mitgliedschaftsseite beitreten.",
		},
	},
	es: {
		"member.trial_ending": {
			subject: "Su prueba en {{site}} termina el {{date}}",
			body: "Su prueba gratuita del plan {{plan}} termina el {{date}}. El precio de la suscripción es {{price}}. Visite su cuenta para revisar sus datos de facturación o cancelar antes de que termine la prueba.",
		},
		"member.win_back": {
			subject: "¿Le gustaría volver a unirse a {{site}}?",
			body: "Anteriormente tuvo una suscripción {{plan}} en {{site}}. Si desea volver a ser miembro, visite su cuenta para ver las opciones de suscripción disponibles.",
		},
		"member.access_ending": {
			subject: "Su acceso a {{site}} termina el {{date}}",
			body: "Su suscripción {{plan}} está programada para terminar el {{date}}, y su acceso terminará con ella. Si desea conservarla, visite su cuenta para reanudarla antes de esa fecha.",
		},
		"member.plan_approved": {
			subject: "Su solicitud para {{plan}} en {{site}} ha sido aprobada",
			body: "Su solicitud para {{plan}} ha sido aprobada. Ya puede unirse desde la página de suscripción.",
		},
	},
	it: {
		"member.trial_ending": {
			subject: "La tua prova su {{site}} termina il {{date}}",
			body: "La tua prova gratuita del piano {{plan}} termina il {{date}}. Il prezzo dell’abbonamento è {{price}}. Visita il tuo account per rivedere i dati di fatturazione o disdire prima della fine della prova.",
		},
		"member.win_back": {
			subject: "Vuoi tornare a far parte di {{site}}?",
			body: "In precedenza avevi un abbonamento {{plan}} su {{site}}. Se desideri tornare ad essere membro, visita il tuo account per vedere le opzioni di abbonamento disponibili.",
		},
		"member.access_ending": {
			subject: "Il tuo accesso a {{site}} termina il {{date}}",
			body: "Il tuo abbonamento {{plan}} è previsto terminare il {{date}}, e il tuo accesso terminerà con esso. Se desideri mantenerlo, visita il tuo account per riprenderlo prima di allora.",
		},
		"member.plan_approved": {
			subject: "La tua richiesta per {{plan}} su {{site}} è stata approvata",
			body: "La tua richiesta per {{plan}} è stata approvata. Ora puoi aderire dalla pagina di abbonamento.",
		},
	},
};

export function scheduledLocaleDefault(
	kind: TranslatableScheduledKind,
	locale: string | null | undefined,
): EmailTemplate | undefined {
	if (!locale || !(CORE_EMAIL_LOCALES as readonly string[]).includes(locale)) return undefined;
	return SCHEDULED_EMAIL_LOCALE_DEFAULTS[locale as CoreEmailLocale]?.[kind];
}
