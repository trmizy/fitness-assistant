/**
 * CLI nạp RAG vào vector store. Logic nằm ở datasets/seed/rag-ingest-core.ts (thuần: nguồn, chọn
 * tài liệu, id ổn định, manifest) và datasets/seed/rag-ingest-runner.ts (tham số + vòng lặp ingest với
 * store/embedder được truyền vào). File này chỉ nối vector store và embedder thật, nạp TRỄ và chỉ khi
 * không phải dry-run, nên `--dry-run` không bao giờ nạp code AWS hay gọi dịch vụ ngoài.
 *
 *   npx tsx src/ingest.ts --dry-run --profile=demo --manifest=../../../.dev/m96-t5/manifest.json     # xem trước: tài liệu, id, token, chi phí
 *   npx tsx src/ingest.ts --profile=demo --canary --dataset=exercises --yes                           # một tài liệu vào exercises_canary
 *   npx tsx src/ingest.ts --profile=demo --check-empty --yes                                          # corpus demo (exercises + knowledge + evidence; FAQ = 0)
 *   npx tsx src/ingest.ts                                                                            # kiểu cũ: mọi record hợp lệ của exercises, knowledge, faq (cần --yes với OpenSearch / Bedrock)
 * Xem rag-ingest-runner.ts để biết đủ các cờ. Id tài liệu nay ỔN ĐỊNH (suy ra từ khoá của chính tài liệu)
 * nên chạy lại là ghi đè chứ không nhân đôi; dữ liệu đã nạp trước đây với id là chỉ số dòng số thì
 * không được nhận là cùng tài liệu.
 */
import { parseIngestArgs, runIngest, type IngestStore } from "./datasets/seed/rag-ingest-runner";

export async function ingestFromArgv(argv: string[]) {
  const args = parseIngestArgs(argv);
  if (args.dryRun) {
    return runIngest(args);
  }
  const [{ getVectorStore }, { embedDocuments, EMBED_BATCH_SIZE }, { EMBEDDING_VECTOR_SIZE, EMBEDDING_PROVIDER }] = await Promise.all([
    import("./vector-store/provider"),
    import("./datasets/seed/embedding-backoff"),
    import("./services/embedding-config"),
  ]);
  const store = getVectorStore();
  console.log(`Vector store: ${store.provider}; embedding provider: ${EMBEDDING_PROVIDER}; dimension ${EMBEDDING_VECTOR_SIZE}`);
  return runIngest(args, {
    store: store as unknown as IngestStore,
    embed: embedDocuments,
    batchSize: EMBED_BATCH_SIZE,
    dimension: EMBEDDING_VECTOR_SIZE,
    // ghi vào OpenSearch (AWS) cần --yes rõ ràng; luồng Qdrant local + Bedrock embedding đã dùng trước nay (scripts/dev/local-bedrock.ps1) giữ nguyên
    requireConfirmation: store.provider === "opensearch", // a write into OpenSearch (AWS) needs an explicit --yes; the established local Qdrant + Bedrock-embedding flow (scripts/dev/local-bedrock.ps1) is unchanged
  });
}

if (require.main === module) {
  ingestFromArgv(process.argv.slice(2)).catch((error) => {
    console.error("❌ Ingestion failed:", error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
