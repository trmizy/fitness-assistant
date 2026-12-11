import { z } from "zod";

// Security review 2026-09-03 (L3) — min(8) alone accepted "password"/"12345678". Only
// registration/password-change should require this shape; loginSchema below stays a bare
// non-empty string on purpose — tightening login would reject existing users' real passwords
// that predate this rule.
const PASSWORD_COMPLEXITY = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)/;

export const registerSchema = z.object({
  email: z.string().email(),
  password: z
    .string()
    .min(8)
    .regex(PASSWORD_COMPLEXITY, "Password must contain an uppercase letter, a lowercase letter, and a number"),
  firstName: z.string().optional(),
  lastName: z.string().optional(),
});

export const loginSchema = z.object({
  email: z.string().email(),
  password: z.string(),
});

export const profileSchema = z.object({
  age: z.number().int().min(13).max(120).optional(),
  gender: z.enum(["MALE", "FEMALE", "OTHER"]).optional(),
  heightCm: z.number().positive().optional(),
  goal: z
    .enum(["WEIGHT_LOSS", "MUSCLE_GAIN", "MAINTENANCE", "ATHLETIC_PERFORMANCE", "RECOMPOSITION"])
    .optional(),
  activityLevel: z
    .enum([
      "SEDENTARY",
      "LIGHTLY_ACTIVE",
      "MODERATELY_ACTIVE",
      "VERY_ACTIVE",
      "EXTREMELY_ACTIVE",
    ])
    .optional(),
  experienceLevel: z.enum(["BEGINNER", "INTERMEDIATE", "ADVANCED"]).optional(),
  preferredTrainingDays: z.array(z.number().int().min(0).max(6)).optional(),
  availableEquipment: z.array(z.string()).optional(),
  injuries: z.array(z.string()).optional(),
  targetWeight: z.number().positive().optional(),
});
