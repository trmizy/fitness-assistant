import { logger } from "@gym-coach/shared";
import { llmService } from "../services/llm.service";
import { getVectorStore } from "../vector-store/provider";
import type { RetrievalDocument, RetrievalResult } from "./types";
import { retrieveV2 } from "./retrieval-v2";
import { rankChatDocuments } from "./retrieval_ranking";

// Truy hồi RAG cho chat (đường V1 là đường chạy thật; V2 chỉ bật khi RAG_RETRIEVAL_V2=on).
// Chat được dùng dữ liệu bài tập ngữ nghĩa. Sinh AI Plan thì KHÔNG được dùng collection
// "exercises" của vector store để chọn bài tập: bài tập chỉ lấy từ danh mục DB của
// fitness-service, còn RAG chỉ được dùng để lấy bằng chứng (fitness_evidence).
const CHAT_COLLECTIONS = [
  "exercises",
  "fitness_knowledge",
  "fitness_faq",
  "fitness_evidence",
] as const;
const PLAN_EVIDENCE_COLLECTIONS = ["fitness_evidence"] as const;
export const RETRIEVER_COLLECTION_SCOPES = {
  chat: CHAT_COLLECTIONS,
  planEvidence: PLAN_EVIDENCE_COLLECTIONS,
} as const;
/** Điểm tiêm phụ thuộc (test / đánh giá offline dùng embedder chạy CPU); mặc định production là llmService dùng chung. */
export const retrieverDeps = {
  embed: (text: string, opts?: Parameters<typeof llmService.generateEmbedding>[1]) => llmService.generateEmbedding(text, opts),
};
// MIN_SCORE: điểm tương đồng tối thiểu để một kết quả được giữ lại; TOP_K: số tài liệu tối đa trả về cho prompt.
// Timeout nhúng vector mặc định 8000ms: nhúng quá chậm thì bỏ biến thể truy vấn đó thay vì treo cả lượt chat.
const MIN_SCORE = Number(process.env.RAG_MIN_SCORE || "0.35");
const TOP_K = Number(process.env.RAG_TOP_K || "5");
const DEBUG_RAG = process.env.DEBUG_RAG === "true";
const RAG_EMBEDDING_TIMEOUT_MS = Number(
  process.env.RAG_EMBEDDING_TIMEOUT_MS ||
    process.env.EMBEDDING_TIMEOUT_MS ||
    "8000",
);
// Số ký tự tối đa của trường instructions - hướng dẫn dài làm phình prompt mà không giúp LLM thêm gì
const INSTRUCTION_MAX_CHARS = 120;

// Bản xem trước truy vấn cho log debug: che email và dãy số dài (>= 8 chữ số) rồi cắt 140 ký tự. Chỉ dùng cho log, không ảnh hưởng truy vấn thật.
function safeQueryPreview(query: string): string {
  return query
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[email]")
    .replace(/\b\d{8,}\b/g, "[number]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 140);
}

function debugRag(event: string, data: Record<string, unknown>): void {
  if (!DEBUG_RAG) return;
  logger.debug(data, event);
}

function readPayloadString(
  payload: Record<string, unknown>,
  keys: string[],
  fallback = "",
): string {
  for (const key of keys) {
    const value = payload[key];
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number" && Number.isFinite(value))
      return String(value);
  }
  return fallback;
}

function readPayloadUrl(payload: Record<string, unknown>): string | null {
  const value = readPayloadString(payload, ["source_url", "url", "base_url"]);
  return /^https?:\/\//i.test(value) ? value : null;
}

function foldVietnameseForQuery(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[đĐ]/g, "d");
}

// Các giá trị equipment cần máy/tạ tự do chỉ có ở phòng gym, lấy từ payload thật của
// collection `exercises` (đã xác nhận bằng scroll trực tiếp - collection này có bộ từ vựng
// equipment riêng, khác enum DB của fitness-service dùng khi sinh plan). Khi câu hỏi chat
// cho thấy "tập ở nhà / không dụng cụ", các giá trị này bị loại bằng filter của vector store
// để RAG không đưa bài tạ đòn/máy ra làm câu trả lời.
const GYM_ONLY_EQUIPMENT = [
  "Barbell",
  "Cable Machine",
  "Machine",
  "Smith Machine",
  "Sled",
  "Treadmill",
];

// Nhận diện câu hỏi tập ở nhà/không dụng cụ bằng regex trên văn bản đã bỏ dấu tiếng Việt.
export function detectHomeOnlyConstraint(question: string): boolean {
  const q = foldVietnameseForQuery(question);
  return /(tap o nha|tai nha|khong co ta|khong co dung cu|khong dung cu|home workout|no equipment|bodyweight only|without equipment)/i.test(
    q,
  );
}

// Mở rộng truy vấn bằng luật (không dùng LLM): với từng chủ đề nhận ra (giảm mỡ, tăng cơ, chấn thương, dụng cụ, thành phần cơ thể,
// nhóm cơ...) thêm một biến thể có từ khoá tiếng Anh vì dữ liệu bằng chứng chủ yếu là tiếng Anh. Câu gốc luôn được giữ.
function expandQueries(question: string): string[] {
  const variants = new Set<string>([question]);
  const q = foldVietnameseForQuery(question);

  if (/(fat loss|giam mo|siet mo|giam can)/i.test(q)) {
    variants.add(`${question} calorie deficit high protein`);
  }
  if (/(muscle gain|tang co|hypertrophy|bulk)/i.test(q)) {
    variants.add(`${question} progressive overload hypertrophy`);
  }
  if (/(injury|pain|chan thuong|dau goi|dau lung)/i.test(q)) {
    variants.add(`${question} safe alternative low impact`);
  }
  if (/(equipment|dung cu|home|tai nha)/i.test(q)) {
    variants.add(`${question} bodyweight dumbbell resistance band`);
  }
  // Body composition evidence queries
  if (/(body fat|mo co the|beo phi|bodyfat|inbody|bia)/i.test(q)) {
    variants.add(
      `${question} body fat percentage BMI body composition assessment`,
    );
  }
  if (/(bmi|can nang|weight)/i.test(q)) {
    variants.add(`${question} BMI body weight body composition interpretation`);
  }
  if (/(protein|dam|macros)/i.test(q)) {
    variants.add(`${question} protein intake muscle resistance training g/kg`);
  }
  if (/(beginner|moi bat dau|nguoi moi)/i.test(q)) {
    variants.add(
      `${question} beginner progressive overload training volume frequency`,
    );
  }

  // Muscle group expansions for better English-centric embedding retrieval.
  if (/(nguc|chest)/i.test(q)) variants.add(`${question} chest pectorals`);
  if (/(lung|xo|back)/i.test(q)) variants.add(`${question} back lats`);
  if (/(vai|shoulder)/i.test(q)) variants.add(`${question} shoulders deltoids`);
  if (/(tay truoc|biceps)/i.test(q)) variants.add(`${question} biceps arms`);
  if (/(tay sau|triceps)/i.test(q)) variants.add(`${question} triceps arms`);
  if (/(mong|glutes)/i.test(q)) variants.add(`${question} glutes`);
  if (/(dui|chan|legs)/i.test(q))
    variants.add(`${question} legs quadriceps hamstrings`);
  if (/(bung|core)/i.test(q)) variants.add(`${question} abs core`);

  return Array.from(variants);
}
// Chuyển payload thô của từng collection thành RetrievalDocument (pageContent + metadata) để đưa vào prompt.
// Mỗi collection có schema payload riêng; collection lạ thì dump JSON và đánh dấu category "unknown".
export function retrievalDocumentFromPayload(
  collection: string,
  payload: Record<string, unknown>,
  score: number,
  id: string,
): RetrievalDocument {
  if (collection === "exercises") {
    const exerciseName = String(payload.exerciseName || "Unknown exercise");
    const typeOfActivity = String(payload.typeOfActivity || "unknown");
    const typeOfEquipment = String(payload.typeOfEquipment || "unknown");
    const bodyPart = String(payload.bodyPart || "unknown");
    const movementType = String(payload.type || "unknown");
    const muscles = String(payload.muscleGroupsActivated || "unknown");
    const rawInstructions = String(payload.instructions || "No instructions");
    const instructions =
      rawInstructions.length > INSTRUCTION_MAX_CHARS
        ? rawInstructions.slice(0, INSTRUCTION_MAX_CHARS) + "..."
        : rawInstructions;

    return {
      id: `${collection}_${id}`,
      pageContent: [
        `Exercise: ${exerciseName}`,
        `Equipment: ${typeOfEquipment} | Activity: ${typeOfActivity} | Body Part: ${bodyPart}`,
        `Movement: ${movementType} | Muscles: ${muscles}`,
        `Instructions: ${instructions}`,
      ].join("\n"),
      score,
      source: `${getVectorStore().provider}:${collection}`,
      category: "exercise_knowledge",
      metadata: {
        goal: movementType,
        level: "general",
        equipment: typeOfEquipment,
        source_file: "data/processed/rag/exercises.csv",
        chunk_id: id,
        body_part: bodyPart,
        type_of_activity: typeOfActivity,
      },
    };
  } else if (collection === "fitness_knowledge") {
    return {
      id: `${collection}_${id}`,
      pageContent: `Title: ${payload.titleVi}\nContent: ${payload.contentVi}`,
      score,
      source: `${getVectorStore().provider}:${collection}`,
      category: String(payload.category || "general"),
      metadata: {
        source_file: "data/catalog/rag/gym_rag_master_dataset.csv",
        chunk_id: id,
      },
    };
  } else if (collection === "fitness_faq") {
    return {
      id: `${collection}_${id}`,
      pageContent: `Q: ${payload.questionVi}\nA: ${payload.answerVi}`,
      score,
      source: `${getVectorStore().provider}:${collection}`,
      category: String(payload.category || "general"),
      metadata: { source_file: "data/catalog/qa/gym_faq_qa.csv", chunk_id: id },
    };
  }

  if (collection === "fitness_evidence") {
    const title = readPayloadString(payload, ["title"], "Untitled evidence");
    const sourceType = readPayloadString(
      payload,
      ["source_type", "sourceType"],
      "curated_summary",
    );
    const category = readPayloadString(
      payload,
      ["category", "topic"],
      "body_composition",
    ).toLowerCase();
    const evidenceLevel = readPayloadString(
      payload,
      ["evidence_level", "evidenceLevel"],
      "unknown",
    );
    const content = readPayloadString(payload, [
      "content",
      "text",
      "clean_text",
    ]);
    const sourceUrl = readPayloadUrl(payload);

    return {
      id: `${collection}_${id}`,
      pageContent: [
        `[${sourceType}] ${title}`,
        `Category: ${category} | Evidence level: ${evidenceLevel}`,
        content,
      ].join("\n"),
      score,
      source: `${getVectorStore().provider}:${collection}`,
      category,
      metadata: {
        title,
        source_url: sourceUrl,
        source_type: sourceType,
        evidence_level: evidenceLevel,
        category,
        topic: readPayloadString(payload, ["topic"], category.toUpperCase()),
        tags: Array.isArray(payload.tags) ? payload.tags : [],
        created_from: String(
          payload.created_from ?? "external_evidence_dataset",
        ),
        source_file: String(payload.source_file ?? "data/processed/evidence"),
        chunk_id: String(payload.chunk_id ?? id),
        extraction_method: String(
          payload.extraction_method ?? "knowledge_curated",
        ),
        document_id:
          payload.document_id != null ? String(payload.document_id) : null,
        source_name:
          payload.source_name != null ? String(payload.source_name) : null,
        source_tier: payload.source_tier,
        trust_score: payload.trust_score,
        quality_score: payload.quality_score,
        language: payload.language != null ? String(payload.language) : null,
        published_at:
          payload.published_at != null ? String(payload.published_at) : null,
      },
    };
  }

  return {
    id: `${collection}_${id}`,
    pageContent: JSON.stringify(payload),
    score,
    source: `${getVectorStore().provider}:${collection}`,
    category: "unknown",
    metadata: { source_file: "unknown", chunk_id: id },
  };
}

/** RAG_RETRIEVAL_V2=on bật truy hồi Phase 4.6. Đọc env ở mỗi lần gọi để test/eval bật tắt được. */
export function ragRetrievalV2Enabled(): boolean {
  return (process.env.RAG_RETRIEVAL_V2 ?? "off").toLowerCase() === "on";
}

// Cầu nối sang retrieval-v2: nếu số chiều vector của collection lệch với vector truy vấn (khác model embedding) thì trả rỗng cho collection đó.
async function retrieveForChatV2(question: string): Promise<RetrievalResult> {
  const store = getVectorStore();
  const out = await retrieveV2(question, {
    embed: (text) => retrieverDeps.embed(text, { timeoutMs: RAG_EMBEDDING_TIMEOUT_MS, inputType: "search_query" }),
    search: async (collection, vector, limit) => {
      const status = await store.getIndexStatus(collection, vector.length).catch(() => null);
      if (status?.kind === "mismatch") return [];
      return store.search(collection, { vector, limit });
    },
    toDoc: (collection, payload, score, id) => retrievalDocumentFromPayload(collection, payload, score, id),
  });
  debugRag("RAG v2 retrieval", { domains: out.trace.domains, ...out.trace.dropped, returned: out.trace.returned });
  const { trace: _trace, ...result } = out;
  return result;
}

// Gộp trùng theo id (giữ điểm cao nhất), sắp giảm dần theo điểm, cắt TOP_K.
function dedupeAndSort(docs: RetrievalDocument[]): RetrievalDocument[] {
  const byId = new Map<string, RetrievalDocument>();
  for (const doc of docs) {
    const existing = byId.get(doc.id);
    if (!existing || existing.score < doc.score) {
      byId.set(doc.id, doc);
    }
  }
  return Array.from(byId.values())
    .sort((a, b) => b.score - a.score)
    .slice(0, TOP_K);
}

// Tìm trong một collection, chỉ giữ kết quả có điểm >= MIN_SCORE. Mọi lỗi (collection chưa tồn tại, mạng...) đều
// nuốt và trả [] để một collection hỏng không làm hỏng cả lượt truy hồi.
async function searchCollection(
  collection: string,
  vector: number[],
  filter?: Record<string, unknown>,
): Promise<RetrievalDocument[]> {
  try {
    // Collection dựng bằng model embedding khác (vd vector 768 chiều của nomic-embed-text
    // mà truy vấn bằng vector 1024 chiều của Bedrock Cohere) thì không bao giờ khớp được.
    // Bỏ qua và log lỗi cần re-index rõ ràng, thay vì để việc vector store từ chối từng
    // truy vấn biến mất thành kết quả rỗng khó hiểu. Nếu bước kiểm tra này lỗi (mạng)
    // thì cứ chạy tiếp search, search sẽ báo cùng lỗi đó như trước.
    const store = getVectorStore();
    const dimension = await store.getIndexStatus(collection, vector.length).catch(() => null);
    if (dimension?.kind === "mismatch") {
      logger.error(
        {
          collection,
          code: dimension.error.code,
          collectionDimension: dimension.error.actual,
          queryDimension: dimension.error.expected,
        },
        dimension.error.message,
      );
      return [];
    }
    const results = await store.search(collection, {
      vector,
      limit: TOP_K,
      ...(filter ? { filter } : {}),
    });
    const docs: RetrievalDocument[] = [];
    for (const item of results) {
      const payload = (item.payload || {}) as Record<string, unknown>;
      const score = item.similarity;
      if (score >= MIN_SCORE)
        docs.push(
          retrievalDocumentFromPayload(
            collection,
            payload,
            score,
            item.id,
          ),
        );
    }
    debugRag("RAG collection search completed", {
      collection,
      retrieved: docs.length,
      rawMatches: results.length,
      topScore: results[0]?.similarity,
      documentIds: docs.slice(0, 3).map((doc) => doc.id),
      sources: docs
        .slice(0, 3)
        .map(
          (doc) =>
            doc.metadata.source_url || doc.metadata.source_file || doc.source,
        ),
    });
    return docs;
  } catch (err) {
    logger.warn(
      { collection, err },
      "Failed to search collection (may not exist yet)",
    );
    return [];
  }
}

export const retriever = {
  /**
   * Lấy bằng chứng riêng từ collection fitness_evidence bằng các truy vấn thành phần cơ thể
   * do rule engine sinh ra (dùng cho sinh plan, không đụng collection exercises). Tối đa 5 truy vấn, trả tối đa 4 tài liệu.
   */
  async retrieveEvidence(queries: string[]): Promise<RetrievalDocument[]> {
    if (queries.length === 0) return [];
    const collected: RetrievalDocument[] = [];

    for (const query of queries.slice(0, 5)) {
      try {
        debugRag("RAG evidence query started", {
          scope: "planEvidence",
          queryPreview: safeQueryPreview(query),
          collections: [...PLAN_EVIDENCE_COLLECTIONS],
        });
        const vector = await retrieverDeps.embed(query, {
          timeoutMs: RAG_EMBEDDING_TIMEOUT_MS,
          inputType: "search_query",
        });
        const collectionResults = await Promise.all(
          PLAN_EVIDENCE_COLLECTIONS.map((collection) =>
            searchCollection(collection, vector),
          ),
        );
        collected.push(...collectionResults.flat());
      } catch (err) {
        logger.debug({ err, query }, "Evidence retrieval query failed");
      }
    }

    return dedupeAndSort(collected).slice(0, 4);
  },

  async retrieveForChat(question: string): Promise<RetrievalResult> {
    // Phase 4.6 - truy hồi ưu tiên bằng chứng, theo từng collection. Mặc định TẮT: khi không đặt cờ thì hàm này chạy y như trước.
    if (ragRetrievalV2Enabled()) return retrieveForChatV2(question);
    const queries = expandQueries(question);
    const homeOnly = detectHomeOnlyConstraint(question);
    const exercisesFilter = homeOnly
      ? { must_not: [{ key: "typeOfEquipment", match: { any: GYM_ONLY_EQUIPMENT } }] }
      : undefined;
    debugRag("RAG chat query expanded", {
      scope: "chat",
      queryCount: queries.length,
      queryPreviews: queries.map(safeQueryPreview),
      collections: [...CHAT_COLLECTIONS],
      homeOnlyEquipmentFilter: homeOnly,
    });

    const collected: RetrievalDocument[] = [];

    // Tìm đồng thời mọi biến thể truy vấn trên các collection của chat. Đây là đường runtime
    // duy nhất được phép dùng collection exercises (bản trong vector store).
    const searchPromises = queries.map(async (query) => {
      try {
        const vector = await retrieverDeps.embed(query, {
          timeoutMs: RAG_EMBEDDING_TIMEOUT_MS,
          inputType: "search_query",
        });
        const collectionPromises = CHAT_COLLECTIONS.map((col) =>
          searchCollection(
            col,
            vector,
            col === "exercises" ? exercisesFilter : undefined,
          ),
        );
        const collectionResults = await Promise.all(collectionPromises);
        return collectionResults.flat();
      } catch (err) {
        logger.warn(
          { error: err },
          "Embedding generation failed for query variant",
        );
        return [];
      }
    });

    const results = await Promise.allSettled(searchPromises);
    for (const result of results) {
      if (result.status === "fulfilled") {
        collected.push(...result.value);
      }
    }

    // Xếp hạng theo nguồn (retrieval_ranking.ts): dòng FAQ sinh từ template được gắn nhãn + giới hạn số lượng, bằng chứng
    // curated được ưu tiên, các dòng template gần trùng gộp lại. TOP_K và MIN_SCORE giữ nguyên như trước.
    const documents = rankChatDocuments(collected, TOP_K);
    if (documents.length === 0) {
      return {
        documents: [],
        isEmpty: true,
        reason: "No document passed similarity threshold",
      };
    }

    return {
      documents,
      isEmpty: false,
    };
  },

  async retrieve(question: string): Promise<RetrievalResult> {
    return this.retrieveForChat(question);
  },

  /**
   * Tìm bài tập hẹp, chỉ trong một collection, cho tool call `search_exercise_library` -
   * LLM truyền `equipment` tường minh (từ ràng buộc người dùng đã nói), thay vì dùng
   * `detectHomeOnlyConstraint` dựa trên regex như `retrieveForChat`.
   */
  async searchExercises(
    query: string,
    equipment?: string,
  ): Promise<RetrievalDocument[]> {
    try {
      const vector = await retrieverDeps.embed(query, {
        timeoutMs: RAG_EMBEDDING_TIMEOUT_MS,
        inputType: "search_query",
      });
      const filter =
        equipment === "none"
          ? {
              must_not: [
                { key: "typeOfEquipment", match: { any: GYM_ONLY_EQUIPMENT } },
              ],
            }
          : undefined;
      const docs = await searchCollection("exercises", vector, filter);
      return dedupeAndSort(docs).slice(0, 3);
    } catch (err) {
      logger.warn({ err, query }, "Tool searchExercises failed");
      return [];
    }
  },
};
