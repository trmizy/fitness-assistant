/**
 * Đổi đơn vị cho các ô nhập chỉ số cơ thể ở onboarding, port nguyên văn từ `utils/units.ts` của web (bốn hàm
 * chỉ số cơ thể; các hàm khoảng cách/năng lượng sẽ thêm cùng các màn dùng chúng).
 *
 * Chúng chỉ để onboarding nhận ft/in và lb làm ĐẦU VÀO. Mọi giá trị đều được đổi từ và về cm/kg chuẩn mà
 * backend lưu; không nơi nào khác trong app đổi đơn vị.
 */

const CM_PER_INCH = 2.54;
const KG_PER_LB = 0.45359237;

export function cmFromFeetInches(feet: number, inches: number): number {
  const totalInches = feet * 12 + inches;
  return Math.round(totalInches * CM_PER_INCH * 10) / 10; // làm tròn 1 chữ số thập phân
}

export function feetInchesFromCm(cm: number): { feet: number; inches: number } {
  const totalInches = cm / CM_PER_INCH;
  const feet = Math.floor(totalInches / 12);
  // Làm tròn inch tới số nguyên gần nhất; tràn thì nhớ sang feet
  // (vd 71.6 in -> 5ft 11.6in không được hiện thành "5ft 12in").
  let inches = Math.round(totalInches - feet * 12);
  let carriedFeet = feet;
  if (inches >= 12) {
    inches -= 12;
    carriedFeet += 1;
  }
  return { feet: carriedFeet, inches };
}

export function kgFromLb(lb: number): number {
  return Math.round(lb * KG_PER_LB * 10) / 10;
}

export function lbFromKg(kg: number): number {
  return Math.round((kg / KG_PER_LB) * 10) / 10;
}

// Năng lượng: giá trị lưu chuẩn (Food.calories, NutritionGoal.calories, ...) luôn là kcal ở mọi nơi; kJ chỉ để hiển thị
// (cùng hệ số và cách làm tròn với utils/units.ts của web).
const KJ_PER_KCAL = 4.184;

export function kjFromKcal(kcal: number): number {
  return Math.round(kcal * KJ_PER_KCAL);
}
