#!/usr/bin/env bash
#
# Применение DM-слоя в правильном порядке.
#
#   bash scripts/dm/apply-dm-layer.sh            # применить
#   bash scripts/dm/apply-dm-layer.sh --dry-run  # только показать план
#
# ── ЗАЧЕМ ОТДЕЛЬНЫЙ СКРИПТ ──────────────────────────────────────────────────
#
# 1. psql, а не Prisma. В 10_dm_functions.sql 24 вхождения `$$` — тела
#    функций. Prisma не умеет multi-statement, а наивный split по ';'
#    разорвал бы тело функции посередине.
#
# 2. Порядок сноса. sql/dm/20_dm_products.sql начинается с
#    `DROP MATERIALIZED VIEW IF EXISTS dm.dm_products;`, но от dm_products
#    ЗАВИСЯТ три другие витрины:
#       dm.product_ingredient_features  (32_*)
#       dm.product_canonical            (34_*)
#       dm.reco_profile_feed            (34_*)
#    Без предварительного сноса зависимых PostgreSQL откажет:
#       ERROR: cannot drop materialized view dm.dm_products because other
#              objects depend on it
#    Поэтому зависимые снимаются ЯВНО и в обратном порядке. CASCADE
#    намеренно не используется: он молча снёс бы всё, что сослалось на
#    витрину, включая то, о чём мы не знаем.
#
# ── ПРОСТОЙ ВИТРИНЫ ─────────────────────────────────────────────────────────
# Между DROP и пересозданием рекомендации работают по legacy-пути
# (dm-recommendations.ts определяет отсутствие MV через to_regclass).
# Выполнять в окно низкого трафика.

set -euo pipefail

DRY_RUN=0
[[ "${1:-}" == "--dry-run" ]] && DRY_RUN=1

: "${DATABASE_URL:?DATABASE_URL не задан}"

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SQL="$ROOT/sql/dm"

run_sql() {
  local desc="$1" stmt="$2"
  echo "  → $desc"
  [[ $DRY_RUN -eq 1 ]] && return 0
  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -q -c "$stmt"
}

run_file() {
  local desc="$1" file="$2"
  echo "  → $desc  ($(basename "$file"))"
  [[ $DRY_RUN -eq 1 ]] && return 0
  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -q -f "$file"
}

echo
echo "═══ Применение DM-слоя ═══"
[[ $DRY_RUN -eq 1 ]] && echo "РЕЖИМ: DRY-RUN, ничего не выполняется"
echo

echo "1. Снос зависимых витрин (обратный порядок зависимостей)"
run_sql "DROP dm.reco_profile_feed"          "DROP MATERIALIZED VIEW IF EXISTS dm.reco_profile_feed;"
run_sql "DROP dm.product_canonical"          "DROP MATERIALIZED VIEW IF EXISTS dm.product_canonical;"
run_sql "DROP dm.product_ingredient_features" "DROP MATERIALIZED VIEW IF EXISTS dm.product_ingredient_features;"

echo
echo "2. Функции (идемпотентно, CREATE OR REPLACE + смоук-ассерты)"
run_file "dm.norm_cat_level и остальные" "$SQL/10_dm_functions.sql"

echo
echo "3. Витрина товаров (многоисточниковая: national_catalog + magnit_cosmetic)"
run_file "dm.dm_products" "$SQL/20_dm_products.sql"

echo
echo "4. Зависимые слои — в порядке зависимостей"
run_file "dm.product_ingredient_features" "$SQL/32_product_ingredient_features.sql"
run_file "dm.product_canonical + dm.reco_profile_feed" "$SQL/34_reco_candidates.sql"

echo
if [[ $DRY_RUN -eq 1 ]]; then
  echo "DRY-RUN завершён. Ничего не изменено."
else
  echo "DDL применён. Витрины пересозданы и заполнены (CREATE MATERIALIZED VIEW"
  echo "материализует данные сразу), поэтому отдельный refresh не обязателен."
  echo
  echo "Дальше:"
  echo "  npm run catalog:dm-refresh -- magnit_cosmetic          # замер, read-only"
  echo "  docker compose restart web                             # сбросить memo hasRecoMvs"
fi
echo
