/**
 * Подружка (podrygka.ru) → Skinly. CLI этапов скрейпа.
 *
 *   ЭТАП 1  scrape        sitemap → HTTP-карточки → data/raw/podrygka-products.jsonl
 *           retry-failed  повтор неудачных карточек из failed-products.jsonl
 *   ЭТАП 2  normalize     raw JSONL → data/podrygka/normalized-products.jsonl (без БД)
 *   ЭТАП 3+ дедуп/импорт  scripts/catalog-import (источник `podrygka`):
 *                         npm run catalog:import -- podrygka --limit 20            # dry-run
 *                         npm run catalog:import -- podrygka --stages resolve,match,write --apply
 *
 *   dry-run       scrape --sample --limit N → normalize → catalog:import (read-only)
 *                 одной командой; результат — reports/catalog-import/podrygka-<run>/audit.jsonl
 *   check-parser  офлайн-проверка парсера на HTML-фикстурах data/podrygka/fixtures/*.html
 *
 * Примеры:
 *   npm run podrygka:scrape -- --limit 20 --sample
 *   npm run podrygka:scrape -- --all
 *   npm run podrygka:normalize -- --verbose
 *   npm run podrygka:dry-run -- --limit 20
 *   npm run podrygka:check-parser
 *
 * Штрихкоды (EAN) этот пайплайн не ищет — отдельный этап.
 */

import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { DEFAULT_CONCURRENCY, PATHS } from "./config";
import { log, setDebug, ts } from "./logger";
import { normalizeProduct } from "./normalize";
import { parseProductHtml } from "./parser";
import { runNormalize } from "./stage-normalize";
import { runRetryFailed, runScrape } from "./stage-scrape";

const { values: args, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    limit: { type: "string", default: "0" },
    offset: { type: "string", default: "0" },
    "product-url": { type: "string" },
    /** Ограничить префиксом пути URL карточки: ukhod, ukhod/litso, makiyazh … */
    "path-prefix": { type: "string" },
    /** Репрезентативная выборка round-robin по подкатегориям. */
    sample: { type: "boolean", default: false },
    all: { type: "boolean", default: false },
    concurrency: { type: "string", default: String(DEFAULT_CONCURRENCY) },
    refetch: { type: "boolean", default: false },
    "refresh-sitemap": { type: "boolean", default: false },
    "include-review": { type: "boolean", default: false },
    debug: { type: "boolean", default: false },
    verbose: { type: "boolean", default: false },
    /** dry-run: пропустить этап scrape (уже скачано). */
    "skip-scrape": { type: "boolean", default: false },
    /** check-parser: конкретный файл/каталог фикстур. */
    fixtures: { type: "string" },
    json: { type: "boolean", default: false },
  },
});

const LIMIT = parseInt(args.limit ?? "0", 10) || 0;
const OFFSET = parseInt(args.offset ?? "0", 10) || 0;
const CONCURRENCY = parseInt(args.concurrency ?? "1", 10) || DEFAULT_CONCURRENCY;
setDebug(args.debug ?? false);

function usage(): void {
  log("Подружка — этапы скрейпа (импорт — через catalog-import, источник `podrygka`):");
  log("  scrape        этап 1: sitemap → карточки → data/raw/podrygka-products.jsonl");
  log("  retry-failed  этап 1: повтор неудачных из failed-products.jsonl");
  log("  normalize     этап 2: raw JSONL → data/podrygka/normalized-products.jsonl");
  log("  dry-run       scrape --sample → normalize → catalog:import (read-only) одной командой");
  log("  check-parser  парсер на HTML-фикстурах data/podrygka/fixtures/*.html (офлайн)");
  log("");
  log("Флаги: --limit N --offset N --sample --all --path-prefix ukhod/litso --product-url URL");
  log("       --concurrency N --refetch --refresh-sitemap --include-review --debug --verbose --skip-scrape");
}

/* ───────── check-parser: офлайн по фикстурам ───────── */

async function runCheckParser(): Promise<void> {
  const target = args.fixtures ?? PATHS.fixturesDir;
  const st = await fs.stat(target).catch(() => null);
  if (!st) {
    log(`Фикстур нет: ${target}. Сохраните HTML карточек (curl -A "Mozilla/5.0 …" URL > data/podrygka/fixtures/<id>.html).`);
    process.exitCode = 1;
    return;
  }
  const files = st.isDirectory()
    ? (await fs.readdir(target)).filter((f) => f.endsWith(".html")).map((f) => path.join(target, f))
    : [target];
  let ok = 0;
  for (const file of files.sort()) {
    const html = await fs.readFile(file, "utf-8");
    // URL восстанавливаем из canonical внутри HTML; имя файла — только подсказка id.
    const idFromName = path.basename(file).match(/(\d{4,})/)?.[1] ?? "0";
    const canonical = html.match(/<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']+)["']/i)?.[1]
      ?? html.match(/<link[^>]+href=["']([^"']+)["'][^>]+rel=["']canonical["']/i)?.[1];
    const url = canonical ?? `https://www.podrygka.ru/catalog/x/${idFromName}-fixture/`;
    try {
      const raw = parseProductHtml(html, url);
      const norm = normalizeProduct(raw);
      ok++;
      if (args.json) {
        log(JSON.stringify({ file: path.basename(file), raw, normalized: norm.product, skip: norm.skip, flags: norm.flags }, null, 2));
        continue;
      }
      log(`\n═══ ${path.basename(file)} → id=${raw.externalId}`);
      log(`name:        ${raw.name}`);
      log(`brand:       ${raw.brand}   → ${norm.product?.brand ?? "(skip)"}`);
      log(`breadcrumbs: ${raw.breadcrumbs.join(" › ") || "—"}   path=${raw.pathCategories.join("/")}`);
      log(`category:    ${norm.product?.category ?? "—"}   volume=${norm.product?.volumeHint ?? "—"}   country=${norm.product?.country ?? "—"}`);
      log(`image:       ${raw.imageUrl ?? "—"}   (+${raw.additionalImageUrls.length})`);
      log(`chars:       ${JSON.stringify(raw.characteristics)}`);
      log(`description: ${(raw.description ?? "—").slice(0, 160)}${(raw.description?.length ?? 0) > 160 ? "…" : ""}`);
      log(`usage:       ${(raw.usage ?? "—").slice(0, 100)}${(raw.usage?.length ?? 0) > 100 ? "…" : ""}`);
      log(`composition: ${(raw.composition ?? "— (нет секции «Состав»)").slice(0, 300)}${(raw.composition?.length ?? 0) > 300 ? "…" : ""}`);
      if (norm.skip) log(`SKIP:        ${norm.skip.reason} ${norm.skip.detail ?? ""}`);
      const warn: string[] = [];
      if (!raw.name) warn.push("нет name");
      if (!raw.brand) warn.push("нет brand");
      if (!raw.imageUrl) warn.push("нет image");
      if (!raw.composition) warn.push("нет composition");
      if (!raw.description) warn.push("нет description");
      if (raw.breadcrumbs.length === 0) warn.push("нет breadcrumbs");
      if (Object.keys(raw.characteristics).length === 0) warn.push("нет characteristics");
      if (raw.characteristics["Артикул"] && raw.characteristics["Артикул"].replace(/\D+/g, "") !== raw.externalId) warn.push("артикул ≠ id из URL");
      if (warn.length) log(`⚠ ${warn.join(", ")}`);
    } catch (e) {
      log(`\n═══ ${path.basename(file)}: ОШИБКА ПАРСЕРА — ${(e as Error).message}`);
    }
  }
  log(`\ncheck-parser: файлов ${files.length}, распарсено ${ok}`);
}

/* ───────── dry-run: scrape → normalize → catalog-import (read-only) ───────── */

function runChild(cmd: string, argv: string[]): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(cmd, argv, { stdio: "inherit", cwd: PATHS.root, shell: process.platform === "win32" });
    child.on("close", (code) => resolve(code ?? 1));
  });
}

async function runDryRun(): Promise<void> {
  const limit = LIMIT > 0 ? LIMIT : 20;
  log(`═══ podrygka dry-run: limit=${limit} — БД только читается, ничего не пишется ═══\n`);
  if (!args["skip-scrape"]) {
    await runScrape({
      limit,
      offset: OFFSET,
      productUrl: args["product-url"],
      pathPrefix: args["path-prefix"],
      sample: true,
      all: false,
      concurrency: CONCURRENCY,
      debug: args.debug ?? false,
      refetch: args.refetch ?? false,
      refreshSitemap: args["refresh-sitemap"] ?? false,
      includeReview: args["include-review"] ?? false,
    });
  }
  await runNormalize({ limit: 0, verbose: args.verbose ?? false });

  ts("stage 3–6 (match + write DRY-RUN): scripts/catalog-import podrygka");
  const code = await runChild(
    process.execPath,
    [
      require.resolve("tsx/cli"),
      path.join(PATHS.root, "scripts", "catalog-import", "index.ts"),
      "podrygka",
      "--stages", "resolve,match,write",
      "--limit", String(limit),
    ],
  );
  if (code !== 0) process.exitCode = code;
}

/* ───────── dispatcher ───────── */

async function main(): Promise<void> {
  const cmd = positionals[0];
  switch (cmd) {
    case "scrape":
      await runScrape({
        limit: LIMIT,
        offset: OFFSET,
        productUrl: args["product-url"],
        pathPrefix: args["path-prefix"],
        sample: args.sample ?? false,
        all: args.all ?? false,
        concurrency: CONCURRENCY,
        debug: args.debug ?? false,
        refetch: args.refetch ?? false,
        refreshSitemap: args["refresh-sitemap"] ?? false,
        includeReview: args["include-review"] ?? false,
      });
      break;
    case "retry-failed":
      await runRetryFailed({ concurrency: CONCURRENCY, debug: args.debug ?? false });
      break;
    case "normalize":
      await runNormalize({ limit: LIMIT, verbose: args.verbose ?? false });
      break;
    case "dry-run":
      await runDryRun();
      break;
    case "check-parser":
      await runCheckParser();
      break;
    default:
      usage();
      process.exitCode = cmd ? 1 : 0;
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
