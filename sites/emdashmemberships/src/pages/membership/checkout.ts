import type { APIRoute } from "astro";
import { membershipCheckoutForm } from "@simplethingsltd/emdash-memberships/site";

export const POST: APIRoute = ({ request }) => membershipCheckoutForm(request);
