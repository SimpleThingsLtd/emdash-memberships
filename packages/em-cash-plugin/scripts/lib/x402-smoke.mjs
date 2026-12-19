const DEFAULT_X402_NETWORK = "eip155:84532";

function collectNetworksFromAccepts(paymentRequired) {
	if (!paymentRequired || typeof paymentRequired !== "object") return [];

	const accepts =
		"accepts" in paymentRequired && Array.isArray(paymentRequired.accepts)
			? paymentRequired.accepts
			: [];

	return accepts
		.map((accept) =>
			accept && typeof accept === "object" && typeof accept.network === "string"
				? accept.network.trim()
				: "",
		)
		.filter(Boolean);
}

export function resolveX402SmokeNetworks(paymentRequired, fallbackNetwork) {
	const fallbackCandidates = [fallbackNetwork, process.env.X402_NETWORK, DEFAULT_X402_NETWORK]
		.map((value) => (typeof value === "string" ? value.trim() : ""))
		.filter(Boolean);

	return Array.from(new Set([...collectNetworksFromAccepts(paymentRequired), ...fallbackCandidates]));
}
