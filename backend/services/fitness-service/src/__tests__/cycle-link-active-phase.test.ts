import test from "node:test";
import assert from "node:assert/strict";
import { linkCycleToActiveRoadmapPhase } from "../services/training-cycle.service";

// Unit test with an in-memory stand-in for the two Prisma delegates the helper uses (TEST FIXTURE, no database).
// Regression for AWS DEV 2026-12-01: an ACTIVE cycle created by the generic POST /training-cycles had no
// roadmap_phase_id, so saving an AI plan hit workout.service's 409 "does not belong to the active roadmap phase".

type Row = { id: string; status: string; roadmapPhaseId: string | null; sequenceInPhase: number | null; configuration: unknown };

function fakeDb(opts: { phase?: { id: string; phaseType: string } | null; cycles: Row[] }) {
  const calls: { findFirstWhere?: unknown; update?: unknown } = {};
  const db = {
    fitnessRoadmap: {
      findFirst: async () => (opts.phase === undefined ? null : { id: "r1", phases: opts.phase ? [opts.phase] : [] }),
    },
    trainingCycle: {
      findFirst: async (args: any) => {
        calls.findFirstWhere = args.where;
        const inPhase = opts.cycles
          .filter((c) => c.roadmapPhaseId === args.where.roadmapPhaseId && c.sequenceInPhase != null)
          .sort((a, b) => (b.sequenceInPhase ?? 0) - (a.sequenceInPhase ?? 0));
        return inPhase[0] ? { sequenceInPhase: inPhase[0].sequenceInPhase } : null;
      },
      update: async (args: any) => {
        calls.update = args;
        const row = opts.cycles.find((c) => c.id === args.where.id)!;
        Object.assign(row, args.data);
        return { ...row };
      },
    },
  };
  return { db: db as any, calls };
}

const active = (over: Partial<Row> = {}): Row => ({ id: "c2", status: "ACTIVE", roadmapPhaseId: null, sequenceInPhase: null, configuration: null, ...over });

test("an ACTIVE phase-less cycle joins the active phase with the next sequence number", async () => {
  const cycles = [{ id: "c1", status: "ANALYZED", roadmapPhaseId: "p1", sequenceInPhase: 1, configuration: null }, active()];
  const { db, calls } = fakeDb({ phase: { id: "p1", phaseType: "LEAN_GAIN" }, cycles });
  const out = await linkCycleToActiveRoadmapPhase(db, "u1", cycles[1]);
  assert.equal(out.roadmapPhaseId, "p1");
  assert.equal(out.sequenceInPhase, 2);
  assert.deepEqual(out.configuration, { roadmapPhaseType: "LEAN_GAIN", roadmapPhaseId: "p1" });
  // only numbered cycles are considered when picking the next number (NULL sorts first in a Postgres DESC order)
  assert.deepEqual(calls.findFirstWhere, { roadmapPhaseId: "p1", sequenceInPhase: { not: null } });
});

test("a caller-supplied configuration is kept", async () => {
  const cycles = [active({ configuration: { periodizationRole: "DELOAD" } })];
  const { db } = fakeDb({ phase: { id: "p1", phaseType: "FAT_LOSS" }, cycles });
  const out = await linkCycleToActiveRoadmapPhase(db, "u1", cycles[0]);
  assert.equal(out.roadmapPhaseId, "p1");
  assert.equal(out.sequenceInPhase, 1);
  assert.deepEqual(out.configuration, { periodizationRole: "DELOAD" });
});

test("no-op: no active roadmap, roadmap without an active phase, DRAFT cycle, cycle already in a phase", async () => {
  for (const [label, phase, cycle] of [
    ["no roadmap", undefined, active()],
    ["no active phase", null, active()],
    ["draft", { id: "p1", phaseType: "LEAN_GAIN" }, active({ status: "DRAFT" })],
    ["already linked", { id: "p1", phaseType: "LEAN_GAIN" }, active({ roadmapPhaseId: "p0", sequenceInPhase: 3 })],
  ] as const) {
    const { db, calls } = fakeDb({ phase: phase as any, cycles: [cycle as Row] });
    const out = await linkCycleToActiveRoadmapPhase(db, "u1", cycle as Row);
    assert.equal(calls.update, undefined, `${label}: must not write`);
    assert.equal(out.roadmapPhaseId, (cycle as Row).roadmapPhaseId, label);
  }
});
