import type { ReactNode } from "react";
import { ActivityIndicator, ScrollView, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useQuery } from "@tanstack/react-query";
import { Building2, ShieldAlert } from "lucide-react-native";

import { Button, Card, Tappable } from "../ui";
import { useApp } from "../../context/AppContext";
import { partnerApplicationService } from "../../services/api";
import { useWorkspaceAccent } from "../../theme/workspace";
import { darkColors } from "../../theme/colors";
import { accessStateText, ownerLanding, partnerAccessError } from "../../features/gymOwner/gymOwner";
import { useRevokedAccessSignal } from "../../features/gymOwner/useRevokedAccessSignal";
import { PartnerOnboardingWizard } from "../../features/gymOwner/PartnerOnboardingWizard";
import { ApplicantHome } from "../../features/partnerApplication/ApplicantHome";

/**
 * Cổng vào workspace chủ gym. Web làm việc này bằng `RootRedirect` + `RequireApprovedPartner` dựa trên
 * `GET /owner/application/status`; đây là cùng một cổng trên cùng một giá trị.
 *
 * Vì sao cần cổng khi server đã từ chối các lệnh vận hành của người mới nộp hồ sơ: một khung không có guard sẽ
 * render dashboard, bắn năm request và vẽ năm thẻ lỗi, báo cho đối tác "có lỗi" trong khi không có lỗi nào.
 * Câu trả lời đúng là "hồ sơ của bạn vẫn đang được xét duyệt", và chỉ `accessState` của server biết điều đó.
 *
 * Cố ý fail CLOSED ở đây, khác `RequireOnboarding` (fail open): onboarding chỉ là tiện ích UX, còn cổng này
 * giữ cả workspace đóng khi chưa được duyệt. Đọc không được trạng thái thì workspace vẫn đóng và nói rõ như vậy.
 * Đây vẫn chỉ là cổng giao diện; backend mới là nơi từ chối các lệnh /owner/* của tài khoản chưa được cấp quyền.
 *
 * Tuỳ `accessState`, cổng hiện: wizard thiết lập nhận tiền, màn ứng viên (ApplicantHome), hoặc màn giải thích
 * bị chặn (có nút đăng xuất).
 */
export function RequirePartnerAccess({ children }: { children: ReactNode }) {
  const insets = useSafeAreaInsets();
  const accent = useWorkspaceAccent();
  const { isAuthenticated, role, user, logout } = useApp();

  const statusQuery = useQuery({
    queryKey: ["partner-access-status", user?.id ?? "guest"],
    queryFn: () => partnerApplicationService.status(),
    enabled: isAuthenticated && role === "gym_owner",
    // Luôn đọc lại khi mount: hồ sơ được duyệt lúc app đang mở không được để chủ gym nhìn mãi
    // "đang xét duyệt" cho tới khi cài lại app.
    staleTime: 0,
    refetchOnMount: "always",
  });

  // N15M-06: quyền bị thu hồi lúc app đang mở (mọi lệnh /owner/* trả 403 PARTNER_ACCESS_REVOKED).
  const revokedLive = useRevokedAccessSignal(user?.id, isAuthenticated && role === "gym_owner");

  if (!isAuthenticated || role !== "gym_owner") return <>{children}</>;

  if (statusQuery.isLoading) {
    return (
      <View className="flex-1 items-center justify-center bg-background">
        <ActivityIndicator color={accent.primary} />
      </View>
    );
  }

  const state = statusQuery.data?.accessState ?? null;
  /**
   * Fail-closed đúng cho lần hỏi ĐẦU TIÊN: chưa bao giờ biết trạng thái thì không mở cửa.
   *
   * Nhưng một lần làm mới hỏng SAU KHI đã biết thì khác hẳn — cứ `isError` là chặn sẽ hất người
   * dùng ra khỏi màn họ đang làm dở. Đã gặp thật: lưu xong một bước của hồ sơ, lần làm mới trạng
   * thái chớp một cái, cả wizard biến mất dù dữ liệu đã lưu. React Query vẫn giữ `data` cũ qua một
   * lần refetch hỏng, nên chỉ chặn khi lỗi mà CHƯA TỪNG có câu trả lời nào.
   */
  const landing = revokedLive || (statusQuery.isError && !statusQuery.data) ? "blocked" : ownerLanding(state);
  if (landing === "operational") return <>{children}</>;

  /**
   * `APPROVED_PAYOUT_PENDING` = hồ sơ đã duyệt, chỉ còn bước thiết lập. Đó là việc làm được ngay
   * trong ứng dụng (GY-08), nên dẫn thẳng vào trình thiết lập thay vì giải thích rồi bảo sang web.
   *
   * Cố ý KHÔNG phải một route dưới `app/gym-owner/`: route đó sẽ nằm trong đúng vùng mà cổng này
   * đang chặn, và nó cũng phải là màn chặn toàn màn hình không có thanh tab — rời khỏi thiết lập
   * không phải là hoàn tất nó.
   */
  if (landing === "payout") return <PartnerOnboardingWizard />;

  /**
   * Ứng viên: khai hồ sơ, theo dõi xét duyệt, xem kết quả — tất cả làm được ngay trong ứng dụng từ
   * Phase 12 cụm D, nên không còn màn giải thích "hãy sang web" nữa. `ApplicantHome` chia tiếp năm
   * trạng thái ứng viên, vì chúng cần năm thứ khác nhau.
   */
  if (landing === "application" && state) return <ApplicantHome state={state} />;

  // NE-12: câu trả lời "không có quyền" tường minh là kết luận cuối: nói rõ và cho người dùng đăng xuất.
  const denied = revokedLive ?? (statusQuery.isError && !statusQuery.data ? partnerAccessError(statusQuery.error) : null);

  const text = denied
    ? { title: denied.title, body: denied.body }
    : statusQuery.isError
    ? {
        title: "Không đọc được trạng thái hồ sơ",
        body: "Chưa xác nhận được quyền truy cập của bạn. Kéo xuống để thử lại.",
      }
    : accessStateText(state);

  return (
    <View className="flex-1 bg-background">
      <ScrollView contentContainerStyle={{ padding: 20, paddingTop: insets.top + 40, paddingBottom: insets.bottom + 32 }}>
        <View className="items-center gap-4">
          <View className="h-16 w-16 items-center justify-center rounded-2xl bg-panel">
            {landing === "blocked" ? (
              <ShieldAlert size={28} color={darkColors.destructive} />
            ) : (
              <Building2 size={28} color={accent.primary} />
            )}
          </View>
          <Text className="text-center font-display text-xl text-foreground">{text.title}</Text>
          <Text className="text-center font-body text-sm leading-6 text-muted-foreground">{text.body}</Text>

          <Card className="mt-2 w-full gap-2 p-4">
            <Text className="font-body text-xs text-muted-foreground">
              {denied ? "Nếu bạn cho rằng đây là nhầm lẫn, hãy liên hệ chủ phòng gym." : "Nếu bạn cho rằng đây là nhầm lẫn, hãy liên hệ Gymini."}
            </Text>
          </Card>

          {denied ? (
            <Button variant="secondary" onPress={() => void logout()}>
              Đăng xuất
            </Button>
          ) : (
            <>
              <Button variant="secondary" onPress={() => void statusQuery.refetch()}>
                {statusQuery.isRefetching ? "Đang kiểm tra…" : "Kiểm tra lại"}
              </Button>
              {/* NE-12 từng là ngõ cụt không có lối ra: ở đây luôn có nút đăng xuất. */}
              <Tappable accessibilityLabel="Đăng xuất" onPress={() => void logout()} className="p-2">
                <Text className="font-body text-xs text-muted-foreground">Đăng xuất</Text>
              </Tappable>
            </>
          )}
        </View>
      </ScrollView>
    </View>
  );
}
