/** Verify the received bytes before parsing the event or performing a side effect. */
export async function verifyMembershipDelivery(secret: string, rawBody: Uint8Array | string, headers: Headers, now = Date.now()): Promise<boolean> {
	const id = headers.get("Memberships-Delivery"), match = /^t=(\d{1,12}),v1=([a-f0-9]{64})$/.exec(headers.get("Memberships-Signature") ?? "");
	if (!id || !/^[0-9a-f]{64}$/.test(id) || !match || Math.abs(now / 1000 - Number(match[1])) > 300) return false;
	const encoder = new TextEncoder(), prefix = encoder.encode(match[1] + "." + id + ".");
	const body = typeof rawBody === "string" ? encoder.encode(rawBody) : rawBody;
	const bytes = new Uint8Array(prefix.length + body.length);
	bytes.set(prefix); bytes.set(body, prefix.length);
	const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
	const mac = Uint8Array.from(match[2]!.match(/../g)!, byte => parseInt(byte, 16));
	if (!await crypto.subtle.verify("HMAC", key, mac, bytes)) return false;
	try { return JSON.parse(new TextDecoder().decode(body))?.id === id; } catch { return false; }
}
