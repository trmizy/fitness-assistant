// Ghi tài liệu đã duyệt vào kho vector (collection fitness_evidence): kiểm tra trùng ngữ nghĩa trước khi nhận, rồi cắt chunk, embed từng chunk
// (inputType "search_document") và upsert kèm metadata nguồn/độ tin cậy. Tên file giữ lại từ thời chỉ dùng Qdrant; hiện đi qua VectorStore chung.
import { logger } from "@gym-coach/shared";
import { assertEmbeddingDimension } from "../services/embedding-config";
import { llmService } from "../services/llm.service";
import { getVectorStore } from "../vector-store/provider";
import { chunkText } from "./chunking";
import { KNOWLEDGE_PIPELINE } from "./config";
import { stableUuid } from "./hash";
import { knowledgeRepository } from "./repository";
import type { KnowledgeSource, ProcessedKnowledgeDocument } from "./types";

export type SemanticDuplicateMatch = {
  score: number;
  vectorId: string;
  documentId: string | null;
  title: string | null;
};

/**
 * Tạo collection kiến thức với đúng số chiều cấu hình (KNOWLEDGE_VECTOR_SIZE) nếu chưa có, và ném
 * VectorDimensionMismatchError nếu collection đã có nhưng khác số chiều - để collection 768 chiều
 * không bao giờ bị ghi vector 1024 chiều (hoặc ngược lại). Collection đã tồn tại không bao giờ bị xoá/tạo lại ở đây.
 */
async function ensureEvidenceCollection(): Promise<number> {
  const store = getVectorStore();
  const { size, created } = await store.ensureIndex(
    KNOWLEDGE_PIPELINE.collection,
    KNOWLEDGE_PIPELINE.vectorSize,
  );
  if (created) {
    logger.info(
      { provider: store.provider, index: KNOWLEDGE_PIPELINE.collection, vectorSize: size },
      "Created knowledge vector index",
    );
  }
  return size;
}

// Tìm tài liệu đã có trong kho mà gần như trùng nội dung (cosine >= KNOWLEDGE_SEMANTIC_DUPLICATE_THRESHOLD, mặc định 0.95), bỏ qua chính tài liệu này.
// Chỉ xét 3 kết quả gần nhất; lỗi khi kiểm tra thì bỏ qua bước này (coi như không trùng) chứ không chặn pipeline.
export async function findSemanticDuplicateDocument(
  documentId: string,
  doc: ProcessedKnowledgeDocument,
): Promise<SemanticDuplicateMatch | null> {
  const collectionSize = await ensureEvidenceCollection();

  try {
    // So tài liệu với tài liệu: cả hai phía đều là document được lưu, nên dùng search_document (không phải search_query).
    const vector = await llmService.generateEmbedding(
      [doc.title, doc.cleanText.slice(0, 1800), doc.tags.join(" ")].join("\n"),
      { inputType: "search_document" },
    );
    assertEmbeddingDimension(vector, collectionSize);

    const matches = await getVectorStore().search(KNOWLEDGE_PIPELINE.collection, {
      vector,
      limit: 3,
    });

    for (const match of matches) {
      const score = match.similarity;
      const payload = (match.payload ?? {}) as Record<string, unknown>;
      const matchedDocumentId = payload.document_id
        ? String(payload.document_id)
        : null;
      if (matchedDocumentId === documentId) continue;
      if (score >= KNOWLEDGE_PIPELINE.semanticDuplicateThreshold) {
        return {
          score,
          vectorId: match.id,
          documentId: matchedDocumentId,
          title: payload.title ? String(payload.title) : null,
        };
      }
    }
  } catch (err) {
    logger.warn({ err, documentId }, "Semantic duplicate check skipped");
  }

  return null;
}

// Embed và ghi tài liệu theo từng chunk. Xoá chunk cũ của tài liệu trước (ingest lại thì thay hẳn). Id vector = UUID ổn định từ contentHash + số thứ tự chunk
// nên chạy lại ghi đè đúng điểm cũ. Mỗi chunk được nhúng kèm tiêu đề và tag để vector mang ngữ cảnh của bài. Trả về số chunk đã nhúng.
export async function embedAndUpsertDocument(
  documentId: string,
  doc: ProcessedKnowledgeDocument,
  source: KnowledgeSource,
): Promise<number> {
  const collectionSize = await ensureEvidenceCollection();
  await knowledgeRepository.deleteChunksForDocument(documentId);

  const chunks = chunkText(doc.cleanText);
  let embedded = 0;

  for (let index = 0; index < chunks.length; index += 1) {
    const chunk = chunks[index];
    const vectorId = stableUuid(`${doc.contentHash}:${index}`);
    const vector = await llmService.generateEmbedding(
      [doc.title, chunk.text, doc.tags.join(" ")].join("\n"),
      { inputType: "search_document" },
    );
    // Bảo vệ mọi provider, kể cả Ollama - model của nó không có số chiều cố định đã biết
    // như Bedrock Cohere.
    assertEmbeddingDimension(vector, collectionSize);

    await getVectorStore().upsert(KNOWLEDGE_PIPELINE.collection, [
      {
        id: vectorId,
        vector,
        payload: {
            title: doc.title,
            source_type: doc.sourceType ?? "curated_summary",
            category: doc.topic.toLowerCase(),
            content: chunk.text,
            text: chunk.text,
            topic: doc.topic,
            source_url: doc.url,
            evidence_level: doc.evidenceLevel ?? "unknown",
            tags: doc.tags,
            chunk_index: index,
            total_chunks: chunks.length,
            extraction_method: "knowledge_update_pipeline",
            created_from: "knowledge_update_pipeline",
            source_file: doc.sourceFile,
            chunk_id: `${documentId}:${index}`,
            document_id: documentId,
            source_name: source.name,
            source_tier: source.trustTier,
            trust_score: doc.trustScore,
            quality_score: doc.qualityScore,
            language: doc.language,
            published_at: doc.publishedAt?.toISOString() ?? null,
        },
      },
    ]);

    await knowledgeRepository.insertChunk(
      documentId,
      index,
      chunk.text,
      chunk.tokenCount,
      vectorId,
    );
    embedded += 1;
  }

  await knowledgeRepository.markEmbedded(documentId);
  return embedded;
}
