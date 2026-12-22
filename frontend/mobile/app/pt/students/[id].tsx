import { useState } from "react";
import { ActivityIndicator, ScrollView, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { router, useLocalSearchParams } from "expo-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CalendarDays, ClipboardList, Dumbbell, FileText, MessageCircle, Route, Sparkles } from "lucide-react-native";
import { useOpenChat } from "../../../src/features/chat/useOpenChat";

import {
  Avatar,
  Badge,
  BottomSheet,
  Button,
  Card,
  EmptyState,
  Input,
  ScreenHeader,
  Segmented,
  Stagger,
  StaggerItem,
  useToast,
} from "../../../src/components/ui";
import { contractService, ptCoachService, sessionService } from "../../../src/services/api";
import { useApp } from "../../../src/context/AppContext";
import { useWorkspaceAccent } from "../../../src/theme/workspace";
import { formatVND } from "../../../src/utils/currency";
import {
  chatLockedNote,
  clientName,
  goalLabel,
  ptContractStatus,
  ptSessionStatus,
  relativeDayLabel,
  sessionTimeLabel,
  type PtContract,
} from "../../../src/features/pt/pt";
import { shortDate } from "../../../src/features/wallet/wallet";
import {
  ClientAttentionCard,
  ClientNutritionCoachCard,
  ClientProgressCard,
  ClientTrainingSummaryCard,
} from "../../../src/features/pt/ClientCoachCards";

// 14B.2 — web PTClientDetail's tabs (its "Lịch sử" tab lists the client's other contracts; here each
// contract is its own row in the roster, so it has no equivalent).
const TABS = ["Tổng quan", "Tập luyện", "Dinh dưỡng", "Tiến độ"] as const;
type Tab = (typeof TABS)[number];

/**
 * PT-03 — one student. Web routes this by clientUserId and then guesses which contract is meant
 * (most recent ACTIVE, else newest); here the route carries the CONTRACT id, because the roster
 * row the trainer tapped IS a contract and a client with two packages must not collapse into one
 * screen. clientUserId is read back off the contract for the calls that need it.
 *
 * Phase 10 showed the coaching relationship and its sessions; WB-13 added the roadmap card; 14B.2
 * adds web's other tabs — the client's training data, the nutrition card where the coach acts on a
 * pending AI proposal, the InBody trend, "Cần chú ý" — and "Giao kế hoạch". All of it only for an
 * ACTIVE contract, the same gate the server applies.
 */
export default function PtStudentDetailScreen() {
  const insets = useSafeAreaInsets();
  const accent = useWorkspaceAccent();
  const { user } = useApp();
  const { id } = useLocalSearchParams<{ id: string }>();
  const contractId = String(id ?? "");
  const [tab, setTab] = useState<Tab>("Tổng quan");

  const contractsQuery = useQuery({
    queryKey: ["pt-contracts", user?.id ?? "guest"],
    queryFn: () => contractService.getByPT(),
  });
  const contracts: PtContract[] = Array.isArray(contractsQuery.data) ? (contractsQuery.data as PtContract[]) : [];
  const contract = contracts.find((c) => c.id === contractId) ?? null;

  const sessionsQuery = useQuery({
    queryKey: ["pt-contract-sessions", contractId],
    queryFn: () => sessionService.getContractSessions(contractId),
    enabled: !!contract,
  });
  const sessions = (Array.isArray(sessionsQuery.data) ? sessionsQuery.data : [])
    .filter((s: any) => s?.id)
    .sort((a: any, b: any) => String(b.scheduledStartAt ?? "").localeCompare(String(a.scheduledStartAt ?? "")));

  const back = () => (router.canGoBack() ? router.back() : router.replace("/pt/students"));
  // "Nhắn tin" opens the conversation WITH this student (creating it the first time) — it used to
  // open the message list, which is empty when the two have never talked.
  const { openChat, opening } = useOpenChat();
  const toast = useToast();

  if (contractsQuery.isLoading) {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader title="Học viên" onBack={back} />
        <ActivityIndicator className="mt-12" color={accent.primary} />
      </View>
    );
  }

  if (!contract) {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader title="Học viên" onBack={back} />
        <View className="p-5">
          <EmptyState
            icon={FileText}
            title="Không tìm thấy hợp đồng"
            description="Hợp đồng này không còn trong danh sách của bạn."
          />
        </View>
      </View>
    );
  }

  const name = clientName(contract);
  const st = ptContractStatus(contract.status);
  // A session the PT missed and the client was refunded for is closed and counted (DQ-2(a)): used = delivered + refunded-closed.
  const used = Number(contract.usedSessions ?? 0) + Number(contract.compensatedSessions ?? 0);
  const total = Number(contract.totalSessions ?? 0);
  const remaining = Math.max(0, total - used);
  const isActive = contract.status === "ACTIVE";
  // A non-active contract keeps the old single page (contract + sessions); an active one splits
  // into tabs, sessions under "Tập luyện" as on web.
  const showOverview = !isActive || tab === "Tổng quan";
  const showSessions = !isActive || tab === "Tập luyện";

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title="Học viên" onBack={back} />
      <ScrollView contentContainerStyle={{ padding: 20, paddingBottom: insets.bottom + 32 }}>
        <Stagger className="gap-5">
          <StaggerItem>
            <Card className="gap-4 p-5">
              <View className="flex-row items-center gap-4">
                <Avatar name={name} size={60} />
                <View className="min-w-0 flex-1">
                  <Text className="font-display text-xl text-foreground" numberOfLines={1}>
                    {name}
                  </Text>
                  <Text className="mt-0.5 font-body text-sm text-muted-foreground" numberOfLines={1}>
                    {goalLabel(contract.clientProfile?.goal)}
                  </Text>
                  <View className="mt-2 flex-row flex-wrap items-center gap-2">
                    <Badge tone={st.tone === "neutral" ? "info" : st.tone}>{st.label}</Badge>
                    {total > 0 ? <Badge tone="info">{`${used}/${total} buổi`}</Badge> : null}
                  </View>
                </View>
              </View>
              {st.note ? <Text className="font-body text-xs text-muted-foreground">{st.note}</Text> : null}
              <View className="flex-row gap-2">
                <Button
                  variant="secondary"
                  size="sm"
                  icon={MessageCircle}
                  className="flex-1"
                  disabled={opening}
                  onPress={() => {
                    // Chat only opens once the contract is paid; before that the server refuses (403) and the
                    // button used to look dead. Say why instead of calling.
                    const note = chatLockedNote(contract.status);
                    if (note) toast.show(note, "danger");
                    else openChat(contract.clientUserId);
                  }}
                >
                  Nhắn tin
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  icon={CalendarDays}
                  className="flex-1"
                  onPress={() => router.push("/pt/schedule")}
                >
                  Lịch dạy
                </Button>
              </View>
              {contract.status === "ACTIVE" ? (
                <Button
                  size="sm"
                  icon={ClipboardList}
                  full
                  onPress={() => router.push({ pathname: "/pt/students/assign-plan", params: { contractId } })}
                >
                  Giao kế hoạch
                </Button>
              ) : null}
            </Card>
          </StaggerItem>

          {isActive ? (
            <StaggerItem>
              <Segmented options={[...TABS]} value={tab} onChange={(v) => setTab(v as Tab)} />
            </StaggerItem>
          ) : null}

          {isActive && tab === "Tổng quan" ? (
            <StaggerItem>
              <ClientAttentionCard clientUserId={contract.clientUserId} />
            </StaggerItem>
          ) : null}

          {showOverview ? (
          <StaggerItem>
            <Text className="mb-3 px-1 font-display text-lg text-foreground">Hợp đồng</Text>
            <Card className="gap-2.5 p-4">
              <Row label="Gói dịch vụ" value={contract.packageName?.trim() || "Gói huấn luyện"} />
              <Row label="Trạng thái" value={st.label} />
              <Row label="Buổi tập" value={total > 0 ? `${used} / ${total}` : `${used} buổi`} />
              {total > 0 ? <Row label="Còn lại" value={`${remaining} buổi`} /> : null}
              <Row label="Bắt đầu" value={shortDate(contract.startDate) || "—"} />
              <Row label="Hết hạn" value={shortDate(contract.endDate) || "—"} />
              {contract.price != null ? <Row label="Giá trị" value={formatVND(Number(contract.price))} /> : null}
              {total > 0 ? (
                <View className="mt-1 h-1.5 overflow-hidden rounded-full bg-panel">
                  <View
                    className="h-full rounded-full bg-primary"
                    style={{ width: `${Math.min(100, Math.round((used / total) * 100))}%` }}
                  />
                </View>
              ) : null}
            </Card>
          </StaggerItem>

          ) : null}

          {isActive && tab === "Tổng quan" ? (
            <StaggerItem>
              <ClientRoadmapCard clientUserId={contract.clientUserId} clientName={name} />
            </StaggerItem>
          ) : null}

          {isActive && tab === "Tập luyện" ? (
            <StaggerItem>
              <ClientTrainingSummaryCard clientUserId={contract.clientUserId} />
            </StaggerItem>
          ) : null}
          {isActive && tab === "Dinh dưỡng" ? (
            <StaggerItem>
              <ClientNutritionCoachCard clientUserId={contract.clientUserId} />
            </StaggerItem>
          ) : null}
          {isActive && tab === "Tiến độ" ? (
            <StaggerItem>
              <ClientProgressCard clientUserId={contract.clientUserId} />
            </StaggerItem>
          ) : null}

          {showSessions ? (
          <StaggerItem>
            <View className="mb-3 flex-row items-center justify-between px-1">
              <Text className="font-display text-lg text-foreground">Buổi tập</Text>
              <Text className="font-body text-sm text-muted-foreground">{sessions.length}</Text>
            </View>
            {sessionsQuery.isLoading ? (
              <ActivityIndicator color={accent.primary} />
            ) : sessionsQuery.isError ? (
              <Text className="font-body text-sm text-destructive">Không tải được danh sách buổi tập.</Text>
            ) : sessions.length === 0 ? (
              <EmptyState
                icon={Dumbbell}
                title="Chưa có buổi nào"
                description="Buổi tập sẽ hiện ở đây khi học viên đặt lịch."
              />
            ) : (
              <Card className="overflow-hidden">
                {sessions.map((s: any, i: number) => {
                  const ss = ptSessionStatus(s.status, s);
                  return (
                    <View key={s.id} className={`flex-row items-center gap-3 p-4 ${i > 0 ? "border-t border-border" : ""}`}>
                      <View className="min-w-0 flex-1">
                        <Text className="font-body-semibold text-sm text-foreground">
                          {relativeDayLabel(s.scheduledStartAt)} · {sessionTimeLabel(s.scheduledStartAt)}
                        </Text>
                        {s.sessionMode ? (
                          <Text className="font-body text-xs text-muted-foreground">
                            {s.sessionMode === "ONLINE" ? "Online" : "Trực tiếp"}
                          </Text>
                        ) : null}
                      </View>
                      <Badge tone={ss.tone === "neutral" ? "info" : ss.tone}>{ss.label}</Badge>
                    </View>
                  );
                })}
              </Card>
            )}
          </StaggerItem>
          ) : null}
        </Stagger>
      </ScrollView>
    </View>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <View className="flex-row items-center justify-between gap-3">
      <Text className="font-body text-sm text-muted-foreground">{label}</Text>
      {/* min-w-0 + flex-1: a long package name ellipsizes instead of running off the screen edge. */}
      <Text className="min-w-0 flex-1 text-right font-body-semibold text-sm text-foreground" numberOfLines={1}>
        {value}
      </Text>
    </View>
  );
}

/**
 * WB-13 - the client's fitness roadmap, seen from the coach's chair.
 *
 * The boundary is the one Phase 0.3 settled and fitness-service enforces: the CLIENT is the only
 * one who activates, advances, rebuilds or archives a roadmap; a coach may only read it and
 * propose a DRAFT the client then reviews. So this card has exactly one write, and it says out
 * loud that the client decides.
 *
 * `getClientRoadmap` deliberately returns the active roadmap and any pending draft separately, so
 * a draft already waiting on the client is not mistaken for "no roadmap" and offered a second one.
 */
function ClientRoadmapCard({ clientUserId, clientName }: { clientUserId: string; clientName: string }) {
  const accent = useWorkspaceAccent();
  const toast = useToast();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [goalType, setGoalType] = useState("MUSCLE_GAIN");

  const query = useQuery({
    queryKey: ["pt-client-roadmap", clientUserId],
    queryFn: () => ptCoachService.getClientRoadmap(clientUserId),
  });
  const active = query.data?.activeRoadmap ?? null;
  const pending = query.data?.pendingDraft ?? null;

  const draft = useMutation({
    mutationFn: () =>
      ptCoachService.createRoadmapDraft(clientUserId, {
        name: name.trim(),
        goalType,
        plannedStartAt: new Date().toISOString(),
      }),
    onSuccess: () => {
      toast.show("Đã gửi lộ trình đề xuất — chờ học viên duyệt", "success");
      setOpen(false);
      setName("");
      void queryClient.invalidateQueries({ queryKey: ["pt-client-roadmap", clientUserId] });
    },
    onError: (e: any) =>
      toast.show(
        e?.response?.data?.error?.message || e?.response?.data?.error || "Không gửi được lộ trình đề xuất",
        "danger",
      ),
  });

  return (
    <View>
      <View className="mb-3 flex-row items-center gap-2 px-1">
        <Route size={16} color={accent.primary} />
        <Text className="font-display text-lg text-foreground">Lộ trình</Text>
      </View>
      <Card className="gap-2.5 p-4">
        {query.isLoading ? (
          <ActivityIndicator className="self-start" color={accent.primary} />
        ) : query.isError ? (
          <Text className="font-body text-sm text-muted-foreground">
            Chưa xem được lộ trình của học viên này.
          </Text>
        ) : active ? (
          <>
            <Text className="font-body-semibold text-sm text-foreground">{(active as any).name ?? "Lộ trình đang chạy"}</Text>
            <Text className="font-body text-xs text-muted-foreground">
              Học viên đang theo một lộ trình. Chỉ học viên mới đổi được giai đoạn.
            </Text>
          </>
        ) : pending ? (
          <>
            <Badge tone="warning">Chờ học viên duyệt</Badge>
            <Text className="font-body text-xs text-muted-foreground">
              Đã có một lộ trình đề xuất đang chờ {clientName} xem. Không cần gửi thêm.
            </Text>
          </>
        ) : (
          <>
            <Text className="font-body text-sm text-muted-foreground">
              Học viên chưa có lộ trình nào. Bạn có thể đề xuất một bản nháp — học viên quyết định có kích hoạt hay không.
            </Text>
            <Button size="sm" icon={Sparkles} onPress={() => setOpen(true)}>
              Đề xuất lộ trình
            </Button>
          </>
        )}
      </Card>

      <BottomSheet open={open} onClose={() => setOpen(false)} title="Đề xuất lộ trình">
        <View className="gap-3 pb-2">
          <Text className="font-body text-sm text-muted-foreground">
            Bản nháp này gửi tới {clientName} để xem xét. Bạn không kích hoạt thay họ được.
          </Text>
          <Input label="Tên lộ trình *" value={name} onChangeText={setName} placeholder="12 tuần tăng cơ" />
          <Segmented
            options={["Tăng cơ", "Giảm mỡ", "Duy trì"]}
            value={goalType === "MUSCLE_GAIN" ? "Tăng cơ" : goalType === "WEIGHT_LOSS" ? "Giảm mỡ" : "Duy trì"}
            onChange={(v) =>
              setGoalType(v === "Tăng cơ" ? "MUSCLE_GAIN" : v === "Giảm mỡ" ? "WEIGHT_LOSS" : "MAINTENANCE")
            }
          />
          <Button full disabled={!name.trim() || draft.isPending} onPress={() => draft.mutate()}>
            {draft.isPending ? "Đang gửi…" : "Gửi đề xuất"}
          </Button>
        </View>
      </BottomSheet>
    </View>
  );
}
