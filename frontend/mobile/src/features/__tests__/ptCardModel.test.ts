/**
 * AI Coach PT recommendation card — pure view-model + carousel maths (BACKEND-free unit tests).
 *
 * Runs with: npx tsx --test src/features/__tests__/ptCardModel.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  PT_MAX_PACKAGES,
  buildPtCardModel,
  dayPills,
  distanceStat,
  experienceStat,
  packageModeLabel,
  packageModels,
  positionLabel,
  ratingStat,
} from "../coach/ptCardModel";
import { carouselLayout, nearestIndex, revealedCount } from "../coach/ptCarouselLogic";

// Trimmed shape of a candidate ai-service sends (fitness-agent.service.ts PT_RECOMMENDATIONS).
const full = {
  id: "pt-1",
  name: "Lê Minh",
  photoUrl: "https://cdn.example/pt1.jpg",
  specialties: ["Giảm mỡ", "Tăng cơ"],
  yearsExperience: "5",
  availableDays: [1, 3, 7],
  averageRating: 4.84,
  reviewCount: 23,
  location: { label: "Gym Quận 1", distanceKm: 2.34 },
  compatibility: { total: 87.4 },
  packages: [
    { id: "p1", name: "Gói 10 buổi", sessions: 10, price: 3000000, mode: "ONLINE" },
    { id: "p2", name: "Gói 20 buổi", sessions: 20, price: 5500000, mode: "OFFLINE" },
  ],
  why: ["Chuyên môn phù hợp"],
  narration: { uncertainty: ["Chưa có đánh giá về tuân thủ"] },
  history: { count: 4, medianTrainingAdherence: 0.82, medianWeightChange: -3.26, medianDurationWeeks: 12, note: "Mẫu nhỏ" },
  certificates: [{ name: "NASM-CPT", issuer: "NASM" }],
};

describe("buildPtCardModel", () => {
  it("builds every section from a full candidate", () => {
    const m = buildPtCardModel(full, 0, 3);
    assert.equal(m.rankLabel, "#1");
    assert.equal(m.positionLabel, "Thẻ 1 trên 3");
    assert.equal(m.compatibility, 87.4);
    assert.equal(m.locationLabel, "Gym Quận 1");
    assert.deepEqual(m.stats.map((s) => s.key), ["rating", "experience", "distance"]);
    assert.equal(m.showAction, true);
    assert.equal(m.synthetic, false);
    assert.equal(m.hasEvidence, true);
    assert.deepEqual(m.evidence.history, ["4 hành trình tương đồng", "Tuân thủ tập trung vị: 82%", "Thay đổi cân nặng trung vị: -3.3 kg / 12 tuần", "Mẫu nhỏ"]);
    assert.deepEqual(m.evidence.certificates, ["NASM-CPT · NASM"]);
    assert.deepEqual(m.evidence.uncertainty, ["Chưa có đánh giá về tuân thủ"]);
  });

  it("shows only the stats the candidate really has — nothing is invented", () => {
    const m = buildPtCardModel({ id: "x", name: "A", reviewCount: 0, averageRating: 0, location: { label: "Q7" } }, 1, 2);
    assert.deepEqual(m.stats, []);
    assert.equal(m.compatibility, null);
    assert.equal(m.days, null);
    assert.deepEqual(m.packages, []);
    assert.equal(m.hasEvidence, false);
    assert.equal(m.rankLabel, "#2");
  });

  it("SYNTHETIC data hides the booking action and is flagged", () => {
    const m = buildPtCardModel({ ...full, dataOrigin: "SYNTHETIC" }, 0, 1);
    assert.equal(m.synthetic, true);
    assert.equal(m.showAction, false);
  });

  it("clamps the compatibility ring input to 0..100 and drops non-numbers", () => {
    assert.equal(buildPtCardModel({ ...full, compatibility: { total: 140 } }, 0, 1).compatibility, 100);
    assert.equal(buildPtCardModel({ ...full, compatibility: { total: -5 } }, 0, 1).compatibility, 0);
    assert.equal(buildPtCardModel({ ...full, compatibility: { total: "87" } }, 0, 1).compatibility, null);
    assert.equal(buildPtCardModel({ ...full, compatibility: undefined }, 0, 1).compatibility, null);
  });
});

describe("stats", () => {
  it("rating needs reviews", () => {
    assert.equal(ratingStat(4.9, 0), null);
    const s = ratingStat(4.84, 23)!;
    assert.equal(s.value, "4.8");
    assert.equal(s.prefix, "★ ");
    assert.equal(s.suffix, " (23)");
    assert.equal(s.a11y, "Đánh giá 4.8 trên 5, 23 lượt");
  });

  it("experience: a leading number rolls, the rest is kept, plain text is shown as is", () => {
    assert.deepEqual(
      [experienceStat("5")!.value, experienceStat("5")!.suffix, experienceStat("5")!.roll],
      ["5", " năm", true],
    );
    assert.equal(experienceStat("3 năm")!.suffix, " năm");
    assert.equal(experienceStat("10+ năm")!.value, "10");
    assert.equal(experienceStat("10+ năm")!.suffix, "+ năm");
    const t = experienceStat("Nhiều năm")!;
    assert.equal(t.roll, false);
    assert.equal(t.value, "Nhiều năm");
    assert.equal(experienceStat(""), null);
    assert.equal(experienceStat(undefined), null);
    assert.equal(experienceStat(7)!.value, "7");
  });

  it("distance is one decimal at most and only for numbers", () => {
    assert.equal(distanceStat(2.34)!.value, "2.3");
    assert.equal(distanceStat(2)!.value, "2");
    assert.equal(distanceStat("2"), null);
    assert.equal(distanceStat(undefined), null);
  });
});

describe("dayPills", () => {
  it("always T2..CN, lighting the available days", () => {
    const d = dayPills([1, 3, 7])!;
    assert.deepEqual(d.map((x) => x.label), ["T2", "T3", "T4", "T5", "T6", "T7", "CN"]);
    assert.deepEqual(d.filter((x) => x.on).map((x) => x.label), ["T2", "T4", "CN"]);
  });
  it("no usable list → null (row hidden); out-of-range numbers are ignored", () => {
    assert.equal(dayPills(undefined), null);
    assert.equal(dayPills([]), null);
    assert.equal(dayPills([0, 8]), null);
    assert.deepEqual(dayPills([0, 2, 9])!.filter((x) => x.on).map((x) => x.label), ["T3"]);
  });
});

describe("packages", () => {
  it("mode labels", () => {
    assert.equal(packageModeLabel("ONLINE"), "Online");
    assert.equal(packageModeLabel("OFFLINE"), "Trực tiếp");
    assert.equal(packageModeLabel("HYBRID"), "Kết hợp");
    assert.equal(packageModeLabel(undefined), null);
  });
  it("meta joins sessions and mode; price is VND", () => {
    const { shown } = packageModels(full.packages);
    assert.equal(shown[0].meta, "10 buổi · Online");
    assert.equal(shown[1].meta, "20 buổi · Trực tiếp");
    assert.match(shown[0].priceLabel, /3\.000\.000/);
  });
  it("a package without a mode shows sessions only; missing price reads 'Liên hệ'", () => {
    const { shown } = packageModels([{ id: "a", name: "Lẻ", sessions: 1 }]);
    assert.equal(shown[0].meta, "1 buổi");
    assert.equal(shown[0].priceLabel, "Liên hệ");
  });
  it(`caps at ${PT_MAX_PACKAGES} and counts the rest`, () => {
    const many = Array.from({ length: 5 }, (_, i) => ({ id: `p${i}`, name: `G${i}`, sessions: i + 1, price: 1000 }));
    const r = packageModels(many);
    assert.equal(r.shown.length, PT_MAX_PACKAGES);
    assert.equal(r.hidden, 2);
  });
});

describe("carousel maths (#339)", () => {
  it("one card fills the viewport; several leave the next one peeking", () => {
    assert.equal(carouselLayout(275, 1).cardWidth, 275);
    const l = carouselLayout(275, 3);
    assert.equal(l.cardWidth, 237);
    assert.equal(l.step, 249);
    assert.ok(l.cardWidth + l.gap < 275, "the next card peeks in");
    assert.equal(l.contentWidth, 3 * 237 + 2 * 12);
    assert.equal(l.maxX, 3 * 237 + 24 - 275);
  });
  it("snap offsets are STEP multiples with the last one clamped to maxX, one per card", () => {
    const l = carouselLayout(275, 3);
    assert.deepEqual(l.offsets, [0, 249, l.maxX]);
    assert.equal(carouselLayout(275, 2).offsets.length, 2);
  });
  it("nearestIndex picks the closest snap point", () => {
    const l = carouselLayout(275, 3);
    assert.equal(nearestIndex(0, l.offsets), 0);
    assert.equal(nearestIndex(100, l.offsets), 0);
    assert.equal(nearestIndex(130, l.offsets), 1);
    assert.equal(nearestIndex(9999, l.offsets), 2);
  });
  it("a card is revealed once 40px of it has scrolled in", () => {
    const l = carouselLayout(275, 4);
    assert.equal(revealedCount(0, 275, l.step, 4), 1, "card 2 shows only ~26px at rest: not revealed yet");
    assert.equal(revealedCount(30, 275, l.step, 4), 2, "after a small drag 56px of card 2 is in");
    assert.equal(revealedCount(9999, 275, l.step, 4), 4);
  });
  it("positionLabel", () => {
    assert.equal(positionLabel(1, 3), "Thẻ 2 trên 3");
  });
});
