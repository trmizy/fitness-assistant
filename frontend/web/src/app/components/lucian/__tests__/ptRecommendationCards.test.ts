/**
 * AI Coach PT recommendation cards (Lucian #054 card, #339 carousel, #044 accordion, #058 ring).
 * Model + maths tests are TEST FIXTURE level (pure functions on hand-written candidates); the "source" tests read source text and
 * are CODE AUDIT only.
 * Run: npx tsx --test src/app/components/lucian/__tests__/ptRecommendationCards.test.ts (from frontend/web)
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { buildPtCardModel, dayLabel, formatMoneyVnd, packageModeLabel } from "../ptCardModel";
import { MAX_VELOCITY, glideDuration, indexAt, rubberBand, snapTarget, xForIndex } from "../ptCarouselMath";

const read = (rel: string) => readFileSync(new URL(`../../../${rel}`, import.meta.url), "utf8");

const full = {
  id: "pt-1", name: "Nguyễn An", photoUrl: "https://x/y.jpg", dataOrigin: "REAL",
  compatibility: { total: 86.4 }, specialties: ["Giảm mỡ", "Tăng cơ"], yearsExperience: "4",
  availableDays: [1, 3, 7], location: { label: "Gym Q1", distanceKm: 2.34 },
  reviewCount: 12, averageRating: 4.75,
  packages: [{ id: "p1", name: "Gói 10 buổi", sessions: 10, price: 2500000, mode: "OFFLINE" }],
  why: ["Khớp mục tiêu"], narration: { uncertainty: ["Chưa có đánh giá dài hạn"] },
  history: { count: 3, medianTrainingAdherence: 0.82, medianWeightChange: -2.34, medianDurationWeeks: 12, note: "Ghi chú" },
  certificates: [{ name: "NASM", issuer: "NASM", verificationStatus: "VERIFIED" }],
};

describe("ptCardModel: which stats show", () => {
  it("shows rating, years and distance only when each exists", () => {
    const m = buildPtCardModel(full, 0);
    assert.deepEqual(m.stats.map(s => s.key), ["rating", "years", "distance"]);
    assert.deepEqual(m.stats.map(s => `${s.prefix}${s.text}${s.suffix}`), ["★ 4.8", "4 năm", "~2.3 km"]);
    assert.equal(m.stats[0].label, "12 đánh giá");
  });
  it("drops rating when there are no reviews, never invents a 0.0", () => {
    assert.deepEqual(buildPtCardModel({ ...full, reviewCount: 0 }, 0).stats.map(s => s.key), ["years", "distance"]);
    assert.deepEqual(buildPtCardModel({ ...full, reviewCount: undefined, averageRating: undefined }, 0).stats.map(s => s.key), ["years", "distance"]);
  });
  it("drops distance when it is not a number, keeps the location label", () => {
    const m = buildPtCardModel({ ...full, location: { label: "Gym Q1" } }, 0);
    assert.deepEqual(m.stats.map(s => s.key), ["rating", "years"]);
    assert.equal(m.locationLabel, "Gym Q1");
  });
  it("a bare candidate has no stats, no ring, no packages, no reasons", () => {
    const m = buildPtCardModel({ id: "x", name: "Bare" }, 4);
    assert.deepEqual(m.stats, []);
    assert.equal(m.compatibility, null);
    assert.deepEqual(m.packages, []);
    assert.equal(m.reasons, null);
    assert.equal(m.rankLabel, "#5");
    assert.equal(m.locationLabel, null);
  });
  it("years: numeric strings roll, free text is shown verbatim, empty is dropped", () => {
    const y = (v: unknown) => buildPtCardModel({ id: "x", name: "n", yearsExperience: v }, 0).stats[0];
    assert.equal(y("3 năm")?.kind, "rolling");
    assert.equal(y("3 năm")?.text, "3");
    assert.equal(y("4,5")?.text, "4.5");
    assert.equal(y("5+ năm")?.kind, "text");
    assert.equal(y("5+ năm")?.text, "5+ năm");
    assert.equal(y(""), undefined);
    assert.equal(y(null), undefined);
  });
  it("distance: integer km has no decimal, others one decimal", () => {
    const d = (km: number) => buildPtCardModel({ id: "x", name: "n", location: { distanceKm: km } }, 0).stats[0].text;
    assert.equal(d(3), "3");
    assert.equal(d(0.46), "0.5");
  });
});

describe("ptCardModel: compatibility ring value", () => {
  it("rounds and clamps total to 0-100", () => {
    const c = (total: unknown) => buildPtCardModel({ id: "x", name: "n", compatibility: { total } }, 0).compatibility;
    assert.equal(c(86.4), 86);
    assert.equal(c(120), 100);
    assert.equal(c(-3), 0);
    assert.equal(c(0), 0);
    assert.equal(c(undefined), null);
    assert.equal(c("abc"), null);
  });
});

describe("ptCardModel: day labels", () => {
  it("uses the old card's mapping (7 = CN, else T{d+1})", () => {
    assert.deepEqual(buildPtCardModel(full, 0).dayLabels, ["T2", "T4", "CN"]);
    assert.equal(dayLabel(1), "T2");
    assert.equal(dayLabel(6), "T7");
    assert.equal(dayLabel(7), "CN");
  });
  it("ignores values outside 1..7 (0 is not shown as T1)", () => {
    assert.equal(dayLabel(0), null);
    assert.equal(dayLabel(8), null);
    assert.equal(dayLabel(-1), null);
    assert.deepEqual(buildPtCardModel({ id: "x", name: "n", availableDays: [0, 1, 8, 7] }, 0).dayLabels, ["T2", "CN"]);
  });
  it("skips non-integers and a missing list", () => {
    assert.equal(dayLabel("3"), null);
    assert.equal(dayLabel(2.5), null);
    assert.deepEqual(buildPtCardModel({ id: "x", name: "n", availableDays: [2, "x", null] }, 0).dayLabels, ["T3"]);
    assert.deepEqual(buildPtCardModel({ id: "x", name: "n" }, 0).dayLabels, []);
  });
});

describe("ptCardModel: packages", () => {
  it("labels the mode like the old card (Online / Trực tiếp / Kết hợp / none)", () => {
    assert.equal(packageModeLabel("ONLINE"), "Online");
    assert.equal(packageModeLabel("OFFLINE"), "Trực tiếp");
    assert.equal(packageModeLabel("HYBRID"), "Kết hợp");
    assert.equal(packageModeLabel(undefined), "");
  });
  it("builds name, 'N buổi · mode' and price", () => {
    const p = buildPtCardModel(full, 0).packages[0];
    assert.equal(p.name, "Gói 10 buổi");
    assert.equal(p.meta, "10 buổi · Trực tiếp");
    assert.equal(p.price, formatMoneyVnd(2500000));
    const online = buildPtCardModel({ ...full, packages: [{ id: "p2", name: "On", sessions: 4, price: 1, mode: "ONLINE" }, { id: "p3", name: "Plain", sessions: 2, price: 2 }] }, 0).packages;
    assert.equal(online[0].meta, "4 buổi · Online");
    assert.equal(online[1].meta, "2 buổi");
  });
});

describe("ptCardModel: SYNTHETIC hiding and action", () => {
  it("REAL candidate with packages -> profile link + hint", () => {
    const m = buildPtCardModel(full, 0);
    assert.equal(m.isSynthetic, false);
    assert.equal(m.action, "profile-link");
    assert.equal(m.showProfileHint, true);
  });
  it("SYNTHETIC candidate keeps its demo flag but hides the link and the hint", () => {
    const m = buildPtCardModel({ ...full, dataOrigin: "SYNTHETIC" }, 0);
    assert.equal(m.isSynthetic, true);
    assert.equal(m.action, "none");
    assert.equal(m.showProfileHint, false);
  });
  it("no packages property -> 'Áp dụng plan' choose action, no hint (old behaviour)", () => {
    const { packages: _omit, ...noPk } = full;
    const m = buildPtCardModel(noPk, 0);
    assert.equal(m.action, "choose-plan");
    assert.equal(m.showProfileHint, false);
  });
  it("empty packages array still counts as 'has packages' (old `c.packages ?` truthiness)", () => {
    assert.equal(buildPtCardModel({ ...full, packages: [] }, 0).action, "profile-link");
  });
});

describe("ptCardModel: reasons accordion keeps every old section", () => {
  it("carries why, uncertainty, history, certificates and program days", () => {
    const r = buildPtCardModel({ ...full, days: [{ exercises: [{ exerciseId: "e", name: "Squat", sets: 3, reps: 10 }] }] }, 0).reasons!;
    assert.deepEqual(r.why, ["Khớp mục tiêu"]);
    assert.deepEqual(r.uncertainty, ["Chưa có đánh giá dài hạn"]);
    assert.deepEqual(r.history?.lines, ["3 hành trình tương đồng", "Tuân thủ tập trung vị: 82%", "Thay đổi cân nặng trung vị: -2.3 kg / 12 tuần"]);
    assert.equal(r.history?.note, "Ghi chú");
    assert.deepEqual(r.certificates, ["NASM · NASM · VERIFIED"]);
    assert.deepEqual(r.days, [{ title: "Buổi 1", lines: ["Squat: 3 × 10"] }]);
  });
  it("history with no journeys says so", () => {
    const r = buildPtCardModel({ id: "x", name: "n", history: { count: 0, note: "n" } }, 0).reasons!;
    assert.deepEqual(r.history?.lines, ["Chưa đủ bằng chứng lịch sử."]);
  });
});

describe("ptCarouselMath (Lucian #339 constants)", () => {
  it("rubberBand is free inside, 1/3 outside", () => {
    assert.equal(rubberBand(50, 100), 50);
    assert.equal(rubberBand(-30, 100), -10);
    assert.equal(rubberBand(190, 100), 130);
  });
  it("snapTarget lands on the nearest card and honours the fling", () => {
    assert.equal(snapTarget(100, 0, 200, 600), 200);
    assert.equal(snapTarget(80, 0, 200, 600), 0);
    assert.equal(snapTarget(100, 1000, 200, 600), 400); // 100 + 280 = 380 -> 400
    assert.equal(snapTarget(100, 99999, 200, 600), snapTarget(100, MAX_VELOCITY, 200, 600)); // velocity clamped to 1800 px/s
    assert.equal(snapTarget(100, MAX_VELOCITY, 200, 600), 600);
  });
  it("snapTarget stays inside [0, maxX]", () => {
    assert.equal(snapTarget(500, 1800, 200, 450), 450);
    assert.equal(snapTarget(10, -1800, 200, 450), 0);
    assert.equal(snapTarget(10, 0, 0, 450), 0);
  });
  it("indexAt / xForIndex round-trip and clamp", () => {
    assert.equal(indexAt(0, 200, 3), 0);
    assert.equal(indexAt(190, 200, 3), 1);
    assert.equal(indexAt(9999, 200, 3), 2);
    assert.equal(indexAt(150, 200, 4, 150), 3); // at the far end of a short row the last card counts as current
    assert.equal(indexAt(100, 200, 4, 150), 1);
    assert.equal(indexAt(0, 200, 1, 0), 0);
    assert.equal(xForIndex(2, 200, 350), 350);
    assert.equal(xForIndex(1, 200, 350), 200);
  });
  it("glideDuration is 260ms + 0.9/px, capped at 650ms", () => {
    assert.equal(glideDuration(0, 0), 260);
    assert.equal(glideDuration(0, 100), 350);
    assert.equal(glideDuration(0, 5000), 650);
  });
});

describe("source (CODE AUDIT)", () => {
  const files = [
    "components/lucian/PtCarousel339.tsx", "components/lucian/PtCarousel339.css",
    "components/lucian/PtProfileCard054.tsx", "components/lucian/PtProfileCard054.css",
    "components/lucian/PtDisclosure044.tsx", "components/lucian/PtDisclosure044.css",
  ];
  it("every element file carries the license line of the elements it ports", () => {
    assert.match(read("components/lucian/PtCarousel339.tsx"), /^\/\* Lucian UX\/UI Prompt #339 · MIT License \(c\) 2026 Seokwoooo/);
    for (const f of ["PtProfileCard054.tsx", "PtProfileCard054.css"]) {
      const t = read(`components/lucian/${f}`);
      for (const id of ["054", "058", "044"]) assert.ok(t.includes(`Lucian UX/UI Prompt #${id} · MIT License (c) 2026 Seokwoooo`), `${f} #${id}`);
    }
    assert.ok(read("components/lucian/PtDisclosure044.css").startsWith("/* Lucian UX/UI Prompt #044"));
  });
  it("CSS is scoped under .lx-chat, with no light-dark() and no global selectors", () => {
    for (const f of files.filter(f => f.endsWith(".css"))) {
      const css = read(f).replace(/\/\*[\s\S]*?\*\//g, "").replace(/:is\([^)]*\)/g, ":is()");
      assert.ok(!css.includes("light-dark("), f);
      for (const sel of css.split("{").slice(0, -1).map(s => s.split("}").pop()!.trim()).filter(s => s && !s.startsWith("@") && !/^\d|^from|^to/.test(s))) {
        for (const part of sel.split(",")) assert.ok(part.trim().startsWith(".lx-chat") || part.trim().startsWith(":root") || part.trim().startsWith("@"), `${f}: ${part.trim()}`);
      }
    }
  });
  it("reduced motion is handled in CSS and the carousel glide", () => {
    for (const f of files.filter(f => f.endsWith(".css"))) assert.ok(read(f).includes("prefers-reduced-motion:reduce"), f);
    assert.ok(read("components/lucian/PtCarousel339.tsx").includes("prefers-reduced-motion: reduce"));
    assert.ok(read("components/lucian/PtProfileCard054.tsx").includes("prefers-reduced-motion: reduce"));
  });
  it("FitnessAgentBlocks keeps the PT link URL, hint text and onClick stopPropagation", () => {
    const t = read("components/agent/FitnessAgentBlocks.tsx");
    assert.ok(t.includes("`/client/services?tab=coaches&ptId=${encodeURIComponent(c.id)}`"));
    assert.ok(t.includes("Đặt gói, chọn phòng gym và thanh toán trên trang PT."));
    assert.ok(t.includes("onClick={e => e.stopPropagation()}"));
    assert.ok(t.includes('block.type === "PROGRAM_RECOMMENDATIONS" && block.candidates?.map('));
  });
});
