import type { QuickProtectionState } from "./types.js";

// Inherited values are displayed, but a save replaces only this entry’s rule.
export function quickExpectations(quick: QuickProtectionState) {
	return {
		expectedAccess: quick.inheritedFromContentId ? "none" as const : quick.access,
		expectedPlanId: quick.inheritedFromContentId ? null : quick.planId,
		expectedPreviewBlocks: quick.inheritedFromContentId ? null : quick.previewBlocks,
	};
}
