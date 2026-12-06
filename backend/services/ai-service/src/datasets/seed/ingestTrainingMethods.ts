/**
 * ingestTrainingMethods.ts
 * ────────────────────────
 * Nạp data/catalog/knowledge/training_methods.json - các bản tóm tắt nguyên lý
 * "phương pháp công khai của coach" do con người tuyển chọn (lấy cảm hứng FST-7, Mountain Dog,
 * PHAT, mesocycle/deload của RP) - vào CHÍNH collection `fitness_evidence`
 * mà các pipeline bài báo nghiên cứu đã ghi vào
 * (ingestEvidence.ts / knowledge-pipeline / knowledge/pipeline), để các bản ghi này
 * truy hồi được qua đúng đường retriever.retrieveEvidence() mà
 * cycle-assessment.service.ts đã gọi. Đây là một đường ingest MỚI, riêng biệt (không phải pipeline
 * metadata bài báo) vì các bản ghi này là bản tóm tắt nguyên lý của coach với dạng riêng (method/principle/
 * constraints/contraindications/wording_rule), không phải abstract bài báo.
 *
 * Mỗi bản ghi đã mang sẵn metadata trích dẫn trong JSON nguồn
 * (`citations: string[]`) - URL đầu tiên trở thành `source_url` của điểm,
 * và PHẢI là URL http(s) thì trích dẫn mới hiện ra phía sau
 * (xem cổng evidenceUsedFromDocs trong src/llm/plan_evidence.ts).
 *
 * QUAN TRỌNG - pipeline này chỉ để làm bằng chứng/giải thích: không có gì trong file này,
 * hay trong những gì nó nuôi (retriever.ts -> cycle-assessment.service.ts),
 * từng tính toán hoặc ảnh hưởng tới quyết định của Decision Engine. Decision
 * Engine (fitness-service/cycle-decision.engine.ts) là tất định và
 * chạy TRƯỚC mọi lời gọi RAG; LLM chỉ giải thích một quyết định đã chốt
 * và có thể trích nội dung đã nạp này làm bằng chứng hỗ trợ.
 *
 * Không bao giờ sao chép một chương trình trả phí/có bản quyền: `wording_rule` của chính từng bản ghi nguồn
 * (khung chỉ-diễn-giải-lại) được nhúng thẳng vào
 * nội dung nạp để lời giải thích của LLM tự nhiên tuân theo.
 *
 * Cách dùng:
 *   npm run ingest:training-methods
 *   npm run ingest:training-methods -- --force   # embed lại tất cả, bỏ qua điểm đã có
 */

import { QdrantClient } from "@qdrant/js-client-rest";
import { EMBEDDING_MODEL } from "../../services/llm.service";
import { embedDocument } from "./embedding-backoff";
import { EMBEDDING_VECTOR_SIZE } from "../../services/embedding-config";
import { ensureCollectionDimension } from "../../repositories/qdrant-collection";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

const QDRANT_HOST = process.env.QDRANT_HOST || "localhost";
const QDRANT_PORT = process.env.QDRANT_PORT || "6333";
const COLLECTION = "fitness_evidence";
const CREATED_FROM = "training_methods_manual_dataset";

const ROOT = path.resolve(process.cwd(), "..", "..", "..", "data");
const TRAINING_METHODS_PATH = path.join(ROOT, "catalog", "knowledge", "training_methods.json");

const FORCE = process.argv.includes("--force");

export interface TrainingMethodRecord {
  method_id: string;
  method: string;
  source_type: string;
  source_ref: string;
  target_level: string[];
  goal: string;
  principle: string;
  constraints: string[];
  contraindications: string[];
  evidence_strength: string;
  citations: string[];
  usage_in_app: string;
  copyright_safe: boolean;
  wording_rule: string;
  reviewed_by: string;
  reviewed_at: string;
}

export interface TrainingMethodPoint {
  id: string;
  textForEmbed: string;
  payload: Record<string, unknown>;
}

/** Stable deterministic ID from a string — same scheme as ingestEvidence.ts,
 * so re-running ingestion updates existing points instead of duplicating. */
function stableId(s: string): string {
  return createHash("sha256").update(s).digest("hex").slice(0, 32);
}

const HTTP_URL_RE = /^https?:\/\//i;

/** This app's cycle-assessment RAG queries are Vietnamese-phrased
 * (cycle-assessment.service.ts's buildRagQueries) — the source records'
 * principle/constraints/usage_in_app text is written in English for the
 * curator/reviewer, which embeds too far from those queries to ever be
 * retrieved in practice. A short Vietnamese goal/level tag translation
 * (not a rewrite of the reviewed English content — additive only) closes
 * that gap without touching the compliance-sensitive wording_rule/
 * constraints text itself. */
const GOAL_VI: Record<string, string> = {
  hypertrophy: "tăng cơ",
  strength_and_hypertrophy: "sức mạnh và tăng cơ",
};
const LEVEL_VI: Record<string, string> = {
  beginner: "người mới",
  intermediate: "trung cấp",
  advanced: "nâng cao",
  professional: "chuyên nghiệp",
};

/**
 * Pure mapping function (no IO) — a training_methods.json record to the
 * exact Qdrant point this pipeline upserts. Kept separate from
 * embed/upsert IO so it's unit-testable without a live Qdrant/Ollama.
 */
export function mapTrainingMethodToPoint(record: TrainingMethodRecord): TrainingMethodPoint {
  if (!record.copyright_safe) {
    throw new Error(`Refusing to ingest ${record.method_id}: copyright_safe is not true`);
  }

  const firstHttpCitation = (record.citations || []).find((c) => HTTP_URL_RE.test(c)) ?? null;

  const content = [
    record.principle,
    record.constraints?.length ? `Ràng buộc/điều kiện áp dụng: ${record.constraints.join("; ")}.` : "",
    record.contraindications?.length ? `Chống chỉ định: ${record.contraindications.join("; ")}.` : "",
    record.usage_in_app ? `Cách dùng trong ứng dụng: ${record.usage_in_app}.` : "",
    record.wording_rule ? `Nguyên tắc diễn đạt: ${record.wording_rule}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");

  const goalVi = GOAL_VI[record.goal] ?? record.goal;
  const levelsVi = (record.target_level || []).map((l) => LEVEL_VI[l] ?? l);
  const tags = [...(record.target_level || []), record.goal, ...levelsVi, goalVi].filter(Boolean);

  const viFraming = `Mục tiêu: ${goalVi}. Phù hợp trình độ: ${levelsVi.join(", ")}. ${record.wording_rule ?? ""}`;

  const textForEmbed = [viFraming, record.method, record.goal, tags.join(" "), content].join(" ");

  return {
    id: stableId(record.method_id),
    textForEmbed,
    payload: {
      title: record.method,
      source_type: record.source_type || "coach_public_method",
      category: "training_method",
      content,
      source_url: firstHttpCitation,
      evidence_level: record.evidence_strength || "practitioner_synthesis",
      tags,
      chunk_index: 0,
      total_chunks: 1,
      extraction_method: "manual_curated",
      created_from: CREATED_FROM,
      source_file: "data/catalog/knowledge/training_methods.json",
      chunk_id: record.method_id,
      // Extra fields beyond the shared fitness_evidence schema, specific to
      // this dataset — harmless (Qdrant payloads are free-form JSON) and
      // useful for the verification script / audit trail.
      method_id: record.method_id,
      source_ref: record.source_ref,
      target_level: record.target_level,
      usage_in_app: record.usage_in_app,
      copyright_safe: record.copyright_safe,
      wording_rule: record.wording_rule,
      reviewed_by: record.reviewed_by,
      reviewed_at: record.reviewed_at,
      all_citations: record.citations,
    },
  };
}

// ── IO (embed + upsert) ─────────────────────────────────────────────────────

/** Stored-document embedding through the configured EMBEDDING_PROVIDER
 * (Bedrock Cohere on AWS, Ollama locally). */
async function embed(text: string): Promise<number[]> {
  return embedDocument(text); // throttle-aware, see embedding-backoff.ts
}

async function main() {
  const qdrant = new QdrantClient({ url: `http://${QDRANT_HOST}:${QDRANT_PORT}`, checkCompatibility: false });

  console.log("🔎  Checking Qdrant + embedding service...");
  await qdrant.getCollections();
  console.log("  ✅  Qdrant connection OK");
  await embed("test");
  console.log(`  ✅  Embedding service OK (${EMBEDDING_MODEL})`);

  // Throws VectorDimensionMismatchError rather than writing into a collection
  // built with a different embedding size; never deletes it.
  const collection = await ensureCollectionDimension(COLLECTION, {
    client: qdrant,
    expectedSize: EMBEDDING_VECTOR_SIZE,
  });
  console.log(
    collection.created
      ? `  ✓ Created collection '${COLLECTION}' (${collection.size} dims)`
      : `  ✓ Collection '${COLLECTION}' already exists (${collection.size} dims)`,
  );

  if (!fs.existsSync(TRAINING_METHODS_PATH)) {
    console.error(`❌  Not found: ${TRAINING_METHODS_PATH}`);
    process.exit(1);
  }
  const records: TrainingMethodRecord[] = JSON.parse(fs.readFileSync(TRAINING_METHODS_PATH, "utf-8"));
  console.log(`📄  ${records.length} training_methods.json records found`);

  let ok = 0;
  let failed = 0;
  let skipped = 0;

  for (const record of records) {
    let point: TrainingMethodPoint;
    try {
      point = mapTrainingMethodToPoint(record);
    } catch (err: any) {
      console.warn(`  ⚠  skipping ${record.method_id}: ${err.message}`);
      skipped++;
      continue;
    }
    if (!point.payload.source_url) {
      console.warn(`  ⚠  ${record.method_id} has no http(s) citation — will ingest but citation will never surface downstream`);
    }

    if (!FORCE) {
      const existing = await qdrant.retrieve(COLLECTION, { ids: [point.id] });
      if (existing.length > 0) {
        console.log(`  ⏭  ${record.method_id} already ingested (use --force to re-embed)`);
        skipped++;
        continue;
      }
    }

    try {
      const vector = await embed(point.textForEmbed);
      await qdrant.upsert(COLLECTION, { wait: true, points: [{ id: point.id, vector, payload: point.payload }] });
      console.log(`  ✅  ${record.method_id}`);
      ok++;
    } catch (err: any) {
      console.warn(`  ⚠  embed/upsert failed for ${record.method_id}: ${err.message}`);
      failed++;
    }
  }

  console.log("");
  console.log(`✅  Ingest complete: ${ok} ok / ${skipped} skipped / ${failed} failed`);
  console.log(`    Collection: ${COLLECTION}`);
  if (failed > 0) process.exit(1);
}

if (require.main === module) {
  main().catch((err) => {
    console.error("❌  Fatal:", err.message);
    process.exit(1);
  });
}
