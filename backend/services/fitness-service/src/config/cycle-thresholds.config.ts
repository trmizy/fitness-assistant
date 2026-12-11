/**
 * Mọi ngưỡng số của cảnh báo rolling trong training cycle và bước phân loại sơ
 * bộ cuối cycle đều đặt ở đây — không hard-code ngưỡng trong logic service.
 * Mọi giá trị đều ghi đè được bằng biến môi trường để coach/admin chỉnh hành
 * vi mà không cần sửa code; mặc định khớp bảng ngưỡng trong spec.
 */
function num(envVar: string, fallback: number): number {
  const raw = process.env[envVar];
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export const cycleThresholds = {
  // Luật cảnh báo sớm (đánh giá khi có InBody mới / cuối tuần)
  alerts: {
    bulkWeightLossConsecutiveEntries: num("CYCLE_ALERT_BULK_WEIGHT_LOSS_STREAK", 2),
    cutStalledWeeks: num("CYCLE_ALERT_CUT_STALLED_WEEKS", 3),
    fatigueRpeIncreaseWeeks: num("CYCLE_ALERT_FATIGUE_RPE_WEEKS", 3),
    lowAdherencePctAtWeek2: num("CYCLE_ALERT_LOW_ADHERENCE_PCT", 60),
  },

  // Phân loại sơ bộ tất định cuối cycle (progressSignals)
  classification: {
    // Delta khối cơ xương (kg) trong cycle — mục tiêu MUSCLE_GAIN: >= +0.3 kg là tiến bộ, <= -0.2 kg là suy giảm
    smmProgressingMinKg: num("CYCLE_SMM_PROGRESSING_MIN_KG", 0.3),
    smmDecliningMaxKg: num("CYCLE_SMM_DECLINING_MAX_KG", -0.2),

    // Delta % mỡ cơ thể trong cycle — mục tiêu WEIGHT_LOSS: <= -0.8 điểm % là tiến bộ, >= +0.3 điểm % là suy giảm
    pbfProgressingMaxPct: num("CYCLE_PBF_PROGRESSING_MAX_PCT", -0.8),
    pbfDecliningMinPct: num("CYCLE_PBF_DECLINING_MIN_PCT", 0.3),

    // Khi tăng cân (bulk), tỉ lệ cân nặng tăng được phép là mỡ trước khi bị
    // gắn cờ là quá mức (so với tăng khối nạc): trên 0.6 là cảnh báo, dưới 0.4 là ổn
    bulkFatGainWarnFraction: num("CYCLE_BULK_FAT_GAIN_WARN_FRACTION", 0.6),
    bulkFatGainOkFraction: num("CYCLE_BULK_FAT_GAIN_OK_FRACTION", 0.4),

    // Thay đổi volume tập: tuần cuối so với tuần đầu của cycle (%) — >= +5% là tiến bộ, <= -5% là suy giảm
    volumeProgressingMinPct: num("CYCLE_VOLUME_PROGRESSING_MIN_PCT", 5),
    volumeDecliningMaxPct: num("CYCLE_VOLUME_DECLINING_MAX_PCT", -5),

    // Adherence (số buổi hoàn thành / số buổi kế hoạch), %: >= 80 là tiến bộ, <= 60 là suy giảm
    adherenceProgressingMinPct: num("CYCLE_ADHERENCE_PROGRESSING_MIN_PCT", 80),
    adherenceDecliningMaxPct: num("CYCLE_ADHERENCE_DECLINING_MAX_PCT", 60),

    // Số điểm dữ liệu volume theo tuần của một nhóm cơ phải nằm dưới trung vị
    // của cycle để gọi là nhóm cơ "tụt lại" (lagging)
    laggingMuscleGroupCount: num("CYCLE_LAGGING_MUSCLE_GROUP_COUNT", 2),
  },

  // InBodyDataQualityEvaluator — phát hiện giá trị ngoại lai/khoảng cách giữa
  // các lần đo. Là mặc định của sản phẩm phản ánh mức thay đổi sinh lý ngắn hạn
  // hợp lý, không phải chuẩn y khoa.
  inbodyQuality: {
    // Tốc độ đổi cân nặng vượt mức này (kg/ngày, trung bình trên khoảng cách
    // giữa hai lần đo) bị gắn cờ ngoại lai thay vì tin là thay đổi mỡ/cơ thật
    // (phần lớn các dao động như vậy là nước/thức ăn/mức hydrat hóa, không phải
    // thay đổi mô).
    maxPlausibleWeightChangeKgPerDay: num("CYCLE_INBODY_MAX_WEIGHT_KG_PER_DAY", 0.35),
    // % mỡ cơ thể đổi quá mức này giữa hai lần đo liên tiếp bị gắn cờ ngoại lai
    // (nhiễu thiết bị hoặc điều kiện đo không nhịn ăn/không nhất quán có khả
    // năng cao hơn nhiều so với thay đổi khối mỡ thật ở tốc độ này).
    maxPlausibleBodyFatPctChange: num("CYCLE_INBODY_MAX_BODYFAT_PCT_CHANGE", 3),
    // Hai lần đo gần nhau hơn mức này (ngày) thì quá sát để coi là điểm dữ liệu
    // xu hướng độc lập (không phải ngoại lai, chỉ là ít giá trị cho xu hướng).
    minMeaningfulIntervalDays: num("CYCLE_INBODY_MIN_INTERVAL_DAYS", 3),
  },

  // Adaptive Training Cycle Evaluation — ngưỡng cổng của CycleDecisionEngine
  // (6 trạng thái). Là mặc định của sản phẩm, không phải hằng số y khoa/khoa học
  // — chỉnh qua env theo triết lý coaching.
  // Cổng dữ liệu: cycle >= 28 ngày, >= 8 buổi hoàn thành, adherence >= 0.7,
  // >= 2 bản ghi InBody so sánh được; plateau xét trong cửa sổ 3 tuần; điểm đau
  // >= 7 là đau cao; độ tin cậy < 0.6 là thấp.
  assessment: {
    minimumCycleDays: num("CYCLE_ASSESSMENT_MIN_CYCLE_DAYS", 28),
    minimumCompletedSessions: num("CYCLE_ASSESSMENT_MIN_COMPLETED_SESSIONS", 8),
    minimumAdherenceRate: num("CYCLE_ASSESSMENT_MIN_ADHERENCE_RATE", 0.7),
    minimumComparableInBodyRecords: num("CYCLE_ASSESSMENT_MIN_COMPARABLE_INBODY", 2),
    plateauWindowWeeks: num("CYCLE_ASSESSMENT_PLATEAU_WINDOW_WEEKS", 3),
    highPainScore: num("CYCLE_ASSESSMENT_HIGH_PAIN_SCORE", 7),
    lowConfidenceThreshold: num("CYCLE_ASSESSMENT_LOW_CONFIDENCE_THRESHOLD", 0.6),

    // Tinh chỉnh theo trình độ của Decision Engine (docs/USER_LEVEL_PERSONALIZATION_PLAN.md).
    // Người mới hiếm khi tích lũy đủ mệt mỏi tập luyện thật để cần deload trong
    // khối đầu — đòi mức mệt mỏi cao hơn/hồi phục thấp hơn mới kích hoạt DELOAD.
    // Người tập nâng cao/chuyên nghiệp tập gần với khả năng thật nên cùng engine
    // phải phản ứng sớm hơn với mệt mỏi/hồi phục kém (§C, §D). Điểm mệt mỏi >= ngưỡng
    // high là mệt cao; điểm hồi phục <= ngưỡng low là hồi phục thấp (thang 0-1).
    highFatigueScoreDefault: num("CYCLE_ASSESSMENT_HIGH_FATIGUE_DEFAULT", 0.7),
    highFatigueScoreBeginner: num("CYCLE_ASSESSMENT_HIGH_FATIGUE_BEGINNER", 0.85),
    highFatigueScoreAdvanced: num("CYCLE_ASSESSMENT_HIGH_FATIGUE_ADVANCED", 0.6),
    lowRecoveryScoreDefault: num("CYCLE_ASSESSMENT_LOW_RECOVERY_DEFAULT", 0.35),
    lowRecoveryScoreBeginner: num("CYCLE_ASSESSMENT_LOW_RECOVERY_BEGINNER", 0.25),
    lowRecoveryScoreAdvanced: num("CYCLE_ASSESSMENT_LOW_RECOVERY_ADVANCED", 0.45),
    // Ngưỡng PROGRESS: vận động viên thi đấu/chuyên nghiệp (ADVANCED + competesInSport)
    // trả giá thật cao hơn cho một lời khuyên "sẵn sàng đẩy thêm" sai (chuẩn bị thi
    // đấu), nên đòi điểm tổng hợp mạnh hơn mới đề xuất tăng tiến so với người tập
    // giải trí (§D). Mặc định 0.35, chuyên nghiệp 0.5.
    progressScoreThresholdDefault: num("CYCLE_ASSESSMENT_PROGRESS_SCORE_DEFAULT", 0.35),
    progressScoreThresholdProfessional: num("CYCLE_ASSESSMENT_PROGRESS_SCORE_PROFESSIONAL", 0.5),
    // Vận động viên chuyên nghiệp (ADVANCED + competesInSport) có thêm một cổng
    // INSUFFICIENT_DATA chặt hơn ngoài các cổng chung — theo design doc, một kết
    // luận định lượng thiếu tự tin gây tốn kém hơn cho nhóm này (ảnh hưởng chuẩn
    // bị thi đấu), nên điểm chất lượng dữ liệu tầm trung đủ cho người tập nâng cao
    // giải trí vẫn không đủ ở đây.
    professionalMinimumDataQualityScore: num("CYCLE_ASSESSMENT_PROFESSIONAL_MIN_DATA_QUALITY", 0.65),
  },

  // Phase 5 của docs/SESSION_FEEDBACK_AND_PT_PLAN_AUDIT.md — feedback buổi tập
  // (CycleFeedbackSummary + diễn giải AI) được phép ảnh hưởng tới output của
  // Decision Engine đến đâu. Feedback là một TÍN HIỆU, không bao giờ là quyết
  // định độc lập — xem applyFeedbackInfluence trong cycle-decision.engine.ts.
  feedback: {
    // Dưới mức dataQualityScore của feedback này (cycle-feedback-aggregator.ts)
    // thì feedback không đủ tin cậy để làm đổi quyết định — khớp "thiếu
    // feedback => không đổi mạnh" của spec.
    minimumDataQualityScore: num("CYCLE_FEEDBACK_MIN_DATA_QUALITY", 0.34),
    // Vận động viên chuyên nghiệp/thi đấu cần feedback có chất lượng dữ liệu cao hơn
    // mới được ảnh hưởng gì, cùng lý do với professionalMinimumDataQualityScore
    // phía metrics ở trên.
    professionalMinimumDataQualityScore: num("CYCLE_FEEDBACK_PROFESSIONAL_MIN_DATA_QUALITY", 0.6),
    // Tỉ lệ các buổi đã gửi feedback được đánh dấu too_hard/too_easy cần có (0.4 = 40%)
    // trước khi phàn nàn đó được coi là một xu hướng thật chứ không phải một buổi
    // ngoại lệ.
    tooHardMajorityFraction: num("CYCLE_FEEDBACK_TOO_HARD_MAJORITY_FRACTION", 0.4),
    tooEasyMajorityFraction: num("CYCLE_FEEDBACK_TOO_EASY_MAJORITY_FRACTION", 0.4),
    // Người mới được cộng thêm biên adherence trên minimumAdherenceRate cơ sở
    // trước khi feedback "too easy" được phép đẩy quyết định lên PROGRESS — khớp
    // triết lý thận trọng với người mới sẵn có của engine cho luật PROGRESS chỉ
    // dựa trên metrics.
    beginnerProgressExtraAdherence: num("CYCLE_FEEDBACK_BEGINNER_PROGRESS_EXTRA_ADHERENCE", 0.1),
  },

  // Refactor dinh dưỡng thích ứng dựa trên bằng chứng / hồ sơ cơ thể thời gian
  // thực, spec §8/§26 — xu hướng cân nặng rolling dùng cho suy luận thích ứng
  // thay vì phản ứng theo cân nặng của một ngày riêng lẻ. Đây là heuristic kỹ
  // thuật (một cửa sổ làm mượt), không phải hằng số khoa học — xem ENERGY-001
  // trong docs/research/fitness-nutrition-evidence.md: phản ứng cân nặng với thay
  // đổi lượng ăn không tuyến tính hoàn hảo từng ngày, nên một lần đo nhiễu không
  // bao giờ được tự mình làm đổi kế hoạch.
  weightTrend: {
    // Ít lần đo hơn mức này trong cửa sổ => độ tin cậy xu hướng là LOW bất kể số
    // trông ra sao — chưa đủ dữ liệu để làm mượt nhiễu từng ngày (nước, giờ ăn,
    // điều kiện đo).
    minWeightSamples: num("WEIGHT_TREND_MIN_SAMPLES", 4),
    // Chỉ các lần đo trong vòng số ngày này tính từ "bây giờ" mới thuộc cửa sổ
    // xu hướng hiện tại.
    trendWindowDays: num("WEIGHT_TREND_WINDOW_DAYS", 14),
    // Từ số mẫu này trở lên (vẫn trong cửa sổ) độ tin cậy là HIGH thay vì
    // MEDIUM.
    highConfidenceSamples: num("WEIGHT_TREND_HIGH_CONFIDENCE_SAMPLES", 7),
  },

  // Phase 2 — Adaptive Nutrition Decision Engine (nutrition-decision.engine.ts).
  // Mọi giá trị số ở đây là PRODUCT_HEURISTIC (mặc định kỹ thuật/sản phẩm), không
  // phải con số một bài báo cụ thể đưa ra — xem mục "Product heuristics" của
  // docs/research/fitness-nutrition-evidence.md. Bài báo chỉ định HƯỚNG của một
  // luật (vd "đừng hành động theo một lần đo", "giảm cân từ từ có thể giữ khối
  // nạc"); chúng không quy định "cắt đúng 150 kcal", nên con số đó nằm ở đây, chỉnh
  // được qua env, và không bao giờ được nói với người dùng như một con số khoa học.
  nutritionAdaptive: {
    // Một đề xuất điều chỉnh calo đổi đơn đang áp dụng đúng số kcal/ngày này cho
    // mỗi bước — cố ý nhỏ để một lần điều chỉnh không gây sốc; chênh lệch kéo dài
    // lớn hơn sẽ được bắt ở lần đánh giá lại của cửa sổ sau thay vì một bước nhảy
    // lớn. Mỗi lần đổi bị kẹp trong [100, 300] kcal/ngày.
    calorieAdjustmentStepKcal: num("NUTRITION_ADAPTIVE_CALORIE_STEP_KCAL", 150),
    minCalorieAdjustmentKcal: num("NUTRITION_ADAPTIVE_MIN_CALORIE_ADJUSTMENT_KCAL", 100),
    maxCalorieAdjustmentKcal: num("NUTRITION_ADAPTIVE_MAX_CALORIE_ADJUSTMENT_KCAL", 300),
    // Không bao giờ đề xuất đơn thấp hơn sàn này bất kể mục tiêu/xu hướng — chỉ là
    // rào chắn an toàn cơ bản, không phải mức tối thiểu lâm sàng (1200 kcal).
    minPrescriptionCalories: num("NUTRITION_ADAPTIVE_MIN_PRESCRIPTION_KCAL", 1200),

    // Tỉ lệ tuân thủ dinh dưỡng tối thiểu (0.7 = 70%) cần có trước khi
    // PROPOSE_ADJUSTMENT được phép kích hoạt — dưới mức này engine giữ nguyên
    // kế hoạch (KEEP_PLAN) vì chưa biết người dùng có thật sự ăn theo đơn hay không.
    // Cùng ngưỡng cũng là tỉ lệ ngày có log tối thiểu khi chấm chất lượng cửa sổ dữ liệu
    // (nutrition-analytics-window.service.ts). Độ dài cửa sổ xu hướng lệch mục tiêu thì
    // lấy từ assessment.plateauWindowWeeks, không phải từ giá trị này.
    minAdherenceForAdjustment: num("NUTRITION_ADAPTIVE_MIN_ADHERENCE_FOR_ADJUSTMENT", 0.7),

    // Dải tốc độ giảm cân, tính theo % cân nặng mỗi tuần (chậm 0.3%, nhanh
    // 1.0%) — dựa trên Garthe et al. 2011 (FATLOSS-001: ~0.7%/tuần so với
    // ~1.4%/tuần ở vận động viên ưu tú; nhóm chậm hơn làm tốt hơn) nhưng khái quát
    // hóa thành dải tham chiếu mặc định của SẢN PHẨM cho tập người dùng rộng hơn
    // của app (không phải vận động viên ưu tú), không sao chép con số của nghiên cứu đó.
    weightLossPaceSlowPctPerWeek: num("NUTRITION_ADAPTIVE_WEIGHT_LOSS_PACE_SLOW_PCT", 0.3),
    weightLossPaceFastPctPerWeek: num("NUTRITION_ADAPTIVE_WEIGHT_LOSS_PACE_FAST_PCT", 1.0),

    // Dải dung sai "đủ ổn định" cho duy trì/recomposition, kg/tuần.
    maintenanceToleranceKgPerWeek: num("NUTRITION_ADAPTIVE_MAINTENANCE_TOLERANCE_KG", 0.25),

    // Sàn/trần protein, g/kg cân nặng/ngày — NUTRITION-001 (Jäger et al. 2017,
    // ISSN position stand): 1.4-2.0 g/kg/ngày là khoảng được bằng chứng ủng hộ cho
    // người trưởng thành khỏe mạnh có tập luyện. Một đề xuất đổi calo không bao giờ
    // được lặng lẽ kéo protein xuống dưới sàn này.
    proteinFloorGPerKg: num("NUTRITION_ADAPTIVE_PROTEIN_FLOOR_G_PER_KG", 1.4),
    proteinCeilingGPerKg: num("NUTRITION_ADAPTIVE_PROTEIN_CEILING_G_PER_KG", 2.0),

    // Mô hình diet break / giai đoạn duy trì (2026-09-07). Có nghiên cứu nhưng là
    // PRODUCT_HEURISTIC, không sao chép trực tiếp giao thức của một nghiên cứu —
    // chưa có mục có thể trích dẫn thật trong data/processed/evidence/ (đã kiểm;
    // các kết quả gần nhất, ACSM 2016 / IOC RED-S 2023, là hướng dẫn năng lượng
    // khả dụng cho vận động viên chứ không phải nhịp diet break cho dân số chung,
    // nên không được trích ở đây như thể chúng ủng hộ riêng các con số này).
    //
    // Nghiên cứu thật làm nền là Byrne et al. 2017 (nghiên cứu MATADOR, Int J
    // Obes) — các khối 2 tuần hạn chế năng lượng xen kẽ khối 2 tuần cân bằng năng
    // lượng ("metabolic rest periods") cho mức giảm mỡ LỚN hơn, ít giảm năng lượng
    // tiêu hao khi nghỉ hơn và giữ cân tốt hơn sau 6 tháng so với hạn chế liên tục,
    // trong giao thức nghiên cứu có giám sát trên nam giới béo phì. Nhịp 2 tuần
    // bật/2 tuần tắt đó quá mạnh/không thực tế để áp thẳng cho một app tiêu dùng
    // không có giám sát lâm sàng — hướng dẫn coaching thực tế chung (nhiều nguồn,
    // không phải một RCT) hội tụ về: nên gợi ý nghỉ sau khoảng 8-12 tuần ăn kiêng
    // liên tục, và nghỉ kéo dài 1-2 tuần ở calo duy trì. App này dùng giá trị giữa
    // của mỗi khoảng.
    //
    // Số tuần liên tục ở mức thâm hụt WEIGHT_LOSS đang hoạt động (xuyên qua các
    // cycle, tính từ đầu chuỗi các cycle mục tiêu WEIGHT_LOSS chưa bị ngắt hoặc từ
    // lần diet break gần nhất, lấy mốc nào gần hơn) trước khi đề xuất một đợt nghỉ
    // (mặc định 10 tuần).
    dietBreakThresholdWeeks: num("NUTRITION_ADAPTIVE_DIET_BREAK_THRESHOLD_WEEKS", 10),
    // Số tuần mà ghi chú đề xuất nghỉ gợi ý ở lại calo duy trì (mặc định 2) —
    // chỉ là mặc định cho thông điệp; engine không cần tự ép ngày kết thúc (lần
    // đánh giá cycle bình thường kế tiếp, vài tuần sau, sẽ tự đánh giá lại từ bộ
    // đếm đã đặt lại vì goal diet break trở thành mốc tham chiếu mới).
    dietBreakDurationWeeks: num("NUTRITION_ADAPTIVE_DIET_BREAK_DURATION_WEEKS", 2),
  },

  // AI Nutrition Cycle Engine (spec §4/§5) — phép tính tất định MỘT LẦN tạo
  // NutritionGoal đầu tiên của người dùng ngay sau onboarding, khi chưa có dữ liệu
  // xu hướng cân nặng để chạy nutritionAdaptive. Mọi con số ở đây là
  // PRODUCT_HEURISTIC (xem comment của nutritionAdaptive ở trên) — chỉ phương
  // trình Mifflin-St Jeor (mifflin-1990-original-equation) là phần duy nhất của
  // khối này có một bài báo cụ thể đứng sau; các % thâm hụt/thặng dư và bảng
  // protein theo trình độ là mặc định của sản phẩm, chỉnh qua env, không bao giờ
  // được nói với người dùng như hằng số khoa học. Cố ý nhân bản (không import) từ
  // nutrition_calculator.ts của ai-service — fitness-service phải tạo được đơn thật
  // cả khi ai-service/LLM không khả dụng (quy tắc fallback spec §LI), nên không được
  // phụ thuộc code của ai-service.
  nutritionBootstrap: {
    // Hệ số hoạt động áp lên BMR để ra TDEE (Mifflin-St Jeor) — cùng các mức với
    // UserProfile.ActivityLevel (user-service), nhân bản thành số thường vì enum
    // Prisma không đi qua ranh giới service. 1.2 ít vận động ... 1.9 cực kỳ năng động.
    activityMultiplier: {
      SEDENTARY: num("NUTRITION_BOOTSTRAP_ACTIVITY_SEDENTARY", 1.2),
      LIGHTLY_ACTIVE: num("NUTRITION_BOOTSTRAP_ACTIVITY_LIGHT", 1.375),
      MODERATELY_ACTIVE: num("NUTRITION_BOOTSTRAP_ACTIVITY_MODERATE", 1.55),
      VERY_ACTIVE: num("NUTRITION_BOOTSTRAP_ACTIVITY_VERY", 1.725),
      EXTREMELY_ACTIVE: num("NUTRITION_BOOTSTRAP_ACTIVITY_EXTREME", 1.9),
    },
    // Thâm hụt cho WEIGHT_LOSS, thặng dư cho MUSCLE_GAIN, tính theo tỉ lệ của
    // TDEE (vd 0.15 = 15%) — cố ý khiêm tốn (cycle "Foundation", spec §5: mục tiêu
    // của cycle ĐẦU TIÊN không bao giờ giống cân nặng mục tiêu dài hạn). Giá trị
    // khớp đúng FAT_LOSS_DEFICIT_PCT / MUSCLE_GAIN_SURPLUS_PCT trong
    // nutrition_calculator.ts của ai-service (cùng khoảng có trích dẫn tài liệu —
    // xem comment của file đó) để đơn tất định lúc khởi tạo và ước lượng tức thời
    // của AI chat không bao giờ mâu thuẫn với cùng một hồ sơ. Người mới được phép
    // thâm hụt lớn hơn / thặng dư nhỏ hơn người trung cấp/nâng cao (còn nhiều dư
    // địa để giảm, nhưng cần tiết chế hơn khi đã tập lâu) theo cùng nguồn đó.
    deficitFractionByExperience: {
      BEGINNER: num("NUTRITION_BOOTSTRAP_DEFICIT_BEGINNER", 0.15),
      INTERMEDIATE: num("NUTRITION_BOOTSTRAP_DEFICIT_INTERMEDIATE", 0.12),
      ADVANCED: num("NUTRITION_BOOTSTRAP_DEFICIT_ADVANCED", 0.1),
    },
    surplusFractionByExperience: {
      BEGINNER: num("NUTRITION_BOOTSTRAP_SURPLUS_BEGINNER", 0.12),
      INTERMEDIATE: num("NUTRITION_BOOTSTRAP_SURPLUS_INTERMEDIATE", 0.08),
      ADVANCED: num("NUTRITION_BOOTSTRAP_SURPLUS_ADVANCED", 0.05),
    },
    // Mục tiêu protein, g/kg cân nặng/ngày, theo trình độ — cùng giá trị với
    // EXPERIENCE_PROTEIN_MULTIPLIER của ai-service, nằm trong khoảng chung 1.4-2.0
    // g/kg của NUTRITION-001 (issn-protein-2017) mà engine thích ứng cũng áp làm
    // sàn/trần. Áp cho WEIGHT_LOSS/MUSCLE_GAIN; MAINTENANCE/ATHLETIC_PERFORMANCE
    // dùng một mức phẳng thấp hơn chút (không có tài liệu phân theo trình độ nào
    // được dẫn cho hai mục tiêu này).
    proteinGPerKgByExperience: {
      BEGINNER: num("NUTRITION_BOOTSTRAP_PROTEIN_BEGINNER", 1.7),
      INTERMEDIATE: num("NUTRITION_BOOTSTRAP_PROTEIN_INTERMEDIATE", 1.9),
      ADVANCED: num("NUTRITION_BOOTSTRAP_PROTEIN_ADVANCED", 2.0),
    },
    proteinGPerKgMaintenance: num("NUTRITION_BOOTSTRAP_PROTEIN_MAINTENANCE", 1.6),
    // RECOMPOSITION (giảm mỡ + tăng cơ, chủ sản phẩm duyệt 11/12): ăn thiếu nhẹ ~10% so với mức duy trì và đạm cao,
    // ở đầu trên của khoảng 1.4-2.0 g/kg (issn-protein-2017). PRODUCT_HEURISTIC, chỉnh được qua env.
    deficitFractionRecomposition: num("NUTRITION_BOOTSTRAP_DEFICIT_RECOMPOSITION", 0.1),
    proteinGPerKgRecomposition: num("NUTRITION_BOOTSTRAP_PROTEIN_RECOMPOSITION", 2.0),
    // Sàn chất béo ăn vào, g/kg cân nặng/ngày — dưới mức này, lượng acid béo thiết
    // yếu và vitamin tan trong dầu trở thành mối lo thật dù ngân sách calo còn bao
    // nhiêu chỗ (iom-amdr-macronutrients).
    fatFloorGPerKg: num("NUTRITION_BOOTSTRAP_FAT_FLOOR_G_PER_KG", 0.6),
    // Hướng dẫn nước, ml/kg cân nặng/ngày — con số lập kế hoạch chung đơn giản, được
    // trích dẫn rộng rãi (nata-fluid-replacement-2017), không phải tính theo tốc độ
    // ra mồ hôi riêng từng người.
    waterMlPerKg: num("NUTRITION_BOOTSTRAP_WATER_ML_PER_KG", 35),
    // Độ dài mặc định của cycle đầu, tính theo ngày — "Fat Loss / Muscle Gain
    // Foundation" (spec §V/§XXXIX); đủ dài để thu được xu hướng cân nặng có ý
    // nghĩa (>= assessment.plateauWindowWeeks) trước bất kỳ lần review nào.
    defaultCycleDurationDays: num("NUTRITION_BOOTSTRAP_CYCLE_DURATION_DAYS", 28),
  },
} as const;
