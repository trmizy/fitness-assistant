/* Lucian UX/UI Prompt #054 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#054 */
/* Lucian UX/UI Prompt #044 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#044 */
import { Text, View } from "react-native";
import { MapPin } from "lucide-react-native";

import { Avatar, Button } from "../../components/ui";
import { CompatibilityRing } from "./CompatibilityRing";
import { EvidenceAccordion } from "./EvidenceAccordion";
import { RollingText } from "./RollingText";
import { withAlpha } from "./composerTheme";
import { PT_ACTION_HINT, PT_ACTION_LABEL, PT_SYNTHETIC_LABEL, type PtCardModel } from "./ptCardModel";
import { ptCardGeometry, type PtCardTokens } from "./ptCardTheme";

const AVATAR_OUTER = ptCardGeometry.avatar + 2 * (ptCardGeometry.avatarRing + 3);

function Line({ tokens, children, strong }: { tokens: PtCardTokens; children: string; strong?: boolean }) {
  return (
    <Text style={{ color: strong ? tokens.ink : tokens.ink2 }} className="font-body text-xs leading-5">
      {children}
    </Text>
  );
}

/**
 * One PT in the AI Coach answer, after Lucian #054 (profile card): a tinted cover with the avatar
 * ringed over its edge, rank badge, compatibility ring, a stats row whose digits roll on first
 * appear, specialty chips, weekday pills and compact packages. The follow button of the original is
 * not ported — the one primary action is the existing "Xem hồ sơ & đặt lịch" (hidden for demo data).
 * "Lý do và bằng chứng" is a #044 accordion. All colours/motion come from ptCardTheme.
 */
export function PtRecommendationCard({
  model,
  tokens,
  width,
  revealed,
  reduceMotion,
  onOpenProfile,
}: {
  model: PtCardModel;
  tokens: PtCardTokens;
  width: number;
  /** Becomes true the first time the card is on screen; starts the ring fill and the rolling digits. */
  revealed: boolean;
  reduceMotion: boolean;
  onOpenProfile: (id: string) => void;
}) {
  const ev = model.evidence;
  return (
    <View
      style={{ width, borderRadius: ptCardGeometry.radius, borderWidth: 1, borderColor: tokens.line, backgroundColor: tokens.surface, overflow: "hidden" }}
      testID={`pt-card-${model.id}`}
    >
      {/* cover (#054 .u054-cover): tint + two soft blobs */}
      <View style={{ height: ptCardGeometry.coverHeight, backgroundColor: tokens.accentSoft, overflow: "hidden" }} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        <View style={{ position: "absolute", right: -26, top: -52, width: 120, height: 120, borderRadius: 60, backgroundColor: withAlpha(tokens.accent, 0.22) }} />
        <View style={{ position: "absolute", left: -50, bottom: -52, width: 170, height: 80, borderRadius: 40, backgroundColor: withAlpha(tokens.accent2, 0.16) }} />
      </View>
      <View
        accessible
        accessibilityLabel={model.positionLabel}
        style={{ position: "absolute", right: 14, top: 12, borderRadius: 999, backgroundColor: tokens.surface, borderWidth: 1, borderColor: tokens.line2, paddingHorizontal: 10, paddingVertical: 3 }}
      >
        <Text style={{ color: tokens.ink }} className="font-display text-xs" accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
          {model.rankLabel}
        </Text>
      </View>

      <View style={{ flexGrow: 1, paddingHorizontal: 16, paddingBottom: 16 }}>
        {/* avatar + ring row */}
        <View style={{ flexDirection: "row", alignItems: "flex-start", justifyContent: "space-between" }}>
          <View style={{ marginTop: -AVATAR_OUTER / 2, width: AVATAR_OUTER, height: AVATAR_OUTER, borderRadius: AVATAR_OUTER / 2, padding: ptCardGeometry.avatarRing, backgroundColor: tokens.accent }}>
            <View style={{ flex: 1, borderRadius: AVATAR_OUTER / 2, borderWidth: 3, borderColor: tokens.surface, overflow: "hidden" }}>
              <Avatar uri={model.photoUrl} name={model.name} size={ptCardGeometry.avatar} />
            </View>
          </View>
          {model.compatibility != null ? (
            <View style={{ marginTop: 10 }}>
              <CompatibilityRing percent={model.compatibility} tokens={tokens} revealed={revealed} reduceMotion={reduceMotion} />
            </View>
          ) : null}
        </View>

        <View style={{ gap: 12, marginTop: model.compatibility != null ? 2 : 10, flexGrow: 1 }}>
          <View style={{ gap: 3 }}>
            <Text style={{ color: tokens.ink }} className="font-display text-lg" numberOfLines={2}>
              {model.name}
            </Text>
            {model.locationLabel ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                <MapPin size={13} color={tokens.ink3} />
                <Text style={{ flex: 1, flexShrink: 1, paddingRight: 4, color: tokens.ink3 }} className="font-body-semibold text-xs" numberOfLines={2} ellipsizeMode="tail">
                  {model.locationLabel}
                </Text>
              </View>
            ) : null}
            {model.synthetic ? (
              <Text style={{ color: tokens.warn }} className="font-body-semibold text-xs">
                {PT_SYNTHETIC_LABEL}
              </Text>
            ) : null}
          </View>

          {model.stats.length > 0 ? (
            <View style={{ flexDirection: "row", flexWrap: "wrap", columnGap: 22, rowGap: 8 }}>
              {model.stats.map((s, i) => (
                <View key={s.key} style={{ gap: 1 }}>
                  <RollingText
                    prefix={s.prefix}
                    value={s.value}
                    suffix={s.suffix}
                    roll={s.roll}
                    fontSize={ptCardGeometry.statFont}
                    color={tokens.ink}
                    mutedColor={s.key === "rating" ? tokens.warn : tokens.ink2}
                    revealed={revealed}
                    reduceMotion={reduceMotion}
                    label={s.a11y}
                    startDelay={i * 80}
                  />
                  <Text style={{ color: tokens.ink3 }} className="font-body-semibold text-[11px]" accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
                    {s.caption}
                  </Text>
                </View>
              ))}
            </View>
          ) : null}

          {model.specialties.length > 0 ? (
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              {model.specialties.map((s, i) => (
                <View key={`${s}-${i}`} style={{ borderRadius: 999, backgroundColor: tokens.accentSoft, paddingHorizontal: 10, paddingVertical: 3 }}>
                  <Text style={{ color: tokens.accent }} className="font-body-semibold text-[11.5px]">
                    {s}
                  </Text>
                </View>
              ))}
            </View>
          ) : null}

          {model.days ? (
            <View style={{ gap: 5 }} accessible accessibilityLabel={`Lịch rảnh: ${model.days.filter((d) => d.on).map((d) => d.label).join(", ")}`}>
              <Text style={{ color: tokens.ink3 }} className="font-body-semibold text-[11px]" accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
                Lịch rảnh trong tuần
              </Text>
              <View style={{ flexDirection: "row", gap: 4 }} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
                {model.days.map((d) => (
                  <View
                    key={d.day}
                    style={{ flex: 1, height: 26, alignItems: "center", justifyContent: "center", borderRadius: 999, backgroundColor: d.on ? tokens.accentSoft : tokens.surface2, opacity: d.on ? 1 : 0.55 }}
                  >
                    <Text style={{ color: d.on ? tokens.accent : tokens.ink3 }} className="font-body-semibold text-[11px]">
                      {d.label}
                    </Text>
                  </View>
                ))}
              </View>
            </View>
          ) : null}

          {model.packages.length > 0 ? (
            <View style={{ gap: 6 }}>
              <Text style={{ color: tokens.ink3 }} className="font-body-semibold text-[11px]">
                Gói dịch vụ
              </Text>
              <View style={{ borderRadius: 14, backgroundColor: tokens.surface2, paddingHorizontal: 12, paddingVertical: 4 }}>
                {model.packages.map((p, i) => (
                  <View
                    key={`${p.id}-${i}`}
                    style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 8, borderTopWidth: i === 0 ? 0 : 1, borderTopColor: tokens.line }}
                  >
                    <View style={{ flex: 1 }}>
                      <Text style={{ color: tokens.ink }} className="font-body-semibold text-[13px]" numberOfLines={1}>
                        {p.name}
                      </Text>
                      {p.meta ? (
                        <Text style={{ color: tokens.ink3 }} className="font-body text-[11.5px]">
                          {p.meta}
                        </Text>
                      ) : null}
                    </View>
                    <Text style={{ color: tokens.accent }} className="font-display text-[13px]">
                      {p.priceLabel}
                    </Text>
                  </View>
                ))}
              </View>
              {model.hiddenPackageCount > 0 ? (
                <Text style={{ color: tokens.ink3 }} className="font-body text-[11.5px]">
                  {`+${model.hiddenPackageCount} gói khác trên trang PT`}
                </Text>
              ) : null}
            </View>
          ) : null}

          {model.hasEvidence ? (
            <EvidenceAccordion title="Lý do và bằng chứng" tokens={tokens} reduceMotion={reduceMotion}>
              {ev.why.map((w, i) => (
                <Line key={`w${i}`} tokens={tokens}>{`• ${w}`}</Line>
              ))}
              {ev.uncertainty.length > 0 ? (
                <View style={{ marginTop: 4, borderRadius: 12, backgroundColor: tokens.page, padding: 8 }}>
                  <Line tokens={tokens} strong>
                    Lưu ý:
                  </Line>
                  {ev.uncertainty.map((u, i) => (
                    <Line key={`u${i}`} tokens={tokens}>{`• ${u}`}</Line>
                  ))}
                </View>
              ) : null}
              {ev.history.length > 0 ? (
                <View style={{ marginTop: 4 }}>
                  {ev.history.map((h, i) => (
                    <Line key={`h${i}`} tokens={tokens}>{h}</Line>
                  ))}
                </View>
              ) : null}
              {ev.certificates.map((cert, i) => (
                <Line key={`c${i}`} tokens={tokens}>{cert}</Line>
              ))}
            </EvidenceAccordion>
          ) : null}

          <View style={{ flexGrow: 1 }} />

          {model.showAction ? (
            <View style={{ gap: 8 }}>
              <Text style={{ color: tokens.ink3 }} className="font-body text-xs leading-5">
                {PT_ACTION_HINT}
              </Text>
              <Button size="sm" full onPress={() => onOpenProfile(model.id)}>
                {PT_ACTION_LABEL}
              </Button>
            </View>
          ) : null}
        </View>
      </View>
    </View>
  );
}
