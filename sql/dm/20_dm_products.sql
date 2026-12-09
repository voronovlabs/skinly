-- =============================================================================
-- Skinly · DM (Silver) layer · материализованное представление dm.dm_products
--
-- raw ("NationalCatalogRawProduct") → dm.dm_products → API → Mobile/Web.
-- Полностью АДДИТИВНО: ничего в raw не меняется. Очистка — здесь, не в парсере.
--
-- Запуск (после 10_dm_functions.sql):
--   psql "$DATABASE_URL" -f sql/dm/20_dm_products.sql
--
-- Бизнес-ключ (приоритет):
--   1) barcode (валидный EAN)                         → 'bc:<barcode>'
--   2) barcode+brand (когда штрихкод неуникален)      → дедуп внутри 'bc:'
--   3) normalized_name + brand + volume               → 'nb:'/'nv:'
-- Дедуп: внутри ключа берём строку с максимальным quality_score, затем
-- самую свежую (scrapedAt).
--
-- ── МНОГОИСТОЧНИКОВОСТЬ (2026-08) ───────────────────────────────────────────
-- Раньше здесь стояло жёсткое `WHERE source = 'national_catalog'`, из-за чего
-- товары любых других источников не попадали в DM и, как следствие, вообще
-- не участвовали в рекомендациях (lib/db/repositories/dm-recommendations.ts
-- читает ТОЛЬКО dm.*). Теперь список источников вынесен в CTE `src`.
--
-- Добавление источника = одна строка в `src` + при необходимости ветка в
-- маппинге категорий. См. docs/catalog-import-architecture.md.
--
-- ВАЖНО — схлопывание по business_key: товар с тем же валидным EAN из разных
-- источников даёт ОДИН business_key 'bc:<ean>' и остаётся одной строкой.
-- Побеждает запись с большим quality_score, при равенстве — более свежая по
-- scrapedAt. Это осознанное поведение (один физический товар = одна витрина),
-- но означает, что новый источник может ВЫТЕСНИТЬ существующую строку, а не
-- добавить новую. Колонка `source` показывает победителя.
-- =============================================================================

CREATE EXTENSION IF NOT EXISTS pg_trgm;

DROP MATERIALIZED VIEW IF EXISTS dm.dm_products;

CREATE MATERIALIZED VIEW dm.dm_products AS
WITH src(source) AS (
  -- ← Единственное место, где перечислены источники DM-витрины.
  --    Порядок значения не имеет.
  VALUES ('national_catalog'), ('magnit_cosmetic'), ('podrygka')
),
base AS (
  SELECT
    r.source                                                         AS source,
    r.barcode                                                        AS barcode_src,
    dm.is_valid_ean(r.barcode)                                       AS is_valid_barcode,
    r.payload->>'brand'                                              AS brand_src,
    dm.norm_brand(r.payload->>'brand')                               AS brand_normalized,
    r.payload->>'title'                                              AS name_src,
    dm.norm_name(r.payload->>'title')                                AS product_name_normalized,
    dm.extract_volume(r.payload->>'title')                           AS volume,
    nullif(btrim(r.payload->>'imageUrl'), '')                        AS image_url,
    r.payload->>'compositionRaw'                                     AS ingredients_raw,
    dm.norm_ingredients(r.payload->>'compositionRaw')                AS ingredients_normalized,
    -- lvl1/lvl2/lvl3 категорийного пути. national_catalog исторически
    -- использует только lvl2; у ритейлеров осмысленная категория лежит
    -- глубже, поэтому достаём все три уровня.
    dm.norm_cat_level(r.payload->'categoryPath'->>0)                 AS lvl1,
    dm.norm_cat_level(r.payload->'categoryPath'->>1)                 AS lvl2,
    dm.norm_cat_level(r.payload->'categoryPath'->>2)                 AS lvl3,
    r."sourceUrl"                                                    AS raw_source_url,
    r."scrapedAt"                                                    AS scraped_at,
    r."createdAt"                                                    AS raw_created_at
  FROM "NationalCatalogRawProduct" r
  JOIN src ON src.source = r.source
),
mapped AS (
  SELECT b.*,
    CASE
      -- ── national_catalog: маппинг по lvl2. НЕ ТРОГАТЬ ────────────────────
      -- Ветка полностью идентична прежней логике: для существующих товаров
      -- поведение витрины не меняется ни на одну строку.
      WHEN b.source = 'national_catalog' THEN
        CASE b.lvl2
          WHEN 'средства и аксессуары для волос'                  THEN 'Волосы'
          WHEN 'косметика для волос'                              THEN 'Волосы'
          WHEN 'декоративная и уходовая косметика'                THEN 'Лицо'
          WHEN 'парфюмерия'                                       THEN 'Парфюм'
          WHEN 'мыло и средства для мытья'                        THEN 'Очищение'
          WHEN 'косметические и туалетные средства'               THEN 'Тело'
          WHEN 'средства для ухода за полостью рта'               THEN 'Полость рта'
          WHEN 'средства для гигиены полости рта'                 THEN 'Полость рта'
          WHEN 'средства и инструменты для бритья и депиляции'    THEN 'Бритьё и депиляция'
          WHEN 'дезодоранты, антиперспиранты'                     THEN 'Дезодоранты'
          WHEN 'дезодоранты и антиперспиранты'                    THEN 'Дезодоранты'
          ELSE 'Прочее'
        END

      -- ── magnit_cosmetic: навигационная рубрикация магазина ──────────────
      -- Словари источников НЕ пересекаются: у national_catalog lvl2 — это
      -- товарные группы ОКПД-стиля, у Магнита — рубрики каталога
      -- («уход / для лица / сыворотки»). Порядок веток важен: сначала
      -- специфичный lvl3, затем более общие lvl1/lvl2.
      -- Замерено на 612 товарах: распознаётся 595 (97.2 %).
      WHEN b.source = 'magnit_cosmetic' THEN
        CASE
          WHEN b.lvl3 IN ('уход за полостью рта', 'для зубов и десен')
            THEN 'Полость рта'
          WHEN b.lvl3 = 'дезодоранты'
            THEN 'Дезодоранты'
          WHEN b.lvl3 IN ('для бритья', 'депиляция и эпиляция', 'уход за бородой')
            THEN 'Бритьё и депиляция'
          WHEN b.lvl1 = 'парфюмерия'
            THEN 'Парфюм'
          WHEN b.lvl1 = 'волосы' OR b.lvl3 = 'для волос'
            THEN 'Волосы'
          -- Гели/мыло для тела — Очищение. Умывание для лица сюда НЕ попадает
          -- (lvl3 = 'очищение и демакияж') и уходит в 'Лицо' ниже.
          WHEN b.lvl3 IN ('для душа и ванны', 'мыло', 'для купания', 'гели для душа')
            THEN 'Очищение'
          WHEN b.lvl2 = 'для лица' OR b.lvl1 = 'макияж'
            THEN 'Лицо'
          WHEN b.lvl2 = 'для тела' OR b.lvl3 = 'уход за кожей'
            THEN 'Тело'
          -- Осознанно вне витрины: женская гигиена (11), маникюр/педикюр (4),
          -- детская косметика и парфюмерия (2) — для них нет категории в
          -- словаре и они не относятся к уходу за кожей.
          ELSE 'Прочее'
        END

      -- ── podrygka: рубрики каталога podrygka.ru (хлебные крошки карточки) ──
      -- Словарь навигации магазина: «Уход» / «Уход за лицом» / «Кремы»… Названия
      -- рубрик могут переименовываться, поэтому ветка матчит по ключевым словам
      -- всех трёх уровней, а не по точным строкам. Порядок веток важен.
      WHEN b.source = 'podrygka' THEN
        CASE
          WHEN concat_ws(' ', b.lvl1, b.lvl2, b.lvl3) ~ '(полост\w* рта|зуб)'
            THEN 'Полость рта'
          WHEN concat_ws(' ', b.lvl2, b.lvl3) ~ 'дезодорант|антиперспирант'
            THEN 'Дезодоранты'
          WHEN concat_ws(' ', b.lvl2, b.lvl3) ~ 'брить|депиляц|эпиляц|бород'
            THEN 'Бритьё и депиляция'
          WHEN b.lvl1 ~ 'парфюм' OR b.lvl2 ~ 'парфюм'
            THEN 'Парфюм'
          WHEN b.lvl1 ~ 'волос' OR b.lvl2 ~ 'волос'
            THEN 'Волосы'
          WHEN concat_ws(' ', b.lvl2, b.lvl3) ~ '(для душа|для ванн|мыло|для купания)'
            THEN 'Очищение'
          WHEN b.lvl1 ~ '(макияж|декоративн)' OR b.lvl2 ~ '(лиц|макияж)' OR b.lvl3 ~ 'лиц'
            THEN 'Лицо'
          WHEN b.lvl2 ~ '(тел|рук|ног|загар|солнц)' OR b.lvl3 ~ '(тел|рук|ног)'
            THEN 'Тело'
          ELSE 'Прочее'
        END

      ELSE 'Прочее'
    END AS category,
    CASE
      WHEN dm.is_valid_ean(b.barcode_src)
        THEN 'bc:' || b.barcode_src
      WHEN dm.brand_key(b.brand_src) <> ''
        THEN 'nb:' || dm.brand_key(b.brand_src) || '|' ||
             coalesce(dm.name_key(b.name_src), '') || '|' || coalesce(b.volume, '')
      ELSE 'nv:' || coalesce(dm.name_key(b.name_src), '') || '|' || coalesce(b.volume, '')
    END AS business_key
  FROM base b
  WHERE dm.name_key(b.name_src) IS NOT NULL      -- строки без осмысленного имени отбрасываем
),
scored AS (
  SELECT m.*,
    dm.quality_score(m.is_valid_barcode, m.brand_normalized,
                     m.product_name_normalized, m.image_url,
                     m.ingredients_normalized, m.category) AS quality_score
  FROM mapped m
),
ranked AS (
  SELECT s.*,
    row_number() OVER (
      PARTITION BY s.business_key
      ORDER BY s.quality_score DESC, s.scraped_at DESC NULLS LAST
    ) AS rn
  FROM scored s
)
SELECT
  business_key,
  CASE WHEN is_valid_barcode THEN barcode_src ELSE NULL END  AS barcode,
  is_valid_barcode,
  brand_src                                                  AS brand,
  brand_normalized,
  name_src                                                   AS product_name,
  product_name_normalized,
  volume,
  category,
  image_url,
  ingredients_raw,
  ingredients_normalized,
  -- Было захардкожено 'national_catalog' — теперь реальный источник строки,
  -- победившей дедуп по business_key.
  source,
  quality_score,
  raw_source_url,
  raw_created_at                                             AS created_at,
  scraped_at                                                 AS updated_at
FROM ranked
WHERE rn = 1;

-- ── Индексы ─────────────────────────────────────────────────────────────────
-- UNIQUE по business_key обязателен для REFRESH ... CONCURRENTLY.
CREATE UNIQUE INDEX IF NOT EXISTS dm_products_pk
  ON dm.dm_products (business_key);

CREATE INDEX IF NOT EXISTS dm_products_barcode
  ON dm.dm_products (barcode) WHERE barcode IS NOT NULL;

CREATE INDEX IF NOT EXISTS dm_products_category
  ON dm.dm_products (category);

CREATE INDEX IF NOT EXISTS dm_products_quality
  ON dm.dm_products (quality_score DESC);

-- Быстрый поиск по имени/бренду (ILIKE %q%) — триграммы вместо full scan.
CREATE INDEX IF NOT EXISTS dm_products_name_trgm
  ON dm.dm_products USING gin (product_name_normalized gin_trgm_ops);
CREATE INDEX IF NOT EXISTS dm_products_brand_trgm
  ON dm.dm_products USING gin (brand_normalized gin_trgm_ops);

-- ── Ежедневный refresh ──────────────────────────────────────────────────────
-- CONCURRENTLY не блокирует читателей (нужен UNIQUE-индекс выше).
CREATE OR REPLACE FUNCTION dm.refresh_dm_products()
RETURNS void LANGUAGE sql AS $$
  REFRESH MATERIALIZED VIEW CONCURRENTLY dm.dm_products;
$$;

-- Вариант A — pg_cron (если расширение установлено):
--   CREATE EXTENSION IF NOT EXISTS pg_cron;
--   SELECT cron.schedule('dm_products_daily', '0 4 * * *', $$SELECT dm.refresh_dm_products();$$);
--
-- Вариант B — внешний планировщик (cron на сервере / app scheduler):
--   psql "$DATABASE_URL" -c "SELECT dm.refresh_dm_products();"
--
-- Первичная материализация уже выполнена CREATE MATERIALIZED VIEW выше.
