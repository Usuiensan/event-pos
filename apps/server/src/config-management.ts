import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import type { FastifyInstance, FastifyReply } from "fastify";
import { buildCatalog, writeCatalog } from "@event-pos/catalog-config";
import { exportEventCatalog, importEventCatalog, taxCategories, taxRateForCategory, type EventCatalog, type ProductDefinition, type TaxCategory } from "@event-pos/contracts";
import { getCatalog, saveCatalog, saveCatalogInTransaction, type PosDatabase } from "./db.js";
import { validateCatalogPrintability } from "./catalog-printability.js";
import { assertStaffChangeKeepsAdmin, getOpenBusinessSession, synchronizeCatalogStaff } from "./business-store.js";
import type { RealtimeHub } from "./realtime.js";
import { CheckoutError, immediate } from "./checkout-store.js";
import { AuthError, requireAuthActor } from "./auth.js";
import { loadGs1CompanyPrefixRegistry } from "./gs1-registry.js";
import { fetchIsdnProduct } from "./isdn.js";
import { fetchNdlIsbnProduct } from "./isbn.js";
import { lookupProductCandidates, recordProductLookupAdoption, recordProductLookupFeedback } from "./product-lookup.js";
import { listUnregisteredProducts } from "./provisional-products.js";

const exec = promisify(execFile);

// 管理画面2画面の同時編集で先発の保存が無言で消えるのを防ぐ楽観ロック用の版。
// 保存済み catalogJson のハッシュなので、YAML往復の正規化を受けない。
function catalogVersion(catalogJson: string): string {
  return createHash("sha256").update(catalogJson).digest("hex");
}
export type ConfigManagementOptions = { database: PosDatabase; configDirectory?: string; configRepository?: string; authRequired: boolean; realtimeHub?: RealtimeHub };

function failure(reply: FastifyReply, error: unknown): unknown {
  if (error instanceof AuthError || error instanceof CheckoutError) return reply.code(error.status).send({ error: { code: error.code, message: error.message, details: {}, requestId: reply.request.id } });
  if (error instanceof Error && "code" in error && error.code === "ERR_SQLITE_ERROR") {
    reply.log.error({ err: error }, "設定のSQLite保存に失敗しました");
    return reply.code(500).send({ error: { code: "CONFIG_SAVE_FAILED", message: "設定を保存できません", details: {}, requestId: reply.request.id } });
  }
  const message = error instanceof Error ? error.message : "設定を保存できません";
  const status = /営業中/.test(message) ? 409 : 400;
  return reply.code(status).send({ error: { code: "CONFIG_SAVE_FAILED", message, details: {}, requestId: reply.request.id } });
}

function configPath(repository: string, configDirectory: string): string {
  const relative = configDirectory.replace(/\\/g, "/").replace(`${repository.replace(/\\/g, "/")}/`, "");
  return relative;
}

function inStoreJan(base: number): string {
  const body = String(base).padStart(12, "0");
  let sum = 0;
  for (let index = body.length - 1, weight = 3; index >= 0; index -= 1, weight = weight === 3 ? 1 : 3) sum += Number(body[index]) * weight;
  return `${body}${(10 - (sum % 10)) % 10}`;
}

function nextProductCode(db: PosDatabase, eventId: string): string {
  const used = new Set(db.prepare("SELECT product_code FROM event_products WHERE event_id=?").all(eventId).map((row) => row.product_code));
  let base = 200_000_010_000;
  while (used.has(inStoreJan(base))) base += 1;
  return inStoreJan(base);
}

function addedProductForSession(db: PosDatabase, eventId: string, productCode: string, businessSessionId: string): boolean {
  const rows = db.prepare("SELECT detail_json FROM audit_log WHERE event_id=? AND action='product_added' AND entity_type='product' AND entity_id=? ORDER BY id DESC").all(eventId, productCode) as Array<{ detail_json: string }>;
  return rows.some((row) => { try { return JSON.parse(row.detail_json).businessSessionId === businessSessionId; } catch { return false; } });
}

function hasUnsoldState(db: PosDatabase, eventId: string, productCode: string): boolean {
  const sold = db.prepare("SELECT 1 FROM transaction_lines l JOIN transactions t ON t.transaction_id=l.transaction_id JOIN cash_sessions c ON c.session_id=t.session_id WHERE c.event_id=? AND l.product_code=? LIMIT 1").get(eventId, productCode);
  const draft = db.prepare("SELECT 1 FROM sale_draft_lines l JOIN sale_drafts d ON d.draft_id=l.draft_id JOIN event_products p ON p.product_id=l.product_id WHERE d.event_id=? AND p.product_code=? AND l.status='active' AND d.state IN ('editing','payment','finalizing','parked') LIMIT 1").get(eventId, productCode);
  const hold = db.prepare("SELECT 1 FROM hold_lines l JOIN holds h ON h.hold_id=l.hold_id JOIN event_products p ON p.product_id=l.product_id WHERE h.event_id=? AND p.product_code=? AND h.state IN ('active','carried','claimed') LIMIT 1").get(eventId, productCode);
  return !sold && !draft && !hold;
}

function assertUnsold(db: PosDatabase, eventId: string, productCode: string): void {
  if (!hasUnsoldState(db, eventId, productCode)) throw new CheckoutError(409, "PRODUCT_ALREADY_USED", "販売済み、会計中、または取り置き中の商品は変更できません");
}

function productFromRequest(db: PosDatabase, body: unknown, catalog: EventCatalog, existing?: ProductDefinition): ProductDefinition {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new CheckoutError(400, "INVALID_PRODUCT", "商品情報が不正です");
  const value = body as Record<string, unknown>;
  if (existing && Object.prototype.hasOwnProperty.call(value, "productCode")) throw new CheckoutError(400, "PRODUCT_CODE_IMMUTABLE", "商品コードは変更できません");
  const source = existing ? { ...existing, ...value } : value;
  const productCode = typeof source.productCode === "string" && source.productCode.trim() ? source.productCode : nextProductCode(db, catalog.eventId);
  const ageCheck = source.ageCheck;
  const tabId = source.tabId;
  const inventory = source.inventory;
  if (ageCheck !== "none" && ageCheck !== "18" && ageCheck !== "20") throw new CheckoutError(400, "INVALID_PRODUCT", "年齢制限はなし・18・20のいずれかを指定してください");
  if (typeof tabId !== "string" || !catalog.productTabs?.some((tab) => tab.id === tabId)) throw new CheckoutError(400, "INVALID_PRODUCT", "所属タブは既存タブを指定してください");
  if (!inventory || typeof inventory !== "object" || !Object.prototype.hasOwnProperty.call(inventory, "openingQuantity")) throw new CheckoutError(400, "INVALID_PRODUCT", "在庫管理の有無と初期在庫数が必要です");
  const taxCategory = source.taxCategory as TaxCategory;
  if (typeof source.name !== "string" || typeof source.priceInclTax !== "number" || !Number.isSafeInteger(source.priceInclTax) || !taxCategories.includes(taxCategory)) throw new CheckoutError(400, "INVALID_PRODUCT", "商品名・税込価格・税区分が不正です");
  return { productCode, name: source.name, priceInclTax: source.priceInclTax, taxRate: taxRateForCategory(taxCategory), taxCategory, saleState: "on_sale", ageCheck, tabId, inventory } as ProductDefinition;
}

async function hasConfigChanges(repository: string, configDirectory: string): Promise<boolean> {
  const relative = configPath(repository, configDirectory);
  const { stdout } = await exec("git", ["status", "--porcelain", "--", relative], { cwd: repository });
  return Boolean(stdout.trim());
}

async function commitConfig(repository: string, configDirectory: string, actor: string): Promise<string | undefined> {
  const relative = configPath(repository, configDirectory);
  if (!(await hasConfigChanges(repository, configDirectory))) return undefined;
  await exec("git", ["add", "--", relative], { cwd: repository });
  await exec("git", ["commit", "--only", "-m", `管理画面からPOS設定を更新 (${actor})`, "--", relative], { cwd: repository });
  const { stdout } = await exec("git", ["rev-parse", "HEAD"], { cwd: repository });
  return stdout.trim();
}

export function registerConfigManagementRoutes(app: FastifyInstance, options: ConfigManagementOptions): void {
  let managementConfigSaveQueue: Promise<unknown> = Promise.resolve();
  app.get<{ Params: { eventId: string } }>("/api/v1/events/:eventId/management-config", async (request, reply) => {
    try {
      requireAuthActor(options.database, request, "manager", options.authRequired);
      const record = getCatalog(options.database, request.params.eventId);
      if (!record) return reply.code(404).send({ error: { code: "CATALOG_NOT_FOUND", message: "設定が見つかりません", details: {}, requestId: request.id } });
      const businessSession = getOpenBusinessSession(options.database, request.params.eventId) ?? null;
      return { catalog: importEventCatalog(record.catalogJson), catalogVersion: catalogVersion(record.catalogJson), businessOpen: Boolean(businessSession), businessSession };
    } catch (error) { return failure(reply, error); }
  });

  app.post<{ Params: { eventId: string }; Body: { product?: unknown } }>("/api/v1/events/:eventId/products", async (request, reply) => {
    try {
      const actor = requireAuthActor(options.database, request, "manager", options.authRequired);
      const session = getOpenBusinessSession(options.database, request.params.eventId);
      if (!session) throw new CheckoutError(409, "BUSINESS_NOT_OPEN", "営業中のみ商品を追加できます");
      if (!options.configDirectory) throw new Error("POS_EVENT_CONFIG_DIRが設定されていません");
      if (options.authRequired && actor.eventId !== request.params.eventId) throw new Error("eventIdが一致しません");
      const current = getCatalog(options.database, request.params.eventId);
      if (!current) return reply.code(404).send({ error: { code: "CATALOG_NOT_FOUND", message: "設定が見つかりません", details: {}, requestId: request.id } });
      const catalog = importEventCatalog(current.catalogJson);
      const product = productFromRequest(options.database, request.body?.product, catalog);
      if (catalog.products.some((item) => item.productCode === product.productCode)) throw new CheckoutError(409, "PRODUCT_CODE_EXISTS", "商品コードが重複しています");
      const next = { ...catalog, products: [...catalog.products, product] };
      validateCatalogPrintability(next);
      await writeCatalog(options.configDirectory, next);
      const verified = await buildCatalog(options.configDirectory);
      const addedProduct = verified.products.find((item) => item.productCode === product.productCode);
      if (!addedProduct || verified.eventId !== catalog.eventId) throw new Error("書き出した設定に追加商品が見つかりません");
      const commitId = options.configRepository ? await commitConfig(options.configRepository, options.configDirectory, actor.responsibleNumber) : undefined;
      const record = immediate(options.database, () => {
        // 取消済みコードの再追加は、追加監査とカタログを一緒に確定する。
        options.database.prepare("INSERT INTO audit_log(event_id,action,entity_type,entity_id,detail_json,created_at) VALUES (?,'product_added','product',?,?,?)").run(verified.eventId, product.productCode, JSON.stringify({ actorId: actor.staffId, responsibleNumber: actor.responsibleNumber, businessSessionId: session.businessSessionId, product }), new Date().toISOString());
        const saved = saveCatalogInTransaction(options.database, verified.eventId, exportEventCatalog(verified), "catalog_saved_after_product_add");
        synchronizeCatalogStaff(options.database, verified);
        return saved;
      });
      options.realtimeHub?.notifyAll({ type: "catalog.changed", eventId: verified.eventId });
      return reply.code(201).send({ product: addedProduct, updatedAt: record.updatedAt, gitCommitId: commitId ?? null });
    } catch (error) { return failure(reply, error); }
  });

  app.patch<{ Params: { eventId: string; productCode: string }; Body: { product?: unknown } }>("/api/v1/events/:eventId/products/:productCode", async (request, reply) => {
    try {
      const actor = requireAuthActor(options.database, request, "manager", options.authRequired);
      const session = getOpenBusinessSession(options.database, request.params.eventId);
      if (!session) throw new CheckoutError(409, "BUSINESS_NOT_OPEN", "営業中のみ未販売商品を訂正できます");
      if (!options.configDirectory) throw new Error("POS_EVENT_CONFIG_DIRが設定されていません");
      if (options.authRequired && actor.eventId !== request.params.eventId) throw new Error("eventIdが一致しません");
      const current = getCatalog(options.database, request.params.eventId);
      if (!current) return reply.code(404).send({ error: { code: "CATALOG_NOT_FOUND", message: "設定が見つかりません", details: {}, requestId: request.id } });
      const catalog = importEventCatalog(current.catalogJson);
      const index = catalog.products.findIndex((item) => item.productCode === request.params.productCode);
      if (index < 0) return reply.code(404).send({ error: { code: "PRODUCT_NOT_FOUND", message: "商品が見つかりません", details: {}, requestId: request.id } });
      if (!addedProductForSession(options.database, request.params.eventId, request.params.productCode, session.businessSessionId)) throw new CheckoutError(409, "PRODUCT_NOT_ADDED_THIS_SESSION", "この営業中に追加した商品だけ訂正できます");
      assertUnsold(options.database, request.params.eventId, request.params.productCode);
      const product = productFromRequest(options.database, request.body?.product, catalog, catalog.products[index]);
      if (product.productCode !== request.params.productCode) throw new CheckoutError(400, "PRODUCT_CODE_IMMUTABLE", "商品コードは変更できません");
      const next = { ...catalog, products: catalog.products.map((item, itemIndex) => itemIndex === index ? product : item) };
      validateCatalogPrintability(next);
      await writeCatalog(options.configDirectory, next);
      const verified = await buildCatalog(options.configDirectory);
      const commitId = options.configRepository ? await commitConfig(options.configRepository, options.configDirectory, actor.responsibleNumber) : undefined;
      const record = saveCatalog(options.database, verified.eventId, exportEventCatalog(verified), "product_corrected");
      synchronizeCatalogStaff(options.database, verified);
      options.database.prepare("INSERT INTO audit_log(event_id,action,entity_type,entity_id,detail_json,created_at) VALUES (?,'product_corrected','product',?,?,?)").run(verified.eventId, product.productCode, JSON.stringify({ actorId: actor.staffId, responsibleNumber: actor.responsibleNumber, businessSessionId: session.businessSessionId, product }), new Date().toISOString());
      options.realtimeHub?.notifyAll({ type: "catalog.changed", eventId: verified.eventId });
      return { product: verified.products.find((item) => item.productCode === product.productCode), updatedAt: record.updatedAt, gitCommitId: commitId ?? null };
    } catch (error) { return failure(reply, error); }
  });

  app.delete<{ Params: { eventId: string; productCode: string } }>("/api/v1/events/:eventId/products/:productCode", async (request, reply) => {
    try {
      const { database: db, configDirectory, configRepository } = options;
      const { eventId, productCode } = request.params;
      const actor = requireAuthActor(db, request, "manager", options.authRequired);
      const session = getOpenBusinessSession(db, eventId);
      if (!session) throw new CheckoutError(409, "BUSINESS_NOT_OPEN", "営業中のみ未販売商品を取消できます");
      if (!configDirectory) throw new Error("POS_EVENT_CONFIG_DIRが設定されていません");
      if (options.authRequired && actor.eventId !== eventId) throw new Error("eventIdが一致しません");
      const current = getCatalog(db, eventId);
      if (!current) return reply.code(404).send({ error: { code: "CATALOG_NOT_FOUND", message: "設定が見つかりません", details: {}, requestId: request.id } });
      const catalog = importEventCatalog(current.catalogJson);
      if (!catalog.products.some((item) => item.productCode === productCode)) return reply.code(404).send({ error: { code: "PRODUCT_NOT_FOUND", message: "商品が見つかりません", details: {}, requestId: request.id } });
      const next = { ...catalog, products: catalog.products.filter((item) => item.productCode !== productCode) };
      const record = immediate(db, () => {
        if (!addedProductForSession(db, eventId, productCode, session.businessSessionId)) throw new CheckoutError(409, "PRODUCT_NOT_ADDED_THIS_SESSION", "この営業中に追加した商品だけ取消できます");
        assertUnsold(db, eventId, productCode);
        const saved = saveCatalogInTransaction(db, eventId, exportEventCatalog(next), "product_canceled");
        db.prepare("UPDATE event_products SET sale_state='off_sale', updated_at=? WHERE event_id=? AND product_code=?").run(saved.updatedAt, eventId, productCode);
        db.prepare("INSERT INTO audit_log(event_id,action,entity_type,entity_id,detail_json,created_at) VALUES (?,'product_canceled','product',?,?,?)").run(eventId, productCode, JSON.stringify({ actorId: actor.staffId, responsibleNumber: actor.responsibleNumber, businessSessionId: session.businessSessionId }), saved.updatedAt);
        return saved;
      });
      options.realtimeHub?.notifyAll({ type: "catalog.changed", eventId });
      try {
        await writeCatalog(configDirectory, next);
        const commitId = configRepository ? await commitConfig(configRepository, configDirectory, actor.responsibleNumber) : undefined;
        return { canceled: true, updatedAt: record.updatedAt, gitCommitId: commitId ?? null };
      } catch (error) {
        request.log.error({ err: error }, "商品取消のYAML・Git反映に失敗しました");
        throw new CheckoutError(500, "CONFIG_SAVE_FAILED", "商品は販売停止になりました。YAMLまたはGitへの反映に失敗しました");
      }
    } catch (error) { return failure(reply, error); }
  });

  app.get<{ Params: { eventId: string } }>("/api/v1/events/:eventId/products/added-in-session", async (request, reply) => {
    try {
      const actor = requireAuthActor(options.database, request, "manager", options.authRequired);
      if (options.authRequired && actor.eventId !== request.params.eventId) throw new Error("eventIdが一致しません");
      const session = getOpenBusinessSession(options.database, request.params.eventId);
      if (!session) return { products: [] };
      const catalogRecord = getCatalog(options.database, request.params.eventId);
      if (!catalogRecord) return reply.code(404).send({ error: { code: "CATALOG_NOT_FOUND", message: "設定が見つかりません", details: {}, requestId: request.id } });
      const catalog = importEventCatalog(catalogRecord.catalogJson);
      const addedCodes = new Set<string>();
      const rows = options.database.prepare("SELECT entity_id, detail_json FROM audit_log WHERE event_id=? AND action='product_added' AND entity_type='product'").all(request.params.eventId) as Array<{ entity_id: string; detail_json: string }>;
      for (const row of rows) {
        try { if (JSON.parse(row.detail_json).businessSessionId === session.businessSessionId) addedCodes.add(row.entity_id); } catch { /* ignore malformed historical audit rows */ }
      }
      return { products: catalog.products.filter((product) => addedCodes.has(product.productCode)).map((product) => ({ productCode: product.productCode, editable: hasUnsoldState(options.database, request.params.eventId, product.productCode) })) };
    } catch (error) { return failure(reply, error); }
  });

  app.get<{ Params: { eventId: string } }>("/api/v1/events/:eventId/unregistered-products", async (request, reply) => {
    try {
      const actor = requireAuthActor(options.database, request, "manager", options.authRequired);
      if (options.authRequired && actor.eventId !== request.params.eventId) throw new Error("eventIdが一致しません");
      return { products: listUnregisteredProducts(options.database, request.params.eventId) };
    } catch (error) { return failure(reply, error); }
  });

  app.get<{ Params: { eventId: string } }>("/api/v1/events/:eventId/gs1-company-prefixes", async (request, reply) => {
    try {
      requireAuthActor(options.database, request, "manager", options.authRequired);
      if (!options.configDirectory) throw new Error("POS_EVENT_CONFIG_DIRが設定されていません");
      const registry = await loadGs1CompanyPrefixRegistry(options.configDirectory);
      return { registry };
    } catch (error) { return failure(reply, error); }
  });

  app.get<{ Params: { code: string } }>("/api/v1/isdn/:code", async (request, reply) => {
    try {
      requireAuthActor(options.database, request, "manager", options.authRequired);
      if (!/^\d{13}$/.test(request.params.code) || !request.params.code.startsWith("278")) return reply.code(400).send({ error: { code: "INVALID_ISDN", message: "ISDNは278で始まる13桁の番号です", details: {}, requestId: request.id } });
      return { info: await fetchIsdnProduct(request.params.code) };
    } catch (error) { return failure(reply, error); }
  });

  app.get<{ Params: { code: string } }>("/api/v1/isbn/:code", async (request, reply) => {
    try {
      requireAuthActor(options.database, request, "manager", options.authRequired);
      if (!/^97[89]\d{10}$/.test(request.params.code)) return reply.code(400).send({ error: { code: "INVALID_ISBN", message: "ISBNは978または979で始まる13桁の番号です", details: {}, requestId: request.id } });
      return { info: await fetchNdlIsbnProduct(request.params.code) };
    } catch (error) { return failure(reply, error); }
  });

  app.get<{ Params: { eventId: string; code: string } }>("/api/v1/events/:eventId/product-lookup/:code", async (request, reply) => {
    try {
      const actor = requireAuthActor(options.database, request, "manager", options.authRequired);
      if (options.authRequired && actor.eventId !== request.params.eventId) throw new Error("eventIdが一致しません");
      return await lookupProductCandidates(options.database, request.params.eventId, options.configDirectory, request.params.code);
    } catch (error) { return failure(reply, error); }
  });

  app.post<{ Params: { eventId: string }; Body: { productCode?: string; fieldName?: string; candidate?: unknown } }>("/api/v1/events/:eventId/product-lookup/adoptions", async (request, reply) => {
    try {
      const actor = requireAuthActor(options.database, request, "manager", options.authRequired);
      const allowedFields = new Set(["name", "seller", "manufacturer", "brand", "producer", "specification"]);
      if ((options.authRequired && actor.eventId !== request.params.eventId) || !request.body?.productCode || !request.body.fieldName || !allowedFields.has(request.body.fieldName) || !request.body.candidate || typeof request.body.candidate !== "object") throw new Error("候補採用情報が不正です");
      recordProductLookupAdoption(options.database, request.params.eventId, request.body.productCode, request.body.fieldName, request.body.candidate as never, actor.staffId);
      return { recorded: true };
    } catch (error) { return failure(reply, error); }
  });

  app.post<{ Params: { eventId: string }; Body: { productCode?: string; token?: string; feedback?: "negative" | "positive" } }>("/api/v1/events/:eventId/product-lookup/feedback", async (request, reply) => {
    try {
      const actor = requireAuthActor(options.database, request, "manager", options.authRequired);
      const token = String(request.body?.token ?? "").trim();
      if ((options.authRequired && actor.eventId !== request.params.eventId) || !request.body?.productCode || !token || !["negative", "positive"].includes(request.body.feedback ?? "")) throw new Error("商品名要素の評価情報が不正です");
      const feedback = request.body.feedback;
      if (feedback !== "negative" && feedback !== "positive") throw new Error("評価種別が不正です");
      recordProductLookupFeedback(options.database, request.params.eventId, request.body.productCode, token, feedback, actor.staffId);
      return { recorded: true };
    } catch (error) { return failure(reply, error); }
  });

  app.put<{ Params: { eventId: string }; Body: { catalog: EventCatalog; baseVersion?: string } }>("/api/v1/events/:eventId/management-config", async (request, reply) => {
    // 版検査から保存までを直列化し、同時PUT同士の競合（YAML書き出しの衝突含む）を防ぐ。
    const run = managementConfigSaveQueue.then(async () => {
    try {
      const actor = requireAuthActor(options.database, request, "manager", options.authRequired);
      if (!options.configDirectory) throw new Error("POS_EVENT_CONFIG_DIRが設定されていません");
      if (getOpenBusinessSession(options.database, request.params.eventId)) throw new Error("営業中は設定を保存できません");
      const catalog = importEventCatalog(JSON.stringify(request.body?.catalog));
      if (catalog.eventId !== request.params.eventId || (options.authRequired && actor.eventId !== catalog.eventId)) throw new Error("eventIdが一致しません");
      if (request.body?.baseVersion !== undefined) {
        const current = getCatalog(options.database, request.params.eventId);
        if (!current || catalogVersion(current.catalogJson) !== request.body.baseVersion) {
          throw new CheckoutError(409, "CONFIG_CONFLICT", "他の管理画面で設定が更新されています。再読込してから編集し直してください");
        }
      }
      assertStaffChangeKeepsAdmin(options.database, catalog);
      // YAMLへ書き出す前に検証し、印字できない設定がファイル側へ先行公開されないようにする。
      validateCatalogPrintability(catalog);
      await writeCatalog(options.configDirectory, catalog);
      const verified = await buildCatalog(options.configDirectory);
      const commitId = options.configRepository ? await commitConfig(options.configRepository, options.configDirectory, actor.responsibleNumber) : undefined;
      const record = saveCatalog(options.database, verified.eventId, exportEventCatalog(verified));
      synchronizeCatalogStaff(options.database, verified);
      options.database.prepare("INSERT INTO audit_log(event_id,action,entity_type,entity_id,detail_json,created_at) VALUES (?,'management_config_saved','event_catalog',?,?,?)").run(verified.eventId, verified.eventId, JSON.stringify({ actorId: actor.staffId, responsibleNumber: actor.responsibleNumber, gitCommitId: commitId ?? null }), new Date().toISOString());
      return { catalog: verified, catalogVersion: catalogVersion(record.catalogJson), updatedAt: record.updatedAt, gitCommitId: commitId ?? null };
    } catch (error) { return failure(reply, error); }
    });
    managementConfigSaveQueue = run.then(() => undefined, () => undefined);
    return run;
  });
}
