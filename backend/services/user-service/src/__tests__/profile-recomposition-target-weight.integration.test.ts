import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

const hasTestDb = /_test(\?|$)/.test(process.env.DATABASE_URL ?? "");

test(
  "PUT /profile: lưu được mục tiêu RECOMPOSITION; cân nặng mong muốn vô lý bị từ chối; hồ sơ lỡ lưu số cũ vẫn sửa được mục khác",
  { skip: hasTestDb ? false : "cần database *_test" },
  async () => {
    const { profileController } = await import("../controllers/profile.controller");
    const { prisma } = await import("../repositories/profile.repository");
    const userId = randomUUID();
    const put = async (body: Record<string, unknown>) => {
      const out = { status: 200, body: undefined as any };
      const res = { status(s: number) { out.status = s; return res; }, json(b: unknown) { out.body = b; return res; } };
      await profileController.upsertProfile({ user: { id: userId }, body } as any, res as any);
      return out;
    };
    const stored = () => prisma.userProfile.findUnique({ where: { userId } });

    try {
      const created = await put({ goal: "RECOMPOSITION", heightCm: 173, currentWeight: 80, targetWeight: 75, age: 22 });
      assert.equal(created.status, 200, JSON.stringify(created.body));
      assert.equal((await stored())?.goal, "RECOMPOSITION");

      const bad = await put({ targetWeight: 20 });
      assert.equal(bad.status, 400);
      assert.equal(bad.body.code, "TARGET_WEIGHT_IMPLAUSIBLE");
      assert.match(bad.body.error, /48–134 kg/);
      assert.equal((await stored())?.targetWeight, 75, "giá trị cũ không bị ghi đè");

      // hồ sơ đã lỡ lưu 20 kg từ trước: gửi lại đúng số đó cùng một thay đổi khác thì không bị chặn
      await prisma.userProfile.update({ where: { userId }, data: { targetWeight: 20 } });
      const other = await put({ targetWeight: 20, goal: "WEIGHT_LOSS" });
      assert.equal(other.status, 200, JSON.stringify(other.body));
      assert.equal((await put({ targetWeight: 72 })).status, 200);
    } finally {
      await prisma.userProfile.deleteMany({ where: { userId } });
      await prisma.$disconnect();
    }
  },
);
