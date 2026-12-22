/**
 * Worker G (devtest 22/12/2026). TEST FIXTURE: pure functions; CODE AUDIT for the wiring that has no DOM test here.
 * Run: npx tsx --test src/app/utils/__tests__/devtestFixes20261222.test.ts (from frontend/web)
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { partnerRoleVi } from "../adminPartnerLabels";
import { validatePlanForm } from "../../features/gym-owner/members/membersModel";
import { checkAmountInput } from "../../features/gym-owner/finance/financeModel";
import { userIdsToLookUp } from "../../pages/admin/shared/useAdminUserNames";

const SRC = path.resolve(process.cwd(), "src/app");
const read = (p: string) => fs.readFileSync(path.join(SRC, p), "utf8");

describe("admin partner accounts: role label", () => {
  it("a receptionist / accountant is never called a manager", () => {
    assert.equal(partnerRoleVi("RECEPTIONIST"), "Lễ tân");
    assert.equal(partnerRoleVi("ACCOUNTANT"), "Kế toán");
    assert.equal(partnerRoleVi("MANAGER"), "Quản lý chi nhánh");
    assert.equal(partnerRoleVi("OWNER"), "Chủ sở hữu");
    assert.equal(partnerRoleVi("SOMETHING"), "Nhân sự");
  });
  it("AdminPartnersPage uses it for accounts and invitations (no hard-coded 'Quản lý' fallback)", () => {
    const src = read("pages/admin/AdminPartnersPage.tsx");
    assert.doesNotMatch(src, /a\.role === "OWNER" \? "Chủ sở hữu" : "Quản lý"/);
    assert.doesNotMatch(src, /inv\.role === "OWNER" \? "Chủ sở hữu" : "Quản lý"/);
    assert.match(src, /partnerRoleVi\(a\.role\)/);
    assert.match(src, /partnerRoleVi\(inv\.role\)/);
  });
});

describe("owner forms refuse money that cannot be valid before any request", () => {
  it("plan price: negative, zero and empty are errors", () => {
    const base = { name: "Gói tháng", price: "", durationDays: "30", visitLimit: "", saleStartAt: "", saleEndAt: "" };
    assert.ok(validatePlanForm({ ...base, price: "-5000" }).errors.price);
    assert.ok(validatePlanForm({ ...base, price: "0" }).errors.price);
    assert.ok(validatePlanForm({ ...base, price: "" }).errors.price);
    assert.equal(validatePlanForm({ ...base, price: "500000" }).errors.price, undefined);
  });
  it("withdrawal amount: negative / zero / text are errors, whole dong is fine", () => {
    assert.equal(checkAmountInput("-5").ok, false);
    assert.equal(checkAmountInput("0").ok, false);
    assert.equal(checkAmountInput("abc").ok, false);
    assert.equal(checkAmountInput("500000").ok, true);
  });
  it("the legacy plan and withdrawal forms disable save on those errors", () => {
    assert.match(read("pages/gym-owner/GymPlansPage.tsx"), /!!priceError \|\| createPlanMutation\.isPending/);
    assert.match(read("pages/gym-owner/GymManagePage.tsx"), /!withdrawCheck\.ok \|\| !savedPayout/);
  });
});

describe("registration lands in onboarding without a bounce to /login", () => {
  it("RegisterPage starts a real session (isAuthenticated) instead of only setUser", () => {
    const page = read("pages/auth/RegisterPage.tsx");
    assert.match(page, /startSession\(result\.user\)/);
    assert.doesNotMatch(page, /\bsetUser\(/);
    const ctx = read("context/AppContext.tsx");
    const body = ctx.slice(ctx.indexOf("const startSession"), ctx.indexOf("const logout"));
    assert.match(body, /setIsAuth\(true\)/);
    assert.match(body, /queryClient\.clear\(\)/);
  });
});

describe("names instead of codes", () => {
  it("userIdsToLookUp dedups, drops empties and sorts (stable query key)", () => {
    assert.deepEqual(userIdsToLookUp(["b", "a", "b", "", null, undefined]), ["a", "b"]);
  });
  it("owner dashboard shows the member's name, never a 'Khách #<id>' code", () => {
    const src = read("pages/gym-owner/GymOwnerDashboard.tsx");
    assert.doesNotMatch(src, /Khách #/);
    assert.match(src, /memberLabel\(m\.clientName\)/);
  });
  it("transactions and refunds look names up", () => {
    assert.match(read("pages/admin/finance/transactions/TransactionsList.tsx"), /useAdminUserNames\(rows\.map/);
    assert.match(read("pages/admin/PTServiceRefunds.tsx"), /useAdminUserNames\(/);
  });
});

describe("raw words on owner/admin screens", () => {
  it("no 'Active' label on the owner dashboard and the branch dropdown shows the branch name", () => {
    const src = read("pages/gym-owner/GymOwnerDashboard.tsx");
    assert.doesNotMatch(src, /Tổng hội viên Active/);
    assert.match(src, /\{g\.name \|\| g\.address\}/);
  });
  it("admin view-as-partner shows a status pill, not the raw status", () => {
    assert.doesNotMatch(read("pages/admin/AdminPartnersPage.tsx"), /g\.approvedName \?\? g\.name\} — \{g\.status\}/);
  });
});
