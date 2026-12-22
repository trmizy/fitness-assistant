import AsyncStorage from "@react-native-async-storage/async-storage";

import { clearCoachStore } from "../coach/coachStore";

/** The onboarding wizard's per-user draft (survives the app being closed mid-wizard). */
export const onboardingDraftKey = (userId: string) => `onboarding-draft-${userId}`;

/**
 * "Xoá dữ liệu hồ sơ": the server has dropped the profile, InBody scans and AI conversations, so everything
 * this phone still remembers about them must go too — the in-memory AI Coach threads (they would keep showing
 * a conversation the server no longer has) and the onboarding draft (it re-opened the wizard on step 6/6 with
 * the old answers filled in, seen 22/12). React Query is cleared by logout, which follows.
 */
export async function clearLocalProfileData(userId: string | undefined): Promise<void> {
  clearCoachStore();
  if (userId) await AsyncStorage.removeItem(onboardingDraftKey(userId)).catch(() => undefined);
}
