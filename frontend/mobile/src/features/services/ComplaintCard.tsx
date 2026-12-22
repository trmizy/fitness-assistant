import { Text, View } from "react-native";

import { Badge, Card } from "../../components/ui";
import { COMPLAINT_STATUS, complaintIssueLabel, type MyComplaint } from "./complaints";

/** Một báo cáo của hội viên: loại, trạng thái, mô tả và PHẢN HỒI của Gymini (web: ComplaintCard). */
export function ComplaintCard({ complaint: c, highlighted = false, showGymName = false }: { complaint: MyComplaint; highlighted?: boolean; showGymName?: boolean }) {
  const st = COMPLAINT_STATUS[c.status] ?? { label: c.status, tone: "info" as const };
  return (
    <View className={`rounded-2xl ${highlighted ? "border-2 border-primary" : ""}`}>
    <Card className="gap-2 p-4">
      <View className="flex-row items-center justify-between gap-2">
        <Text className="flex-1 font-body-semibold text-sm text-foreground" numberOfLines={2}>
          {complaintIssueLabel(c.issueType)}
          {showGymName && c.gymName ? <Text className="font-body text-xs text-muted-foreground">{` · ${c.gymName}`}</Text> : null}
        </Text>
        <Badge tone={st.tone}>{st.label}</Badge>
      </View>
      <Text className="font-body text-sm text-muted-foreground">{c.description}</Text>
      {c.adminResponse ? (
        <View className="rounded-lg bg-panel p-3">
          <Text className="font-body-semibold text-xs text-foreground">Phản hồi từ Gymini</Text>
          <Text className="mt-1 font-body text-xs text-muted-foreground">{c.adminResponse}</Text>
        </View>
      ) : null}
      <Text className="font-body text-xs text-muted-foreground">
        {`Gửi ngày ${new Date(c.createdAt).toLocaleDateString("vi-VN")}`}
        {c.resolvedAt ? ` · xử lý xong ${new Date(c.resolvedAt).toLocaleDateString("vi-VN")}` : ""}
      </Text>
    </Card>
    </View>
  );
}
