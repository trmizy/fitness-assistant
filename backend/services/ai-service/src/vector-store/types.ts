// Giao diện chung cho vector store (Qdrant / OpenSearch) để phần truy hồi và ingest không phụ thuộc vào backend cụ thể.
export type VectorStoreProvider = "qdrant" | "opensearch";

export type VectorPoint = {
  id: string;
  vector: number[];
  payload: Record<string, unknown>;
};

// Filter theo cú pháp Qdrant (vd must_not/match.any); OpenSearch tự dịch sang truy vấn tương đương (chỉ hỗ trợ must_not).
export type VectorSearchFilter = Record<string, unknown>;

// similarity là điểm đã chuẩn hoá về thang cosine 0..1 để so với ngưỡng RAG_MIN_SCORE; rawScore là điểm gốc của backend.
export type VectorSearchResult = {
  id: string;
  similarity: number;
  payload: Record<string, unknown>;
  rawScore?: number;
};

// Trạng thái index: ok (đúng số chiều), missing (chưa có), mismatch (số chiều lệch -> cần re-index, không tự sửa).
export type VectorIndexStatus =
  | { kind: "ok"; size: number; pointsCount?: number }
  | { kind: "missing" }
  | { kind: "mismatch"; error: VectorDimensionMismatchError };

export interface VectorStore {
  readonly provider: VectorStoreProvider;
  healthCheck(): Promise<void>;
  getIndexStatus(index: string, expectedSize?: number): Promise<VectorIndexStatus>;
  ensureIndex(index: string, expectedSize?: number): Promise<{ size: number; created: boolean }>;
  search(
    index: string,
    args: {
      vector: number[];
      limit: number;
      filter?: VectorSearchFilter;
    },
  ): Promise<VectorSearchResult[]>;
  upsert(index: string, points: VectorPoint[]): Promise<void>;
}

// Số chiều vector của index khác số chiều embedding hiện tại (thường do đổi model embedding). Index không bị sửa; phải re-index.
export class VectorDimensionMismatchError extends Error {
  readonly code = "VECTOR_DIMENSION_MISMATCH";

  constructor(
    readonly index: string,
    readonly actual: number | null,
    readonly expected: number,
    readonly provider: VectorStoreProvider,
  ) {
    super(
      actual === null
        ? `${provider} vector dimension mismatch: expected ${expected} but index "${index}" has no verifiable vector field. Reindex is required. The existing index was not modified.`
        : `${provider} vector dimension mismatch: expected ${expected} but index is configured for ${actual}. Reindex is required. Index "${index}" was not modified.`,
    );
    this.name = "VectorDimensionMismatchError";
  }
}

// Đọc VECTOR_STORE_PROVIDER; giá trị không hợp lệ thì ném lỗi ngay thay vì rơi về mặc định.
export function resolveVectorStoreProvider(
  env: NodeJS.ProcessEnv = process.env,
): VectorStoreProvider {
  const raw = (env.VECTOR_STORE_PROVIDER || "qdrant").trim().toLowerCase();
  if (raw === "qdrant" || raw === "opensearch") return raw;
  throw new Error(
    `Unsupported VECTOR_STORE_PROVIDER "${raw}". Expected "qdrant" or "opensearch".`,
  );
}
