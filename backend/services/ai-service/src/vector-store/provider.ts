import { QdrantVectorStore } from "./qdrant-vector-store";
import { OpenSearchVectorStore } from "./opensearch-vector-store";
import { resolveVectorStoreProvider, type VectorStore } from "./types";

// Chọn vector store theo VECTOR_STORE_PROVIDER (mặc định qdrant, hoặc opensearch trên AWS) và dùng lại một instance cho cả tiến trình.
let cachedStore: VectorStore | null = null;

export function getVectorStore(): VectorStore {
  if (!cachedStore) {
    const provider = resolveVectorStoreProvider();
    cachedStore =
      provider === "opensearch"
        ? new OpenSearchVectorStore()
        : new QdrantVectorStore();
  }
  return cachedStore;
}

// Chỉ cho test: xoá instance đã cache để lần gọi sau dựng lại theo env mới.
export function resetVectorStoreForTests(): void {
  cachedStore = null;
}

