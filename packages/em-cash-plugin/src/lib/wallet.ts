export type CreatorWalletStatus = "missing" | "invalid" | "valid";

const evmAddressPattern = /^0x[a-fA-F0-9]{40}$/;

export function isValidEvmAddress(value: string | null | undefined): value is string {
	return typeof value === "string" && evmAddressPattern.test(value.trim());
}

export function classifyCreatorWalletStatus(
	value: string | null | undefined,
): CreatorWalletStatus {
	if (!value) return "missing";
	return isValidEvmAddress(value) ? "valid" : "invalid";
}
