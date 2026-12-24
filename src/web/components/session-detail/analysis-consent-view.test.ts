import { describe, expect, test } from "bun:test";
import { consentAction, consentControl, consentOffer } from "./analysis-consent-view.js";

describe("consent control", () => {
	test("solo always toggles; team follows the server's grant and withdraw rules", () => {
		expect(consentControl(false, { ownerUserId: "x" }, { userId: "y" })).toBe("toggle");
		expect(
			consentControl(true, { ownerUserId: "u" }, { userId: "u", effectiveRole: "member" }),
		).toBe("toggle");
		expect(
			consentControl(true, { ownerUserId: "u" }, { userId: "a", effectiveRole: "admin" }),
		).toBe("withdraw_only");
		expect(
			consentControl(true, { ownerUserId: "u" }, { userId: "m", effectiveRole: "member" }),
		).toBe("hidden");
		expect(
			consentControl(true, { ownerUserId: null }, { userId: "a", effectiveRole: "admin" }),
		).toBe("toggle");
		expect(
			consentControl(true, { ownerUserId: null }, { userId: "m", effectiveRole: "member" }),
		).toBe("withdraw_only");
	});
});

describe("consent offer with the Labs flag off", () => {
	test("an included session keeps its control so it can be removed; a new grant is gone", () => {
		expect(consentOffer(false, true, "toggle")).toEqual({ visible: true, mayTurnOn: false });
		expect(consentOffer(false, true, "withdraw_only")).toEqual({ visible: true, mayTurnOn: false });
		expect(consentOffer(false, false, "toggle")).toEqual({ visible: false, mayTurnOn: false });
		expect(consentOffer(true, false, "toggle")).toEqual({ visible: true, mayTurnOn: true });
		expect(consentOffer(true, false, "withdraw_only")).toEqual({ visible: true, mayTurnOn: false });
		expect(consentOffer(true, true, "hidden")).toEqual({ visible: false, mayTurnOn: false });
	});
});

describe("withdrawing consent", () => {
	test("one press no longer withdraws a session that has reports; with none it goes straight through", () => {
		expect(consentAction(true, 3)).toBe("confirm_withdraw");
		expect(consentAction(true, 1)).toBe("confirm_withdraw");
		expect(consentAction(true, 0)).toBe("withdraw");
		expect(consentAction(false, 5)).toBe("grant");
	});
});
