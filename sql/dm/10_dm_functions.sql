-- =============================================================================
-- Skinly · DM (Silver) layer · нормализационные функции
--
-- Всё в схеме `dm` — АДДИТИВНО. Raw-таблицы не изменяются, не читаются на
-- запись. Функции IMMUTABLE → их можно использовать в индексах/материализациях.
--
-- Запуск (идемпотентно):
--   psql "$DATABASE_URL" -f sql/dm/10_dm_functions.sql
-- =============================================================================

CREATE SCHEMA IF NOT EXISTS dm;

-- ── базовая чистка пробелов / nbsp ──────────────────────────────────────────
CREATE OR REPLACE FUNCTION dm.norm_ws(s text)
RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT nullif(
    btrim(regexp_replace(replace(coalesce(s,''), chr(160), ' '), '\s+', ' ', 'g')),
    ''
  );
$$;

-- ── снять html-теги и html-сущности ────────────────────────────────────────
CREATE OR REPLACE FUNCTION dm.strip_html(s text)
RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT dm.norm_ws(
    regexp_replace(
      regexp_replace(coalesce(s,''), '<[^>]+>', ' ', 'g'),
      '&[a-z#0-9]+;', ' ', 'gi'
    )
  );
$$;

-- ── валидный GTIN (EAN-8 / UPC-12 / EAN-13 / GTIN-14) по контрольной сумме ──
CREATE OR REPLACE FUNCTION dm.is_valid_ean(code text)
RETURNS boolean LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE n int; s int := 0; i int; w int;
BEGIN
  IF code IS NULL OR code !~ '^\d+$' THEN RETURN false; END IF;
  n := length(code);
  IF n NOT IN (8,12,13,14) THEN RETURN false; END IF;
  FOR i IN 1..n-1 LOOP
    -- вес 3/1, начиная с крайней правой цифры данных
    w := CASE WHEN ((n-1-i) % 2) = 0 THEN 3 ELSE 1 END;
    s := s + substr(code, i, 1)::int * w;
  END LOOP;
  RETURN ((10 - (s % 10)) % 10) = substr(code, n, 1)::int;
END $$;

-- ── мусорный ли бренд ───────────────────────────────────────────────────────
-- Мусор = пусто / unknown / только цифры / юрлицо / аномально длинный, ЛИБО
-- «строка состоит ТОЛЬКО из слов-плейсхолдеров отсутствия бренда».
--
-- Последнее — ключевое: сначала приводим к «голому» виду (lower, ё→е, любой
-- не-буквенно-цифровой символ → пробел, схлопывание). Кавычки/точки/подчёрки/
-- склейки пропадают:
--   '". нет товарного знака"'            → 'нет товарного знака'
--   '"\" отсутствует \" нет тов. знака"' → 'отсутствует нет товарного знака'
-- Затем проверяем, что ВСЯ строка — это последовательность слов из словаря
-- «нет бренда» (anchored ^…$). Поэтому реальные бренды не страдают: в
-- 'golden rose' / 'l oreal paris' / '20milli' / '1 all systems' /
-- 'zielinski rozen' есть токены вне словаря → полного совпадения нет.
CREATE OR REPLACE FUNCTION dm.is_garbage_brand(s text)
RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  WITH v AS (
    SELECT dm.norm_ws(
      regexp_replace(translate(lower(coalesce(s,'')), 'ё', 'е'),
                     '[^a-zа-я0-9 ]+', ' ', 'g')
    ) AS t
  ),
  w AS (   -- один токен «словаря отсутствия бренда» (PG regex без рекурсии)
    SELECT '(без|нет|не|товарн(ый|ого|ым)|знак(а|ом)?|бренд(а|ом)?|марк[аи]|'
        || 'отсутству(ет|ют)|пуст(ой|ого|ая|ым)|указан[оаы]?|данных)' AS pat
  )
  SELECT
    t IS NULL                                                    -- пусто / только символы
    OR t = 'unknown'
    OR t ~ '^\d+$'                                               -- только цифры
    OR t ~ '^(ооо|оао|зао|пао|ип|ао|тоо|чп)( |$)'                -- юрлицо
    OR length(t) > 50                                            -- аномально длинный
    -- вся строка = только слова-плейсхолдеры отсутствия бренда (^W( W)*$):
    OR t ~ ('^' || pat || '( ' || pat || ')*$')
  FROM v, w;
$$;

-- ── нормализованный бренд: чистый бренд (канонический регистр) или NULL ──────
-- Шаги:
--   1) мусор → NULL (dm.is_garbage_brand);
--   2) снять ™®© и «ёлочки»/прямые двойные кавычки-обёртки (апостроф ' и
--      амперсанд & сохраняем — нужны для «L'Oreal Paris», «Zielinski & Rozen»);
--   3) КАНОНИЗАЦИЯ РЕГИСТРА — чтобы «Dream republic» и «Dream Republic», «CONCEPT»
--      и «Concept», «LATTAFA» и «Lattafa» схлопывались в одно значение:
--        • известные бренды со спец-регистром (acronym-style) — из словаря
--          исключений (ключ = lower, только буквы/цифры): BBOne, JM Solution,
--          VT Cosmetics, TNL Professional, L'Oreal Paris …;
--        • всё остальное → initcap ("GOLDWELL"→"Goldwell",
--          "selective professional"→"Selective Professional",
--          "20milli"→"20milli", "1 All Systems"→"1 All Systems").
--
-- Расширять читаемость новых брендов = добавить строку в VALUES `ex`.
CREATE OR REPLACE FUNCTION dm.norm_brand(s text)
RETURNS text LANGUAGE sql IMMUTABLE AS $$
  WITH base AS (
    SELECT CASE
      WHEN dm.is_garbage_brand(s) THEN NULL
      ELSE dm.norm_ws(regexp_replace(coalesce(s,''), '[™®©«»"]+', ' ', 'g'))
    END AS cleaned
  ),
  k AS (
    SELECT cleaned,
      regexp_replace(lower(translate(coalesce(cleaned,''), 'ё', 'е')),
                     '[^a-z0-9]+', '', 'g') AS key
    FROM base
  ),
  ex(key, canon) AS (
    VALUES
      ('bbone',           'BBOne'),
      ('jmsolution',      'JM Solution'),       -- JM Solution / JM SOLUTION / JMSolution
      ('vtcosmetics',     'VT Cosmetics'),
      ('tnlprofessional', 'TNL Professional'),
      ('lorealparis',     'L''Oreal Paris')
      -- ← сюда добавлять новые бренды со спец-регистром
  )
  SELECT CASE
    WHEN k.cleaned IS NULL THEN NULL
    ELSE coalesce(ex.canon, initcap(k.cleaned))
  END
  FROM k LEFT JOIN ex ON ex.key = k.key;
$$;

-- ── ключ дедупликации бренда (lowercase, без знаков) ────────────────────────
CREATE OR REPLACE FUNCTION dm.brand_key(s text)
RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT lower(coalesce(dm.norm_brand(s), ''));
$$;

-- ── нормализованное название товара ─────────────────────────────────────────
-- strip html → снять служебные префиксы → снять хвостовой «/16» код →
-- схлопнуть пробелы → CAPS-строки привести к Initcap.
CREATE OR REPLACE FUNCTION dm.norm_name(s text)
RETURNS text LANGUAGE sql IMMUTABLE AS $$
  WITH a AS (SELECT dm.strip_html(s) AS v),
  b AS (  -- служебные префиксы маркетплейса/каталога
    SELECT regexp_replace(v, '^(купить|заказать|товар|product)\s*[:—-]?\s*', '', 'i') AS v FROM a
  ),
  c AS (  -- хвостовой служебный код вида « /16», « / 230»
    SELECT regexp_replace(v, '\s*/+\s*\d+\s*$', '', 'g') AS v FROM b
  ),
  d AS (SELECT dm.norm_ws(v) AS v FROM c)
  SELECT CASE
    WHEN v IS NULL THEN NULL
    -- ALL CAPS (рус/лат, >3 буквенных символов) → аккуратный регистр
    WHEN v = upper(v) AND v ~ '[А-ЯA-Z].*[А-ЯA-Z].*[А-ЯA-Z]'
      THEN initcap(lower(v))
    ELSE v
  END
  FROM d;
$$;

-- ── ключ дедупликации имени (lowercase, ё→е, только буквы/цифры) ────────────
CREATE OR REPLACE FUNCTION dm.name_key(s text)
RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT nullif(
    regexp_replace(
      translate(lower(coalesce(dm.norm_name(s), '')), 'ё', 'е'),
      '[^a-zа-я0-9]+', '', 'g'
    ),
    ''
  );
$$;

-- ── извлечь нормализованный объём из названия («150мл.»/«150 ML» → «150 мл») ─
CREATE OR REPLACE FUNCTION dm.extract_volume(s text)
RETURNS text LANGUAGE sql IMMUTABLE AS $$
  WITH m AS (
    SELECT (regexp_match(
      coalesce(s,''),
      '(\d+(?:[.,]\d+)?)\s*(мл|ml|мг|mg|гр|г|g|л|l|шт)\M', 'i'
    )) AS g
  )
  SELECT CASE WHEN g IS NULL THEN NULL ELSE
    replace(g[1], ',', '.') || ' ' ||
    CASE lower(g[2])
      WHEN 'ml' THEN 'мл' WHEN 'l' THEN 'л' WHEN 'g' THEN 'г'
      WHEN 'гр' THEN 'г' WHEN 'mg' THEN 'мг' ELSE lower(g[2])
    END
  END
  FROM m;
$$;

-- ── уровень категорийного пути → сравнимый ключ ─────────────────────────────
-- lower + ё→е + схлопывание пробелов + '' → NULL.
-- Вынесено из 20_dm_products.sql, где та же формула была заинлайнена для
-- lvl2: теперь маппинг категорий читает три уровня (lvl1/lvl2/lvl3) и должен
-- нормализовать их одинаково.
CREATE OR REPLACE FUNCTION dm.norm_cat_level(s text)
RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT dm.norm_ws(translate(lower(coalesce(s, '')), 'ё', 'е'));
$$;

DO $cat_smoke$
BEGIN
  ASSERT dm.norm_cat_level('  Средства   и АКСЕССУАРЫ для волос ')
         = 'средства и аксессуары для волос', 'norm_cat_level: схлопывание/регистр';
  ASSERT dm.norm_cat_level('Для тёла') = 'для тела', 'norm_cat_level: ё→е';
  ASSERT dm.norm_cat_level('   ') IS NULL, 'norm_cat_level: пусто → NULL';
  ASSERT dm.norm_cat_level(NULL) IS NULL, 'norm_cat_level: NULL → NULL';
END $cat_smoke$;

-- ── INCI/состав: сырую строку → нормализованный массив ──────────────────────
-- split по , ; / · • | → trim → lower → снять маркеры *•· и кавычки → dedup.
-- Запятая ВНУТРИ числа («1,2-Hexanediol») защищена и ингредиент не рвётся.
CREATE OR REPLACE FUNCTION dm.norm_ingredients(raw text)
RETURNS text[] LANGUAGE sql IMMUTABLE AS $$
  WITH protected AS (
    -- Защита запятой ВНУТРИ чисел («1,2-Hexanediol», «1,3-Butylene Glycol»,
    -- «1,2-гександиол»): временно прячем её (chr(1)), чтобы разделитель-запятая
    -- не разорвал химическое имя. Запятая после числа перед словом
    -- («CI 14720, CI 16255») под защиту НЕ попадает — справа не цифра.
    SELECT regexp_replace(coalesce(raw,''), '(\d),(\d)', '\1' || chr(1) || '\2', 'g') AS r
  ),
  parts AS (
    SELECT ord, dm.norm_ws(
      -- вернуть защищённую запятую и срезать буллеты/звёздочки/кавычки внутри токена
      regexp_replace(replace(lower(tok), chr(1), ','), '[*•·«»"'']', '', 'g')
    ) AS ing
    -- Разделители списка: , ; / и буллеты · • | — часть брендов перечисляет
    -- INCI буллетами (Garnier «• AQUA • …», Fabrik «OIL · ISOPROPYL …»,
    -- ENOUGH «Fragrance|Perfume|Parfum»), а не запятыми.
    FROM protected, regexp_split_to_table(protected.r, '[,;/·•|]') WITH ORDINALITY AS t(tok, ord)
  ),
  filt AS (
    SELECT ord, ing FROM parts
    WHERE ing IS NOT NULL AND length(ing) BETWEEN 2 AND 200
  ),
  dedup AS (  -- первый по порядку экземпляр каждого ингредиента
    SELECT DISTINCT ON (ing) ord, ing FROM filt ORDER BY ing, ord
  )
  SELECT array_agg(ing ORDER BY ord) FROM dedup;
$$;

-- ── smoke: разделители ·•| и защита запятой внутри чисел ─────────────────────
DO $ing_smoke$
BEGIN
  ASSERT dm.norm_ingredients('Aqua, 1,2-Hexanediol, Glycerin')
         = ARRAY['aqua','1,2-hexanediol','glycerin'],
    'norm_ingredients: запятая внутри 1,2-Hexanediol не должна разрывать ингредиент';
  ASSERT dm.norm_ingredients('AQUA • GLYCERIN • DIMETHICONE • SILICA')
         = ARRAY['aqua','glycerin','dimethicone','silica'],
    'norm_ingredients: буллет • как разделитель';
  ASSERT dm.norm_ingredients('OIL · ISOPROPYL PALMITATE · LAURETH-2')
         = ARRAY['oil','isopropyl palmitate','laureth-2'],
    'norm_ingredients: средняя точка · как разделитель';
  ASSERT dm.norm_ingredients('Fragrance|Perfume|Parfum, Betaine')
         = ARRAY['fragrance','perfume','parfum','betaine'],
    'norm_ingredients: вертикальная черта | как разделитель';
  ASSERT dm.norm_ingredients('Соль морская, CI 14720, CI 16255, глицерин')
         = ARRAY['соль морская','ci 14720','ci 16255','глицерин'],
    'norm_ingredients: запятая после числа перед словом — настоящий разделитель';
  ASSERT dm.norm_ingredients('вода, глицерин, натрия хлорид, лимонная кислота')
         = ARRAY['вода','глицерин','натрия хлорид','лимонная кислота'],
    'norm_ingredients: обычный русский comma-separated состав';
END
$ing_smoke$;

-- ── quality_score 0..100 (полнота + чистота полей) ──────────────────────────
CREATE OR REPLACE FUNCTION dm.quality_score(
  has_valid_barcode boolean,
  brand text,            -- уже нормализованный (NULL = мусор/нет)
  name  text,            -- уже нормализованное
  image text,
  ingredients text[],
  category text          -- NULL/'Прочее' = не распознана
)
RETURNS int LANGUAGE sql IMMUTABLE AS $$
  SELECT least(100, greatest(0,
      (CASE WHEN has_valid_barcode THEN 30 ELSE 0 END)
    + (CASE WHEN brand IS NOT NULL THEN 20 ELSE 0 END)
    + (CASE WHEN name IS NOT NULL AND length(name) BETWEEN 5 AND 150 THEN 20 ELSE 0 END)
    + (CASE WHEN image IS NOT NULL AND image <> ''
              AND image !~* '1x1|placeholder|no[-_]image|default' THEN 10 ELSE 0 END)
    + (CASE WHEN ingredients IS NOT NULL AND cardinality(ingredients) >= 2 THEN 15 ELSE 0 END)
    + (CASE WHEN category IS NOT NULL AND category <> 'Прочее' THEN 5 ELSE 0 END)
  ));
$$;

-- =============================================================================
-- SMOKE: самопроверка нормализации бренда (выполняется при apply файла).
-- Падает с ошибкой, если правило сломано. Чисто для валидации, ничего не пишет.
-- =============================================================================
DO $smoke$
BEGIN
  -- 1–6: плейсхолдеры «нет бренда» → NULL (в т.ч. в кавычках/точках/склейках)
  ASSERT dm.norm_brand('Без товарного знака') IS NULL;
  ASSERT dm.norm_brand('без товарного знака') IS NULL;
  ASSERT dm.norm_brand('БЕЗ ТОВАРНОГО ЗНАКА') IS NULL;
  ASSERT dm.norm_brand('нет товарного знака') IS NULL;
  ASSERT dm.norm_brand('Нет товарного знака') IS NULL;
  ASSERT dm.norm_brand('Отсутствует') IS NULL;
  ASSERT dm.norm_brand('отсутствует') IS NULL;
  ASSERT dm.norm_brand('Нет') IS NULL;
  ASSERT dm.norm_brand('нет') IS NULL;
  ASSERT dm.norm_brand('Без бренда') IS NULL;
  ASSERT dm.norm_brand('пустой бренд') IS NULL;
  ASSERT dm.norm_brand('. нет товарного знака') IS NULL;
  ASSERT dm.norm_brand('_ без товарного знака') IS NULL;
  ASSERT dm.norm_brand('" отсутствует " нет товарного знака') IS NULL;
  ASSERT dm.norm_brand('''  Нет товарного знака "') IS NULL;

  -- 7: реальные бренды НЕ ломаются
  ASSERT dm.norm_brand('Golden Rose')      = 'Golden Rose';
  ASSERT dm.norm_brand('L''Oreal Paris')   = 'L''Oreal Paris';   -- апостроф сохранён
  ASSERT dm.norm_brand('20milli')          = '20milli';          -- цифры не ломаем
  ASSERT dm.norm_brand('1 All Systems')    = '1 All Systems';
  ASSERT dm.norm_brand('Zielinski & Rozen')= 'Zielinski & Rozen'; -- амперсанд сохранён

  -- 8: канонизация регистра — варианты схлопываются
  ASSERT dm.norm_brand('Dream republic') = dm.norm_brand('Dream Republic');
  ASSERT dm.norm_brand('CONCEPT')        = dm.norm_brand('Concept');
  ASSERT dm.norm_brand('AVON')           = dm.norm_brand('Avon');
  ASSERT dm.norm_brand('LATTAFA')        = dm.norm_brand('Lattafa');
  ASSERT dm.norm_brand('DIKSON')         = dm.norm_brand('Dikson');
  ASSERT dm.norm_brand('GOLDWELL')       = 'Goldwell';
  ASSERT dm.norm_brand('SELECTIVE PROFESSIONAL') = 'Selective Professional';
  -- известные бренды со спец-регистром (acronym-style) и схлопывание вариантов
  ASSERT dm.norm_brand('bbone')      = 'BBOne';
  ASSERT dm.norm_brand('BBOne')      = 'BBOne';
  ASSERT dm.norm_brand('JM SOLUTION')= 'JM Solution';
  ASSERT dm.norm_brand('JMSolution') = 'JM Solution';
  ASSERT dm.norm_brand('vt cosmetics') = 'VT Cosmetics';
  ASSERT dm.norm_brand('TNL professional') = 'TNL Professional';

  RAISE NOTICE 'dm.norm_brand smoke: OK';
END
$smoke$;

-- Быстрая ручная проверка (ожидаемые значения справа):
--   SELECT dm.norm_brand('Без товарного знака') IS NULL;                  -- t
--   SELECT dm.norm_brand('Dream republic') = dm.norm_brand('Dream Republic'); -- t
--   SELECT dm.norm_brand('CONCEPT') = dm.norm_brand('Concept');           -- t
--   SELECT dm.norm_brand('L''Oreal Paris');                               -- L'Oreal Paris
--   SELECT dm.norm_brand('GOLDWELL');                                     -- Goldwell
--   SELECT dm.norm_brand('20milli');                                      -- 20milli
--
-- После применения этого файла ПЕРЕСОЗДАТЬ материализацию:
--   psql "$DATABASE_URL" -f sql/dm/20_dm_products.sql
--   (или: SELECT dm.refresh_dm_products();  если структура MV не менялась)
