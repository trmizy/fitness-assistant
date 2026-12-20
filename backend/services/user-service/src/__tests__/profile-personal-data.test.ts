import test from "node:test";
import assert from "node:assert/strict";
import { Prisma } from "../generated/prisma";
import { PROFILE_KEPT_COLUMNS, PROFILE_PERSONAL_RESET_DATA } from "../repositories/profile-personal-data";

/**
 * Guard phân loại cột UserProfile (CODE AUDIT + TEST FIXTURE: đọc Prisma DMMF của client đã generate, không DB, không mạng).
 * Thêm một cột vào UserProfile mà không xếp vào PROFILE_PERSONAL_RESET_DATA hoặc PROFILE_KEPT_COLUMNS thì test này đỏ,
 * để "Xoá dữ liệu hồ sơ" của PT không âm thầm bỏ sót (hoặc xoá nhầm) một cột mới.
 */
const model = Prisma.dmmf.datamodel.models.find((m) => m.name === "UserProfile")!;
const columns = model.fields.filter((f) => f.kind !== "object");
const reset = Object.keys(PROFILE_PERSONAL_RESET_DATA);
const kept: string[] = [...PROFILE_KEPT_COLUMNS];

test("mọi cột UserProfile nằm trong đúng một danh sách (reset hoặc giữ)", () => {
  const unclassified = columns.map((c) => c.name).filter((n) => !reset.includes(n) && !kept.includes(n));
  assert.deepEqual(unclassified, [], `cột chưa phân loại: ${unclassified.join(", ")}. Xếp vào profile-personal-data.ts`);
});

test("hai danh sách không trùng nhau và không chứa tên cột không tồn tại", () => {
  assert.deepEqual(reset.filter((n) => kept.includes(n)), []);
  const names = new Set(columns.map((c) => c.name));
  assert.deepEqual([...reset, ...kept].filter((n) => !names.has(n)), []);
  assert.equal(new Set(kept).size, kept.length, "danh sách giữ có tên lặp");
});

test("danh tính PT và cờ vai trò không bao giờ nằm trong nhóm reset", () => {
  for (const n of ["firstName", "lastName", "email", "photoUrl", "isPT", "ptSuspended", "referralCode", "specialties", "gymId", "isAcceptingClients", "listingVersion", "searchCity", "sessionDurationMinutes"]) {
    assert.ok(!reset.includes(n), `${n} là dữ liệu PT, không được reset`);
    assert.ok(kept.includes(n), `${n} phải nằm trong danh sách giữ`);
  }
});

test("giá trị reset khớp mặc định trong schema, hoặc null/rỗng khi cột không có mặc định", () => {
  const data = PROFILE_PERSONAL_RESET_DATA as Record<string, unknown>;
  for (const c of columns.filter((f) => reset.includes(f.name))) {
    const v = data[c.name];
    if (c.type === "Json") assert.equal(v, Prisma.DbNull, c.name);
    else if (c.isList) assert.deepEqual(v, [], c.name);
    else if (c.hasDefaultValue && typeof c.default !== "object") assert.equal(v, c.default, c.name);
    else if (!c.isRequired) assert.equal(v, null, c.name);
    else assert.fail(`${c.name}: cột bắt buộc không có mặc định không thể reset`);
  }
});
